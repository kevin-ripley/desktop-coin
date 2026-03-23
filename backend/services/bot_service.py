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
import json
import os
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

from solders.hash import Hash
from solders.keypair import Keypair
from solders.message import Message
from solders.pubkey import Pubkey
from solders.system_program import transfer as sys_transfer, TransferParams
from solders.transaction import Transaction as LegacyTransaction
from solders.transaction import VersionedTransaction

from .bot_keypair import get_keypair, get_public_key_str
from ..db.database import SessionLocal
from ..db.models import SpreadObservation as _SOModel
from .bot_jupiter import (
    get_jupiter_quote, get_swap_transaction,
    get_quote_for_dex, RAYDIUM_DEXES, ORCA_DEXES,
)
from .bot_rpc import get_balance, get_latest_blockhash, send_transaction, confirm_signature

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
    # Strategy
    strategy:                 str        = "crossdex"   # 'roundtrip' | 'crossdex' | 'lst'

    # Trading pair (roundtrip only)
    input_mint:               str        = SOL_MINT
    output_mint:              str        = USDC_MINT
    input_amount_sol:         float      = 0.05   # 0.05 SOL → fee drag 0.22% (was 1.1% at 0.01)

    # Cross-DEX / LST settings
    target_mints:             list[str]  = field(default_factory=list)
    max_targets_per_cycle:    int        = 10
    min_spread_pct:           float      = 0.5
    max_spread_pct:           float      = 30.0   # reject spreads above this — likely fake/migrating pool

    # Execution controls
    slippage_bps:             int        = 50
    dynamic_slippage_max_bps: int        = 500
    priority_fee_level:       str        = "medium"
    min_profit_lamports:      int        = 1_000
    max_price_impact_pct:     float      = 1.0
    min_pool_depth_sol:       float      = 5.0    # both DEX pools must have ≥ this estimated depth
    min_sol_reserve_lamports: int        = 50_000
    max_consecutive_errors:   int        = 10
    tp_lamports:              int        = 0
    sl_lamports:              int        = 0
    use_jito:                 bool       = False
    interval_ms:              int        = 4_000


# ── State ───────────────────────────────────────────────────────────────────

@dataclass
class _BotState:
    phase:                         str            = "idle"
    is_simulation:                 bool           = True
    is_running:                    bool           = False
    round_trips:                   list[dict]     = field(default_factory=list)
    current_round_trip_id:         Optional[int]  = None
    last_checked_at:               Optional[int]  = None
    last_round_trip_check:         Optional[dict] = None
    consecutive_errors:            int            = 0
    skipped_count:                 int            = 0
    sol_balance_lamports:          Optional[int]  = None
    starting_sol_balance_lamports: Optional[int]  = None  # balance when bot started
    total_profit_lamports:         int            = 0
    cycle_count:                   int            = 0
    error:                         Optional[str]  = None
    stopped_reason:                Optional[str]  = None
    public_key:                    str            = ""
    config:                        Optional[dict] = None
    # Populated after stop_bot() sweep
    swept_lamports:                int            = 0
    sweep_tx_sig:                  Optional[str]  = None
    cumulative_wallet:             str            = ""


_state       = _BotState()
_task: Optional[asyncio.Task] = None  # type: ignore[type-arg]
_rt_counter  = 0
_total_profit = 0

# ── Spread persistence tracker ─────────────────────────────────────────────
# Maps mint → number of consecutive cycles it has shown a profitable spread.
# We only attempt execution after _SPREAD_MIN_CYCLES consecutive sightings,
# which filters one-cycle blips caused by momentary price spikes.
_spread_streak: dict[str, int] = {}
_SPREAD_MIN_CYCLES = 2   # require 2 back-to-back profitable scans before executing
_STREAK_CACHE_PATH = Path(os.getenv("MODEL_DIR", "./models")) / "spread_streak.json"
_STREAK_CACHE_MAX_AGE_SEC = 600  # only restore streaks if file is < 10 min old


def _save_streak_cache() -> None:
    """Serialize _spread_streak to JSON file. No-op when streak is empty."""
    if not _spread_streak:
        return
    try:
        _STREAK_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        _STREAK_CACHE_PATH.write_text(json.dumps(_spread_streak))
    except Exception as exc:
        _log("WARN", f"Failed to save spread streaks: {exc}")


def _load_streak_cache() -> None:
    """Restore _spread_streak from JSON file if it is recent enough."""
    try:
        if _STREAK_CACHE_PATH.exists():
            age_sec = time.time() - _STREAK_CACHE_PATH.stat().st_mtime
            if age_sec <= _STREAK_CACHE_MAX_AGE_SEC:
                restored = json.loads(_STREAK_CACHE_PATH.read_text())
                _spread_streak.update(restored)
                _log("DEBUG", f"Restored {len(restored)} spread streak(s) from cache ({age_sec:.0f}s old)")
    except Exception as exc:
        _log("WARN", f"Failed to restore spread streaks: {exc}")


# ── Diagnostic log buffer ──────────────────────────────────────────────────
# Rolling 500-entry buffer.  Each entry: {"ts": ms, "level": str, "msg": str, "data": dict|None}

_LOG_BUFFER: list[dict] = []
_LOG_MAX    = 500


def _log(level: str, msg: str, data: Optional[dict] = None) -> None:
    """Append a structured diagnostic entry and echo to stdout."""
    entry = {
        "ts":    int(time.time() * 1000),
        "level": level,   # DEBUG | INFO | WARN | ERROR
        "msg":   msg,
        "data":  data,
    }
    _LOG_BUFFER.append(entry)
    if len(_LOG_BUFFER) > _LOG_MAX:
        del _LOG_BUFFER[0]
    prefix = {"DEBUG": "[D]", "INFO": "[I]", "WARN": "[W]", "ERROR": "[E]"}.get(level, "   ")
    detail = f" | {data}" if data else ""
    print(f"[bot] {prefix} {msg}{detail}")


def get_logs(limit: int = 200) -> list[dict]:
    """Return the most recent `limit` log entries, newest first."""
    return list(reversed(_LOG_BUFFER[-limit:]))


# ── Spread observation persistence (7B) ────────────────────────────────────


def _persist_spread_obs_sync(mint: str, spread_pct: float, net_pct: float, was_executed: bool) -> None:
    """Write a single SpreadObservation row. Runs in thread-pool executor."""
    db = SessionLocal()
    try:
        db.add(_SOModel(
            mint         = mint,
            observed_at  = int(time.time() * 1000),
            spread_pct   = spread_pct,
            net_pct      = net_pct,
            was_executed = int(was_executed),
        ))
        db.commit()
    except Exception as exc:
        db.rollback()
        _log("DEBUG", f"SpreadObservation persist failed (non-fatal): {exc}")
    finally:
        db.close()


async def _persist_spread_obs(mint: str, spread_pct: float, net_pct: float, was_executed: bool) -> None:
    loop = asyncio.get_event_loop()
    await loop.run_in_executor(None, _persist_spread_obs_sync, mint, spread_pct, net_pct, was_executed)


# ── Public state accessor ──────────────────────────────────────────────────

def get_state() -> dict:
    return {
        "phase":                         _state.phase,
        "is_simulation":                 _state.is_simulation,
        "is_running":                    _state.is_running,
        "round_trips":                   _state.round_trips[-100:],
        "current_round_trip_id":         _state.current_round_trip_id,
        "last_checked_at":               _state.last_checked_at,
        "last_round_trip_check":         _state.last_round_trip_check,
        "consecutive_errors":            _state.consecutive_errors,
        "skipped_count":                 _state.skipped_count,
        "sol_balance_lamports":          _state.sol_balance_lamports,
        "starting_sol_balance_lamports": _state.starting_sol_balance_lamports,
        "total_profit_lamports":         _state.total_profit_lamports,
        "cycle_count":                   _state.cycle_count,
        "error":                         _state.error,
        "stopped_reason":                _state.stopped_reason,
        "public_key":                    _state.public_key,
        "config":                        _state.config,
        "swept_lamports":                _state.swept_lamports,
        "sweep_tx_sig":                  _state.sweep_tx_sig,
        "cumulative_wallet":             _state.cumulative_wallet,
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

    Jupiter returns V0 VersionedTransactions. solders requires passing the
    Keypair (not a pre-computed Signature) to the constructor so it can sign
    the correct versioned message bytes internally.
    """
    try:
        tx_bytes = base64.b64decode(b64_tx)
        tx       = VersionedTransaction.from_bytes(tx_bytes)
        # Pass Keypair directly — solders signs the versioned message correctly
        signed   = VersionedTransaction(tx.message, [keypair])
        _log("DEBUG", "Transaction signed OK", {"tx_bytes": len(tx_bytes)})
        return bytes(signed)
    except Exception as exc:
        import traceback
        tb = traceback.format_exc()
        _log("ERROR", f"Transaction signing failed: {type(exc).__name__}: {exc}", {"traceback": tb})
        print(tb)
        return None


def _stop_internal(reason: str) -> None:
    _log("WARN", f"Bot auto-stopped: {reason}")
    _state.is_running     = False
    _state.phase          = "idle"
    _state.stopped_reason = reason


async def sweep_profit_to_cumulative() -> dict:
    """
    After the bot stops, transfer any profit (above starting balance) from the
    bot wallet to CUMULITIVE_WALLET.

    Only executes in live mode. In simulation it returns immediately with 0.

    A small fee reserve (0.001 SOL) is kept in the bot wallet so it can cover
    future transaction fees when restarted.

    Returns:
        {"swept_lamports": int, "sweep_tx_sig": str|None, "cumulative_wallet": str}
    """
    FEE_RESERVE_LAMPORTS = 1_000_000   # 0.001 SOL — keep in bot wallet for fees

    cumulative_wallet = os.environ.get("CUMULITIVE_WALLET", "").strip()
    _state.cumulative_wallet = cumulative_wallet

    if not _is_live() or not cumulative_wallet:
        return {"swept_lamports": 0, "sweep_tx_sig": None, "cumulative_wallet": cumulative_wallet}

    keypair    = get_keypair()
    pubkey_str = str(keypair.pubkey())

    current_balance = await get_balance(pubkey_str)
    if current_balance is None:
        print("[bot_service] sweep: could not read bot wallet balance")
        return {"swept_lamports": 0, "sweep_tx_sig": None, "cumulative_wallet": cumulative_wallet}

    starting = _state.starting_sol_balance_lamports or 0
    profit   = current_balance - starting

    if profit <= FEE_RESERVE_LAMPORTS:
        print(f"[bot_service] sweep: no profit to sweep "
              f"(current={current_balance}, starting={starting}, profit={profit})")
        return {"swept_lamports": 0, "sweep_tx_sig": None, "cumulative_wallet": cumulative_wallet}

    sweep_amount = profit - FEE_RESERVE_LAMPORTS

    # Build a legacy SOL transfer transaction
    blockhash_str = await get_latest_blockhash()
    if not blockhash_str:
        print("[bot_service] sweep: could not fetch recent blockhash")
        return {"swept_lamports": 0, "sweep_tx_sig": None, "cumulative_wallet": cumulative_wallet}

    try:
        from_pubkey = Pubkey.from_string(pubkey_str)
        to_pubkey   = Pubkey.from_string(cumulative_wallet)
        ix          = sys_transfer(TransferParams(
            from_pubkey = from_pubkey,
            to_pubkey   = to_pubkey,
            lamports    = sweep_amount,
        ))
        blockhash = Hash.from_string(blockhash_str)
        msg = Message([ix], from_pubkey)
        tx  = LegacyTransaction([keypair], msg, blockhash)
        signed_bytes = bytes(tx)
    except Exception as exc:
        print(f"[bot_service] sweep: failed to build transfer tx: {exc}")
        return {"swept_lamports": 0, "sweep_tx_sig": None, "cumulative_wallet": cumulative_wallet}

    sig, send_err = await send_transaction(signed_bytes)
    if sig:
        print(f"[bot_service] sweep: sent {sweep_amount / 1e9:.6f} SOL "
              f"-> {cumulative_wallet}  sig={sig}")
        _state.swept_lamports = sweep_amount
        _state.sweep_tx_sig   = sig
    else:
        print(f"[bot_service] sweep: transfer submission failed: {send_err}")

    return {"swept_lamports": sweep_amount if sig else 0, "sweep_tx_sig": sig,
            "cumulative_wallet": cumulative_wallet}


def _check_auto_stop(config: BotConfig) -> None:
    total = _state.total_profit_lamports
    if config.tp_lamports > 0 and total >= config.tp_lamports:
        _stop_internal(f"Take-profit reached: +{total / 1e9:.6f} SOL")
    elif config.sl_lamports < 0 and total <= config.sl_lamports:
        _stop_internal(f"Stop-loss triggered: {total / 1e9:.6f} SOL")


# ── Cross-DEX scan ─────────────────────────────────────────────────────────

def _compute_fee_drag_pct(priority_fee: int, amount_raw: int) -> float:
    """
    Compute actual fee drag as a percentage of the position size.

    Jupiter's `prioritizationFeeLamports` is a TOTAL lamports figure per
    transaction (not µlam/CU).  DEX trading fees are already embedded in
    the quote's outAmount so only the priority fee + base tx fee needs to
    be accounted for here.

    Formula:
      fee_lamports = priority_fee × 2 legs + 10k base (5k sig × 2 legs)

    At medium priority (50k lam/tx) on 0.01 SOL (10M lamports):
      = 50_000 × 2 + 10_000 = 110_000 lamports = 1.1%

    At high priority (200k lam/tx) on 0.01 SOL:
      = 200_000 × 2 + 10_000 = 410_000 lamports = 4.1%
      → Use medium priority for small positions; high makes 0.01 SOL trades
        unprofitable before the spread gate is even reached.
    """
    if amount_raw <= 0:
        return 2.0  # safe fallback — do not trade
    fee_lamports = priority_fee * 2 + 10_000
    return (fee_lamports / amount_raw) * 100


async def _crossdex_scan(config: BotConfig, live: bool, keypair: Any, pubkey_str: str) -> None:
    """
    Scan target_mints for Raydium↔Orca price spreads.

    All mints are quoted in parallel (one asyncio.gather call), collapsing
    scan time from N×200ms to a flat ~200ms regardless of target count.
    The highest net-profit spread is selected and executed (or simulated).

    Fee drag is computed dynamically from the actual priority fee level and
    position size — replacing the old hardcoded 0.6% which was too low for
    the high priority fee level.
    """
    global _rt_counter

    # Prefer live-updated target list (updated by PATCH /api/bot/targets)
    live_mints = (
        _state.config.get("target_mints", config.target_mints)
        if _state.config
        else config.target_mints
    )
    mints_to_scan = live_mints[:config.max_targets_per_cycle]
    if not mints_to_scan:
        _state.phase          = "idle"
        _state.skipped_count += 1
        return

    amount_raw   = _ui_to_raw(config.input_amount_sol, SOL_MINT)
    priority_fee = PRIORITY_FEE_LEVELS.get(config.priority_fee_level, 50_000)
    fee_drag_pct = _compute_fee_drag_pct(priority_fee, amount_raw)

    _state.phase           = "checking"
    _state.last_checked_at = int(time.time() * 1000)

    # ── Parallel quote fetch — all mints simultaneously ────────────────────
    async def _fetch_spread(token_mint: str) -> Optional[dict]:
        """
        Return spread dict for one mint, or None if no pool / zero output / error.

        Price impact filter: Jupiter quotes include priceImpactPct.  A large
        price impact means the pool is too shallow to absorb our position —
        the spread is an artifact of thin liquidity, not a real arb opportunity.
        We discard any quote where either leg exceeds max_price_impact_pct.
        """
        try:
            raydium_q, orca_q = await asyncio.gather(
                get_quote_for_dex(SOL_MINT, token_mint, amount_raw, config.slippage_bps, list(RAYDIUM_DEXES)),
                get_quote_for_dex(SOL_MINT, token_mint, amount_raw, config.slippage_bps, list(ORCA_DEXES)),
                return_exceptions=True,
            )
            if isinstance(raydium_q, BaseException) or isinstance(orca_q, BaseException):
                return None
            if not raydium_q or not orca_q:
                return None
            raydium_out = int(raydium_q["outAmount"])
            orca_out    = int(orca_q["outAmount"])
            if raydium_out == 0 or orca_out == 0:
                return None

            # Reject quotes with excessive price impact — thin pool, not a real spread
            r_impact = float(raydium_q.get("priceImpactPct") or 0)
            o_impact = float(orca_q.get("priceImpactPct") or 0)
            if r_impact > config.max_price_impact_pct or o_impact > config.max_price_impact_pct:
                return None

            # Liquidity depth pre-filter — estimate pool depth from price impact.
            # Formula: depth_sol ≈ input_sol / (impact_pct / 100).
            # A 1% price impact on a 0.05 SOL trade implies ~5 SOL of pool depth.
            # Pools below min_pool_depth_sol are too thin for reliable execution.
            if config.min_pool_depth_sol > 0:
                if r_impact > 0:
                    r_depth = config.input_amount_sol / (r_impact / 100.0)
                    if r_depth < config.min_pool_depth_sol:
                        return None
                if o_impact > 0:
                    o_depth = config.input_amount_sol / (o_impact / 100.0)
                    if o_depth < config.min_pool_depth_sol:
                        return None

            max_out    = max(raydium_out, orca_out)
            min_out    = min(raydium_out, orca_out)
            spread_pct = ((max_out - min_out) / min_out) * 100

            # Spreads above max_spread_pct are almost certainly fake —
            # newly-migrated or thin pools that quote extreme prices briefly.
            # Real cross-DEX arb on Solana is eaten by MEV bots within
            # milliseconds; anything above ~30% that persists is a misquote.
            if spread_pct > config.max_spread_pct:
                return None

            net_pct    = spread_pct - fee_drag_pct
            return {
                "mint":        token_mint,
                "raydium_q":   raydium_q,
                "orca_q":      orca_q,
                "raydium_out": raydium_out,
                "orca_out":    orca_out,
                "r_impact":    r_impact,
                "o_impact":    o_impact,
                "max_out":     max_out,
                "spread_pct":  spread_pct,
                "net_pct":     net_pct,
            }
        except Exception:
            return None

    if not _state.is_running:
        return

    _log("DEBUG", f"Scanning {len(mints_to_scan)} mints in parallel", {
        "fee_drag_pct": round(fee_drag_pct, 4),
        "min_spread_pct": config.min_spread_pct,
        "amount_sol": config.input_amount_sol,
    })

    raw_results = await asyncio.gather(*[_fetch_spread(m) for m in mints_to_scan], return_exceptions=True)
    raw_results = [r for r in raw_results if not isinstance(r, BaseException)]

    if not _state.is_running:
        return

    # Tally mints with no pool on either DEX
    candidates = [r for r in raw_results if r is not None]
    no_pool_count = len(mints_to_scan) - len(candidates)
    _state.skipped_count += no_pool_count
    _state.cycle_count   += len(candidates)

    _log("DEBUG", f"Scan complete: {len(candidates)}/{len(mints_to_scan)} mints have pools", {
        "no_pool": no_pool_count,
        "with_pool": len(candidates),
        "spreads": [
            {"mint": r["mint"][:8] + "…", "spread_pct": round(r["spread_pct"], 4), "net_pct": round(r["net_pct"], 4)}
            for r in sorted(candidates, key=lambda x: x["net_pct"], reverse=True)[:5]
        ],
    })

    if not candidates:
        _state.phase = "idle"
        return

    # Surface the best spread seen this cycle in the status panel
    best_seen = max(candidates, key=lambda r: r["spread_pct"])
    _state.last_round_trip_check = {
        "token_mint":     best_seen["mint"],
        "raydium_out":    best_seen["raydium_out"],
        "orca_out":       best_seen["orca_out"],
        "spread_pct":     round(best_seen["spread_pct"], 4),
        "net_profit_pct": round(best_seen["net_pct"], 4),
        "is_profitable":  best_seen["net_pct"] > config.min_spread_pct,
        "fee_drag_pct":   round(fee_drag_pct, 4),
        "scanned":        len(candidates),
    }

    # Sort profitable candidates best-first — execute the highest net spread
    profitable = sorted(
        [r for r in candidates if r["net_pct"] > config.min_spread_pct],
        key=lambda r: r["net_pct"],
        reverse=True,
    )

    if not profitable:
        _log("DEBUG", f"No profitable spreads this cycle (threshold {config.min_spread_pct}% + fee {fee_drag_pct:.3f}%)", {
            "best_net_pct": round(max(r["net_pct"] for r in candidates), 4) if candidates else None,
        })
        # Reset streaks for mints that no longer look profitable
        for r in candidates:
            _spread_streak.pop(r["mint"], None)
        _state.skipped_count     += len(candidates)
        _state.consecutive_errors = 0
        _state.phase              = "idle"
        return

    # ── Spread persistence: increment streaks, reset mints that dropped out ──
    profitable_mints = {r["mint"] for r in profitable}
    for mint in list(_spread_streak.keys()):
        if mint not in profitable_mints:
            del _spread_streak[mint]
    for r in profitable:
        _spread_streak[r["mint"]] = _spread_streak.get(r["mint"], 0) + 1
        # Log every profitable observation for trend analysis (fire-and-forget)
        asyncio.create_task(_persist_spread_obs(r["mint"], r["spread_pct"], r["net_pct"], was_executed=False))

    # Only execute when a spread has been confirmed for _SPREAD_MIN_CYCLES in a row
    ready = [r for r in profitable if _spread_streak.get(r["mint"], 0) >= _SPREAD_MIN_CYCLES]
    if not ready:
        best_streaks = {r["mint"][:8]: _spread_streak.get(r["mint"], 0) for r in profitable[:3]}
        _log("INFO", f"Spreads seen but not yet persistent ({_SPREAD_MIN_CYCLES} cycles required) — waiting", {
            "spreads":     len(profitable),
            "streaks":     best_streaks,
            "best_spread": round(profitable[0]["spread_pct"], 4),
        })
        _state.phase = "idle"
        return

    _log("INFO", f"OPPORTUNITY: {len(ready)} persistent spread(s) ready — executing best", {
        "best_mint":      ready[0]["mint"],
        "spread_pct":     round(ready[0]["spread_pct"], 4),
        "net_pct":        round(ready[0]["net_pct"], 4),
        "raydium_out":    ready[0]["raydium_out"],
        "orca_out":       ready[0]["orca_out"],
        "streak":         _spread_streak.get(ready[0]["mint"], 0),
        "fee_drag_pct":   round(fee_drag_pct, 4),
    })
    # Mark the best spread as executed in the observation log
    asyncio.create_task(_persist_spread_obs(
        ready[0]["mint"], ready[0]["spread_pct"], ready[0]["net_pct"], was_executed=True,
    ))
    profitable = ready   # only attempt execution on confirmed-persistent spreads

    # ── Best spread — confirm sell route + exact lamport profit ───────────
    best        = profitable[0]
    token_mint  = best["mint"]
    raydium_out = best["raydium_out"]
    orca_out    = best["orca_out"]
    max_out     = best["max_out"]
    spread_pct  = best["spread_pct"]
    cheaper_dex = "raydium" if raydium_out >= orca_out else "orca"
    buy_quote   = best["raydium_q"] if cheaper_dex == "raydium" else best["orca_q"]
    sell_dexes  = ORCA_DEXES if cheaper_dex == "raydium" else RAYDIUM_DEXES

    _log("DEBUG", f"Fetching confirmed sell quote on {cheaper_dex.upper()}→{'ORCA' if cheaper_dex=='raydium' else 'RAYDIUM'}", {
        "token_mint": token_mint,
        "sell_dexes": list(sell_dexes),
        "tokens_to_sell": max_out,
    })
    sell_q = await get_quote_for_dex(
        token_mint, SOL_MINT, max_out, config.slippage_bps, list(sell_dexes),
    )
    if not sell_q:
        _log("WARN", "Sell quote unavailable — skipping opportunity", {"token_mint": token_mint})
        _state.skipped_count += 1
        _state.phase          = "idle"
        return

    # Check sell-side price impact — thin sell pools crush the return to negative
    # even when the buy-side spread looked profitable. This is the main cause of
    # "confirmed but negative net" false positives (e.g. tokens with 38T units).
    sell_impact = float(sell_q.get("priceImpactPct") or 0)
    if sell_impact > config.max_price_impact_pct:
        _log("INFO", f"Sell-side price impact {sell_impact:.2f}% too high — thin sell pool, skipping", {
            "token_mint":   token_mint,
            "sell_impact":  sell_impact,
            "threshold":    config.max_price_impact_pct,
            "tokens_to_sell": max_out,
        })
        _state.skipped_count += 1
        _state.phase          = "idle"
        return

    fwd_in  = amount_raw
    rev_out = int(sell_q["outAmount"])
    fee_est = priority_fee * 2 + 10_000
    net_lam = rev_out - fwd_in - fee_est

    _log("DEBUG", "Lamport profit check", {
        "fwd_in_lamports":  fwd_in,
        "rev_out_lamports": rev_out,
        "fee_est_lamports": fee_est,
        "net_lamports":     net_lam,
        "net_sol":          round(net_lam / 1e9, 9),
        "min_profit_lamports": config.min_profit_lamports,
        "passes": net_lam >= config.min_profit_lamports,
    })

    if net_lam <= 0 or net_lam < config.min_profit_lamports:
        _log("INFO", f"Spread confirmed but net profit {net_lam} lamports below threshold {config.min_profit_lamports} — skip")
        _state.skipped_count += 1
        _state.phase          = "idle"
        return

    # ── Dynamic slippage: scale to spread so buy leg can actually land ────────
    # With rate-limiting + RPC latency, ~5-8s elapse from scan to tx confirmation.
    # On volatile pump.fun tokens the price can move by the full spread amount in
    # that window. Setting slippage ≈ spread_pct ensures the tx lands even if the
    # pool moves, while still requiring actual profitability (spread must cover fee).
    # Floor: configured dynamic_slippage_max_bps. Ceiling: 2500 bps (25%).
    exec_slippage_bps = max(
        config.dynamic_slippage_max_bps,
        min(2500, int(spread_pct * 100)),   # 10% spread → 1000 bps, 25% → 2500 bps
    )
    _log("DEBUG", f"Execution slippage: {exec_slippage_bps} bps ({exec_slippage_bps/100:.1f}%)", {
        "spread_pct":    round(spread_pct, 4),
        "exec_slippage": exec_slippage_bps,
    })

    _rt_counter += 1
    rt: dict[str, Any] = {
        "id":                 _rt_counter,
        "start_ms":           int(time.time() * 1000),
        "input_sol_lamports": fwd_in,
        "token_mint":         token_mint,
        "cheaper_dex":        cheaper_dex,
        "spread_pct":         round(spread_pct, 4),
        "simulated":          not live,
        "status":             "executing",
    }
    _state.current_round_trip_id = _rt_counter
    _state.consecutive_errors    = 0
    _state.error                 = None

    if not live:
        _log("INFO", f"[SIM] Profitable spread accepted: +{net_lam} lamports (+{round(net_lam/1e9,9)} SOL)", {
            "token_mint":  token_mint,
            "cheaper_dex": cheaper_dex,
            "spread_pct":  round(spread_pct, 4),
            "net_lam":     net_lam,
        })
        rt.update({
            "end_ms":              int(time.time() * 1000),
            "output_sol_lamports": rev_out,
            "profit_lamports":     net_lam,
            "status":              "complete",
        })
        _state.round_trips           = ([rt] + _state.round_trips)[:100]
        _state.current_round_trip_id = None
        _state.phase                 = "idle"
        _state.total_profit_lamports += net_lam
        _check_auto_stop(config)
        return

    # ── Pre-execution: fresh buy requote (stale-quote guard) ──────────────
    # 2-3 seconds elapse between scan quote and tx landing. On pump.fun tokens
    # this is enough for price to move past slippage tolerance. Requote now
    # and abort if the pool moved adversely since the scan.
    _log("DEBUG", "Pre-execution: requoting buy leg to detect stale price…", {
        "token_mint": token_mint,
        "buy_dex":    cheaper_dex,
    })
    fresh_buy_q = await get_quote_for_dex(
        SOL_MINT, token_mint, amount_raw, config.slippage_bps,
        list(RAYDIUM_DEXES if cheaper_dex == "raydium" else ORCA_DEXES),
    )
    if not fresh_buy_q:
        _log("WARN", "Pre-execution requote failed — skipping opportunity", {"token_mint": token_mint})
        _state.skipped_count += 1
        _state.phase          = "idle"
        return

    original_buy_out = int(buy_quote["outAmount"])
    fresh_buy_out    = int(fresh_buy_q["outAmount"])
    if original_buy_out > 0:
        degradation_pct = ((original_buy_out - fresh_buy_out) / original_buy_out) * 100
        if degradation_pct > config.min_spread_pct:
            _log("INFO", f"Pre-execution: price moved {degradation_pct:.2f}% — aborting stale opportunity", {
                "original_out":    original_buy_out,
                "fresh_out":       fresh_buy_out,
                "degradation_pct": round(degradation_pct, 4),
                "threshold_pct":   config.min_spread_pct,
            })
            _state.skipped_count += 1
            _state.phase          = "idle"
            return
    buy_quote = fresh_buy_q   # use fresh price for the actual swap
    _log("DEBUG", "Pre-execution requote OK — price still valid", {
        "original_out": original_buy_out,
        "fresh_out":    fresh_buy_out,
    })

    # ── Live execution — buy leg ───────────────────────────────────────────
    _log("INFO", f"[LIVE] Requesting buy swap transaction", {
        "buy_dex":       cheaper_dex,
        "token_mint":    token_mint,
        "amount_sol":    config.input_amount_sol,
        "priority_fee":  priority_fee,
        "slippage_max":  exec_slippage_bps,
    })
    _state.phase = "fwd_executing"
    buy_swap = await get_swap_transaction(
        buy_quote, pubkey_str,
        exec_slippage_bps, priority_fee,
    )
    if not buy_swap:
        _log("ERROR", "Buy leg: swap transaction fetch failed (Jupiter /swap returned null)", {
            "token_mint": token_mint,
            "dex":        cheaper_dex,
        })
        rt.update({"status": "failed", "end_ms": int(time.time() * 1000)})
        _state.round_trips = ([rt] + _state.round_trips)[:100]
        _state.current_round_trip_id = None
        _state.consecutive_errors   += 1
        _state.error                 = "Buy leg swap fetch failed"
        return

    _log("DEBUG", "Buy leg: swap transaction received, signing…")
    buy_signed = _sign_versioned_tx(buy_swap["swapTransaction"], keypair)
    if not buy_signed:
        _log("ERROR", "Buy leg: signing failed — see traceback above")
        rt.update({"status": "failed", "end_ms": int(time.time() * 1000)})
        _state.round_trips = ([rt] + _state.round_trips)[:100]
        _state.current_round_trip_id = None
        _state.consecutive_errors   += 1
        _state.error                 = "Buy leg signing failed"
        return

    _log("DEBUG", "Buy leg: submitting to RPC…", {"tx_size_bytes": len(buy_signed)})
    buy_sig, buy_send_err = await send_transaction(buy_signed)
    if not buy_sig:
        _log("ERROR", f"Buy leg: RPC submission failed", {"reason": buy_send_err})
        rt.update({"status": "failed", "end_ms": int(time.time() * 1000)})
        _state.round_trips = ([rt] + _state.round_trips)[:100]
        _state.current_round_trip_id = None
        _state.consecutive_errors   += 1
        _state.error                 = f"Buy leg submission failed: {buy_send_err}"
        return

    _log("INFO", f"Buy leg submitted — waiting for confirmation", {"signature": buy_sig})
    _state.phase = "fwd_confirming"
    buy_confirmed, buy_timed_out = await confirm_signature(buy_sig)
    if not buy_confirmed:
        if buy_timed_out:
            # Unknown state — tokens MAY be held; stop for manual inspection
            _log("ERROR", f"Buy leg TIMED OUT — transaction state unknown, tokens may be held!", {
                "signature": buy_sig,
                "solscan":   f"https://solscan.io/tx/{buy_sig}",
            })
            rt.update({"status": "failed", "end_ms": int(time.time() * 1000),
                       "forward_tx_sig": buy_sig})
            _state.round_trips = ([rt] + _state.round_trips)[:100]
            _state.current_round_trip_id = None
            _state.error = "Buy leg timed out — check wallet manually"
            _stop_internal("Buy leg timeout — manual inspection required")
        else:
            # On-chain failure (slippage, price moved, etc.) — no tokens held, safe to retry once.
            _log("WARN", "Buy leg failed on-chain (slippage) — attempting immediate requote", {
                "signature": buy_sig,
                "solscan":   f"https://solscan.io/tx/{buy_sig}",
            })

            retry_succeeded = False
            try:
                buy_dexes = RAYDIUM_DEXES if cheaper_dex == "raydium" else ORCA_DEXES
                retry_buy_q, retry_sell_q = await asyncio.gather(
                    get_quote_for_dex(SOL_MINT, token_mint, amount_raw, config.slippage_bps, list(buy_dexes)),
                    get_quote_for_dex(token_mint, SOL_MINT, max_out, config.slippage_bps, list(sell_dexes)),
                )
                if retry_buy_q and retry_sell_q:
                    retry_rev_out = int(retry_sell_q["outAmount"])
                    retry_net_lam = retry_rev_out - amount_raw - (priority_fee * 2 + 10_000)
                    _log("DEBUG", "Retry requote result", {
                        "retry_net_lam": retry_net_lam,
                        "threshold":     config.min_profit_lamports,
                    })
                    if retry_net_lam > 0 and retry_net_lam >= config.min_profit_lamports:
                        # Gate passed — attempt one more execution
                        retry_swap = await get_swap_transaction(
                            retry_buy_q, pubkey_str, exec_slippage_bps, priority_fee,
                        )
                        if retry_swap:
                            retry_signed = _sign_versioned_tx(retry_swap["swapTransaction"], keypair)
                            if retry_signed:
                                retry_sig, _ = await send_transaction(retry_signed)
                                if retry_sig:
                                    _log("INFO", "Retry buy submitted — confirming", {"sig": retry_sig})
                                    retry_ok, retry_timed_out = await confirm_signature(retry_sig)
                                    if retry_timed_out:
                                        _log("ERROR", "Retry buy TIMED OUT — stopping bot", {"sig": retry_sig})
                                        _state.error = "Retry buy timed out — manual inspection required"
                                        _stop_internal("Retry timeout — manual inspection required")
                                        return
                                    if retry_ok:
                                        _log("INFO", "Retry buy CONFIRMED ✓ — proceeding to sell leg", {"sig": retry_sig})
                                        # Hand off to sell leg by rewriting the variables in scope
                                        buy_sig     = retry_sig
                                        max_out     = int(retry_buy_q["outAmount"])
                                        buy_confirmed = True   # type: ignore[assignment]
                                        retry_succeeded = True
                                    else:
                                        _log("WARN", "Retry buy also failed on-chain — giving up")
            except Exception as retry_exc:
                _log("WARN", f"Retry attempt raised exception: {retry_exc}")

            if not retry_succeeded:
                _spread_streak.pop(token_mint, None)
                rt.update({"status": "failed", "end_ms": int(time.time() * 1000),
                           "forward_tx_sig": buy_sig})
                _state.round_trips           = ([rt] + _state.round_trips)[:100]
                _state.current_round_trip_id = None
                _state.consecutive_errors   += 1
                _state.error                 = "Buy leg failed on-chain — slippage exceeded"
                _state.phase                 = "idle"
                return

            # retry_succeeded=True — fall through to sell leg (buy_sig and max_out updated above)

    _log("INFO", f"Buy leg CONFIRMED ✓", {
        "signature": buy_sig,
        "solscan":   f"https://solscan.io/tx/{buy_sig}",
    })

    # Fresh sell quote now that buy is settled on-chain
    _log("DEBUG", "Fetching fresh sell quote post-buy…")
    fresh_sell = await get_quote_for_dex(
        token_mint, SOL_MINT, max_out, config.slippage_bps, list(sell_dexes),
    )
    if not fresh_sell:
        _log("ERROR", "Sell quote unavailable after buy — TOKEN IS HELD, manual action required!", {
            "token_mint": token_mint,
            "buy_sig":    buy_sig,
        })
        rt.update({"status": "failed", "end_ms": int(time.time() * 1000),
                   "forward_tx_sig": buy_sig})
        _state.round_trips = ([rt] + _state.round_trips)[:100]
        _state.current_round_trip_id = None
        _state.error = "Sell quote unavailable after buy — token held"
        _stop_internal("Sell quote unavailable — manual action required")
        return

    # ── Live execution — sell leg ──────────────────────────────────────────
    _log("INFO", "Requesting sell swap transaction", {
        "sell_dex":    "orca" if cheaper_dex == "raydium" else "raydium",
        "tokens_out":  max_out,
        "slippage_max": exec_slippage_bps,
    })
    _state.phase = "rev_executing"
    sell_swap = await get_swap_transaction(
        fresh_sell, pubkey_str,
        exec_slippage_bps, priority_fee,
    )
    if not sell_swap:
        _log("ERROR", "Sell leg: swap transaction fetch failed — TOKEN IS HELD!", {
            "token_mint": token_mint,
            "buy_sig":    buy_sig,
        })
        rt.update({"status": "failed", "end_ms": int(time.time() * 1000),
                   "forward_tx_sig": buy_sig})
        _state.round_trips = ([rt] + _state.round_trips)[:100]
        _state.current_round_trip_id = None
        _state.error = "Sell swap fetch failed — token held"
        _stop_internal("Sell swap failed — manual action required")
        return

    _log("DEBUG", "Sell leg: signing…")
    sell_signed = _sign_versioned_tx(sell_swap["swapTransaction"], keypair)
    if not sell_signed:
        _log("ERROR", "Sell leg: signing failed — TOKEN IS HELD!", {"buy_sig": buy_sig})
        _stop_internal("Sell signing failed — manual action required")
        return

    _log("DEBUG", "Sell leg: submitting to RPC…")
    sell_sig, sell_send_err = await send_transaction(sell_signed)
    if not sell_sig:
        _log("ERROR", "Sell leg: RPC submission failed — TOKEN IS HELD!", {
            "reason":   sell_send_err,
            "buy_sig":  buy_sig,
            "solscan":  f"https://solscan.io/account/{pubkey_str}",
        })
        _stop_internal("Sell submission failed — manual action required")
        return

    _log("INFO", "Sell leg submitted — waiting for confirmation", {"signature": sell_sig})
    _state.phase = "rev_confirming"
    sell_confirmed, sell_timed_out = await confirm_signature(sell_sig)

    bal_after     = await get_balance(pubkey_str)
    actual_profit = (
        (bal_after - (_state.sol_balance_lamports or 0))
        if bal_after is not None else net_lam
    )
    if bal_after is not None:
        _state.sol_balance_lamports = bal_after

    if sell_confirmed:
        _log("INFO", f"COMPLETE: actual profit {round(actual_profit/1e9, 9)} SOL", {
            "buy_sig":        buy_sig,
            "sell_sig":       sell_sig,
            "actual_profit":  actual_profit,
            "bal_after_sol":  round((bal_after or 0) / 1e9, 6),
            "buy_solscan":    f"https://solscan.io/tx/{buy_sig}",
            "sell_solscan":   f"https://solscan.io/tx/{sell_sig}",
        })
    elif sell_timed_out:
        _log("WARN", "Sell leg TIMED OUT — check wallet manually", {
            "sell_sig": sell_sig,
        })

    rt.update({
        "end_ms":              int(time.time() * 1000),
        "output_sol_lamports": bal_after,
        "profit_lamports":     actual_profit,
        "forward_tx_sig":      buy_sig,
        "reverse_tx_sig":      sell_sig,
        "status":              "complete",
    })
    _state.round_trips           = ([rt] + _state.round_trips)[:100]
    _state.current_round_trip_id = None
    _state.phase                 = "idle"
    _state.consecutive_errors    = 0
    _state.error                 = None
    _state.total_profit_lamports += actual_profit
    _check_auto_stop(config)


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

        # ── Strategy branch ────────────────────────────────────────────────
        if config.strategy in ("crossdex", "lst"):
            try:
                await _crossdex_scan(config, live, keypair, pubkey_str)
            except Exception as exc:
                import traceback
                print(f"[bot] _crossdex_scan unhandled error: {exc}")
                traceback.print_exc()
                _state.consecutive_errors += 1
                _state.phase = "idle"
            if not _state.is_running:
                return
            _check_auto_stop(config)
            if not _state.is_running:
                return
            await asyncio.sleep(config.interval_ms / 1000)
            cycle_idx += 1
            _state.cycle_count = cycle_idx
            continue

        # ── Fetch forward quote (roundtrip) ────────────────────────────────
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

        fwd_sig, fwd_send_err = await send_transaction(fwd_signed)
        if not _state.is_running:
            return

        if not fwd_sig:
            _log("ERROR", "Forward swap submission failed", {"reason": fwd_send_err})
            rt.update({"status": "failed", "end_ms": int(time.time() * 1000)})
            _state.round_trips           = ([rt] + _state.round_trips)[:100]
            _state.current_round_trip_id = None
            _state.phase                 = "idle"
            _state.consecutive_errors   += 1
            _state.error                 = f"Forward swap submission failed: {fwd_send_err}"
            await asyncio.sleep(config.interval_ms / 1000)
            cycle_idx += 1
            continue

        # Confirm forward
        _state.phase   = "fwd_confirming"
        fwd_confirmed, fwd_timed_out = await confirm_signature(fwd_sig)
        if not _state.is_running:
            return

        if not fwd_confirmed:
            rt.update({"status": "failed", "end_ms": int(time.time() * 1000),
                       "forward_tx_sig": fwd_sig})
            _state.round_trips           = ([rt] + _state.round_trips)[:100]
            _state.current_round_trip_id = None
            _state.phase                 = "idle"
            if fwd_timed_out:
                _state.error = "Forward swap timed out — USDC state unknown"
                _stop_internal("Forward swap timeout — manual inspection required")
                return
            else:
                _state.error             = "Forward swap failed on-chain — slippage exceeded"
                _state.consecutive_errors += 1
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

        rev_sig, rev_send_err = await send_transaction(rev_signed)
        if not _state.is_running:
            return

        if not rev_sig:
            _log("ERROR", "Reverse swap submission failed — USDC held", {"reason": rev_send_err})
            rt.update({"status": "failed", "end_ms": int(time.time() * 1000),
                       "forward_tx_sig": fwd_sig})
            _state.round_trips           = ([rt] + _state.round_trips)[:100]
            _state.current_round_trip_id = None
            _state.error                 = f"Reverse swap submission failed — USDC held: {rev_send_err}"
            _stop_internal("Reverse swap failed — manual action required")
            return

        # Confirm reverse
        _state.phase = "rev_confirming"
        await confirm_signature(rev_sig)  # result ignored — forward already settled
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
        _state.cycle_count = cycle_idx


# ── Public API (called by the router) ─────────────────────────────────────

async def start_bot(config_dict: dict) -> dict:
    global _state, _task, _rt_counter

    if _state.is_running:
        return {"ok": False, "error": "Bot is already running"}

    # Build config — ignore unknown keys gracefully
    known = {f for f in BotConfig.__dataclass_fields__}
    config = BotConfig(**{k: v for k, v in config_dict.items() if k in known})

    # Fetch starting balance so sweep_profit_to_cumulative can compute profit later
    pubkey_str      = get_public_key_str()
    starting_balance = await get_balance(pubkey_str)

    # Reset state for fresh run
    _state       = _BotState(
        is_simulation                 = not _is_live(),
        public_key                    = pubkey_str,
        config                        = config_dict,
        is_running                    = True,
        sol_balance_lamports          = starting_balance,
        starting_sol_balance_lamports = starting_balance,
        cumulative_wallet             = os.environ.get("CUMULITIVE_WALLET", "").strip(),
    )
    _rt_counter  = 0

    mode = "LIVE" if _is_live() else "SIMULATION"
    _log("INFO", f"Bot started ({mode})", {
        "strategy":        config.strategy,
        "input_sol":       config.input_amount_sol,
        "min_spread_pct":  config.min_spread_pct,
        "priority_fee":    config.priority_fee_level,
        "interval_ms":     config.interval_ms,
        "max_targets":     config.max_targets_per_cycle,
        "starting_balance_sol": round((starting_balance or 0) / 1e9, 6),
        "pubkey":          pubkey_str,
    })

    # Restore spread streaks if the cache file is recent enough
    try:
        _load_streak_cache()
    except Exception as exc:
        _log("WARN", f"Failed to restore spread streaks: {exc}")

    _task = asyncio.create_task(_run_bot(config))
    return {"ok": True}


async def stop_bot() -> dict:
    global _task
    _log("INFO", "Bot stop requested")
    _state.is_running = False
    _state.phase      = "idle"
    if _task and not _task.done():
        _task.cancel()
        try:
            await _task
        except (asyncio.CancelledError, Exception):
            pass

    # Persist spread streaks so they survive a restart (valid for 10 min)
    _save_streak_cache()

    # Sweep any profit to the cumulative wallet (no-op in simulation mode)
    sweep = await sweep_profit_to_cumulative()
    _log("INFO", "Bot stopped", {"swept_sol": round(sweep.get("swept_lamports", 0) / 1e9, 6)})
    return {"ok": True, **sweep}


async def reset_bot() -> dict:
    global _state, _task, _rt_counter
    _log("INFO", "Bot reset")
    await stop_bot()
    _state      = _BotState(public_key=get_public_key_str())
    _rt_counter = 0
    return {"ok": True}


def update_targets(mints: list[str]) -> dict:
    """
    Live-update the target mints while the bot is running.
    Called by PATCH /api/bot/targets so the pump.fun feed can push fresh tokens.
    """
    if _state.config is not None:
        _state.config["target_mints"] = mints
    return {"ok": True, "count": len(mints)}
