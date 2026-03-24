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

# Shared client — reuses connections to the Solana RPC endpoint
_RPC_CLIENT = httpx.AsyncClient(
    timeout=httpx.Timeout(connect=1.5, read=4.0, write=3.0, pool=0.5),
    limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
)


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
        resp = await _RPC_CLIENT.post(get_rpc_url(), json=payload)
        if resp.is_success:
            return resp.json()
    except Exception:
        pass
    return None


# ── Public helpers ─────────────────────────────────────────────────────────

async def get_latest_blockhash() -> Optional[str]:
    """Return the latest blockhash string, or None on RPC error."""
    result = await _rpc("getLatestBlockhash", [{"commitment": "confirmed"}])
    if result and "result" in result:
        return result["result"]["value"]["blockhash"]
    return None


async def get_balance(pubkey: str) -> Optional[int]:
    """Return lamport balance for an address, or None on RPC error."""
    result = await _rpc("getBalance", [pubkey, {"commitment": "processed"}])
    if result and "result" in result:
        return result["result"].get("value")
    return None


async def send_transaction(signed_tx_bytes: bytes) -> tuple[Optional[str], Optional[str]]:
    """
    Submit a fully-signed transaction.
    Returns (signature, None) on success, (None, error_detail) on failure.

    The error_detail string is human-readable and suitable for _log() in bot_service.py
    so the failure reason appears in the frontend diagnostic panel.

    skipPreflight=True is intentional for MEV trading:
      - Preflight simulation uses stale pool state and rejects valid txs
        when price has moved between quote time and submit time
      - Pre-checks (profitability gate, balance guard) already validate
        the trade before we get here
      - Eliminates an extra RPC round-trip, reducing latency by ~100ms
    """
    b64 = base64.b64encode(signed_tx_bytes).decode()
    result = await _rpc("sendTransaction", [
        b64,
        {
            "encoding":      "base64",
            "skipPreflight": True,
            "maxRetries":    3,
        },
    ])
    if result is None:
        return None, "RPC call returned no response (network error or timeout)"

    if "result" in result and "error" not in result:
        return result["result"], None

    if "error" in result:
        err   = result["error"]
        code  = err.get("code", "?")
        msg   = err.get("message", "unknown")
        data  = err.get("data") or {}
        logs  = data.get("logs", [])
        detail = f"RPC error {code}: {msg}"
        if logs:
            # Show first 3 program log lines — usually enough to see the failure reason
            detail += " | logs: " + " | ".join(logs[:3])
        print(f"[bot_rpc] sendTransaction {detail}")
        return None, detail

    return None, f"unexpected RPC response: {result}"


async def confirm_signature(
    signature: str,
    timeout_secs: float = 15.0,
) -> tuple[bool, bool]:
    """
    Poll until the signature is confirmed/finalized or the timeout elapses.

    Returns (success, timed_out):
      (True,  False)  — transaction confirmed and succeeded
      (False, False)  — transaction confirmed but FAILED on-chain (slippage, etc.)
                        Tokens are NOT held — safe to continue trading
      (False, True)   — timeout: transaction state unknown, tokens MAY be held

    Polling starts fast (400ms) and backs off to 1s after the first 5 polls.
    Solana block time is ~400ms — most transactions confirm within 2-4 seconds.
    """
    import asyncio
    deadline = time.monotonic() + timeout_secs
    poll_count = 0
    while time.monotonic() < deadline:
        result = await _rpc("getSignatureStatuses", [
            [signature],
            {"searchTransactionHistory": False},
        ])
        if result:
            statuses = result.get("result", {}).get("value", [None])
            st = statuses[0] if statuses else None
            if st and st.get("confirmationStatus") in ("confirmed", "finalized"):
                on_chain_err = st.get("err")
                if on_chain_err:
                    print(f"[bot_rpc] tx {signature[:16]}… confirmed but FAILED: {on_chain_err}")
                    return False, False
                return True, False
        poll_count += 1
        # Fast initial polls (400ms), back off to 1s after 5 polls
        await asyncio.sleep(0.4 if poll_count <= 5 else 1.0)

    # ── Final check with transaction history search ──────────────────────
    result = await _rpc("getSignatureStatuses", [
        [signature],
        {"searchTransactionHistory": True},
    ])
    if result:
        statuses = result.get("result", {}).get("value", [None])
        st = statuses[0] if statuses else None
        if st and st.get("confirmationStatus") in ("confirmed", "finalized"):
            on_chain_err = st.get("err")
            if on_chain_err:
                print(f"[bot_rpc] tx {signature[:16]}… found in history but FAILED: {on_chain_err}")
                return False, False
            print(f"[bot_rpc] tx {signature[:16]}… found in history — confirmed OK (late)")
            return True, False

    return False, True  # truly timed out — state unknown


async def get_token_balance(owner_pubkey: str, token_mint: str) -> Optional[int]:
    """
    Return the token balance (in base units) for the given owner and mint.
    Returns 0 if the account doesn't exist, None on RPC error.
    """
    result = await _rpc("getTokenAccountsByOwner", [
        owner_pubkey,
        {"mint": token_mint},
        {"encoding": "jsonParsed"},
    ])
    if result is None:
        return None
    accounts = (result.get("result") or {}).get("value") or []
    total = 0
    for acc in accounts:
        info = (acc.get("account", {}).get("data", {})
                .get("parsed", {}).get("info", {}))
        amt = info.get("tokenAmount", {}).get("amount", "0")
        total += int(amt)
    return total


async def get_all_token_accounts(owner_pubkey: str) -> list[dict]:
    """
    Return ALL SPL token accounts for the given wallet.
    Each entry: {"mint": str, "balance": int, "decimals": int, "ui_amount": float}
    Only returns accounts with balance > 0.
    """
    result = await _rpc("getTokenAccountsByOwner", [
        owner_pubkey,
        {"programId": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"},
        {"encoding": "jsonParsed"},
    ])
    if result is None:
        return []

    accounts = (result.get("result") or {}).get("value") or []
    holdings: list[dict] = []
    for acc in accounts:
        info = (acc.get("account", {}).get("data", {})
                .get("parsed", {}).get("info", {}))
        mint = info.get("mint", "")
        token_amount = info.get("tokenAmount", {})
        balance = int(token_amount.get("amount", "0"))
        decimals = int(token_amount.get("decimals", 0))
        ui_amount = float(token_amount.get("uiAmount", 0))
        if balance > 0 and mint:
            holdings.append({
                "mint": mint,
                "balance": balance,
                "decimals": decimals,
                "ui_amount": ui_amount,
            })
    return holdings


# ── Dynamic priority fee ──────────────────────────────────────────────────

_cached_priority_fee: int = 100_000        # default: 100k lamports
_cached_priority_fee_ts: float = 0.0       # monotonic time of last fetch
_PRIORITY_FEE_CACHE_TTL_S = 10.0           # refresh every 10 seconds


async def get_dynamic_priority_fee(target_percentile: int = 75) -> int:
    """
    Query getRecentPrioritizationFees and return the fee at the target percentile,
    converted to total lamports for a ~200k compute unit transaction.

    Cached for 10 seconds to avoid excessive RPC calls.
    For sniping: use target_percentile=90 (aggressive).
    For normal trading: use target_percentile=75.

    Returns clamped to [50_000, 500_000] lamports.
    Fallback: returns cached/default on RPC failure.
    """
    global _cached_priority_fee, _cached_priority_fee_ts

    now = time.monotonic()
    if now - _cached_priority_fee_ts < _PRIORITY_FEE_CACHE_TTL_S:
        return _cached_priority_fee

    result = await _rpc("getRecentPrioritizationFees", [])
    if not result or "result" not in result:
        return _cached_priority_fee

    entries = result["result"]
    fees = [e["prioritizationFee"] for e in entries if e.get("prioritizationFee", 0) > 0]

    if not fees:
        _cached_priority_fee_ts = now
        return _cached_priority_fee

    fees.sort()
    idx = min(len(fees) - 1, int(len(fees) * target_percentile / 100))

    # fees are in micro-lamports per compute unit
    # Convert to total lamports for a ~200k CU transaction:
    # total_lamports = (micro_lamports_per_cu * 200_000) / 1_000_000
    fee_per_cu = fees[idx]
    total_lamports = (fee_per_cu * 200_000) // 1_000_000

    # Clamp to reasonable range
    total_lamports = max(50_000, min(500_000, total_lamports))

    _cached_priority_fee = total_lamports
    _cached_priority_fee_ts = now
    return total_lamports


async def get_account_info(pubkey: str, commitment: str = "processed") -> Optional[dict]:
    """
    Fetch parsed account info for a mint address.
    Used by the snipe safety check to read mint/freeze authority status.
    """
    result = await _rpc("getAccountInfo", [
        pubkey,
        {"encoding": "jsonParsed", "commitment": commitment},
    ])
    if result and "result" in result:
        return result["result"].get("value")
    return None
