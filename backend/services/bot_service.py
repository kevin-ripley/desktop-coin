"""
bot_service.py
--------------
Core Jupiter arbitrage bot logic — runs entirely on the backend.

Strategy (round-trip pre-check, mirrors frontend useJupiterBot.ts):
  1. Quote forward leg  (SOL → USDC)
  2. Quote reverse leg  (USDC → SOL, using forward's outAmount)
  3. Net profit = reverseOut - forwardIn - estimatedFees
  4. If net profit > minProfitLamports → execute (or simulate)
  5. Sleep intervalMs, repeat.

In simulation mode (devnet or VITE_TRADING_MODE != LIVE):
  Quotes are real. No transactions are submitted. Round trips are recorded
  with simulated=True and the expected profit from the pre-check.

Safety guards:
  - Circuit breaker:  auto-stop after maxConsecutiveErrors
  - Balance guard:    pause if SOL < minSolReserveLamports (live only)
  - TP / SL:          auto-stop when cumulative profit/loss crosses threshold
"""

from __future__ import annotations

import asyncio
import base64
import os
import time
from dataclasses import dataclass, field
from typing import Any, Optional

from solders.keypair import Keypair
from solders.transaction import VersionedTransaction

from .bot_keypair import get_keypair, get_public_key_str
from .bot_jupiter import get_jupiter_quote, get_swap_transaction
from .bot_rpc import get_balance, send_transaction, confirm_signature

# ── Constants ──────────────────────────────────────────────────────────────

SOL_MINT         = "So11111111111111111111111111111111111111112"
USDC_MINT        = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
USDT_MINT        = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"
LAMPORTS_PER_SOL = 1_000_000_000
USDC_DECIMALS    = 1_000_000

PRIORITY_FEE_LEVELS: dict[str, int] = {
    "low":    10_000,
    "medium": 50_000,
    "high":   200_000,
}


# ── Config dataclass ────────────────────────────────────────────────────────

@dataclass
class BotConfig:
    input_mint:               str   = SOL_MINT
    output_mint:              str   = USDC_MINT
    input_amount_sol:         float = 0.01
    slippage_bps:             int   = 50
    dynamic_slippage_max_bps: int   = 300
    priority_fee_level:       str   = "medium"
    min_profit_lamports:      int   = 1_000
    max_price_impact_pct:     float = 1.0
    min_sol_reserve_lamports: int   = 50_000
    max_consecutive_errors:   int   = 10
    tp_lamports:              int   = 0
    sl_lamports:              int   = 0
    use_jito:                 bool  = False
    interval_ms:              int   = 10_000


# ── State ───────────────────────────────────────────────────────────────────

@dataclass
class _BotState:
    phase:                   str            = "idle"
    is_simulation:           bool           = True
    is_running:              bool           = False
    round_trips:             list[dict]     = field(default_factory=list)
    current_round_trip_id:   Optional[int]  = None
    last_checked_at:         Optional[int]  = None
    last_round_trip_check:   Optional[dict] = None
    consecutive_errors:      int            = 0
    skipped_count:           int            = 0
    sol_balance_lamports:    Optional[int]  = None
    total_profit_lamports:   int            = 0
    cycle_count:             int            = 0
    error:                   Optional[str]  = None
    stopped_reason:          Optional[str]  = None
    public_key:              str            = ""
    config:                  Optional[dict] = None


_state       = _BotState()
_task: Optional[asyncio.Task] = None  # type: ignore[type-arg]
_rt_counter  = 0
_total_profit = 0


# ── Public state accessor ──────────────────────────────────────────────────

def get_state() -> dict:
    return {
        "phase":                  _state.phase,
        "is_simulation":          _state.is_simulation,
        "is_running":             _state.is_running,
        "round_trips":            _state.round_trips[-100:],
        "current_round_trip_id":  _state.current_round_trip_id,
        "last_checked_at":        _state.last_checked_at,
        "last_round_trip_check":  _state.last_round_trip_check,
        "consecutive_errors":     _state.consecutive_errors,
        "skipped_count":          _state.skipped_count,
        "sol_balance_lamports":   _state.sol_balance_lamports,
        "total_profit_lamports":  _state.total_profit_lamports,
        "cycle_count":            _state.cycle_count,
        "error":                  _state.error,
        "stopped_reason":         _state.stopped_reason,
        "public_key":             _state.public_key,
        "config":                 _state.config,
    }


# ── Helpers ────────────────────────────────────────────────────────────────

def _is_live() -> bool:
    cluster      = os.environ.get("VITE_SOLANA_CLUSTER", "devnet")
    trading_mode = os.environ.get("VITE_TRADING_MODE", "")
    return cluster == "mainnet-beta" and trading_mode == "LIVE"


def _ui_to_raw(amount: float, mint: str) -> int:
    if mint == SOL_MINT:
        return round(amount * LAMPORTS_PER_SOL)
    if mint in (USDC_MINT, USDT_MINT):
        return round(amount * USDC_DECIMALS)
    return round(amount)


def _sign_versioned_tx(b64_tx: str, keypair: Keypair) -> Optional[bytes]:
    """
    Deserialize a base64-encoded Jupiter VersionedTransaction, sign it
    with our keypair, and return the serialized signed bytes.

    Jupiter returns transactions with a placeholder signature at index 0 for
    the user (fee payer). We replace it with our real signature.
    """
    try:
        tx_bytes = base64.b64decode(b64_tx)
        tx       = VersionedTransaction.from_bytes(tx_bytes)
        # Sign the message bytes (includes version prefix for V0 messages)
        sig      = keypair.sign_message(bytes(tx.message))
        signed   = VersionedTransaction(tx.message, [sig])
        return bytes(signed)
    except Exception as exc:
        print(f"[bot_service] sign error: {exc}")
        return None


def _stop_internal(reason: str) -> None:
    _state.is_running     = False
    _state.phase          = "idle"
    _state.stopped_reason = reason


def _check_auto_stop(config: BotConfig) -> None:
    total = _state.total_profit_lamports
    if config.tp_lamports > 0 and total >= config.tp_lamports:
        _stop_internal(f"Take-profit reached: +{total / 1e9:.6f} SOL")
    elif config.sl_lamports < 0 and total <= config.sl_lamports:
        _stop_internal(f"Stop-loss triggered: {total / 1e9:.6f} SOL")


# ── Main bot loop ──────────────────────────────────────────────────────────

async def _run_bot(config: BotConfig) -> None:
    global _rt_counter

    keypair    = get_keypair()
    pubkey_str = str(keypair.pubkey())
    live       = _is_live()
    cycle_idx  = 0

    _state.is_simulation = not live
    _state.public_key    = pubkey_str

    while _state.is_running:

        # ── Balance refresh every 5 cycles ────────────────────────────────
        if cycle_idx % 5 == 0:
            bal = await get_balance(pubkey_str)
            if bal is not None:
                _state.sol_balance_lamports = bal

        amount_raw = _ui_to_raw(config.input_amount_sol, config.input_mint)
        min_needed = amount_raw + config.min_sol_reserve_lamports

        # ── Balance guard (live only) ──────────────────────────────────────
        if (live
                and _state.sol_balance_lamports is not None
                and _state.sol_balance_lamports > 0
                and _state.sol_balance_lamports < min_needed):
            _stop_internal(
                f"Insufficient SOL: {_state.sol_balance_lamports / 1e9:.6f} SOL "
                f"(need {min_needed / 1e9:.6f})"
            )
            return

        # ── Fetch forward quote ────────────────────────────────────────────
        _state.phase          = "checking"
        _state.last_checked_at = int(time.time() * 1000)

        fwd_quote = await get_jupiter_quote(
            config.input_mint, config.output_mint,
            amount_raw, config.slippage_bps,
        )

        if not _state.is_running:
            return

        if not fwd_quote:
            _state.cycle_count        += 1
            _state.phase               = "idle"
            _state.consecutive_errors += 1
            _state.error               = "Forward quote failed — will retry"
            if _state.consecutive_errors >= config.max_consecutive_errors:
                _stop_internal(f"Stopped after {config.max_consecutive_errors} consecutive errors")
                return
            await asyncio.sleep(config.interval_ms / 1000)
            cycle_idx += 1
            continue

        # Price impact check — forward
        if float(fwd_quote.get("priceImpactPct", "0")) > config.max_price_impact_pct:
            _state.cycle_count   += 1
            _state.phase          = "idle"
            _state.skipped_count += 1
            _state.error          = None
            await asyncio.sleep(config.interval_ms / 1000)
            cycle_idx += 1
            continue

        # ── Fetch reverse quote ────────────────────────────────────────────
        rev_quote = await get_jupiter_quote(
            config.output_mint, config.input_mint,
            int(fwd_quote["outAmount"]), config.slippage_bps,
        )

        if not _state.is_running:
            return

        if not rev_quote:
            _state.cycle_count        += 1
            _state.phase               = "idle"
            _state.consecutive_errors += 1
            _state.error               = "Reverse quote failed — will retry"
            await asyncio.sleep(config.interval_ms / 1000)
            cycle_idx += 1
            continue

        if float(rev_quote.get("priceImpactPct", "0")) > config.max_price_impact_pct:
            _state.cycle_count   += 1
            _state.phase          = "idle"
            _state.skipped_count += 1
            await asyncio.sleep(config.interval_ms / 1000)
            cycle_idx += 1
            continue

        # ── Profitability gate ─────────────────────────────────────────────
        fwd_in       = int(fwd_quote["inAmount"])
        rev_out      = int(rev_quote["outAmount"])
        priority_fee = PRIORITY_FEE_LEVELS.get(config.priority_fee_level, 50_000)
        # Conservative fee: (priorityFee µLamports × 300k CU / 1M) × 2 legs + 10k base
        fee_est      = (priority_fee * 300_000 // 1_000_000) * 2 + 10_000
        net_profit   = rev_out - fwd_in - fee_est

        _state.last_round_trip_check = {
            "forward_in_lamports":   fwd_in,
            "reverse_out_lamports":  rev_out,
            "fee_estimate_lamports": fee_est,
            "net_profit_lamports":   net_profit,
            "is_profitable":         net_profit > 0,
            "forward_price_impact":  fwd_quote.get("priceImpactPct", "0"),
        }
        _state.cycle_count += 1

        if not (net_profit > 0 and net_profit >= config.min_profit_lamports):
            _state.phase              = "idle"
            _state.skipped_count     += 1
            _state.consecutive_errors = 0
            _state.error              = None
            await asyncio.sleep(config.interval_ms / 1000)
            cycle_idx += 1
            continue

        # ── Build round-trip record ────────────────────────────────────────
        _rt_counter += 1
        rt: dict[str, Any] = {
            "id":                 _rt_counter,
            "start_ms":           int(time.time() * 1000),
            "input_sol_lamports": fwd_in,
            "simulated":          not live,
            "status":             "executing",
        }
        _state.current_round_trip_id = _rt_counter
        _state.consecutive_errors    = 0
        _state.error                 = None

        # ── Simulation path ────────────────────────────────────────────────
        if not live:
            rt.update({
                "end_ms":              int(time.time() * 1000),
                "output_sol_lamports": rev_out,
                "profit_lamports":     net_profit,
                "simulated":           True,
                "status":              "complete",
            })
            _state.round_trips           = ([rt] + _state.round_trips)[:100]
            _state.current_round_trip_id = None
            _state.phase                 = "idle"
            _state.total_profit_lamports += net_profit
            _check_auto_stop(config)
            if not _state.is_running:
                return
            await asyncio.sleep(config.interval_ms / 1000)
            cycle_idx += 1
            continue

        # ── Live path — forward swap ───────────────────────────────────────
        _state.phase = "fwd_executing"
        fwd_swap     = await get_swap_transaction(
            fwd_quote, pubkey_str,
            config.dynamic_slippage_max_bps, priority_fee,
        )
        if not _state.is_running:
            return

        if not fwd_swap:
            rt.update({"status": "failed", "end_ms": int(time.time() * 1000)})
            _state.round_trips           = ([rt] + _state.round_trips)[:100]
            _state.current_round_trip_id = None
            _state.phase                 = "idle"
            _state.consecutive_errors   += 1
            _state.error                 = "Forward swap transaction fetch failed"
            await asyncio.sleep(config.interval_ms / 1000)
            cycle_idx += 1
            continue

        fwd_signed = _sign_versioned_tx(fwd_swap["swapTransaction"], keypair)
        if not fwd_signed:
            rt.update({"status": "failed", "end_ms": int(time.time() * 1000)})
            _state.round_trips           = ([rt] + _state.round_trips)[:100]
            _state.current_round_trip_id = None
            _state.phase                 = "idle"
            _state.consecutive_errors   += 1
            _state.error                 = "Forward swap signing failed"
            await asyncio.sleep(config.interval_ms / 1000)
            cycle_idx += 1
            continue

        fwd_sig = await send_transaction(fwd_signed)
        if not _state.is_running:
            return

        if not fwd_sig:
            rt.update({"status": "failed", "end_ms": int(time.time() * 1000)})
            _state.round_trips           = ([rt] + _state.round_trips)[:100]
            _state.current_round_trip_id = None
            _state.phase                 = "idle"
            _state.consecutive_errors   += 1
            _state.error                 = "Forward swap submission failed"
            await asyncio.sleep(config.interval_ms / 1000)
            cycle_idx += 1
            continue

        # Confirm forward
        _state.phase   = "fwd_confirming"
        fwd_confirmed  = await confirm_signature(fwd_sig)
        if not _state.is_running:
            return

        if not fwd_confirmed:
            rt.update({"status": "failed", "end_ms": int(time.time() * 1000),
                       "forward_tx_sig": fwd_sig})
            _state.round_trips           = ([rt] + _state.round_trips)[:100]
            _state.current_round_trip_id = None
            _state.phase                 = "idle"
            _state.error                 = "Forward swap did not confirm in time"
            await asyncio.sleep(config.interval_ms / 1000)
            cycle_idx += 1
            continue

        # Fresh reverse quote now that forward is settled
        fresh_rev = await get_jupiter_quote(
            config.output_mint, config.input_mint,
            int(fwd_quote["outAmount"]), config.slippage_bps,
        )
        if not _state.is_running:
            return

        if not fresh_rev:
            rt.update({"status": "failed", "end_ms": int(time.time() * 1000),
                       "forward_tx_sig": fwd_sig})
            _state.round_trips           = ([rt] + _state.round_trips)[:100]
            _state.current_round_trip_id = None
            _state.error                 = "Reverse quote unavailable after forward confirmed — USDC held"
            _stop_internal("Reverse quote unavailable — manual action required")
            return

        # ── Live path — reverse swap ───────────────────────────────────────
        _state.phase = "rev_executing"
        rev_swap     = await get_swap_transaction(
            fresh_rev, pubkey_str,
            config.dynamic_slippage_max_bps, priority_fee,
        )

        if not rev_swap:
            rt.update({"status": "failed", "end_ms": int(time.time() * 1000),
                       "forward_tx_sig": fwd_sig})
            _state.round_trips           = ([rt] + _state.round_trips)[:100]
            _state.current_round_trip_id = None
            _state.error                 = "Reverse swap transaction fetch failed — USDC held"
            _stop_internal("Reverse swap failed — manual action required")
            return

        rev_signed = _sign_versioned_tx(rev_swap["swapTransaction"], keypair)
        if not rev_signed:
            rt.update({"status": "failed", "end_ms": int(time.time() * 1000),
                       "forward_tx_sig": fwd_sig})
            _state.round_trips           = ([rt] + _state.round_trips)[:100]
            _state.current_round_trip_id = None
            _state.error                 = "Reverse swap signing failed — USDC held"
            _stop_internal("Reverse swap failed — manual action required")
            return

        rev_sig = await send_transaction(rev_signed)
        if not _state.is_running:
            return

        if not rev_sig:
            rt.update({"status": "failed", "end_ms": int(time.time() * 1000),
                       "forward_tx_sig": fwd_sig})
            _state.round_trips           = ([rt] + _state.round_trips)[:100]
            _state.current_round_trip_id = None
            _state.error                 = "Reverse swap submission failed — USDC held"
            _stop_internal("Reverse swap failed — manual action required")
            return

        # Confirm reverse
        _state.phase = "rev_confirming"
        await confirm_signature(rev_sig)
        if not _state.is_running:
            return

        # Refresh balance for actual P&L
        bal_after     = await get_balance(pubkey_str)
        actual_profit = (
            (bal_after - (_state.sol_balance_lamports or 0))
            if bal_after is not None
            else net_profit  # fallback to estimated
        )
        if bal_after is not None:
            _state.sol_balance_lamports = bal_after

        rt.update({
            "end_ms":              int(time.time() * 1000),
            "output_sol_lamports": bal_after,
            "profit_lamports":     actual_profit,
            "forward_tx_sig":      fwd_sig,
            "reverse_tx_sig":      rev_sig,
            "simulated":           False,
            "status":              "complete",
        })
        _state.round_trips           = ([rt] + _state.round_trips)[:100]
        _state.current_round_trip_id = None
        _state.phase                 = "idle"
        _state.consecutive_errors    = 0
        _state.error                 = None
        _state.total_profit_lamports += actual_profit

        _check_auto_stop(config)
        if not _state.is_running:
            return

        await asyncio.sleep(config.interval_ms / 1000)
        cycle_idx += 1


# ── Public API (called by the router) ─────────────────────────────────────

async def start_bot(config_dict: dict) -> dict:
    global _state, _task, _rt_counter

    if _state.is_running:
        return {"ok": False, "error": "Bot is already running"}

    # Build config — ignore unknown keys gracefully
    known = {f for f in BotConfig.__dataclass_fields__}
    config = BotConfig(**{k: v for k, v in config_dict.items() if k in known})

    # Reset state for fresh run
    _state       = _BotState(
        is_simulation = not _is_live(),
        public_key    = get_public_key_str(),
        config        = config_dict,
        is_running    = True,
    )
    _rt_counter  = 0

    _task = asyncio.create_task(_run_bot(config))
    return {"ok": True}


async def stop_bot() -> dict:
    global _task
    _state.is_running = False
    _state.phase      = "idle"
    if _task and not _task.done():
        _task.cancel()
        try:
            await _task
        except (asyncio.CancelledError, Exception):
            pass
    return {"ok": True}


async def reset_bot() -> dict:
    global _state, _task, _rt_counter
    await stop_bot()
    _state      = _BotState(public_key=get_public_key_str())
    _rt_counter = 0
    return {"ok": True}
