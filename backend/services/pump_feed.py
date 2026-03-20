"""
pump_feed.py
------------
Reliable dual-source pump.fun token feed.

Primary:   Helius logsSubscribe WebSocket on the pump.fun program ID.
           Fires on every confirmed transaction mentioning the program;
           we filter for "Instruction: Create" log lines and fetch the
           full transaction to extract mint metadata.

Secondary: pumpportal.fun WebSocket (existing frontend source, kept as
           a supplemental feed to catch any events Helius misses).

Both sources push TokenEvent dicts to a shared asyncio.Queue that the
hype engine and sniper service can consume independently via subscribe().

Reconnect: exponential backoff 1s → 2s → 4s → 8s → max 30s.
Heartbeat: ping every 20s to detect silent disconnects.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from dataclasses import dataclass, field
from typing import Any, Optional

import httpx

logger = logging.getLogger("pump_feed")

# ── Constants ─────────────────────────────────────────────────────────────────

PUMPFUN_PROGRAM  = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
PUMPPORTAL_WS    = "wss://pumpportal.fun/api/data"
HELIUS_KEY       = os.environ.get("VITE_HELIUS_API_KEY", "")
HELIUS_WS_URL    = f"wss://mainnet.helius-rpc.com/?api-key={HELIUS_KEY}"
HELIUS_RPC_URL   = f"https://mainnet.helius-rpc.com/?api-key={HELIUS_KEY}"

MAX_BACKOFF_S    = 30
HEARTBEAT_S      = 20
TX_FETCH_TIMEOUT = 8.0


# ── Token event type ──────────────────────────────────────────────────────────

@dataclass
class TokenEvent:
    """Normalised new-token creation event from either source."""
    mint:               str
    dev_pubkey:         str
    uri:                str           # IPFS / Arweave metadata URI
    name:               str
    symbol:             str
    initial_buy_sol:    float         # SOL spent on dev's first buy (0 if none)
    market_cap_sol:     float         # MC at launch in SOL
    bonding_curve_key:  str
    v_sol_in_curve:     float         # lamports
    v_tokens_in_curve:  float
    created_ts:         int           # unix ms
    source:             str           # 'helius' | 'pumpportal'
    raw:                dict = field(default_factory=dict)


# ── Subscriber registry ───────────────────────────────────────────────────────

_subscribers: list[asyncio.Queue] = []


def subscribe() -> asyncio.Queue:
    """
    Return a new asyncio.Queue that will receive every TokenEvent.
    Callers should read from this queue in their own async loop.
    """
    q: asyncio.Queue = asyncio.Queue(maxsize=500)
    _subscribers.append(q)
    return q


def _broadcast(event: TokenEvent) -> None:
    for q in _subscribers:
        try:
            q.put_nowait(event)
        except asyncio.QueueFull:
            # Slow consumer — drop oldest
            try:
                q.get_nowait()
                q.put_nowait(event)
            except Exception:
                pass


# ── Helius RPC helpers ────────────────────────────────────────────────────────

async def _rpc_post(client: httpx.AsyncClient, method: str, params: list) -> Any:
    payload = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
    resp = await client.post(HELIUS_RPC_URL, json=payload, timeout=TX_FETCH_TIMEOUT)
    resp.raise_for_status()
    return resp.json().get("result")


async def _fetch_transaction(sig: str) -> Optional[dict]:
    """Fetch a confirmed transaction from Helius RPC."""
    try:
        async with httpx.AsyncClient() as client:
            result = await _rpc_post(client, "getTransaction", [
                sig,
                {"encoding": "jsonParsed", "maxSupportedTransactionVersion": 0},
            ])
        return result
    except Exception as exc:
        logger.debug("getTransaction %s failed: %s", sig[:16], exc)
        return None


def _parse_pump_create(tx: dict, sig: str) -> Optional[TokenEvent]:
    """
    Extract a TokenEvent from a parsed pump.fun Create transaction.
    Returns None if the transaction cannot be parsed as a Create.
    """
    try:
        meta  = tx.get("meta") or {}
        inner = meta.get("innerInstructions") or []

        # Account keys — we need the mint (index 1 in pump.fun create layout)
        acct_keys = (
            tx.get("transaction", {})
              .get("message", {})
              .get("accountKeys", [])
        )
        if len(acct_keys) < 2:
            return None

        # Mint is the second account in a pump.fun create instruction
        mint_entry = acct_keys[1] if isinstance(acct_keys[1], str) else acct_keys[1].get("pubkey", "")
        dev_entry  = acct_keys[0] if isinstance(acct_keys[0], str) else acct_keys[0].get("pubkey", "")

        if not mint_entry or not dev_entry:
            return None

        # Extract pre/post SOL balances for initial buy calculation
        pre_bals  = meta.get("preBalances", [])
        post_bals = meta.get("postBalances", [])
        initial_buy_lamports = max(0, (pre_bals[0] if pre_bals else 0) - (post_bals[0] if post_bals else 0))
        initial_buy_sol      = initial_buy_lamports / 1_000_000_000

        # Log messages carry URI — look for "uri" in program log data
        log_msgs = meta.get("logMessages") or []
        uri = ""
        for msg in log_msgs:
            if "uri" in msg.lower():
                # Best effort: parse "uri: <val>" patterns
                for part in msg.split():
                    if part.startswith("ipfs://") or part.startswith("ar://") or part.startswith("https://"):
                        uri = part.strip(",")
                        break

        return TokenEvent(
            mint              = mint_entry,
            dev_pubkey        = dev_entry,
            uri               = uri,
            name              = "",   # filled in by metadata fetch later
            symbol            = "",
            initial_buy_sol   = initial_buy_sol,
            market_cap_sol    = 0.0,
            bonding_curve_key = "",
            v_sol_in_curve    = 0.0,
            v_tokens_in_curve = 0.0,
            created_ts        = int(time.time() * 1000),
            source            = "helius",
            raw               = {"sig": sig},
        )
    except Exception as exc:
        logger.debug("_parse_pump_create error for %s: %s", sig[:16], exc)
        return None


# ── Helius logsSubscribe feed ─────────────────────────────────────────────────

async def _helius_feed() -> None:
    """
    Persistent Helius logsSubscribe WebSocket.
    Reconnects with exponential backoff on any disconnect.
    """
    import websockets  # lazy import — only needed at runtime

    backoff = 1.0
    while True:
        try:
            logger.info("Connecting to Helius logsSubscribe…")
            async with websockets.connect(
                HELIUS_WS_URL,
                ping_interval=HEARTBEAT_S,
                ping_timeout=10,
                max_size=4 * 1024 * 1024,
            ) as ws:
                subscribe_msg = json.dumps({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "logsSubscribe",
                    "params": [
                        {"mentions": [PUMPFUN_PROGRAM]},
                        {"commitment": "confirmed"},
                    ],
                })
                await ws.send(subscribe_msg)
                logger.info("Helius logsSubscribe active")
                backoff = 1.0  # reset on successful connect

                async for raw_msg in ws:
                    try:
                        msg = json.loads(raw_msg)
                        params = msg.get("params") or {}
                        result = params.get("result") or {}
                        value  = result.get("value") or {}

                        logs = value.get("logs") or []
                        sig  = value.get("signature", "")

                        # Filter: only Create instructions
                        is_create = any(
                            "Instruction: Create" in ln or "instruction: create" in ln.lower()
                            for ln in logs
                        )
                        if not is_create or not sig:
                            continue

                        # Fetch full transaction asynchronously (don't block the WS reader)
                        asyncio.create_task(_process_helius_sig(sig))

                    except Exception as exc:
                        logger.debug("Helius msg parse error: %s", exc)

        except Exception as exc:
            logger.warning("Helius WS disconnected: %s — retrying in %.0fs", exc, backoff)
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, MAX_BACKOFF_S)


async def _process_helius_sig(sig: str) -> None:
    """Fetch + parse a pump.fun Create transaction and broadcast the event."""
    tx = await _fetch_transaction(sig)
    if not tx:
        return
    event = _parse_pump_create(tx, sig)
    if event:
        logger.debug("Helius new token: %s (dev %s)", event.mint[:8], event.dev_pubkey[:8])
        _broadcast(event)


# ── pumpportal.fun supplemental feed ─────────────────────────────────────────

async def _pumpportal_feed() -> None:
    """
    Supplemental pumpportal.fun WebSocket.
    Parses the richer newToken event (includes name/symbol/uri/bonding curve data).
    Deduplication against Helius events is handled by consumers (same mint key).
    """
    import websockets

    backoff = 1.0
    while True:
        try:
            logger.info("Connecting to pumpportal.fun WS…")
            async with websockets.connect(
                PUMPPORTAL_WS,
                ping_interval=HEARTBEAT_S,
                ping_timeout=10,
            ) as ws:
                await ws.send(json.dumps({"method": "subscribeNewToken"}))
                logger.info("pumpportal.fun feed active")
                backoff = 1.0

                async for raw_msg in ws:
                    try:
                        data = json.loads(raw_msg)
                        if data.get("txType") != "create":
                            continue
                        mint = data.get("mint", "")
                        if not mint:
                            continue

                        event = TokenEvent(
                            mint              = mint,
                            dev_pubkey        = data.get("traderPublicKey", ""),
                            uri               = data.get("uri", ""),
                            name              = data.get("name", ""),
                            symbol            = data.get("symbol", ""),
                            initial_buy_sol   = float(data.get("initialBuy", 0)),
                            market_cap_sol    = float(data.get("marketCapSol", 0)),
                            bonding_curve_key = data.get("bondingCurveKey", ""),
                            v_sol_in_curve    = float(data.get("vSolInBondingCurve", 0)),
                            v_tokens_in_curve = float(data.get("vTokensInBondingCurve", 0)),
                            created_ts        = int(time.time() * 1000),
                            source            = "pumpportal",
                            raw               = data,
                        )
                        logger.debug("pumpportal new token: %s", event.symbol or event.mint[:8])
                        _broadcast(event)

                    except Exception as exc:
                        logger.debug("pumpportal parse error: %s", exc)

        except Exception as exc:
            logger.warning("pumpportal WS disconnected: %s — retrying in %.0fs", exc, backoff)
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, MAX_BACKOFF_S)


# ── Feed state ────────────────────────────────────────────────────────────────

_feed_task_helius:     Optional[asyncio.Task] = None
_feed_task_pumpportal: Optional[asyncio.Task] = None
_feed_started = False


def start_feed() -> None:
    """
    Start both feed coroutines as background tasks.
    Safe to call multiple times — only starts once.
    Called from backend/main.py lifespan on startup.
    """
    global _feed_task_helius, _feed_task_pumpportal, _feed_started
    if _feed_started:
        return
    _feed_started = True

    if HELIUS_KEY:
        _feed_task_helius = asyncio.create_task(_helius_feed())
        logger.info("Helius primary feed started")
    else:
        logger.warning("VITE_HELIUS_API_KEY not set — Helius feed disabled")

    _feed_task_pumpportal = asyncio.create_task(_pumpportal_feed())
    logger.info("pumpportal.fun supplemental feed started")


def stop_feed() -> None:
    """Cancel both feed tasks (called on shutdown)."""
    global _feed_started
    _feed_started = False
    for task in (_feed_task_helius, _feed_task_pumpportal):
        if task and not task.done():
            task.cancel()


# ── Feed status (for /api/hype/feed health check) ─────────────────────────────

def get_status() -> dict:
    return {
        "helius_active":     bool(_feed_task_helius and not _feed_task_helius.done()),
        "pumpportal_active": bool(_feed_task_pumpportal and not _feed_task_pumpportal.done()),
        "subscriber_count":  len(_subscribers),
        "helius_key_set":    bool(HELIUS_KEY),
    }
