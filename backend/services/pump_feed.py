"""
pump_feed.py
------------
Reliable dual-source pump.fun token feed.

Primary:   Helius logsSubscribe WebSocket on the pump.fun program ID.
           Uses "processed" commitment for earliest detection (~0-200ms
           after block inclusion, before confirmation).
           Fires on every transaction mentioning the program;
           we filter for "Instruction: Create" log lines.

Secondary: pumpportal.fun WebSocket (existing frontend source, kept as
           a supplemental feed to catch any events Helius misses).

Both sources push TokenEvent dicts to a shared asyncio.Queue that the
hype engine and sniper service can consume independently via subscribe().

Snipe channel: A lightweight high-priority queue broadcasts mint + dev
immediately on detection — before the full TokenEvent is assembled.
Used by the sniper bot for ultra-fast execution (<500ms).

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

import re

import httpx

from .resilience import backoff_with_jitter, EndpointMetrics

logger = logging.getLogger("pump_feed")

# Metrics for feed health monitoring
_helius_metrics = EndpointMetrics(name="helius_ws")
_pumpportal_metrics = EndpointMetrics(name="pumpportal_ws")
_helius_rpc_metrics = EndpointMetrics(name="helius_rpc")

# ── Constants ─────────────────────────────────────────────────────────────────

PUMPFUN_PROGRAM  = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
PUMPPORTAL_WS    = "wss://pumpportal.fun/api/data"
HELIUS_KEY       = os.environ.get("VITE_HELIUS_API_KEY", "")
HELIUS_WS_URL    = f"wss://mainnet.helius-rpc.com/?api-key={HELIUS_KEY}"
HELIUS_RPC_URL   = f"https://mainnet.helius-rpc.com/?api-key={HELIUS_KEY}"

MAX_BACKOFF_S    = 30
HEARTBEAT_S      = 20
TX_FETCH_TIMEOUT = 8.0

# Base58 pattern for Solana public keys (32-44 chars, no 0/O/I/l)
_BASE58_RE = re.compile(r"\b[1-9A-HJ-NP-Za-km-z]{32,44}\b")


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


# ── Snipe channel (ultra-fast, lightweight) ──────────────────────────────────

@dataclass
class SnipeEvent:
    """Minimal event for the snipe pipeline — just mint + dev + timing."""
    mint: str
    dev_pubkey: str
    created_ts: int              # unix ms
    initial_buy_sol: float = 0.0
    v_sol_in_curve: float = 0.0
    v_tokens_in_curve: float = 0.0
    symbol: str = ""
    source: str = ""             # 'helius' | 'pumpportal'
    name: str = ""
    uri: str = ""                # IPFS/Arweave metadata URI
    market_cap_sol: float = 0.0  # MC at creation in SOL


_snipe_subscribers: list[asyncio.Queue] = []

# Dedup: prevent the same mint from triggering snipe twice (Helius + pumpportal race)
_snipe_seen: dict[str, int] = {}     # mint → created_ts
_SNIPE_SEEN_TTL_MS = 300_000         # 5 minutes


def subscribe_snipe() -> asyncio.Queue:
    """Return a queue that receives SnipeEvent for every new token detection."""
    q: asyncio.Queue = asyncio.Queue(maxsize=200)
    _snipe_subscribers.append(q)
    return q


def _broadcast_snipe(event: SnipeEvent) -> None:
    """Fire-and-forget broadcast to all snipe subscribers."""
    now_ms = int(time.time() * 1000)

    # Dedup check
    if event.mint in _snipe_seen:
        return
    _snipe_seen[event.mint] = now_ms

    # Periodic cleanup of stale entries
    if len(_snipe_seen) > 2000:
        cutoff = now_ms - _SNIPE_SEEN_TTL_MS
        stale = [m for m, ts in _snipe_seen.items() if ts < cutoff]
        for m in stale:
            del _snipe_seen[m]

    for q in _snipe_subscribers:
        try:
            q.put_nowait(event)
        except asyncio.QueueFull:
            try:
                q.get_nowait()
                q.put_nowait(event)
            except Exception:
                pass


# ── Fast mint extraction from logsSubscribe ──────────────────────────────────

def _parse_mint_from_logs(value: dict) -> tuple[Optional[str], Optional[str]]:
    """
    Extract mint address and dev pubkey directly from a logsSubscribe notification,
    WITHOUT fetching the full transaction (saves 200-500ms).

    The pump.fun Create instruction logs contain base58 addresses.
    The first account key is the dev, the second is the mint.

    Returns (mint, dev_pubkey) or (None, None) if extraction fails.
    """
    logs = value.get("logs") or []

    # Look for base58 addresses in log messages after the Create instruction
    found_create = False
    candidates: list[str] = []

    for ln in logs:
        if "Instruction: Create" in ln or "instruction: create" in ln.lower():
            found_create = True
            continue
        if found_create:
            # Extract base58 addresses from log lines
            matches = _BASE58_RE.findall(ln)
            for m in matches:
                if m != PUMPFUN_PROGRAM and len(m) >= 32:
                    candidates.append(m)
                    if len(candidates) >= 2:
                        break
            if len(candidates) >= 2:
                break

    if len(candidates) >= 2:
        # pump.fun layout: first address = dev, second = mint
        return candidates[1], candidates[0]
    if len(candidates) == 1:
        # Only got one address — assume it's the mint
        return candidates[0], ""

    return None, None


# ── Helius RPC helpers ────────────────────────────────────────────────────────

async def _rpc_post(client: httpx.AsyncClient, method: str, params: list) -> Any:
    payload = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
    resp = await client.post(HELIUS_RPC_URL, json=payload, timeout=TX_FETCH_TIMEOUT)
    resp.raise_for_status()
    return resp.json().get("result")


async def _fetch_transaction(sig: str, max_retries: int = 2) -> Optional[dict]:
    """Fetch a confirmed transaction from Helius RPC with retry."""
    for attempt in range(max_retries + 1):
        t0 = time.monotonic()
        try:
            async with httpx.AsyncClient() as client:
                result = await _rpc_post(client, "getTransaction", [
                    sig,
                    {"encoding": "jsonParsed", "maxSupportedTransactionVersion": 0},
                ])
            latency = (time.monotonic() - t0) * 1000
            _helius_rpc_metrics.record_request(True, latency)
            return result
        except Exception as exc:
            latency = (time.monotonic() - t0) * 1000
            _helius_rpc_metrics.record_request(False, latency, type(exc).__name__)
            if attempt < max_retries:
                delay = backoff_with_jitter(attempt, base=0.5, max_delay=4.0)
                logger.debug("getTransaction %s failed: %s — retrying in %.1fs", sig[:16], exc, delay)
                await asyncio.sleep(delay)
            else:
                logger.warning("getTransaction %s failed after %d attempts: %s", sig[:16], max_retries + 1, exc)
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

    reconnect_attempt = 0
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
                        {"commitment": "processed"},
                    ],
                })
                await ws.send(subscribe_msg)
                logger.info("Helius logsSubscribe active (processed commitment)")
                reconnect_attempt = 0  # reset on successful connect
                _helius_metrics.record_request(True, 0)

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

                        # ── FAST PATH: broadcast snipe event immediately ──
                        fast_mint, fast_dev = _parse_mint_from_logs(value)
                        if fast_mint:
                            _broadcast_snipe(SnipeEvent(
                                mint=fast_mint,
                                dev_pubkey=fast_dev or "",
                                created_ts=int(time.time() * 1000),
                                source="helius",
                            ))
                            logger.debug("Fast path extracted mint %s", fast_mint[:8])

                        # ── SLOW PATH: fetch full tx → snipe channel + normal ──
                        asyncio.create_task(_process_helius_sig(sig))

                    except Exception as exc:
                        logger.debug("Helius msg parse error: %s", exc)

        except Exception as exc:
            delay = backoff_with_jitter(reconnect_attempt, base=1.0, max_delay=MAX_BACKOFF_S)
            _helius_metrics.record_request(False, 0, str(exc))
            logger.warning("Helius WS disconnected: %s — retrying in %.1fs (attempt %d)", exc, delay, reconnect_attempt + 1)
            await asyncio.sleep(delay)
            reconnect_attempt += 1


async def _process_helius_sig(sig: str) -> None:
    """Fetch + parse a pump.fun Create transaction and broadcast the event."""
    tx = await _fetch_transaction(sig)
    if not tx:
        return
    event = _parse_pump_create(tx, sig)
    if event:
        logger.debug("Helius new token: %s (dev %s)", event.mint[:8], event.dev_pubkey[:8])

        # Also broadcast to snipe channel (the fast path _parse_mint_from_logs
        # often fails because pump.fun logs don't contain base58 addresses in
        # plain text — this slow path is the reliable Helius source)
        _broadcast_snipe(SnipeEvent(
            mint=event.mint,
            dev_pubkey=event.dev_pubkey,
            created_ts=event.created_ts,
            initial_buy_sol=event.initial_buy_sol,
            v_sol_in_curve=event.v_sol_in_curve,
            v_tokens_in_curve=event.v_tokens_in_curve,
            symbol=event.symbol,
            source="helius",
        ))

        _broadcast(event)


# ── pumpportal.fun supplemental feed ─────────────────────────────────────────

async def _pumpportal_feed() -> None:
    """
    Supplemental pumpportal.fun WebSocket.
    Parses the richer newToken event (includes name/symbol/uri/bonding curve data).
    Deduplication against Helius events is handled by consumers (same mint key).
    """
    import websockets

    reconnect_attempt = 0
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
                reconnect_attempt = 0
                _pumpportal_metrics.record_request(True, 0)

                async for raw_msg in ws:
                    try:
                        data = json.loads(raw_msg)
                        if data.get("txType") != "create":
                            continue
                        mint = data.get("mint", "")
                        if not mint:
                            continue

                        now_ms = int(time.time() * 1000)
                        dev_key = data.get("traderPublicKey", "")
                        initial_buy = float(data.get("initialBuy", 0))
                        v_sol = float(data.get("vSolInBondingCurve", 0))
                        v_tokens = float(data.get("vTokensInBondingCurve", 0))
                        symbol = data.get("symbol", "")

                        # ── FAST PATH: snipe channel (fires before full event) ──
                        _broadcast_snipe(SnipeEvent(
                            mint=mint,
                            dev_pubkey=dev_key,
                            created_ts=now_ms,
                            initial_buy_sol=initial_buy,
                            v_sol_in_curve=v_sol,
                            v_tokens_in_curve=v_tokens,
                            symbol=symbol,
                            source="pumpportal",
                            name=data.get("name", ""),
                            uri=data.get("uri", ""),
                            market_cap_sol=float(data.get("marketCapSol", 0)),
                        ))

                        # ── Full TokenEvent for normal pipeline ──
                        event = TokenEvent(
                            mint              = mint,
                            dev_pubkey        = dev_key,
                            uri               = data.get("uri", ""),
                            name              = data.get("name", ""),
                            symbol            = symbol,
                            initial_buy_sol   = initial_buy,
                            market_cap_sol    = float(data.get("marketCapSol", 0)),
                            bonding_curve_key = data.get("bondingCurveKey", ""),
                            v_sol_in_curve    = v_sol,
                            v_tokens_in_curve = v_tokens,
                            created_ts        = now_ms,
                            source            = "pumpportal",
                            raw               = data,
                        )
                        logger.debug("pumpportal new token: %s", event.symbol or event.mint[:8])
                        _broadcast(event)

                    except Exception as exc:
                        logger.debug("pumpportal parse error: %s", exc)

        except Exception as exc:
            delay = backoff_with_jitter(reconnect_attempt, base=1.0, max_delay=MAX_BACKOFF_S)
            _pumpportal_metrics.record_request(False, 0, str(exc))
            logger.warning("pumpportal WS disconnected: %s — retrying in %.1fs (attempt %d)", exc, delay, reconnect_attempt + 1)
            await asyncio.sleep(delay)
            reconnect_attempt += 1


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
        "snipe_subscriber_count": len(_snipe_subscribers),
        "snipe_seen_count":  len(_snipe_seen),
        "helius_key_set":    bool(HELIUS_KEY),
        "metrics": {
            "helius_ws": _helius_metrics.get_stats(),
            "pumpportal_ws": _pumpportal_metrics.get_stats(),
            "helius_rpc": _helius_rpc_metrics.get_stats(),
        },
    }
