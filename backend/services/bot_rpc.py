"""
bot_rpc.py
----------
Solana JSON-RPC helpers for the backend bot.

Handles balance queries, transaction submission, and confirmation polling.
Uses direct JSON-RPC calls rather than an SDK so there are no additional
Solana client dependencies beyond httpx.
"""

from __future__ import annotations

import base64
import os
import time
from typing import Optional

import httpx


# ── Endpoint ──────────────────────────────────────────────────────────────

def get_rpc_url() -> str:
    """
    Return the best available Solana RPC endpoint.
    Prefers VITE_QUICKNODE_API_ACCESS_URL; falls back to the public endpoint
    for whichever cluster is configured.
    """
    qn = os.environ.get("VITE_QUICKNODE_API_ACCESS_URL", "").strip()
    if qn:
        return qn
    cluster = os.environ.get("VITE_SOLANA_CLUSTER", "devnet")
    if cluster == "mainnet-beta":
        return "https://api.mainnet-beta.solana.com"
    return "https://api.devnet.solana.com"


# ── Low-level RPC call ─────────────────────────────────────────────────────

async def _rpc(method: str, params: list) -> Optional[dict]:
    payload = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.post(get_rpc_url(), json=payload)
            if resp.is_success:
                return resp.json()
    except Exception:
        pass
    return None


# ── Public helpers ─────────────────────────────────────────────────────────

async def get_balance(pubkey: str) -> Optional[int]:
    """Return lamport balance for an address, or None on RPC error."""
    result = await _rpc("getBalance", [pubkey, {"commitment": "processed"}])
    if result and "result" in result:
        return result["result"].get("value")
    return None


async def send_transaction(signed_tx_bytes: bytes) -> Optional[str]:
    """
    Submit a fully-signed transaction.
    Returns the transaction signature string on success, None on failure.
    """
    b64 = base64.b64encode(signed_tx_bytes).decode()
    result = await _rpc("sendTransaction", [
        b64,
        {
            "encoding":             "base64",
            "skipPreflight":        False,
            "preflightCommitment":  "processed",
            "maxRetries":           3,
        },
    ])
    if result and "result" in result and "error" not in result:
        return result["result"]
    return None


async def confirm_signature(signature: str, timeout_secs: float = 30.0) -> bool:
    """
    Poll until the signature is confirmed/finalized or the timeout elapses.
    Returns True if the transaction succeeded, False on timeout or error.
    """
    deadline = time.monotonic() + timeout_secs
    while time.monotonic() < deadline:
        result = await _rpc("getSignatureStatuses", [
            [signature],
            {"searchTransactionHistory": False},
        ])
        if result:
            statuses = result.get("result", {}).get("value", [None])
            st = statuses[0] if statuses else None
            if st and st.get("confirmationStatus") in ("confirmed", "finalized"):
                return not bool(st.get("err"))
        import asyncio
        await asyncio.sleep(1.5)
    return False
