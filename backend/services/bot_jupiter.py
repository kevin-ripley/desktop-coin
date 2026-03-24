"""
bot_jupiter.py
--------------
Jupiter v6 REST API client for the backend bot.

Mirrors jupiterBotService.ts logic in Python.
Tries the QuickNode Metis endpoint first (mainnet only),
falls back to public.jupiterapi.com on any failure.
"""

from __future__ import annotations

import asyncio
import os
import time
from typing import Optional

import httpx


# ── Token-bucket rate limiter ──────────────────────────────────────────────
# QuickNode free tier allows 15 req/s.  With 10 targets × 2 DEX quotes each
# we fire 20 simultaneous requests per cycle — blowing past the limit.
# This limiter caps all outgoing Jupiter calls to 12/s (20% headroom).

class _RateLimiter:
    """Async token-bucket: at most `rate` calls per second."""

    def __init__(self, rate: float) -> None:
        self._rate   = rate
        self._tokens = rate          # start full
        self._last   = time.monotonic()
        self._lock   = asyncio.Lock()

    async def acquire(self) -> None:
        async with self._lock:
            now            = time.monotonic()
            self._tokens   = min(self._rate, self._tokens + (now - self._last) * self._rate)
            self._last     = now
            if self._tokens < 1.0:
                wait = (1.0 - self._tokens) / self._rate
                await asyncio.sleep(wait)
                self._tokens = 0.0
            else:
                self._tokens -= 1.0


_LIMITER = _RateLimiter(rate=12.0)   # 12/s → safely under QuickNode's 15/s cap


# ── Shared async client — reused across all requests ──────────────────────
# Creating a new AsyncClient per request (the old pattern) pays a full
# TCP + TLS handshake on every call.  A single shared client maintains a
# connection pool so subsequent requests to the same host reuse open sockets.
#
# Timeouts — aggressive for fast trading:
#   connect=1.5s — fail fast if host unreachable
#   read=3s      — quote/swap responses are tiny JSON
#   pool=0.5s    — don't wait for connections
_CLIENT = httpx.AsyncClient(
    timeout=httpx.Timeout(connect=1.5, read=3.0, write=3.0, pool=0.5),
    limits=httpx.Limits(max_connections=50, max_keepalive_connections=20),
)

# ── Endpoint resolution ────────────────────────────────────────────────────

PUBLIC_JUPITER = "https://public.jupiterapi.com"


def _endpoints() -> list[str]:
    """
    Lazily read env so load_dotenv() in main.py always wins.

    Use QuickNode Metis whenever VITE_QUICKNODE_API_ACCESS_URL is set —
    the old 'mainnet' substring check was fragile and missed QuickNode URLs
    that don't contain the word 'mainnet' (e.g. quiknode.pro/v2/... format).
    Public Jupiter is kept as a fallback only.
    """
    qn_url    = os.environ.get("VITE_QUICKNODE_API_ACCESS_URL", "").strip()
    metis_url = (qn_url.rstrip("/") + "/metis") if qn_url else ""
    return [metis_url, PUBLIC_JUPITER] if metis_url else [PUBLIC_JUPITER]


# ── Known DEX labels (for excludeDexes construction) ──────────────────────

_ALL_KNOWN_DEXES = [
    "Raydium", "Raydium CLMM", "Raydium CP",
    "Orca", "Orca V2",
    "Meteora", "Meteora DLMM",
    "Phoenix", "Openbook",
    "Lifinity V2", "Saros",
    "Saber", "Mercurial",
    "Whirlpool",
]

RAYDIUM_DEXES = ["Raydium", "Raydium CLMM", "Raydium CP"]
ORCA_DEXES    = ["Orca", "Orca V2"]


# ── Quote ──────────────────────────────────────────────────────────────────

async def get_jupiter_quote(
    input_mint:          str,
    output_mint:         str,
    amount_raw:          int,
    slippage_bps:        int = 50,
    exclude_dexes:       list[str] | None = None,
    only_direct_routes:  bool = False,
) -> Optional[dict]:
    """
    Fetch a swap quote. Returns the raw Jupiter quote dict or None on failure.
    Tries Metis first (mainnet), falls back to public API.

    Args:
        exclude_dexes:      DEX labels to exclude from routing (for cross-DEX isolation).
        only_direct_routes: When True, restricts to single-hop routes (no multi-hop blending).
    """
    params: dict[str, str] = {
        "inputMint":   input_mint,
        "outputMint":  output_mint,
        "amount":      str(amount_raw),
        "slippageBps": str(slippage_bps),
    }
    if exclude_dexes:
        params["excludeDexes"] = ",".join(exclude_dexes)
    if only_direct_routes:
        params["onlyDirectRoutes"] = "true"

    endpoints = _endpoints()
    for i, ep in enumerate(endpoints):
        is_last = (i == len(endpoints) - 1)
        try:
            await _LIMITER.acquire()
            url  = f"{ep}/quote"
            resp = await _CLIENT.get(url, params=params)
            if not resp.is_success:
                if resp.status_code == 429:
                    print(f"[jupiter] quote RATE LIMITED (429) from {ep} — "
                          f"add VITE_QUICKNODE_API_ACCESS_URL with Metis add-on to avoid this")
                elif resp.status_code == 400:
                    # Only log verbosely on the last endpoint — Metis 400s are
                    # expected for many tokens (falls back to public Jupiter)
                    if is_last:
                        body = resp.text[:500]
                        # Suppress known non-error 400s:
                        # TOKEN_NOT_TRADABLE — brand-new pump.fun tokens not indexed yet
                        # NO_ROUTES_FOUND — dust/rugged tokens with no liquidity
                        if "TOKEN_NOT_TRADABLE" in body or "NO_ROUTES_FOUND" in body:
                            pass  # silent — callers handle these gracefully
                        else:
                            print(f"[jupiter] quote 400 Bad Request from {ep}")
                            print(f"[jupiter]   full URL: {resp.request.url}")
                            print(f"[jupiter]   body:     {body}")
                else:
                    print(f"[jupiter] quote HTTP {resp.status_code} from {ep}: {resp.text[:300]}")
                continue
            data = resp.json()
            if "error" in data:
                err_msg = str(data["error"])
                if "TOKEN_NOT_TRADABLE" not in err_msg and "No routes found" not in err_msg:
                    print(f"[jupiter] quote error from {ep}: {err_msg}")
                continue
            return data
        except Exception as exc:
            print(f"[jupiter] quote exception ({ep}): {type(exc).__name__}: {exc}")
            continue
    return None


async def get_quote_for_dex(
    input_mint:   str,
    output_mint:  str,
    amount_raw:   int,
    slippage_bps: int,
    dexes:        list[str],
) -> Optional[dict]:
    """
    Quote restricted to a specific list of DEXes using excludeDexes + onlyDirectRoutes.
    Returns None if the DEX has no pool for this pair or the request fails.
    """
    exclude = [d for d in _ALL_KNOWN_DEXES if d not in dexes]
    return await get_jupiter_quote(
        input_mint, output_mint, amount_raw, slippage_bps,
        exclude_dexes=exclude, only_direct_routes=True,
    )


# ── Swap transaction ───────────────────────────────────────────────────────

async def get_swap_transaction(
    quote:                    dict,
    user_public_key:          str,
    dynamic_slippage_max_bps: int = 300,
    priority_fee_lamports:    int = 50_000,
    min_dynamic_slippage_bps: Optional[int] = None,
) -> Optional[dict]:
    """
    Request a swap transaction for a given quote.
    Returns the Jupiter swap response dict (containing swapTransaction base64) or None.

    Always uses public Jupiter API — QuickNode Metis only supports /quote,
    not /swap (returns 400 "this request method is not supported").

    min_dynamic_slippage_bps:  Sets a floor for Jupiter's dynamic slippage
      algorithm. Without this, Jupiter can pick very low values (e.g. 80 bps)
      that cause Error 6014 on volatile tokens. For memecoins, set to 500+.
    """
    body: dict[str, object] = {
        "quoteResponse":             quote,
        "userPublicKey":             user_public_key,
        "wrapAndUnwrapSol":          True,
        "dynamicComputeUnitLimit":   True,
        "prioritizationFeeLamports": priority_fee_lamports,
    }
    ds: dict[str, int] = {"maxBps": dynamic_slippage_max_bps}
    if min_dynamic_slippage_bps is not None:
        ds["minBps"] = min_dynamic_slippage_bps
    body["dynamicSlippage"] = ds
    try:
        await _LIMITER.acquire()
        resp = await _CLIENT.post(
            f"{PUBLIC_JUPITER}/swap",
            json=body,
            headers={"Content-Type": "application/json"},
            timeout=httpx.Timeout(connect=1.5, read=4.0, write=3.0, pool=0.5),
        )
        if not resp.is_success:
            print(f"[jupiter] swap HTTP {resp.status_code} from {PUBLIC_JUPITER}: {resp.text[:500]}")
            return None
        data = resp.json()
        if "error" in data:
            print(f"[jupiter] swap error from {PUBLIC_JUPITER}: {data['error']}")
            return None
        return data
    except Exception as exc:
        print(f"[jupiter] swap exception ({PUBLIC_JUPITER}): {type(exc).__name__}: {exc}")
        return None
