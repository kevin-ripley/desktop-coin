"""
jito_service.py
---------------
Python Jito block engine integration for bundled Solana transactions.

Jito bundles guarantee atomic inclusion — all transactions land in the
same block or none do. For sniping, we use dual submission (Jito + RPC)
to maximize the chance of landing in the next slot.

Mainnet only. All functions return None silently on devnet/testnet.

No SDK required — uses the Jito JSON-RPC REST API directly.
"""

from __future__ import annotations

import asyncio
import base64
import random
import time
from dataclasses import dataclass
from typing import Any, Callable, Coroutine, Optional

import httpx

# ── Constants ────────────────────────────────────────────────────────────────

JITO_BLOCK_ENGINE = "https://mainnet.block-engine.jito.wtf/api/v1/bundles"

# The 8 official Jito tip accounts (rotate randomly per bundle).
# Source: https://docs.jito.wtf/lowlatencytxnsend/#tip-accounts
JITO_TIP_ACCOUNTS: list[str] = [
    "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
    "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
    "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
    "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
    "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
    "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
    "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
    "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
]

# Shared HTTP client — reused across calls for connection pooling
_client: Optional[httpx.AsyncClient] = None


def _get_client() -> httpx.AsyncClient:
    global _client
    if _client is None or _client.is_closed:
        _client = httpx.AsyncClient(
            timeout=httpx.Timeout(connect=1.0, read=3.0, write=3.0, pool=0.5),
            limits=httpx.Limits(max_connections=10, max_keepalive_connections=5),
        )
    return _client


# ── Helpers ──────────────────────────────────────────────────────────────────

def get_random_tip_account() -> str:
    """Pick a random Jito tip account (standard practice to spread load)."""
    return random.choice(JITO_TIP_ACCOUNTS)


def calc_tip_lamports(expected_profit_lamports: int) -> int:
    """
    Calculate tip amount.
    Rule of thumb: tip ~ 50% of expected profit so validators prefer your bundle.
    Clamped to [10_000, 200_000] lamports for sniping.
    """
    half = expected_profit_lamports // 2
    return max(10_000, min(200_000, half or 10_000))


# ── Bundle submission ────────────────────────────────────────────────────────

@dataclass
class JitoBundleResult:
    bundle_id: str
    success: bool


async def submit_bundle(serialized_txs_b64: list[str]) -> Optional[JitoBundleResult]:
    """
    Submit a bundle of base64-encoded signed transactions to the Jito block engine.

    Order matters — tip transaction must come first in the array.
    Returns JitoBundleResult on success, None on any failure.
    """
    if not serialized_txs_b64:
        return None

    try:
        client = _get_client()
        resp = await client.post(
            JITO_BLOCK_ENGINE,
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": "sendBundle",
                "params": [serialized_txs_b64],
            },
        )

        if resp.status_code != 200:
            print(f"[jito] sendBundle HTTP {resp.status_code}: {resp.text[:200]}")
            return None

        data = resp.json()
        if data.get("error"):
            print(f"[jito] sendBundle error: {data['error']}")
            return None

        bundle_id = data.get("result")
        if not bundle_id:
            return None

        return JitoBundleResult(bundle_id=bundle_id, success=True)

    except Exception as exc:
        print(f"[jito] sendBundle exception: {exc}")
        return None


async def check_bundle_status(bundle_id: str) -> Optional[dict]:
    """
    Poll getBundleStatuses for confirmation.
    Returns the status dict or None on failure.
    """
    try:
        client = _get_client()
        resp = await client.post(
            JITO_BLOCK_ENGINE,
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": "getBundleStatuses",
                "params": [[bundle_id]],
            },
        )

        if resp.status_code != 200:
            return None

        data = resp.json()
        statuses = data.get("result", {}).get("value", [])
        if statuses:
            return statuses[0]
        return None

    except Exception:
        return None


# ── Dual submission: Jito + RPC race ─────────────────────────────────────────

# Type for the RPC send function: (signed_bytes: bytes) -> (sig, err)
RpcSendFn = Callable[[bytes], Coroutine[Any, Any, tuple[Optional[str], Optional[str]]]]


async def submit_with_jito_race(
    signed_tx_bytes: bytes,
    rpc_send_fn: RpcSendFn,
) -> tuple[Optional[str], str]:
    """
    Submit a signed transaction via BOTH Jito bundle + direct RPC in parallel.
    Returns (signature, method) where method is 'jito' or 'rpc'.

    For sniping, dual submission maximizes the chance of landing in the next slot.
    Whichever path lands first wins. The second submission is a no-op if the
    first already landed (same transaction = same signature = idempotent).
    """
    signed_b64 = base64.b64encode(signed_tx_bytes).decode()

    async def _jito_path() -> tuple[Optional[str], str]:
        result = await submit_bundle([signed_b64])
        if result and result.success:
            return result.bundle_id, "jito"
        return None, "jito"

    async def _rpc_path() -> tuple[Optional[str], str]:
        sig, err = await rpc_send_fn(signed_tx_bytes)
        if sig:
            return sig, "rpc"
        return None, "rpc"

    # Race both paths — return the first to succeed
    jito_task = asyncio.create_task(_jito_path())
    rpc_task = asyncio.create_task(_rpc_path())

    done, pending = await asyncio.wait(
        [jito_task, rpc_task],
        return_when=asyncio.FIRST_COMPLETED,
        timeout=5.0,
    )

    # Check completed tasks for a successful result
    sig: Optional[str] = None
    method = "unknown"

    for task in done:
        try:
            result_sig, result_method = task.result()
            if result_sig:
                sig = result_sig
                method = result_method
                break
        except Exception:
            continue

    # If the first completer succeeded, cancel the other (but don't await it)
    if sig:
        for task in pending:
            task.cancel()
        return sig, method

    # First completer failed — wait for the second
    if pending:
        try:
            remaining = list(pending)
            done2, _ = await asyncio.wait(remaining, timeout=5.0)
            for task in done2:
                try:
                    result_sig, result_method = task.result()
                    if result_sig:
                        return result_sig, result_method
                except Exception:
                    continue
        except Exception:
            pass

    # Both failed
    return None, "none"
