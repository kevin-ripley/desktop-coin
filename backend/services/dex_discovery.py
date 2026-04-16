"""
dex_discovery.py
----------------
Backend DexScreener token discovery feed for the sniper bot.

Polls two DexScreener endpoints every POLL_INTERVAL_S seconds:
  - /token-profiles/latest/v1  — recently profiled tokens
  - /token-boosts/top/v1       — tokens with active boosts (trending)

Filters for Solana, batch-fetches full pair data, and converts each
qualifying pair into a SniperCandidate for the sniper evaluation loop.

This gives the mature strategy access to tokens beyond the pump.fun
WebSocket and frontend scanner — any trending Solana token with volume.
"""

from __future__ import annotations

import asyncio
import logging
import time

import httpx

from .resilience import CircuitBreaker, EndpointMetrics, backoff_with_jitter

logger = logging.getLogger("dex_discovery")

PROFILES_URL = "https://api.dexscreener.com/token-profiles/latest/v1"
BOOSTS_URL   = "https://api.dexscreener.com/token-boosts/top/v1"
TOKENS_URL   = "https://api.dexscreener.com/latest/dex/tokens/"

POLL_INTERVAL_S = 45   # seconds between discovery cycles
CHUNK_SIZE      = 30   # max mints per DexScreener batch request
MAX_RETRIES     = 3    # per-request retry limit

# Circuit breaker and metrics for DexScreener endpoints
_cb_profiles = CircuitBreaker(name="dexscreener_profiles", failure_threshold=5, cooldown_seconds=60.0)
_cb_boosts   = CircuitBreaker(name="dexscreener_boosts",   failure_threshold=5, cooldown_seconds=60.0)
_cb_tokens   = CircuitBreaker(name="dexscreener_tokens",   failure_threshold=5, cooldown_seconds=60.0)
_metrics     = EndpointMetrics(name="dexscreener")


async def _fetch_with_retry(
    client: httpx.AsyncClient,
    url: str,
    cb: CircuitBreaker,
    label: str,
) -> httpx.Response | None:
    """Fetch a URL with exponential backoff, jitter, and circuit breaker."""
    if not cb.allow_request():
        logger.debug("[%s] circuit breaker open — skipping", label)
        return None

    for attempt in range(MAX_RETRIES):
        t0 = time.monotonic()
        try:
            resp = await client.get(url)
            latency = (time.monotonic() - t0) * 1000

            if resp.status_code == 429:
                delay = backoff_with_jitter(attempt, base=2.0, max_delay=30.0)
                logger.warning("[%s] 429 rate limited — retrying in %.1fs (attempt %d/%d)", label, delay, attempt + 1, MAX_RETRIES)
                cb.record_failure()
                _metrics.record_request(False, latency, "429")
                await asyncio.sleep(delay)
                continue

            if resp.status_code >= 500:
                delay = backoff_with_jitter(attempt, base=1.0, max_delay=15.0)
                logger.warning("[%s] HTTP %d — retrying in %.1fs (attempt %d/%d)", label, resp.status_code, delay, attempt + 1, MAX_RETRIES)
                cb.record_failure()
                _metrics.record_request(False, latency, f"HTTP {resp.status_code}")
                await asyncio.sleep(delay)
                continue

            if resp.status_code == 200:
                cb.record_success()
                _metrics.record_request(True, latency)
                return resp

            # Non-retryable non-200 status
            logger.warning("[%s] HTTP %d (non-retryable)", label, resp.status_code)
            _metrics.record_request(False, latency, f"HTTP {resp.status_code}")
            return None

        except (httpx.TimeoutException, httpx.ConnectError, httpx.ReadError) as exc:
            latency = (time.monotonic() - t0) * 1000
            cb.record_failure()
            _metrics.record_request(False, latency, type(exc).__name__)
            if attempt < MAX_RETRIES - 1:
                delay = backoff_with_jitter(attempt, base=1.0, max_delay=15.0)
                logger.warning("[%s] %s — retrying in %.1fs (attempt %d/%d)", label, type(exc).__name__, delay, attempt + 1, MAX_RETRIES)
                await asyncio.sleep(delay)
            else:
                logger.error("[%s] %s after %d attempts — giving up", label, type(exc).__name__, MAX_RETRIES)
        except Exception as exc:
            latency = (time.monotonic() - t0) * 1000
            cb.record_failure()
            _metrics.record_request(False, latency, str(exc))
            logger.error("[%s] unexpected error: %s", label, exc)
            return None

    return None


async def poll_dexscreener_candidates() -> list[dict]:
    """
    Fetch trending/boosted Solana tokens from DexScreener.

    Returns a list of dicts with all fields needed to build SniperCandidate objects:
        mint, symbol, name, mc_usd, price_usd, volume_5m_usd, volume_h1_usd,
        volume_h6_usd, liquidity_usd, price_change_5m, price_change_h1,
        buy_pressure_h1, bot_volume_ratio, age_seconds, pair_created_at
    """
    solana_mints: set[str] = set()

    async with httpx.AsyncClient(timeout=8.0) as client:
        # 1. Fetch recently profiled tokens
        resp = await _fetch_with_retry(client, PROFILES_URL, _cb_profiles, "dexscreener_profiles")
        if resp:
            try:
                for item in resp.json():
                    if item.get("chainId") == "solana" and item.get("tokenAddress"):
                        solana_mints.add(item["tokenAddress"])
            except Exception as exc:
                logger.warning("Failed to parse profiles response: %s", exc)

        # 2. Fetch boosted/trending tokens
        resp = await _fetch_with_retry(client, BOOSTS_URL, _cb_boosts, "dexscreener_boosts")
        if resp:
            try:
                for item in resp.json():
                    if item.get("chainId") == "solana" and item.get("tokenAddress"):
                        solana_mints.add(item["tokenAddress"])
            except Exception as exc:
                logger.warning("Failed to parse boosts response: %s", exc)

    if not solana_mints:
        logger.debug("No Solana mints found from DexScreener profiles/boosts")
        return []

    logger.info("DexScreener discovered %d Solana mints, fetching pair data", len(solana_mints))

    # 3. Batch-fetch full pair data
    mints_list = list(solana_mints)
    candidates: list[dict] = []
    now_ms = int(time.time() * 1000)

    async with httpx.AsyncClient(timeout=8.0) as client:
        for i in range(0, len(mints_list), CHUNK_SIZE):
            chunk = mints_list[i:i + CHUNK_SIZE]
            url = f"{TOKENS_URL}{','.join(chunk)}"
            resp = await _fetch_with_retry(client, url, _cb_tokens, "dexscreener_tokens")
            if not resp:
                continue
            try:
                pairs = resp.json().get("pairs") or []

                # Group by base token, pick highest-liquidity pair per mint
                by_mint: dict[str, list] = {}
                for p in pairs:
                    if (p.get("chainId") or "") != "solana":
                        continue
                    base = (p.get("baseToken") or {}).get("address", "")
                    if base:
                        by_mint.setdefault(base, []).append(p)

                for mint, mint_pairs in by_mint.items():
                    best = max(mint_pairs, key=lambda p: float((p.get("liquidity") or {}).get("usd", 0) or 0))
                    cand = _pair_to_candidate(best, now_ms)
                    if cand:
                        candidates.append(cand)
            except Exception as exc:
                logger.warning("Failed to parse tokens batch response: %s", exc)

    logger.info("DexScreener discovery: %d candidates from %d mints", len(candidates), len(solana_mints))
    return candidates


def get_discovery_health() -> dict:
    """Return health stats for the DexScreener discovery service."""
    return {
        "circuit_breakers": {
            "profiles": _cb_profiles.get_stats(),
            "boosts": _cb_boosts.get_stats(),
            "tokens": _cb_tokens.get_stats(),
        },
        "metrics": _metrics.get_stats(),
    }


def _pair_to_candidate(pair: dict, now_ms: int) -> dict | None:
    """Convert a DexScreener pair object into a candidate dict."""
    base = pair.get("baseToken") or {}
    mint = base.get("address", "")
    if not mint:
        return None

    vol  = pair.get("volume")      or {}
    pc   = pair.get("priceChange") or {}
    liq  = pair.get("liquidity")   or {}
    txns = pair.get("txns")        or {}

    txns_h1  = txns.get("h1", {}) or {}
    h1_buys  = float(txns_h1.get("buys",  0) or 0)
    h1_sells = float(txns_h1.get("sells", 0) or 0)
    h1_total = h1_buys + h1_sells
    buy_pressure = h1_buys / h1_total if h1_total > 0 else 0.5
    sell_ratio   = h1_sells / h1_total if h1_total > 0 else 0.0
    bot_ratio    = min(sell_ratio * 1.4, 1.0)

    # Estimate age from pairCreatedAt (unix ms)
    created_at = int(pair.get("pairCreatedAt") or 0)
    age_seconds = max(0, (now_ms - created_at) // 1000) if created_at > 0 else 0

    return {
        "mint":             mint,
        "symbol":           base.get("symbol", "???"),
        "name":             base.get("name", ""),
        "mc_usd":           float(pair.get("fdv") or pair.get("marketCap") or 0),
        "price_usd":        float(pair.get("priceUsd") or 0),
        "volume_5m_usd":    float(vol.get("m5",  0) or 0),
        "volume_h1_usd":    float(vol.get("h1",  0) or 0),
        "volume_h6_usd":    float(vol.get("h6",  0) or 0),
        "liquidity_usd":    float(liq.get("usd", 0) or 0),
        "price_change_5m":  float(pc.get("m5",   0) or 0),
        "price_change_h1":  float(pc.get("h1",   0) or 0),
        "buy_pressure_h1":  buy_pressure,
        "bot_volume_ratio": bot_ratio,
        "age_seconds":      age_seconds,
        "created_ts":       created_at,
        "source":           "dexscreener_discovery",
    }
