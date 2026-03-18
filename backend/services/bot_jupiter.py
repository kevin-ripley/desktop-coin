"""
bot_jupiter.py
--------------
Jupiter v6 REST API client for the backend bot.

Mirrors jupiterBotService.ts logic in Python.
Tries the QuickNode Metis endpoint first (mainnet only),
falls back to public.jupiterapi.com on any failure.
"""

from __future__ import annotations

import os
from typing import Optional

import httpx

# ── Endpoint resolution ────────────────────────────────────────────────────

PUBLIC_JUPITER = "https://public.jupiterapi.com"


def _endpoints() -> list[str]:
    """Lazily read env so load_dotenv() in main.py always wins."""
    qn_url     = os.environ.get("VITE_QUICKNODE_API_ACCESS_URL", "").strip()
    is_mainnet = "mainnet" in qn_url
    metis_url  = (qn_url.rstrip("/") + "/metis") if is_mainnet else ""
    return [metis_url, PUBLIC_JUPITER] if metis_url else [PUBLIC_JUPITER]


# ── Quote ──────────────────────────────────────────────────────────────────

async def get_jupiter_quote(
    input_mint:   str,
    output_mint:  str,
    amount_raw:   int,
    slippage_bps: int = 50,
) -> Optional[dict]:
    """
    Fetch a swap quote. Returns the raw Jupiter quote dict or None on failure.
    Tries Metis first (mainnet), falls back to public API.
    """
    params = {
        "inputMint":   input_mint,
        "outputMint":  output_mint,
        "amount":      str(amount_raw),
        "slippageBps": str(slippage_bps),
    }
    for ep in _endpoints():
        try:
            async with httpx.AsyncClient(timeout=8.0) as client:
                resp = await client.get(f"{ep}/quote", params=params)
                if not resp.is_success:
                    continue
                data = resp.json()
                if "error" in data:
                    continue
                return data
        except Exception:
            continue
    return None


# ── Swap transaction ───────────────────────────────────────────────────────

async def get_swap_transaction(
    quote:                    dict,
    user_public_key:          str,
    dynamic_slippage_max_bps: int = 300,
    priority_fee_lamports:    int = 50_000,
) -> Optional[dict]:
    """
    Request a swap transaction for a given quote.
    Returns the Jupiter swap response dict (containing swapTransaction base64) or None.
    """
    body = {
        "quoteResponse":             quote,
        "userPublicKey":             user_public_key,
        "wrapAndUnwrapSol":          True,
        "dynamicComputeUnitLimit":   True,
        "dynamicSlippage":           {"maxBps": dynamic_slippage_max_bps},
        "prioritizationFeeLamports": priority_fee_lamports,
    }
    for ep in _endpoints():
        try:
            async with httpx.AsyncClient(timeout=12.0) as client:
                resp = await client.post(
                    f"{ep}/swap",
                    json=body,
                    headers={"Content-Type": "application/json"},
                )
                if not resp.is_success:
                    continue
                data = resp.json()
                if "error" in data:
                    continue
                return data
        except Exception:
            continue
    return None
