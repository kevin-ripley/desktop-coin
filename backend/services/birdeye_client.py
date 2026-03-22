"""
birdeye_client.py  (GeckoTerminal + DexScreener replacement)
------------------------------------------------------------
Provides the same two functions the rest of the codebase expects:

  get_ohlcv(token_address, interval, lookback_hours) -> pd.DataFrame
  get_token_overview(token_address)                  -> dict

Implementation
--------------
* OHLCV  — GeckoTerminal public API (no key, 30 req/min free tier)
    Step 1: find the highest-liquidity Solana pool for the token
    Step 2: fetch hourly candles for that pool
    Ref: https://www.geckoterminal.com/dex-api

* Overview — DexScreener public API (no key, ~1 req/sec)
    Returns price, volume_24h, market_cap, liquidity
    Ref: https://docs.dexscreener.com
"""

from __future__ import annotations

import time

import httpx
import pandas as pd

_GECKO_BASE = "https://api.geckoterminal.com/api/v2"
_DEX_BASE   = "https://api.dexscreener.com/latest/dex"

# GeckoTerminal timeframe strings that map to our interval codes
_INTERVAL_MAP: dict[str, str] = {
    "1m":  "minute",
    "5m":  "minute",
    "15m": "minute",
    "1H":  "hour",
    "4H":  "hour",
    "1D":  "day",
}

# GeckoTerminal aggregate values (candles per bar) per interval
_AGGREGATE_MAP: dict[str, int] = {
    "1m":  1,
    "5m":  5,
    "15m": 15,
    "1H":  1,
    "4H":  4,
    "1D":  1,
}

# GeckoTerminal max candles per request
_GT_MAX_CANDLES = 1000


def _find_best_pool(token_address: str) -> str | None:
    """Return the highest-liquidity pool address for *token_address* on Solana."""
    url    = f"{_GECKO_BASE}/networks/solana/tokens/{token_address}/pools"
    params = {"page": 1}
    try:
        with httpx.Client(timeout=10, headers={"Accept": "application/json"}) as client:
            resp = client.get(url, params=params)
            resp.raise_for_status()
            pools = resp.json().get("data", [])

        if not pools:
            return None

        # Pick the pool with the highest USD liquidity
        def _liq(p: dict) -> float:
            try:
                return float(p["attributes"].get("reserve_in_usd") or 0)
            except Exception:
                return 0.0

        best = max(pools, key=_liq)
        return best["attributes"]["address"]

    except Exception as e:
        print(f"[geckoterminal] pool lookup failed for {token_address}: {e}")
        return None


def get_ohlcv(
    token_address: str,
    interval: str = "1H",
    lookback_hours: int = 168,
) -> pd.DataFrame:
    """
    Fetch OHLCV candles via GeckoTerminal.

    Returns a DataFrame with columns [timestamp, open, high, low, close, volume].
    Timestamps are Unix seconds (same as the Birdeye format the rest of the code expects).
    Returns an empty DataFrame on any error.
    """
    pool = _find_best_pool(token_address)
    if not pool:
        print(f"[geckoterminal] no pool found for {token_address[:8]}…")
        return pd.DataFrame()

    timeframe = _INTERVAL_MAP.get(interval, "hour")
    aggregate = _AGGREGATE_MAP.get(interval, 1)

    # Work out how many candles we need
    if timeframe == "hour":
        candles_needed = lookback_hours // aggregate
    elif timeframe == "day":
        candles_needed = max(1, lookback_hours // (24 * aggregate))
    else:  # minute
        candles_needed = lookback_hours * 60 // aggregate

    limit = min(candles_needed, _GT_MAX_CANDLES)

    url = f"{_GECKO_BASE}/networks/solana/pools/{pool}/ohlcv/{timeframe}"
    params: dict = {"aggregate": aggregate, "limit": limit, "currency": "usd"}

    try:
        with httpx.Client(timeout=15, headers={"Accept": "application/json"}) as client:
            resp = client.get(url, params=params)
            resp.raise_for_status()
            raw = resp.json().get("data", {}).get("attributes", {}).get("ohlcv_list", [])

        if not raw:
            return pd.DataFrame()

        # GeckoTerminal format: [[timestamp_ms, open, high, low, close, volume], ...]
        df = pd.DataFrame(raw, columns=["timestamp", "open", "high", "low", "close", "volume"])

        # Convert ms → seconds to match the rest of the codebase
        df["timestamp"] = (df["timestamp"] // 1000).astype(int)

        for col in ["open", "high", "low", "close", "volume"]:
            df[col] = pd.to_numeric(df[col], errors="coerce")

        df = df.sort_values("timestamp").reset_index(drop=True).dropna()
        return df

    except Exception as e:
        print(f"[geckoterminal] OHLCV fetch failed for pool {pool[:8]}…: {e}")
        return pd.DataFrame()


def get_token_overview(token_address: str) -> dict:
    """
    Fetch token metadata via DexScreener (free, no key required).

    Returns a dict with keys that the rest of the codebase reads:
        mc          — market cap USD
        v24hUSD     — 24h volume USD
        liquidity   — liquidity USD
        priceUsd    — current price
    """
    url = f"{_DEX_BASE}/tokens/{token_address}"
    try:
        with httpx.Client(timeout=10) as client:
            resp = client.get(url)
            resp.raise_for_status()
            pairs = resp.json().get("pairs") or []

        if not pairs:
            return {}

        # Pick the pair with the highest liquidity
        best = max(pairs, key=lambda p: float((p.get("liquidity") or {}).get("usd") or 0))

        liq  = float((best.get("liquidity") or {}).get("usd") or 0)
        vol  = float((best.get("volume")    or {}).get("h24") or 0)
        mc   = float(best.get("marketCap") or best.get("fdv") or 0)
        price = float(best.get("priceUsd") or 0)

        return {
            "mc":        mc,
            "v24hUSD":   vol,
            "liquidity": liq,
            "priceUsd":  price,
        }

    except Exception as e:
        print(f"[dexscreener] overview failed for {token_address[:8]}…: {e}")
        return {}
