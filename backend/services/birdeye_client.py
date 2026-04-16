"""
birdeye_client.py  (CoinGecko Pro + GeckoTerminal fallback + DexScreener)
--------------------------------------------------------------------------
Provides the same two functions the rest of the codebase expects:

  get_ohlcv(token_address, interval, lookback_hours) -> pd.DataFrame
  get_token_overview(token_address)                  -> dict

Implementation
--------------
* OHLCV — CoinGecko /coins/solana/contract/{addr}/market_chart/range (primary)
           GeckoTerminal pool-based OHLCV (fallback for unindexed tokens)
  CoinGecko takes a contract address directly → no pool lookup = half the API calls.
  CoinGecko Demo plan: 30 req/min, 10k/month — same rate as GeckoTerminal but
  the direct-contract-address lookup eliminates the pool-resolution step.

* Overview — DexScreener public API (no key, ~1 req/sec)

* Batch pricing — CoinGecko /simple/token_price/solana (many tokens in 1 call)

Caching
-------
All results cached in-memory with TTL. CoinGecko rate limiter at 2.1s spacing.
GeckoTerminal has its own rate limiter (only fires on fallback).
"""

from __future__ import annotations

import logging
import os
import threading
import time

import httpx
import pandas as pd

from dotenv import load_dotenv

from .resilience import CircuitBreaker, EndpointMetrics

logger = logging.getLogger("birdeye_client")

load_dotenv()
load_dotenv(".env.local", override=True)

# ── Config ────────────────────────────────────────────────────────────────────

_CG_API_URL = os.getenv("VITE_COINGECKO_API_URL", "https://api.coingecko.com/api/v3")
_CG_API_KEY = os.getenv("VITE_COINGECKO_API_KEY", "")
_GECKO_BASE = "https://api.geckoterminal.com/api/v2"
_DEX_BASE   = "https://api.dexscreener.com/latest/dex"


# ── Rate limiters ─────────────────────────────────────────────────────────────

_CG_RATE_LOCK = threading.Lock()
_CG_LAST_REQUEST = 0.0
_CG_MIN_INTERVAL = 2.1  # 30 req/min = 1 per 2s, use 2.1 for safety

_GT_RATE_LOCK = threading.Lock()
_GT_LAST_REQUEST = 0.0
_GT_MIN_INTERVAL = 2.1


def _cg_rate_limit() -> None:
    """Block until enough time has passed since the last CoinGecko request."""
    global _CG_LAST_REQUEST
    with _CG_RATE_LOCK:
        now = time.monotonic()
        wait = _CG_MIN_INTERVAL - (now - _CG_LAST_REQUEST)
        if wait > 0:
            time.sleep(wait)
        _CG_LAST_REQUEST = time.monotonic()


def _gt_rate_limit() -> None:
    """Block until enough time has passed since the last GeckoTerminal request."""
    global _GT_LAST_REQUEST
    with _GT_RATE_LOCK:
        now = time.monotonic()
        wait = _GT_MIN_INTERVAL - (now - _GT_LAST_REQUEST)
        if wait > 0:
            time.sleep(wait)
        _GT_LAST_REQUEST = time.monotonic()


def _cg_headers() -> dict[str, str]:
    """Build CoinGecko request headers with API key."""
    h: dict[str, str] = {"Accept": "application/json"}
    if _CG_API_KEY:
        h["x-cg-demo-api-key"] = _CG_API_KEY
    return h


# ── Caches ────────────────────────────────────────────────────────────────────

_OHLCV_CACHE: dict[tuple[str, str, int], tuple[pd.DataFrame, float]] = {}
_OHLCV_CACHE_TTL = 600  # 10 min — longer TTL since we're budget-constrained

_POOL_CACHE: dict[str, tuple[str | None, float]] = {}
_POOL_CACHE_TTL = 600

# Track which mints CoinGecko doesn't have, to avoid repeat 404s
_CG_MISS_CACHE: dict[str, float] = {}
_CG_MISS_TTL = 3600  # 1 hour — don't re-query known misses

# Circuit breakers and metrics for each data source
_cb_coingecko   = CircuitBreaker(name="coingecko",      failure_threshold=5, cooldown_seconds=60.0)
_cb_geckoterminal = CircuitBreaker(name="geckoterminal", failure_threshold=5, cooldown_seconds=60.0)
_cb_dexscreener = CircuitBreaker(name="dexscreener_overview", failure_threshold=5, cooldown_seconds=30.0)
_metrics_cg     = EndpointMetrics(name="coingecko")
_metrics_gt     = EndpointMetrics(name="geckoterminal")
_metrics_dex    = EndpointMetrics(name="dexscreener_overview")

MAX_RATE_LIMIT_RETRIES = 3  # retry up to 3 times on 429s


def _retry_on_429(client: httpx.Client, url: str, params: dict, headers: dict | None = None, max_retries: int = MAX_RATE_LIMIT_RETRIES) -> httpx.Response:
    """Retry a synchronous GET request on 429 with exponential backoff."""
    import random
    resp = client.get(url, params=params, headers=headers)
    for attempt in range(max_retries):
        if resp.status_code != 429:
            return resp
        delay = min(2.0 * (2 ** attempt), 30.0) + random.uniform(0, 1.0)
        logger.warning("[%s] 429 rate limited — waiting %.1fs (attempt %d/%d)", url.split("/")[2], delay, attempt + 1, max_retries)
        time.sleep(delay)
        resp = client.get(url, params=params, headers=headers)
    return resp


# ── CoinGecko OHLCV (primary) ────────────────────────────────────────────────

def _cg_market_chart_range(
    token_address: str,
    from_ts: int,
    to_ts: int,
) -> pd.DataFrame:
    """
    Fetch price/MC/volume time-series from CoinGecko's market_chart/range endpoint.
    Works directly with Solana contract addresses — no pool lookup needed.

    Returns DataFrame with [timestamp, open, high, low, close, volume].
    Price snapshots are converted to pseudo-OHLCV (open=close=price, high=low=price).
    """
    # Skip if known miss
    if token_address in _CG_MISS_CACHE:
        if time.monotonic() - _CG_MISS_CACHE[token_address] < _CG_MISS_TTL:
            return pd.DataFrame()

    _cg_rate_limit()
    url = f"{_CG_API_URL}/coins/solana/contract/{token_address}/market_chart/range"
    params = {
        "vs_currency": "usd",
        "from": from_ts,
        "to": to_ts,
    }

    if not _cb_coingecko.allow_request():
        logger.debug("[coingecko] circuit breaker open — skipping %s", token_address[:8])
        return pd.DataFrame()

    t0 = time.monotonic()
    try:
        with httpx.Client(timeout=15, headers=_cg_headers()) as client:
            resp = _retry_on_429(client, url, params, headers=_cg_headers())
            latency = (time.monotonic() - t0) * 1000

            if resp.status_code == 404:
                _CG_MISS_CACHE[token_address] = time.monotonic()
                _metrics_cg.record_request(True, latency)  # 404 is expected, not an error
                return pd.DataFrame()
            resp.raise_for_status()
            data = resp.json()

        _cb_coingecko.record_success()
        _metrics_cg.record_request(True, latency)

        prices = data.get("prices", [])
        volumes = data.get("total_volumes", [])

        if not prices:
            _CG_MISS_CACHE[token_address] = time.monotonic()
            return pd.DataFrame()

        df = pd.DataFrame(prices, columns=["timestamp", "close"])
        df["timestamp"] = (df["timestamp"] // 1000).astype(int)
        df["close"] = pd.to_numeric(df["close"], errors="coerce")

        if volumes:
            vol_df = pd.DataFrame(volumes, columns=["timestamp", "volume"])
            vol_df["timestamp"] = (vol_df["timestamp"] // 1000).astype(int)
            vol_df["volume"] = pd.to_numeric(vol_df["volume"], errors="coerce")
            df = df.merge(vol_df, on="timestamp", how="left")
        else:
            df["volume"] = 0.0

        df["open"] = df["close"].shift(1).fillna(df["close"])
        df["high"] = df[["open", "close"]].max(axis=1)
        df["low"] = df[["open", "close"]].min(axis=1)

        df = df.sort_values("timestamp").reset_index(drop=True).dropna(subset=["close"])
        return df[["timestamp", "open", "high", "low", "close", "volume"]]

    except Exception as e:
        latency = (time.monotonic() - t0) * 1000
        _cb_coingecko.record_failure()
        _metrics_cg.record_request(False, latency, str(e))
        logger.warning("[coingecko] market_chart/range failed for %s: %s", token_address[:8], e)
        return pd.DataFrame()


# ── GeckoTerminal OHLCV (fallback) ───────────────────────────────────────────

_INTERVAL_MAP: dict[str, str] = {
    "1m": "minute", "5m": "minute", "15m": "minute",
    "1H": "hour", "4H": "hour", "1D": "day",
}
_AGGREGATE_MAP: dict[str, int] = {
    "1m": 1, "5m": 5, "15m": 15, "1H": 1, "4H": 4, "1D": 1,
}
_GT_MAX_CANDLES = 1000


def _find_best_pool(token_address: str) -> str | None:
    """Return the highest-liquidity pool address for *token_address* on Solana."""
    cached = _POOL_CACHE.get(token_address)
    if cached and (time.monotonic() - cached[1]) < _POOL_CACHE_TTL:
        return cached[0]

    if not _cb_geckoterminal.allow_request():
        logger.debug("[geckoterminal] circuit breaker open — skipping pool lookup for %s", token_address[:8])
        return None

    _gt_rate_limit()
    url = f"{_GECKO_BASE}/networks/solana/tokens/{token_address}/pools"
    params = {"page": 1}
    t0 = time.monotonic()
    try:
        with httpx.Client(timeout=10, headers={"Accept": "application/json"}) as client:
            resp = _retry_on_429(client, url, params)
            resp.raise_for_status()
            pools = resp.json().get("data", [])

        latency = (time.monotonic() - t0) * 1000
        _cb_geckoterminal.record_success()
        _metrics_gt.record_request(True, latency)

        if not pools:
            _POOL_CACHE[token_address] = (None, time.monotonic())
            return None

        def _liq(p: dict) -> float:
            try:
                return float(p["attributes"].get("reserve_in_usd") or 0)
            except Exception:
                return 0.0

        best = max(pools, key=_liq)
        pool_addr = best["attributes"]["address"]
        _POOL_CACHE[token_address] = (pool_addr, time.monotonic())
        return pool_addr

    except Exception as e:
        latency = (time.monotonic() - t0) * 1000
        _cb_geckoterminal.record_failure()
        _metrics_gt.record_request(False, latency, str(e))
        logger.warning("[geckoterminal] pool lookup failed for %s: %s", token_address[:8], e)
        _POOL_CACHE[token_address] = (None, time.monotonic())
        return None


def _gt_ohlcv(
    token_address: str,
    interval: str = "1H",
    lookback_hours: int = 168,
) -> pd.DataFrame:
    """Fetch OHLCV via GeckoTerminal (pool-based, used as fallback)."""
    pool = _find_best_pool(token_address)
    if not pool:
        return pd.DataFrame()

    timeframe = _INTERVAL_MAP.get(interval, "hour")
    aggregate = _AGGREGATE_MAP.get(interval, 1)

    if timeframe == "hour":
        candles_needed = lookback_hours // aggregate
    elif timeframe == "day":
        candles_needed = max(1, lookback_hours // (24 * aggregate))
    else:
        candles_needed = lookback_hours * 60 // aggregate

    limit = min(candles_needed, _GT_MAX_CANDLES)

    if not _cb_geckoterminal.allow_request():
        logger.debug("[geckoterminal] circuit breaker open — skipping OHLCV for %s", token_address[:8])
        return pd.DataFrame()

    _gt_rate_limit()
    url = f"{_GECKO_BASE}/networks/solana/pools/{pool}/ohlcv/{timeframe}"
    params: dict = {"aggregate": aggregate, "limit": limit, "currency": "usd"}

    t0 = time.monotonic()
    try:
        with httpx.Client(timeout=15, headers={"Accept": "application/json"}) as client:
            resp = _retry_on_429(client, url, params)
            resp.raise_for_status()
            raw = resp.json().get("data", {}).get("attributes", {}).get("ohlcv_list", [])

        latency = (time.monotonic() - t0) * 1000
        _cb_geckoterminal.record_success()
        _metrics_gt.record_request(True, latency)

        if not raw:
            return pd.DataFrame()

        df = pd.DataFrame(raw, columns=["timestamp", "open", "high", "low", "close", "volume"])
        df["timestamp"] = (df["timestamp"] // 1000).astype(int)
        for col in ["open", "high", "low", "close", "volume"]:
            df[col] = pd.to_numeric(df[col], errors="coerce")
        return df.sort_values("timestamp").reset_index(drop=True).dropna()

    except Exception as e:
        latency = (time.monotonic() - t0) * 1000
        _cb_geckoterminal.record_failure()
        _metrics_gt.record_request(False, latency, str(e))
        logger.warning("[geckoterminal] OHLCV fetch failed for pool %s: %s", pool[:8], e)
        return pd.DataFrame()


# ── Public API: get_ohlcv ─────────────────────────────────────────────────────

def get_ohlcv(
    token_address: str,
    interval: str = "1H",
    lookback_hours: int = 168,
) -> pd.DataFrame:
    """
    Fetch OHLCV candles for a Solana token.

    Primary: CoinGecko market_chart/range (direct contract, 1 API call)
    Fallback: GeckoTerminal pool-based (2 API calls — pool lookup + OHLCV)

    Returns DataFrame with [timestamp, open, high, low, close, volume].
    Timestamps are Unix seconds. Returns empty DataFrame on error.
    Results cached for 10 minutes.
    """
    cache_key = (token_address, interval, lookback_hours)
    cached = _OHLCV_CACHE.get(cache_key)
    if cached and (time.monotonic() - cached[1]) < _OHLCV_CACHE_TTL:
        return cached[0].copy()

    now_ts = int(time.time())
    from_ts = now_ts - (lookback_hours * 3600)

    # Try CoinGecko first (1 call, direct contract address)
    if _CG_API_KEY:
        df = _cg_market_chart_range(token_address, from_ts, now_ts)
        if not df.empty:
            _OHLCV_CACHE[cache_key] = (df, time.monotonic())
            return df.copy()

    # Fallback to GeckoTerminal (2 calls — pool lookup + OHLCV)
    df = _gt_ohlcv(token_address, interval, lookback_hours)
    if not df.empty:
        _OHLCV_CACHE[cache_key] = (df, time.monotonic())
    else:
        # Cache empty result to avoid re-fetching immediately
        _OHLCV_CACHE[cache_key] = (pd.DataFrame(), time.monotonic())

    return df.copy() if not df.empty else pd.DataFrame()


# ── Batch price fetch (CoinGecko) ────────────────────────────────────────────

def batch_token_prices(mints: list[str]) -> dict[str, dict]:
    """
    Fetch price + MC + volume + 24h change for multiple tokens in a single API call.
    Uses CoinGecko /simple/token_price/solana (accepts comma-separated addresses).

    Returns: {mint_address: {usd, usd_market_cap, usd_24h_vol, usd_24h_change}}
    Tokens not indexed by CoinGecko will be absent from the response.
    """
    if not _CG_API_KEY or not mints:
        return {}

    result: dict[str, dict] = {}
    CHUNK = 25  # safe under CoinGecko's URL length limits

    for i in range(0, len(mints), CHUNK):
        chunk = mints[i:i + CHUNK]
        _cg_rate_limit()

        if not _cb_coingecko.allow_request():
            logger.debug("[coingecko] circuit breaker open — skipping batch prices")
            continue

        t0 = time.monotonic()
        try:
            url = f"{_CG_API_URL}/simple/token_price/solana"
            params = {
                "contract_addresses": ",".join(chunk),
                "vs_currencies": "usd",
                "include_market_cap": "true",
                "include_24hr_vol": "true",
                "include_24hr_change": "true",
                "precision": "full",
            }
            with httpx.Client(timeout=15, headers=_cg_headers()) as client:
                resp = _retry_on_429(client, url, params, headers=_cg_headers())
                resp.raise_for_status()
                result.update(resp.json())
            latency = (time.monotonic() - t0) * 1000
            _cb_coingecko.record_success()
            _metrics_cg.record_request(True, latency)
        except Exception as e:
            latency = (time.monotonic() - t0) * 1000
            _cb_coingecko.record_failure()
            _metrics_cg.record_request(False, latency, str(e))
            logger.warning("[coingecko] batch price failed: %s", e)

    return result


# ── Public API: get_token_overview ────────────────────────────────────────────

def get_token_overview(token_address: str) -> dict:
    """
    Fetch token metadata via DexScreener (free, no key required).

    Returns a dict with keys that the rest of the codebase reads:
        mc          — market cap USD
        v24hUSD     — 24h volume USD
        liquidity   — liquidity USD
        priceUsd    — current price
    """
    if not _cb_dexscreener.allow_request():
        logger.debug("[dexscreener] circuit breaker open — skipping overview for %s", token_address[:8])
        return {}

    url = f"{_DEX_BASE}/tokens/{token_address}"
    t0 = time.monotonic()
    try:
        with httpx.Client(timeout=10) as client:
            resp = _retry_on_429(client, url, {})
            resp.raise_for_status()
            pairs = resp.json().get("pairs") or []

        latency = (time.monotonic() - t0) * 1000
        _cb_dexscreener.record_success()
        _metrics_dex.record_request(True, latency)

        if not pairs:
            return {}

        best = max(pairs, key=lambda p: float((p.get("liquidity") or {}).get("usd") or 0))

        liq   = float((best.get("liquidity") or {}).get("usd") or 0)
        vol   = float((best.get("volume")    or {}).get("h24") or 0)
        mc    = float(best.get("marketCap") or best.get("fdv") or 0)
        price = float(best.get("priceUsd") or 0)

        return {
            "mc":        mc,
            "v24hUSD":   vol,
            "liquidity": liq,
            "priceUsd":  price,
        }

    except Exception as e:
        latency = (time.monotonic() - t0) * 1000
        _cb_dexscreener.record_failure()
        _metrics_dex.record_request(False, latency, str(e))
        logger.warning("[dexscreener] overview failed for %s: %s", token_address[:8], e)
        return {}


def get_pricing_health() -> dict:
    """Return health stats for all pricing data sources."""
    return {
        "circuit_breakers": {
            "coingecko": _cb_coingecko.get_stats(),
            "geckoterminal": _cb_geckoterminal.get_stats(),
            "dexscreener": _cb_dexscreener.get_stats(),
        },
        "metrics": {
            "coingecko": _metrics_cg.get_stats(),
            "geckoterminal": _metrics_gt.get_stats(),
            "dexscreener": _metrics_dex.get_stats(),
        },
    }
