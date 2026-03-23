"""
sniper_service.py
-----------------
Survivor-momentum + pre-graduation memecoin sniper.

Strategy:
  SURVIVOR  — Buy coins 90s-8min old, $15k-$60k MC, AI risk score < 50,
               volume accelerating, low bot ratio, mint revoked.
               The first-block bots have already dumped; we're buying the organic breakout.

  PREGRAD   — Buy coins at 75-95% bonding curve fill ($52k-$65k MC).
               Curve math guarantees asymmetric upside: steeper price appreciation per SOL.
               Exit at Raydium listing or +30% gain.

Position management:
  - Hard stop-loss: -15% from entry
  - Take-profit: +35% (sell 75%), trailing stop on 25% moonbag (close if -10% from peak)
  - Max open positions: 5 (configurable)
  - Position size: 0.1 SOL default (keeps fee drag to ~3%)

Paper trading by default (simulation=True).
Live trading requires VITE_TRADING_MODE=LIVE + mainnet config.

Price feeds: DexScreener (free, CORS-open).
Execution: Jupiter v6 API (same client as bot_service.py).
"""

from __future__ import annotations

import asyncio
import os
import time
from dataclasses import dataclass, field, replace as _dc_replace
from typing import Any, Optional
import httpx

import base64

from solders.transaction import VersionedTransaction

from ..db.database import SessionLocal
from ..db.models import SniperPosition as _SPModel, SniperTrade as _STModel
from .pump_feed import subscribe as _pump_subscribe, TokenEvent as _TokenEvent
from .bot_jupiter import get_jupiter_quote, get_swap_transaction
from .bot_keypair import get_keypair, get_public_key_str
from .bot_rpc import (
    get_balance as _rpc_get_balance,
    send_transaction as _rpc_send_transaction,
    confirm_signature as _rpc_confirm_signature,
    get_token_balance as _rpc_get_token_balance,
)

# ── Constants ────────────────────────────────────────────────────────────────

LAMPORTS_PER_SOL      = 1_000_000_000
SOL_MINT              = "So11111111111111111111111111111111111111112"
PUMPFUN_PROGRAM       = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
DEXSCREENER_URL       = "https://api.dexscreener.com/latest/dex/tokens/"

# ── Bonding curve graduation thresholds ──────────────────────────────────────
# pump.fun tokens graduate at ~$69k MC. These are the MC windows for pre-grad play.
PREGRAD_MC_LOW_USD    = 52_000   # 75% of bonding curve filled (~$52k MC)
PREGRAD_MC_HIGH_USD   = 65_000   # 95% of bonding curve filled (~$65k MC)

# Survivor momentum windows
SURVIVOR_MC_LOW_USD   = 15_000
SURVIVOR_MC_HIGH_USD  = 60_000
SURVIVOR_MIN_AGE_SEC  = 90       # survived the initial sniper dump
SURVIVOR_MAX_AGE_SEC  = 480      # 8 minutes — after this it's either dead or a known runner

# Mature momentum windows
MATURE_MIN_AGE_SEC    = 1_200    # 20 minutes — proven survival
MATURE_MC_MIN_USD     = 20_000
MATURE_MC_MAX_USD     = 500_000  # generous upper cap; configurable
MATURE_MIN_VOL_H1     = 10_000   # $10k h1 volume — sustained active trading
MATURE_TIMEOUT_MS     = 7_200_000  # 2-hour max hold

# Risk / volume filters
MAX_BOT_VOLUME_RATIO  = 0.70     # reject tokens where >70% volume is bots
MIN_HOLDER_COUNT      = 30       # must have real buyers
MIN_LIQUIDITY_USD     = 5_000    # must have real liquidity to exit
MAX_RISK_SCORE        = 55       # AI risk score ceiling (from frontend scan; 0-100)

# Position management
DEFAULT_STOP_LOSS_PCT   = 0.15   # -15% hard stop
DEFAULT_TAKE_PROFIT_PCT = 0.35   # +35% take-profit (sell 75%); lower threshold captures more winners
MOONBAG_PCT             = 0.25   # keep 25% after TP hit
MOONBAG_TRAIL_PCT       = 0.10   # trail: close moonbag if price drops 10% from its peak
MAX_OPEN_POSITIONS      = 5
DEFAULT_POSITION_SOL    = 0.10   # 0.1 SOL per trade → ~3% fee drag round-trip

# Fee model — realistic round-trip cost per leg
PUMP_FEE_PCT            = 0.01    # 1% pump.fun per leg (bonding curve or pump.fun AMM)
JUPITER_DEX_FEE_PCT     = 0.0025  # 0.25% Raydium/Orca LP fee per leg (post-grad survivor only)
PRIORITY_FEE_PCT        = 0.001   # ~0.1% at 0.1 SOL medium priority (50k lam × 2 / 1e8)


# ── Config ───────────────────────────────────────────────────────────────────

@dataclass
class SniperConfig:
    strategy:           str   = "survivor"   # 'survivor' | 'pregrad' | 'both'
    position_sol:       float = DEFAULT_POSITION_SOL
    stop_loss_pct:      float = DEFAULT_STOP_LOSS_PCT
    take_profit_pct:    float = DEFAULT_TAKE_PROFIT_PCT
    max_positions:      int   = MAX_OPEN_POSITIONS
    max_bot_ratio:      float = MAX_BOT_VOLUME_RATIO
    min_holder_count:   int   = MIN_HOLDER_COUNT
    max_risk_score:     float = MAX_RISK_SCORE
    min_liquidity_usd:  float = MIN_LIQUIDITY_USD
    interval_ms:        int   = 5_000        # evaluation cycle interval
    require_revoked_mint: bool = True        # reject tokens with active mint authority
    # Configurable windows — override the hardcoded constants for testing
    mc_min_usd:         float = SURVIVOR_MC_LOW_USD    # default 15 000
    mc_max_usd:         float = SURVIVOR_MC_HIGH_USD   # default 60 000
    min_age_seconds:    int   = SURVIVOR_MIN_AGE_SEC   # default 90s
    max_age_seconds:    int   = SURVIVOR_MAX_AGE_SEC   # default 480s
    min_buy_pressure:     float = 0.45                   # h1 buys / total txns
    slippage_pct:         float = 0.04                   # simulated fill slippage (4% default — calibrated to real Jupiter fills)
    min_volume_h1_usd:    float = 10_000                 # minimum h1 volume in USD (mature strategy)
    # Entry signal thresholds (Phase 3)
    min_h1_volume_survivor: float = 2_000               # survivor absolute h1 volume floor (USD)
    max_h1_dump_pct:        float = -25.0               # reject if h1 AND 5m both crashing
    # Risk controls
    daily_loss_limit_sol:   float = -0.5                # stop bot if session loses this much SOL (negative)
    # Position monitoring (set both to 0 to disable TP/SL price checks)
    price_check_interval_ms: int   = 5_000              # how often to check TP/SL (ms). 0 = disable TP/SL.
    price_check_duration_ms: int   = 0                  # auto-sell after this many ms regardless of P&L. 0 = disabled (use timeout_ms per strategy instead).
    sell_slippage_pct:       float = 0.25               # sell slippage % (0.25 = 25%). Overrides LIVE_SELL_SLIPPAGE_BPS when set.
    # Debug / testing
    bypass_filters:         bool  = False               # skip all entry filters — buys everything (debug only)
    enable_moonbag:         bool  = True                # False = TP sells 100% (no 25% moonbag left behind)


# ── Position / Trade models ───────────────────────────────────────────────────

@dataclass
class OpenPosition:
    id:               str
    mint:             str
    symbol:           str
    strategy:         str          # 'survivor' | 'pregrad'
    entry_price_usd:  float        # token price at entry in USD
    entry_mc_usd:     float        # market cap at entry
    entry_sol:        float        # SOL amount spent (excluding fees)
    entry_ts:         int          # unix ms
    tokens_held:      float        # token quantity held
    peak_price_usd:   float        # highest price seen since entry (for moonbag trail)
    tp_hit:           bool  = False # True after first TP triggered (moonbag stage)
    moonbag_tokens:   float = 0.0  # tokens remaining as moonbag
    risk_score:       float = 0.0  # AI risk score at entry time (stored for feedback sync)
    # In-memory only (not persisted) — for position management timing
    last_price_ts:    int   = 0    # unix ms of last successful DexScreener price fetch
    tp_hit_ts:        int   = 0    # unix ms when TP first fired (grace period for moonbag trail)
    current_price_usd: float = 0.0  # latest DexScreener price (updated every cycle)


@dataclass
class ClosedTrade:
    id:               str
    mint:             str
    symbol:           str
    strategy:         str
    entry_price_usd:  float
    exit_price_usd:   float
    entry_mc_usd:     float
    exit_mc_usd:      float
    entry_sol:        float
    exit_sol:         float        # SOL received (after fees)
    pnl_sol:          float        # net P&L in SOL
    pnl_pct:          float        # net P&L as percentage
    exit_reason:      str          # 'stop_loss' | 'take_profit' | 'moonbag_trail' | 'manual' | 'timeout'
    entry_ts:         int
    exit_ts:          int
    simulated:        bool = True
    risk_score:       float = 0.0  # AI risk score at entry (for feedback sync)


@dataclass
class SniperCandidate:
    """Token candidate pushed from the frontend scanner."""
    mint:             str
    symbol:           str
    name:             str
    mc_usd:           float
    price_usd:        float
    volume_5m_usd:    float
    volume_h1_usd:    float
    volume_h6_usd:    float
    bot_volume_ratio: float        # 0-1
    holder_count:     int
    liquidity_usd:    float
    age_seconds:      int          # age since creation
    risk_score:       float        # AI risk score 0-100
    mint_revoked:       bool
    mint_revoked_known: bool          # False = unknown (frontend never checked Helius)
    has_socials:        bool
    lp_locked:          bool
    dev_hold_pct:     float        # 0-100
    price_change_5m:  float        # pct
    price_change_h1:  float        # pct
    buy_pressure_h1:  float        # 0-1 (buys / total txns)
    # Set by sniper service after DexScreener enrichment
    latest_price_usd: float = 0.0
    latest_mc_usd:    float = 0.0
    enriched_at:      int   = 0
    # For autonomous candidates: unix ms of token creation (for age tracking + pruning)
    created_ts:       int   = 0


# ── State ────────────────────────────────────────────────────────────────────

@dataclass
class _SniperState:
    is_running:         bool = False
    is_simulation:      bool = True
    cycle_count:        int  = 0
    consecutive_errors: int  = 0
    stopped_reason: Optional[str] = None
    error:          Optional[str] = None
    config:         Optional[dict] = None

    candidates:     list[SniperCandidate] = field(default_factory=list)
    open_positions: list[OpenPosition]    = field(default_factory=list)
    closed_trades:  list[ClosedTrade]     = field(default_factory=list)

    # Aggregate stats
    total_trades:         int   = 0
    wins:                 int   = 0
    losses:               int   = 0
    total_pnl_sol:        float = 0.0
    # Risk controls
    session_start_pnl_sol: float = 0.0  # PnL snapshot at bot start (for daily loss limit)
    recent_trade_pnls:    list[float] = field(default_factory=list)  # rolling last 10 P&Ls


_state = _SniperState()
_task:      Optional[asyncio.Task] = None  # type: ignore[type-arg]
_feed_task: Optional[asyncio.Task] = None  # autonomous pump_feed subscription
_trade_counter = 0

# Cooldown: prevent buying the same mint twice within 5 minutes
_recently_traded: dict[str, int] = {}  # mint → last_exit_ts_ms
_COOLDOWN_MS = 300_000  # 5 minutes

# Autonomous candidate pool: tokens discovered from the pump_feed (no frontend required)
# Keyed by mint; pruned when older than SURVIVOR_MAX_AGE_SEC + 5-minute buffer.
_autonomous_candidates: dict[str, "SniperCandidate"] = {}

# ── Diagnostic log ────────────────────────────────────────────────────────────

_LOG_BUFFER: list[dict] = []
_LOG_MAX = 500


def _log(level: str, msg: str, data: Optional[dict] = None) -> None:
    entry = {"ts": int(time.time() * 1000), "level": level, "msg": msg, "data": data}
    _LOG_BUFFER.append(entry)
    if len(_LOG_BUFFER) > _LOG_MAX:
        del _LOG_BUFFER[0]
    prefix = {"DEBUG": "[D]", "INFO": "[I]", "WARN": "[W]", "ERROR": "[E]"}.get(level, "   ")
    detail = f" | {data}" if data else ""
    print(f"[sniper] {prefix} {msg}{detail}")


def get_logs(limit: int = 200) -> list[dict]:
    return list(reversed(_LOG_BUFFER[-limit:]))


# ── DB persistence helpers ────────────────────────────────────────────────────


def _db_upsert_position_sync(pos: OpenPosition) -> None:
    """Insert or update a SniperPosition row. Runs in a thread-pool executor."""
    db = SessionLocal()
    try:
        existing = db.query(_SPModel).filter(_SPModel.id == pos.id).first()
        if existing:
            existing.tokens_held    = pos.tokens_held
            existing.peak_price_usd = pos.peak_price_usd
            existing.tp_hit         = int(pos.tp_hit)
            existing.moonbag_tokens = pos.moonbag_tokens
            existing.entry_sol      = pos.entry_sol
        else:
            db.add(_SPModel(
                id              = pos.id,
                mint            = pos.mint,
                symbol          = pos.symbol,
                strategy        = pos.strategy,
                entry_price_usd = pos.entry_price_usd,
                entry_mc_usd    = pos.entry_mc_usd,
                entry_sol       = pos.entry_sol,
                entry_ts        = pos.entry_ts,
                tokens_held     = pos.tokens_held,
                peak_price_usd  = pos.peak_price_usd,
                tp_hit          = int(pos.tp_hit),
                moonbag_tokens  = pos.moonbag_tokens,
                risk_score      = pos.risk_score,
            ))
        db.commit()
    except Exception as exc:
        db.rollback()
        _log("WARN", f"DB upsert position failed: {exc}")
    finally:
        db.close()


def _db_delete_position_sync(position_id: str) -> None:
    """Delete a SniperPosition row when a position is fully closed."""
    db = SessionLocal()
    try:
        db.query(_SPModel).filter(_SPModel.id == position_id).delete()
        db.commit()
    except Exception as exc:
        db.rollback()
        _log("WARN", f"DB delete position failed: {exc}")
    finally:
        db.close()


def _db_save_trade_sync(trade: ClosedTrade) -> None:
    """Insert a SniperTrade row for a closed trade."""
    db = SessionLocal()
    try:
        existing = db.query(_STModel).filter(_STModel.id == trade.id).first()
        if existing:
            return  # already saved (e.g. duplicate call)
        db.add(_STModel(
            id              = trade.id,
            mint            = trade.mint,
            symbol          = trade.symbol,
            strategy        = trade.strategy,
            entry_price_usd = trade.entry_price_usd,
            exit_price_usd  = trade.exit_price_usd,
            entry_mc_usd    = trade.entry_mc_usd,
            exit_mc_usd     = trade.exit_mc_usd,
            entry_sol       = trade.entry_sol,
            exit_sol        = trade.exit_sol,
            pnl_sol         = trade.pnl_sol,
            pnl_pct         = trade.pnl_pct,
            exit_reason     = trade.exit_reason,
            entry_ts        = trade.entry_ts,
            exit_ts         = trade.exit_ts,
            simulated       = int(trade.simulated),
            risk_score      = trade.risk_score,
        ))
        db.commit()
    except Exception as exc:
        db.rollback()
        _log("WARN", f"DB save trade failed: {exc}")
    finally:
        db.close()


async def _async_db_upsert_position(pos: OpenPosition) -> None:
    loop = asyncio.get_event_loop()
    await loop.run_in_executor(None, _db_upsert_position_sync, pos)


async def _async_db_delete_position(position_id: str) -> None:
    loop = asyncio.get_event_loop()
    await loop.run_in_executor(None, _db_delete_position_sync, position_id)


async def _async_db_save_trade(trade: ClosedTrade) -> None:
    loop = asyncio.get_event_loop()
    await loop.run_in_executor(None, _db_save_trade_sync, trade)


# ── AI feedback sync (10D) ────────────────────────────────────────────────────


def _pnl_to_outcome(pnl_pct: float) -> str:
    """Map a P&L percentage to an outcome label matching the AI training schema."""
    if pnl_pct > 150:  return "pumped"
    if pnl_pct >= -40: return "held"
    if pnl_pct >= -85: return "collapsed"
    return "rugged"


async def _sync_trade_to_feedback(trade: ClosedTrade) -> None:
    """Post a closed sniper trade as a labeled outcome to the local feedback API.
    Fire-and-forget via asyncio.create_task — never blocks position management.
    """
    outcome = _pnl_to_outcome(trade.pnl_pct)
    payload = {
        "mint_address":       trade.mint,
        "coin_name":          trade.symbol,
        "risk_score":         trade.risk_score,
        "confidence_score":   0.0,
        "predicted_category": "insufficient_data",
        "model_version":      "sniper-auto",
        "flag_codes":         [],
        "outcome":            outcome,
        "outcome_notes":      f"sniper {trade.strategy}: {trade.exit_reason} ({trade.pnl_pct:+.1f}%)",
        "analysis_timestamp": trade.entry_ts,
        "outcome_timestamp":  trade.exit_ts,
        "source":             "sniper",
    }
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.post("http://localhost:8000/api/feedback", json=payload)
            if resp.status_code not in (200, 201):
                _log("DEBUG", f"Feedback sync for {trade.symbol} returned {resp.status_code}")
            else:
                _log("DEBUG", f"Feedback synced: {trade.symbol} → {outcome}")
    except Exception as exc:
        _log("DEBUG", f"Feedback sync for {trade.symbol} failed (non-fatal): {exc}")


# ── Analytics ────────────────────────────────────────────────────────────────


def _compute_analytics() -> dict:
    """
    Compute per-strategy and per-exit-reason breakdowns from closed trade history.
    Uses in-memory trades (last 100) — no additional DB queries.
    """
    trades = _state.closed_trades  # list[ClosedTrade]

    by_strategy:   dict[str, list[ClosedTrade]] = {}
    by_exit_reason: dict[str, list[ClosedTrade]] = {}

    for t in trades:
        by_strategy.setdefault(t.strategy, []).append(t)
        by_exit_reason.setdefault(t.exit_reason, []).append(t)

    def _summarise(group: list["ClosedTrade"]) -> dict:
        if not group:
            return {"trades": 0, "wins": 0, "losses": 0, "win_rate": None,
                    "avg_pnl_pct": None, "avg_hold_min": None}
        wins      = sum(1 for t in group if t.pnl_sol > 0)
        losses    = len(group) - wins
        avg_pnl   = sum(t.pnl_pct for t in group) / len(group)
        avg_hold  = sum((t.exit_ts - t.entry_ts) for t in group) / len(group) / 60_000  # minutes
        return {
            "trades":       len(group),
            "wins":         wins,
            "losses":       losses,
            "win_rate":     round(wins / len(group), 3),
            "avg_pnl_pct":  round(avg_pnl,  2),
            "avg_hold_min": round(avg_hold,  1),
        }

    sorted_trades = sorted(trades, key=lambda t: t.pnl_pct)
    worst = [_trade_to_dict(t) for t in sorted_trades[:5]]
    best  = [_trade_to_dict(t) for t in sorted_trades[-5:][::-1]]

    return {
        "by_strategy":   {k: _summarise(v) for k, v in by_strategy.items()},
        "by_exit_reason": {k: _summarise(v) for k, v in by_exit_reason.items()},
        "best_trades":   best,
        "worst_trades":  worst,
    }


def get_analytics() -> dict:
    return _compute_analytics()


async def close_all_positions() -> dict:
    """
    Immediately close all open positions.  Uses live sell when in live mode,
    paper sell otherwise.  Bot does NOT need to be stopped first.
    Returns {"ok", "closed", "failed", "trades"}.
    """
    if not _state.open_positions:
        return {"ok": True, "closed": 0, "failed": 0, "trades": []}

    closed_count = 0
    failed_count = 0
    trade_summaries: list[dict] = []

    # Fetch current prices for all open mints
    mints = [p.mint for p in _state.open_positions]
    price_data = await _fetch_dex_prices_batch(mints)
    price_map = {m: info["price_usd"] for m, info in price_data.items() if info.get("price_usd", 0) > 0}

    # Work on a copy since we mutate the list
    positions_to_close = list(_state.open_positions)

    for pos in positions_to_close:
        cur_price = price_map.get(pos.mint, pos.entry_price_usd)
        if _state.is_simulation:
            trade = _paper_sell(pos, cur_price, 1.0, "manual_close", True, 0.02, 0.0)
        else:
            trade = await _live_sell(pos, "manual_close", sell_fraction=1.0)

        if trade:
            _record_closed_trade(trade)
            _state.open_positions.remove(pos)
            _recently_traded[pos.mint] = int(time.time() * 1000)
            asyncio.create_task(_async_db_delete_position(pos.id))
            asyncio.create_task(_async_db_save_trade(trade))
            asyncio.create_task(_sync_trade_to_feedback(trade))
            closed_count += 1
            trade_summaries.append({
                "symbol":  trade.symbol,
                "pnl_sol": round(trade.pnl_sol, 6),
                "pnl_pct": round(trade.pnl_pct, 2),
            })
            _log("INFO", f"[CLOSE ALL] Closed {pos.symbol} — {trade.pnl_pct:+.1f}%")
        else:
            failed_count += 1
            _log("ERROR", f"[CLOSE ALL] Failed to close {pos.symbol}")

    return {"ok": failed_count == 0, "closed": closed_count, "failed": failed_count,
            "trades": trade_summaries}


async def sell_token_by_mint(mint: str) -> dict:
    """
    Sell ALL of a specific token from the bot wallet via Jupiter.
    Used to close orphaned positions discovered from on-chain wallet history.
    Returns {"ok", "mint", "symbol", "tokens_sold", "sol_received", "tx_sig", "error"}.
    """
    pubkey_str = get_public_key_str()

    # Check actual token balance
    balance = await _rpc_get_token_balance(pubkey_str, mint)
    if balance is None:
        return {"ok": False, "mint": mint, "error": "Could not read token balance"}
    if balance <= 0:
        return {"ok": False, "mint": mint, "error": "No tokens found for this mint in wallet"}

    _log("INFO", f"[SELL] Selling {balance} tokens of {mint[:12]}…")

    # Get Jupiter quote: token → SOL
    sell_bps = int(0.30 * 10_000)  # 30% slippage for manual sells
    quote = await get_jupiter_quote(
        input_mint=mint, output_mint=SOL_MINT,
        amount_raw=balance, slippage_bps=sell_bps,
    )
    if not quote:
        await asyncio.sleep(2)
        quote = await get_jupiter_quote(
            input_mint=mint, output_mint=SOL_MINT,
            amount_raw=balance, slippage_bps=sell_bps,
        )
        if not quote:
            return {"ok": False, "mint": mint, "error": "No Jupiter route found for this token"}

    sol_out = int(quote.get("outAmount", 0))

    swap = await get_swap_transaction(
        quote, pubkey_str,
        dynamic_slippage_max_bps=sell_bps,
        priority_fee_lamports=LIVE_PRIORITY_FEE_LAM,
        min_dynamic_slippage_bps=sell_bps // 3,
    )
    if not swap or "swapTransaction" not in swap:
        return {"ok": False, "mint": mint, "error": "Swap transaction build failed"}

    signed = _sign_versioned_tx_sniper(swap["swapTransaction"])
    if not signed:
        return {"ok": False, "mint": mint, "error": "Transaction signing failed"}

    sig, err = await _rpc_send_transaction(signed)
    if not sig:
        return {"ok": False, "mint": mint, "error": f"Submit failed: {err}"}

    _log("INFO", f"[SELL] Submitted sell for {mint[:12]}", {"sig": sig[:16]})

    confirmed, timed_out = await _rpc_confirm_signature(sig)
    if not confirmed:
        if timed_out:
            # Check if tokens are gone
            remaining = await _rpc_get_token_balance(pubkey_str, mint)
            if remaining is not None and remaining < balance * 0.1:
                _log("INFO", f"[SELL] Timed out but tokens gone — sell landed for {mint[:12]}")
            else:
                return {"ok": False, "mint": mint, "error": f"Sell timed out — check wallet",
                        "tx_sig": sig}
        else:
            return {"ok": False, "mint": mint, "error": "Sell failed on-chain (slippage)",
                    "tx_sig": sig}

    sol_received = sol_out / 1e9
    _log("INFO", f"[SELL] Confirmed ✓ {mint[:12]} → {sol_received:.4f} SOL", {
        "sig": sig, "solscan": f"https://solscan.io/tx/{sig}"})

    # If this mint is also a tracked sniper position, remove it
    for pos in list(_state.open_positions):
        if pos.mint == mint:
            _state.open_positions.remove(pos)
            asyncio.create_task(_async_db_delete_position(pos.id))
            _log("INFO", f"[SELL] Removed tracked position {pos.symbol} for {mint[:12]}")

    return {
        "ok": True, "mint": mint, "tokens_sold": balance,
        "sol_received": round(sol_received, 6), "tx_sig": sig, "error": None,
    }


async def sweep_to_cumulative() -> dict:
    """
    Transfer the full withdrawable balance (minus a small fee reserve) from the
    bot wallet to CUMULITIVE_WALLET.  Works any time — bot does not need to be
    running.  Returns {"ok", "swept_sol", "tx_sig", "cumulative_wallet", "error"}.
    """
    from solders.hash import Hash
    from solders.message import Message
    from solders.pubkey import Pubkey
    from solders.system_program import transfer as sys_transfer, TransferParams
    from solders.transaction import Transaction as LegacyTransaction

    FEE_RESERVE = 100_000_000  # 0.1 SOL — keep in bot wallet as minimum balance

    cumulative_wallet = os.environ.get("CUMULITIVE_WALLET", "").strip()
    _log("INFO", f"[SWEEP] Starting sweep to {cumulative_wallet or '(not set)'}")
    if not cumulative_wallet:
        _log("ERROR", "[SWEEP] CUMULITIVE_WALLET not set in .env.local")
        return {"ok": False, "error": "CUMULITIVE_WALLET not set in .env.local",
                "swept_sol": 0, "tx_sig": None, "cumulative_wallet": ""}

    keypair    = get_keypair()
    pubkey_str = str(keypair.pubkey())
    _log("INFO", f"[SWEEP] Bot wallet: {pubkey_str}")

    balance = await _rpc_get_balance(pubkey_str)
    _log("INFO", f"[SWEEP] Bot wallet balance: {balance} lamports ({(balance or 0) / 1e9:.4f} SOL)")
    if balance is None:
        _log("ERROR", "[SWEEP] Could not read bot wallet balance — RPC unreachable?")
        return {"ok": False, "error": "Could not read bot wallet balance",
                "swept_sol": 0, "tx_sig": None, "cumulative_wallet": cumulative_wallet}

    sweep_amount = balance - FEE_RESERVE
    if sweep_amount <= 0:
        return {"ok": False,
                "error": f"Nothing to sweep (balance: {balance / 1e9:.4f} SOL, "
                         f"reserve: {FEE_RESERVE / 1e9:.3f} SOL)",
                "swept_sol": 0, "tx_sig": None, "cumulative_wallet": cumulative_wallet}

    # Build SOL transfer
    from .bot_rpc import get_latest_blockhash as _get_blockhash
    blockhash_str = await _get_blockhash()
    if not blockhash_str:
        return {"ok": False, "error": "Could not fetch recent blockhash",
                "swept_sol": 0, "tx_sig": None, "cumulative_wallet": cumulative_wallet}

    try:
        from_pk   = Pubkey.from_string(pubkey_str)
        to_pk     = Pubkey.from_string(cumulative_wallet)
        ix        = sys_transfer(TransferParams(
            from_pubkey=from_pk, to_pubkey=to_pk, lamports=sweep_amount))
        blockhash = Hash.from_string(blockhash_str)
        msg       = Message([ix], from_pk)
        tx        = LegacyTransaction([keypair], msg, blockhash)
        signed    = bytes(tx)
    except Exception as exc:
        return {"ok": False, "error": f"Failed to build transfer: {exc}",
                "swept_sol": 0, "tx_sig": None, "cumulative_wallet": cumulative_wallet}

    sig, send_err = await _rpc_send_transaction(signed)
    if not sig:
        return {"ok": False, "error": f"Transfer submission failed: {send_err}",
                "swept_sol": 0, "tx_sig": None, "cumulative_wallet": cumulative_wallet}

    swept_sol = sweep_amount / 1e9
    _log("INFO", f"[SWEEP] Sent {swept_sol:.4f} SOL → {cumulative_wallet[:8]}…", {
        "sig": sig, "solscan": f"https://solscan.io/tx/{sig}"})

    return {"ok": True, "swept_sol": round(swept_sol, 6), "tx_sig": sig,
            "cumulative_wallet": cumulative_wallet, "error": None}


# ── Public state accessor ─────────────────────────────────────────────────────

def get_state() -> dict:
    cfg = _state.config or {}
    return {
        "is_running":         _state.is_running,
        "is_simulation":      _state.is_simulation,
        "cycle_count":        _state.cycle_count,
        "consecutive_errors": _state.consecutive_errors,
        "stopped_reason":     _state.stopped_reason,
        "error":              _state.error,
        "config":             cfg,
        "open_positions":     [_pos_to_dict(p) for p in _state.open_positions],
        "closed_trades":      [_trade_to_dict(t) for t in _state.closed_trades[-100:]],
        "candidate_count":     len(_state.candidates),
        "autonomous_count":    len(_autonomous_candidates),
        "stats": {
            "total_trades":    _state.total_trades,
            "wins":            _state.wins,
            "losses":          _state.losses,
            "win_rate":        (_state.wins / max(1, _state.total_trades)),
            "total_pnl_sol":   round(_state.total_pnl_sol, 6),
            "session_pnl_sol": round(
                _state.total_pnl_sol - _state.session_start_pnl_sol, 6
            ),
        },
        "analytics": _compute_analytics(),
    }


def _pos_to_dict(p: OpenPosition) -> dict:
    cur = p.current_price_usd or p.entry_price_usd
    change_pct = (cur / p.entry_price_usd - 1) * 100 if p.entry_price_usd > 0 else 0.0
    unrealised_sol = p.entry_sol * (change_pct / 100) if p.entry_sol > 0 else 0.0
    return {
        "id":                p.id,
        "mint":              p.mint,
        "symbol":            p.symbol,
        "strategy":          p.strategy,
        "entry_price_usd":   p.entry_price_usd,
        "entry_mc_usd":      p.entry_mc_usd,
        "entry_sol":         p.entry_sol,
        "entry_ts":          p.entry_ts,
        "tokens_held":       p.tokens_held,
        "peak_price_usd":    p.peak_price_usd,
        "tp_hit":            p.tp_hit,
        "moonbag_tokens":    p.moonbag_tokens,
        "current_price_usd": cur,
        "pnl_pct":           round(change_pct, 2),
        "pnl_sol":           round(unrealised_sol, 6),
    }


def _trade_to_dict(t: ClosedTrade) -> dict:
    return {
        "id":             t.id,
        "mint":           t.mint,
        "symbol":         t.symbol,
        "strategy":       t.strategy,
        "entry_price_usd":t.entry_price_usd,
        "exit_price_usd": t.exit_price_usd,
        "entry_mc_usd":   t.entry_mc_usd,
        "exit_mc_usd":    t.exit_mc_usd,
        "entry_sol":      t.entry_sol,
        "exit_sol":       t.exit_sol,
        "pnl_sol":        t.pnl_sol,
        "pnl_pct":        t.pnl_pct,
        "exit_reason":    t.exit_reason,
        "entry_ts":       t.entry_ts,
        "exit_ts":        t.exit_ts,
        "simulated":      t.simulated,
        "risk_score":     t.risk_score,
    }


# ── Live mode check ───────────────────────────────────────────────────────────

def _is_live() -> bool:
    cluster      = os.environ.get("VITE_SOLANA_CLUSTER", "devnet")
    trading_mode = os.environ.get("VITE_TRADING_MODE", "")
    return cluster == "mainnet-beta" and trading_mode == "LIVE"


# ── Pre-entry filters ─────────────────────────────────────────────────────────

def _passes_survivor_filter(c: SniperCandidate, cfg: SniperConfig) -> tuple[bool, str]:
    """
    Returns (passes, reason_if_rejected).
    Strict ordering: cheapest check first.
    """
    # 1. MC in survivor window
    mc = c.latest_mc_usd or c.mc_usd
    if not (cfg.mc_min_usd <= mc <= cfg.mc_max_usd):
        return False, f"MC ${mc:,.0f} outside window ${cfg.mc_min_usd:,.0f}-${cfg.mc_max_usd:,.0f}"

    # 2. Age in survivor window
    if not (cfg.min_age_seconds <= c.age_seconds <= cfg.max_age_seconds):
        return False, f"Age {c.age_seconds}s outside window {cfg.min_age_seconds}-{cfg.max_age_seconds}s"

    # 3. Honeypot check — only reject when we KNOW the mint authority is active.
    #    If mint_revoked_known=False the frontend never queried Helius; treat as
    #    unknown and pass through rather than false-reject every coin.
    if cfg.require_revoked_mint and c.mint_revoked_known and not c.mint_revoked:
        return False, "Mint authority active (honeypot risk)"

    # 4. Risk score
    if c.risk_score > cfg.max_risk_score:
        return False, f"AI risk score {c.risk_score:.0f} > threshold {cfg.max_risk_score}"

    # 5. Dev hold (avoid dump risk)
    if c.dev_hold_pct > 25:
        return False, f"Dev hold {c.dev_hold_pct:.0f}% > 25%"

    # 6. Bot volume ratio
    if c.bot_volume_ratio > cfg.max_bot_ratio:
        return False, f"Bot volume {c.bot_volume_ratio*100:.0f}% > {cfg.max_bot_ratio*100:.0f}%"

    # 7. Holder count
    if c.holder_count < cfg.min_holder_count:
        return False, f"Only {c.holder_count} holders (min {cfg.min_holder_count})"

    # 8. Liquidity
    if c.liquidity_usd < cfg.min_liquidity_usd:
        return False, f"Liquidity ${c.liquidity_usd:,.0f} < min ${cfg.min_liquidity_usd:,.0f}"

    # 9. Volume acceleration — h1 must match or beat the average hourly rate from h6
    avg_h1_from_h6 = c.volume_h6_usd / 6 if c.volume_h6_usd > 0 else 0
    if avg_h1_from_h6 > 0 and c.volume_h1_usd < avg_h1_from_h6 * 1.0:
        return False, f"Volume not accelerating: h1 ${c.volume_h1_usd:,.0f} < avg ${avg_h1_from_h6:,.0f}/h"

    # 10. Buy pressure
    if c.buy_pressure_h1 < cfg.min_buy_pressure:
        return False, f"Sell pressure dominant: buy ratio {c.buy_pressure_h1:.2f} < {cfg.min_buy_pressure}"

    # 11. No extreme recent dumps (could be post-sniper-dump trap)
    if c.price_change_5m < -20:
        return False, f"5m price crashed {c.price_change_5m:.1f}% — sniper dump in progress"

    # 12. Absolute h1 volume floor — avoids dead coins with no real trading
    if c.volume_h1_usd > 0 and c.volume_h1_usd < cfg.min_h1_volume_survivor:
        return False, f"h1 volume ${c.volume_h1_usd:,.0f} too low (min ${cfg.min_h1_volume_survivor:,.0f})"

    # 13. Active compound dump — h1 AND 5m both crashing = coin falling through window
    if c.price_change_h1 < cfg.max_h1_dump_pct and c.price_change_5m < -10:
        return False, (
            f"Active dump: h1 {c.price_change_h1:.1f}% AND 5m {c.price_change_5m:.1f}%"
        )

    return True, "passes_all"


def _passes_pregrad_filter(c: SniperCandidate, cfg: SniperConfig) -> tuple[bool, str]:
    """Pre-graduation filter: coins at 75-95% bonding curve fill."""
    mc = c.latest_mc_usd or c.mc_usd

    # 1. MC in pre-grad window
    if not (PREGRAD_MC_LOW_USD <= mc <= PREGRAD_MC_HIGH_USD):
        return False, f"MC ${mc:,.0f} outside pre-grad window ${PREGRAD_MC_LOW_USD:,}-${PREGRAD_MC_HIGH_USD:,}"

    # 2. Honeypot check — non-negotiable when status is known.
    #    Pre-grad is higher risk, so we also reject unknown status.
    if c.mint_revoked_known and not c.mint_revoked:
        return False, "Mint authority active — pre-grad honeypot risk is extreme"

    # 3. Risk score (tighter here — no room for bad actors near graduation)
    if c.risk_score > 45:
        return False, f"AI risk score {c.risk_score:.0f} > 45 (tighter for pre-grad)"

    # 4. No LP dev-controlled (graduation dump setup)
    if c.dev_hold_pct > 20:
        return False, f"Dev hold {c.dev_hold_pct:.0f}% > 20% — graduation dump risk"

    # 5. Liquidity (bonding curve should have deep liquidity near graduation)
    if c.liquidity_usd < 15_000:
        return False, f"Liquidity ${c.liquidity_usd:,.0f} too low for pre-grad — suspicious"

    # 6. Volume must be present (coin needs organic activity to finish the curve)
    if c.volume_h1_usd < 5_000:
        return False, f"h1 volume ${c.volume_h1_usd:,.0f} too low — curve won't fill organically"

    # 7. Not already graduated (LP locked = already on Raydium)
    # lp_locked on bonding curve means it IS graduated — pre-grad means NOT yet graduated
    if c.lp_locked:
        return False, "LP already locked — coin graduated, missed pre-grad window"

    # 8. Positive momentum required (coin must be moving toward graduation)
    if c.price_change_h1 < 5:
        return False, f"h1 price change {c.price_change_h1:.1f}% too weak — not progressing to graduation"

    return True, "passes_pregrad"


def _passes_mature_filter(c: SniperCandidate, cfg: SniperConfig) -> tuple[bool, str]:
    """
    Mature momentum strategy — coins that have proven survival and sustained volume.
    Targets: age ≥ 20 min, MC ≥ $20k, h1 volume ≥ $10k.
    """
    mc = c.latest_mc_usd or c.mc_usd

    # 1. Age — must have survived at least 20 minutes
    if c.age_seconds < MATURE_MIN_AGE_SEC:
        return False, f"Age {c.age_seconds}s below mature threshold {MATURE_MIN_AGE_SEC}s"

    # 2. MC window — configurable, defaults $20k–$500k
    if not (cfg.mc_min_usd <= mc <= cfg.mc_max_usd):
        return False, f"MC ${mc:,.0f} outside window ${cfg.mc_min_usd:,.0f}-${cfg.mc_max_usd:,.0f}"

    # 3. h1 volume — active sustained trading
    if c.volume_h1_usd < cfg.min_volume_h1_usd:
        return False, f"h1 volume ${c.volume_h1_usd:,.0f} < min ${cfg.min_volume_h1_usd:,.0f}"

    # 4. Honeypot check — only reject when Helius explicitly confirmed mint is active
    if cfg.require_revoked_mint and c.mint_revoked_known and not c.mint_revoked:
        return False, "Mint authority active (honeypot risk)"

    # 5. AI risk score — slightly looser than survivor (proven coin)
    if c.risk_score > cfg.max_risk_score:
        return False, f"AI risk score {c.risk_score:.0f} > threshold {cfg.max_risk_score}"

    # 6. Dev hold
    if c.dev_hold_pct > 25:
        return False, f"Dev hold {c.dev_hold_pct:.0f}% > 25%"

    # 7. Bot volume ratio
    if c.bot_volume_ratio > cfg.max_bot_ratio:
        return False, f"Bot volume {c.bot_volume_ratio*100:.0f}% > {cfg.max_bot_ratio*100:.0f}%"

    # 8. Holder count — higher bar for mature coins (min 50)
    min_holders = max(cfg.min_holder_count, 50)
    if c.holder_count < min_holders:
        return False, f"Only {c.holder_count} holders (min {min_holders} for mature)"

    # 9. Liquidity
    if c.liquidity_usd < cfg.min_liquidity_usd:
        return False, f"Liquidity ${c.liquidity_usd:,.0f} < min ${cfg.min_liquidity_usd:,.0f}"

    # 10. Not in an active h1 dump (mature coins should be holding or rising)
    if c.price_change_h1 < -20 and c.price_change_h1 != 0:
        return False, f"h1 trending negative ({c.price_change_h1:.1f}%) — not a runner"

    return True, "passes_mature"


# ── DexScreener price enrichment ──────────────────────────────────────────────

def _parse_dex_pair(pair: dict) -> dict:
    """Extract all filter-critical fields from a DexScreener pair object."""
    txns_h1  = (pair.get("txns") or {}).get("h1", {}) or {}
    h1_buys  = float(txns_h1.get("buys",  0) or 0)
    h1_sells = float(txns_h1.get("sells", 0) or 0)
    h1_total = h1_buys + h1_sells
    buy_pressure = h1_buys / h1_total if h1_total > 0 else 0.5
    # Bot-ratio proxy: elevated sell ratio indicates wash-trading / bot activity.
    # Mirrors the heuristic in dexScreenerService.ts (sell_ratio × 1.4, capped at 1.0).
    sell_ratio = h1_sells / h1_total if h1_total > 0 else 0.0
    bot_ratio  = min(sell_ratio * 1.4, 1.0)

    vol  = pair.get("volume")  or {}
    pc   = pair.get("priceChange") or {}
    liq  = pair.get("liquidity")   or {}
    return {
        "price_usd":        float(pair.get("priceUsd") or 0),
        "mc_usd":           float(pair.get("fdv") or pair.get("marketCap") or 0),
        "liquidity_usd":    float(liq.get("usd", 0) or 0),
        "volume_h1_usd":    float(vol.get("h1",  0) or 0),
        "volume_h6_usd":    float(vol.get("h6",  0) or 0),
        "price_change_5m":  float(pc.get("m5",   0) or 0),
        "price_change_h1":  float(pc.get("h1",   0) or 0),
        "buy_pressure_h1":  buy_pressure,
        "bot_volume_ratio": bot_ratio,
    }


async def _fetch_dex_prices_batch(mints: list[str]) -> dict[str, dict]:
    """
    Fetch fresh prices + signal data for up to 30 mints in one DexScreener request.
    Returns {mint: {price_usd, mc_usd, liquidity_usd, volume_h1_usd, volume_h6_usd,
                    price_change_5m, price_change_h1, buy_pressure_h1, bot_volume_ratio}}.
    """
    if not mints:
        return {}
    results: dict[str, dict] = {}
    # DexScreener allows up to 30 comma-separated addresses per request
    CHUNK = 30
    for i in range(0, len(mints), CHUNK):
        chunk = mints[i:i + CHUNK]
        addr_str = ",".join(chunk)
        try:
            async with httpx.AsyncClient(timeout=4.0) as client:
                resp = await client.get(f"{DEXSCREENER_URL}{addr_str}")
            if resp.status_code != 200:
                _log("DEBUG", f"DexScreener batch {i//CHUNK+1} returned {resp.status_code}")
                continue
            data  = resp.json()
            pairs = data.get("pairs") or []
            # Group pairs by base-token address, pick highest-liquidity pair per mint
            by_mint: dict[str, list] = {}
            for p in pairs:
                base = (p.get("baseToken") or {}).get("address", "")
                if base:
                    by_mint.setdefault(base, []).append(p)
            for mint in chunk:
                mint_pairs = by_mint.get(mint, [])
                if mint_pairs:
                    best = max(mint_pairs, key=lambda p: float((p.get("liquidity") or {}).get("usd", 0) or 0))
                    results[mint] = _parse_dex_pair(best)
        except Exception as exc:
            _log("DEBUG", f"DexScreener batch fetch error: {exc}")
    return results


# ── Fee + slippage helpers ────────────────────────────────────────────────────

def _total_fee_pct(strategy: str) -> float:
    """Total fee fraction for one leg (buy or sell).

    Pre-grad tokens (bonding curve): only pump.fun 1% + priority.
    Post-grad survivor tokens (Raydium/Orca): add 0.25% DEX LP fee.
    """
    dex_fee = JUPITER_DEX_FEE_PCT if strategy == "survivor" else 0.0
    return PUMP_FEE_PCT + dex_fee + PRIORITY_FEE_PCT


def _estimate_slippage(liquidity_usd: float, base_pct: float) -> float:
    """Scale slippage by liquidity tier. Returns fraction (0.0–0.15).

    Calibrated against observed Jupiter fills on pump.fun tokens (Mar 2026).
    Thin markets (<$3k): 10-15% slippage is normal.
    Low-medium ($3k-$8k): 6-8% typical.
    Medium ($8k-$20k): ~6% typical.
    Deep ($20k+): 3-5% typical.
    """
    if liquidity_usd < 3_000:
        return min(base_pct * 3.0, 0.15)    # thin: 12% at default base, cap 15%
    if liquidity_usd < 8_000:
        return min(base_pct * 2.0, 0.10)    # low-medium: 8% at default base, cap 10%
    if liquidity_usd < 20_000:
        return base_pct * 1.5               # medium: 6% at default base
    return base_pct                         # deep: 4% at default base


# ── Trade execution (paper or live) ─────────────────────────────────────────

def _new_trade_id() -> str:
    global _trade_counter
    _trade_counter += 1
    return f"snipe_{_trade_counter:05d}"


def _paper_buy(candidate: SniperCandidate, cfg: SniperConfig, strategy: str) -> Optional[OpenPosition]:
    """
    Paper-trade a buy. Simulates price impact and fees.
    Returns an OpenPosition if successful.
    """
    price = candidate.latest_price_usd or candidate.price_usd
    if price <= 0:
        _log("WARN", f"Cannot paper-buy {candidate.symbol} — price is zero")
        return None

    sol_in        = cfg.position_sol
    fee_pct       = _total_fee_pct(strategy)
    sol_net       = sol_in * (1 - fee_pct)           # SOL after all fees
    sol_net_usd   = sol_net * _get_sol_price_usd()   # USD after fees
    slip          = _estimate_slippage(candidate.liquidity_usd or 0, cfg.slippage_pct)
    eff_price     = price * (1 + slip)               # buy at mid + slippage
    tokens_bought = sol_net_usd / eff_price if eff_price > 0 else 0

    trade_id = _new_trade_id()
    mc = candidate.latest_mc_usd or candidate.mc_usd

    pos = OpenPosition(
        id              = trade_id,
        mint            = candidate.mint,
        symbol          = candidate.symbol,
        strategy        = strategy,
        entry_price_usd = price,
        entry_mc_usd    = mc,
        entry_sol       = sol_in,
        entry_ts        = int(time.time() * 1000),
        tokens_held     = tokens_bought,
        peak_price_usd  = price,
        risk_score      = candidate.risk_score,
    )

    _log("INFO", f"PAPER BUY [{strategy}] {candidate.symbol}", {
        "mint":      candidate.mint[:8],
        "sol":       sol_in,
        "price_usd": f"${price:.8f}",
        "mc_usd":    f"${mc:,.0f}",
        "tokens":    f"{tokens_bought:,.0f}",
    })
    return pos


def _paper_sell(
    pos:           OpenPosition,
    current_price: float,
    sell_pct:      float,
    exit_reason:   str,
    is_sim:        bool,
    slippage_pct:  float = 0.02,
    liquidity_usd: float = 0.0,
) -> ClosedTrade:
    """
    Close some or all of a paper position. Returns a ClosedTrade.
    sell_pct: fraction of tokens to sell (0.75 for TP, 1.0 for stop)
    """
    tokens_selling  = pos.tokens_held * sell_pct
    fee_pct         = _total_fee_pct(pos.strategy)
    slip            = _estimate_slippage(liquidity_usd, slippage_pct)
    eff_sell_price  = current_price * (1 - slip)   # sell below mid (slippage)
    gross_usd       = tokens_selling * eff_sell_price
    gross_sol       = gross_usd / _get_sol_price_usd()
    net_sol         = gross_sol * (1 - fee_pct)
    entry_sol_adj   = pos.entry_sol * sell_pct  # proportional entry cost

    pnl_sol = net_sol - entry_sol_adj
    pnl_pct = (net_sol / entry_sol_adj - 1) * 100 if entry_sol_adj > 0 else 0

    trade = ClosedTrade(
        id              = pos.id + ("_tp" if "take_profit" in exit_reason else "_sl"),
        mint            = pos.mint,
        symbol          = pos.symbol,
        strategy        = pos.strategy,
        entry_price_usd = pos.entry_price_usd,
        exit_price_usd  = current_price,
        entry_mc_usd    = pos.entry_mc_usd,
        exit_mc_usd     = current_price * (pos.entry_mc_usd / pos.entry_price_usd) if pos.entry_price_usd > 0 else 0,
        entry_sol       = entry_sol_adj,
        exit_sol        = net_sol,
        pnl_sol         = pnl_sol,
        pnl_pct         = pnl_pct,
        exit_reason     = exit_reason,
        entry_ts        = pos.entry_ts,
        exit_ts         = int(time.time() * 1000),
        simulated       = is_sim,
        risk_score      = pos.risk_score,
    )

    _log("INFO", f"PAPER SELL [{exit_reason}] {pos.symbol}", {
        "mint":      pos.mint[:8],
        "sell_pct":  f"{sell_pct*100:.0f}%",
        "price_usd": f"${current_price:.8f}",
        "pnl_sol":   f"{pnl_sol:+.4f} SOL ({pnl_pct:+.1f}%)",
    })
    return trade


# ── Live execution helpers ─────────────────────────────────────────────────────

LIVE_BUY_SLIPPAGE_BPS    = 1500     # 15% min — floor for buy slippage
LIVE_BUY_MAX_SLIP_BPS    = 4000     # 40% max — ceiling for buy slippage
LIVE_SELL_SLIPPAGE_BPS   = 2500     # 25% default sell slippage (overridable via sell_slippage_pct)
LIVE_SELL_MIN_SLIP_BPS   = 1000     # 10% floor — pump.fun exits need room
LIVE_SELL_RETRY_SLIP_BPS = 4500     # 45% max on retry — accept any fill to exit
LIVE_SELL_RETRY_MIN_BPS  = 2500     # 25% floor on retry
LIVE_PRIORITY_FEE_LAM    = 100_000  # medium-high for pump.fun tokens


def _sign_versioned_tx_sniper(b64_tx: str) -> Optional[bytes]:
    """
    Deserialize a base64-encoded Jupiter VersionedTransaction, sign it
    with our bot keypair, and return the serialized signed bytes.
    """
    try:
        keypair  = get_keypair()
        tx_bytes = base64.b64decode(b64_tx)
        tx       = VersionedTransaction.from_bytes(tx_bytes)
        signed   = VersionedTransaction(tx.message, [keypair])
        return bytes(signed)
    except Exception as exc:
        _log("ERROR", f"[LIVE] Transaction signing failed: {type(exc).__name__}: {exc}")
        return None


async def _live_buy(candidate: SniperCandidate, cfg: SniperConfig, strategy: str) -> Optional[OpenPosition]:
    """
    Execute a real on-chain buy via Jupiter: SOL → token.
    Returns an OpenPosition on confirmed success, or None on any failure.
    """
    amount_lamports = int(cfg.position_sol * 1e9)
    pubkey_str = get_public_key_str()

    # ── Get Jupiter quote: SOL → token ────────────────────────────────────
    # Skip separate balance check — saves 2-4s RPC round-trip.
    # If insufficient balance, Jupiter quote or on-chain tx will fail gracefully.
    _log("INFO", f"[LIVE] Quoting BUY {candidate.symbol}…", {
        "sol": cfg.position_sol, "mint": candidate.mint[:12]})

    quote = await get_jupiter_quote(
        input_mint=SOL_MINT,
        output_mint=candidate.mint,
        amount_raw=amount_lamports,
        slippage_bps=LIVE_BUY_MAX_SLIP_BPS,
    )
    if not quote:
        _log("WARN", f"[LIVE] No buy quote for {candidate.symbol}")
        return None

    tokens_out = int(quote.get("outAmount", 0))
    if tokens_out <= 0:
        _log("WARN", f"[LIVE] Zero outAmount for {candidate.symbol}")
        return None

    # ── Build swap transaction ────────────────────────────────────────────
    # Buy slippage range: 15% floor – 40% ceiling for pump.fun tokens.
    swap = await get_swap_transaction(
        quote, pubkey_str,
        dynamic_slippage_max_bps=LIVE_BUY_MAX_SLIP_BPS,
        priority_fee_lamports=LIVE_PRIORITY_FEE_LAM,
        min_dynamic_slippage_bps=LIVE_BUY_SLIPPAGE_BPS,
    )
    if not swap or "swapTransaction" not in swap:
        _log("WARN", f"[LIVE] Swap build failed for {candidate.symbol}")
        return None

    # ── Sign ──────────────────────────────────────────────────────────────
    signed = _sign_versioned_tx_sniper(swap["swapTransaction"])
    if not signed:
        _log("ERROR", f"[LIVE] Signing failed for {candidate.symbol}")
        return None

    # ── Submit ────────────────────────────────────────────────────────────
    sig, err = await _rpc_send_transaction(signed)
    if not sig:
        _log("ERROR", f"[LIVE] Submit failed for {candidate.symbol}: {err}")
        return None

    _log("INFO", f"[LIVE] BUY submitted {candidate.symbol}", {
        "sig": sig[:16], "solscan": f"https://solscan.io/tx/{sig}"})

    # ── Confirm ───────────────────────────────────────────────────────────
    confirmed, timed_out = await _rpc_confirm_signature(sig)
    if not confirmed:
        if timed_out:
            # Don't panic-stop — check if we actually hold the tokens
            _log("WARN", f"[LIVE] BUY confirmation timed out for {candidate.symbol} — "
                 f"checking wallet for tokens…", {
                     "sig": sig, "solscan": f"https://solscan.io/tx/{sig}"})
            actual_balance = await _rpc_get_token_balance(pubkey_str, candidate.mint)
            if actual_balance is not None and actual_balance > 0:
                _log("INFO", f"[LIVE] BUY actually landed! Found {actual_balance} tokens "
                     f"for {candidate.symbol} in wallet — recording position", {"sig": sig})
                tokens_out = actual_balance  # use actual balance, not quote
                confirmed = True  # fall through to position creation below
            else:
                _log("INFO", f"[LIVE] No tokens found for {candidate.symbol} — "
                     f"tx likely expired. Continuing.", {"sig": sig})
                return None
        else:
            # On-chain failure (slippage) — retry once with a fresh quote
            _log("WARN", f"[LIVE] BUY failed on-chain for {candidate.symbol} "
                 f"(slippage?) — retrying immediately with fresh quote…", {"sig": sig})
            retry_quote = await get_jupiter_quote(
                input_mint=SOL_MINT, output_mint=candidate.mint,
                amount_raw=amount_lamports, slippage_bps=LIVE_BUY_MAX_SLIP_BPS,
            )
            if retry_quote:
                tokens_out = int(retry_quote.get("outAmount", 0))
                retry_swap = await get_swap_transaction(
                    retry_quote, pubkey_str,
                    dynamic_slippage_max_bps=LIVE_BUY_MAX_SLIP_BPS,
                    priority_fee_lamports=LIVE_PRIORITY_FEE_LAM,
                    min_dynamic_slippage_bps=LIVE_BUY_SLIPPAGE_BPS,
                )
                if retry_swap and "swapTransaction" in retry_swap:
                    retry_signed = _sign_versioned_tx_sniper(retry_swap["swapTransaction"])
                    if retry_signed:
                        retry_sig, _ = await _rpc_send_transaction(retry_signed)
                        if retry_sig:
                            _log("INFO", f"[LIVE] BUY retry submitted for {candidate.symbol}",
                                 {"sig": retry_sig[:16]})
                            retry_ok, retry_timeout = await _rpc_confirm_signature(retry_sig)
                            if retry_ok:
                                sig = retry_sig
                                confirmed = True  # fall through to position creation
                                _log("INFO", f"[LIVE] BUY retry CONFIRMED ✓ {candidate.symbol}")
                            elif retry_timeout:
                                actual_balance = await _rpc_get_token_balance(pubkey_str, candidate.mint)
                                if actual_balance and actual_balance > 0:
                                    tokens_out = actual_balance
                                    confirmed = True
                                    _log("INFO", f"[LIVE] BUY retry landed (wallet check) for {candidate.symbol}")
            if not confirmed:
                _log("WARN", f"[LIVE] BUY retry also failed for {candidate.symbol} — skipping")
                return None

    # ── Success — build position ──────────────────────────────────────────
    price = candidate.latest_price_usd or candidate.price_usd
    mc    = candidate.latest_mc_usd or candidate.mc_usd

    pos = OpenPosition(
        id              = _new_trade_id(),
        mint            = candidate.mint,
        symbol          = candidate.symbol,
        strategy        = strategy,
        entry_price_usd = price,
        entry_mc_usd    = mc,
        entry_sol       = cfg.position_sol,
        entry_ts        = int(time.time() * 1000),
        tokens_held     = tokens_out,   # actual tokens from Jupiter or wallet check
        peak_price_usd  = price,
        risk_score      = candidate.risk_score,
    )

    _log("INFO", f"[LIVE] BUY CONFIRMED ✓ {candidate.symbol}", {
        "sig":       sig,
        "sol_spent": cfg.position_sol,
        "tokens":    tokens_out,
        "price":     f"${price:.8f}",
        "solscan":   f"https://solscan.io/tx/{sig}",
    })
    return pos


async def _live_sell(
    pos:          OpenPosition,
    exit_reason:  str,
    sell_fraction: float = 1.0,
    sell_slippage_pct: float = 0.0,
) -> Optional[ClosedTrade]:
    """
    Execute a real on-chain sell via Jupiter: token → SOL.
    sell_fraction: 1.0 = sell everything, 0.75 = sell 75% (for TP + moonbag).
    sell_slippage_pct: override sell slippage (0.25 = 25%). 0 = use defaults.
    Returns a ClosedTrade on confirmed success, or None on failure.
    """
    pubkey_str     = get_public_key_str()
    tokens_to_sell = int(pos.tokens_held * sell_fraction)

    if tokens_to_sell <= 0:
        _log("WARN", f"[LIVE] No tokens to sell for {pos.symbol}")
        return None

    entry_sol_adj = pos.entry_sol * sell_fraction

    # Compute sell slippage BPS from config or use defaults
    sell_max_bps = int(sell_slippage_pct * 10_000) if sell_slippage_pct > 0 else LIVE_SELL_SLIPPAGE_BPS
    sell_min_bps = max(sell_max_bps // 3, LIVE_SELL_MIN_SLIP_BPS)  # floor = 1/3 of max or default min

    # ── Get Jupiter quote: token → SOL ────────────────────────────────────
    _log("INFO", f"[LIVE] Quoting SELL {pos.symbol} ({exit_reason}) | slippage {sell_min_bps}-{sell_max_bps}bps", {
        "tokens": tokens_to_sell, "fraction": f"{sell_fraction*100:.0f}%"})

    quote = await get_jupiter_quote(
        input_mint=pos.mint,
        output_mint=SOL_MINT,
        amount_raw=tokens_to_sell,
        slippage_bps=sell_max_bps,
    )
    if not quote:
        _log("WARN", f"[LIVE] No sell quote for {pos.symbol} — retrying…")
        await asyncio.sleep(0.5)
        quote = await get_jupiter_quote(
            pos.mint, SOL_MINT, tokens_to_sell, sell_max_bps)
        if not quote:
            _log("ERROR", f"[LIVE] Still no sell quote for {pos.symbol} — TOKEN HELD!")
            _state.stopped_reason = (
                f"Cannot sell {pos.symbol} — no Jupiter route. Check wallet.")
            return None

    sol_out_lamports = int(quote.get("outAmount", 0))

    # ── Build swap transaction ────────────────────────────────────────────
    swap = await get_swap_transaction(
        quote, pubkey_str,
        dynamic_slippage_max_bps=sell_max_bps,
        priority_fee_lamports=LIVE_PRIORITY_FEE_LAM,
        min_dynamic_slippage_bps=sell_min_bps,
    )
    if not swap or "swapTransaction" not in swap:
        _log("ERROR", f"[LIVE] Sell swap build failed for {pos.symbol} — TOKEN HELD!")
        _state.stopped_reason = f"Sell swap build failed for {pos.symbol}"
        return None

    # ── Sign ──────────────────────────────────────────────────────────────
    signed = _sign_versioned_tx_sniper(swap["swapTransaction"])
    if not signed:
        _log("ERROR", f"[LIVE] Sell signing failed for {pos.symbol} — TOKEN HELD!")
        _state.stopped_reason = f"Sell signing failed for {pos.symbol}"
        return None

    # ── Submit ────────────────────────────────────────────────────────────
    sig, err = await _rpc_send_transaction(signed)
    if not sig:
        _log("ERROR", f"[LIVE] Sell submit failed for {pos.symbol}: {err} — TOKEN HELD!")
        _state.stopped_reason = f"Sell submit failed for {pos.symbol}: {err}"
        return None

    _log("INFO", f"[LIVE] SELL submitted {pos.symbol}", {
        "sig": sig[:16], "solscan": f"https://solscan.io/tx/{sig}"})

    # ── Confirm ───────────────────────────────────────────────────────────
    confirmed, timed_out = await _rpc_confirm_signature(sig)
    if not confirmed:
        if timed_out:
            # Check if tokens are gone (sell actually landed)
            _log("WARN", f"[LIVE] SELL confirmation timed out for {pos.symbol} — "
                 f"checking wallet…", {
                     "sig": sig, "solscan": f"https://solscan.io/tx/{sig}"})
            remaining = await _rpc_get_token_balance(pubkey_str, pos.mint)
            expected  = int(pos.tokens_held * sell_fraction)
            if remaining is not None and remaining < expected * 0.1:
                # Tokens are gone — the sell landed despite timeout
                _log("INFO", f"[LIVE] SELL actually landed! Tokens gone "
                     f"for {pos.symbol} — recording trade", {"sig": sig})
                confirmed = True  # fall through to trade recording
            else:
                _log("ERROR", f"[LIVE] SELL timed out AND tokens still present "
                     f"for {pos.symbol}. Retrying…", {"sig": sig, "remaining": remaining})
                # Retry the sell once — don't stop the bot over one timeout
                return None
        else:
            # On-chain failure (slippage) — retry immediately with wider slippage
            _log("WARN", f"[LIVE] SELL failed on-chain for {pos.symbol} "
                 f"(slippage) — retrying immediately with wider tolerance…", {"sig": sig})
            retry_quote = await get_jupiter_quote(
                input_mint=pos.mint, output_mint=SOL_MINT,
                amount_raw=tokens_to_sell, slippage_bps=LIVE_SELL_RETRY_SLIP_BPS,
            )
            if retry_quote:
                sol_out_lamports = int(retry_quote.get("outAmount", 0))
                retry_swap = await get_swap_transaction(
                    retry_quote, pubkey_str,
                    dynamic_slippage_max_bps=LIVE_SELL_RETRY_SLIP_BPS,
                    priority_fee_lamports=LIVE_PRIORITY_FEE_LAM,
                    min_dynamic_slippage_bps=LIVE_SELL_RETRY_MIN_BPS,
                )
                if retry_swap and "swapTransaction" in retry_swap:
                    retry_signed = _sign_versioned_tx_sniper(retry_swap["swapTransaction"])
                    if retry_signed:
                        retry_sig, _ = await _rpc_send_transaction(retry_signed)
                        if retry_sig:
                            _log("INFO", f"[LIVE] SELL retry submitted for {pos.symbol}",
                                 {"sig": retry_sig[:16]})
                            retry_ok, retry_timeout = await _rpc_confirm_signature(retry_sig)
                            if retry_ok:
                                sig = retry_sig
                                confirmed = True
                                _log("INFO", f"[LIVE] SELL retry CONFIRMED ✓ {pos.symbol}")
                            elif retry_timeout:
                                remaining = await _rpc_get_token_balance(pubkey_str, pos.mint)
                                if remaining is not None and remaining < tokens_to_sell * 0.1:
                                    confirmed = True
                                    _log("INFO", f"[LIVE] SELL retry landed (wallet check) for {pos.symbol}")
            if not confirmed:
                _log("WARN", f"[LIVE] SELL retry also failed for {pos.symbol} — will try again next cycle")
                return None

    # ── Success — build ClosedTrade ───────────────────────────────────────
    sol_received = sol_out_lamports / 1e9
    pnl_sol = sol_received - entry_sol_adj
    pnl_pct = (sol_received / entry_sol_adj - 1) * 100 if entry_sol_adj > 0 else 0

    # Derive exit price from the actual SOL received
    exit_price = (
        pos.entry_price_usd * (sol_received / entry_sol_adj)
        if entry_sol_adj > 0 else pos.entry_price_usd
    )
    exit_mc = (
        pos.entry_mc_usd * (sol_received / entry_sol_adj)
        if entry_sol_adj > 0 else pos.entry_mc_usd
    )

    trade = ClosedTrade(
        id              = pos.id + ("_tp" if "take_profit" in exit_reason else "_sl"),
        mint            = pos.mint,
        symbol          = pos.symbol,
        strategy        = pos.strategy,
        entry_price_usd = pos.entry_price_usd,
        exit_price_usd  = exit_price,
        entry_mc_usd    = pos.entry_mc_usd,
        exit_mc_usd     = exit_mc,
        entry_sol       = entry_sol_adj,
        exit_sol        = sol_received,
        pnl_sol         = pnl_sol,
        pnl_pct         = pnl_pct,
        exit_reason     = exit_reason,
        entry_ts        = pos.entry_ts,
        exit_ts         = int(time.time() * 1000),
        simulated       = False,
        risk_score      = pos.risk_score,
    )

    _log("INFO", f"[LIVE] SELL CONFIRMED ✓ {pos.symbol} {pnl_pct:+.1f}%", {
        "sol_received": f"{sol_received:.4f}",
        "pnl_sol":      f"{pnl_sol:+.4f}",
        "sig":          sig,
        "solscan":      f"https://solscan.io/tx/{sig}",
    })
    return trade


# ── SOL price cache ───────────────────────────────────────────────────────────

_sol_price_cache: dict = {"price": 150.0, "ts": 0}
_SOL_PRICE_TTL = 60_000  # refresh every 60 seconds


def _get_sol_price_usd() -> float:
    """Return cached SOL/USD price. Refreshes from CoinGecko every 60s."""
    return _sol_price_cache.get("price", 150.0)


async def _refresh_sol_price() -> None:
    """Fetch SOL price from CoinGecko."""
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.get(
                "https://api.coingecko.com/api/v3/simple/price",
                params={"ids": "solana", "vs_currencies": "usd"},
            )
            if resp.status_code == 200:
                data = resp.json()
                price = data.get("solana", {}).get("usd", 0)
                if price > 0:
                    _sol_price_cache["price"] = float(price)
                    _sol_price_cache["ts"]    = int(time.time() * 1000)
    except Exception:
        pass  # use cached value


# ── Position management loop ──────────────────────────────────────────────────

async def _manage_positions(cfg: SniperConfig) -> None:
    """
    Check all open positions against current prices.
    Trigger stop-loss, take-profit, or moonbag trailing stop.
    """
    if not _state.open_positions:
        return

    # Fetch current prices for all open positions (batched — usually ≤ 5 mints)
    mint_list = list({p.mint for p in _state.open_positions})
    price_map:     dict[str, float] = {}
    liquidity_map: dict[str, float] = {}

    batch = await _fetch_dex_prices_batch(mint_list)
    for mint, info in batch.items():
        if info.get("price_usd", 0) > 0:
            price_map[mint]     = info["price_usd"]
        if info.get("liquidity_usd", 0) > 0:
            liquidity_map[mint] = info["liquidity_usd"]

    to_close: list[tuple[OpenPosition, str]] = []  # (pos, exit_reason)

    now_ms = int(time.time() * 1000)
    STALE_PRICE_MS  = 300_000  # close position if no price update for 5 minutes
    MOONBAG_GRACE_MS = 300_000  # don't trail-stop within 5 minutes of TP firing

    for pos in _state.open_positions:
        cur_price = price_map.get(pos.mint)

        if cur_price is None:
            # ── Stale price circuit breaker ────────────────────────────────
            # If we've had no price for 5 consecutive minutes, close at entry
            # to prevent positions from getting stuck on API failures.
            if pos.last_price_ts > 0 and (now_ms - pos.last_price_ts) > STALE_PRICE_MS:
                to_close.append((pos, "stale_price"))
                _log("WARN", f"Stale price close for {pos.symbol} — no data for 5+ min")
            else:
                _log("DEBUG", f"No price for {pos.symbol} — skipping position check")
            continue

        # Record successful price fetch
        pos.last_price_ts     = now_ms
        pos.current_price_usd = cur_price

        # Update peak for moonbag trailing
        if cur_price > pos.peak_price_usd:
            pos.peak_price_usd = cur_price
            asyncio.create_task(_async_db_upsert_position(pos))  # persist new peak

        change_pct = (cur_price / pos.entry_price_usd - 1) if pos.entry_price_usd > 0 else 0

        if pos.tp_hit:
            # ── Moonbag stage: trail below peak, with grace period ─────────
            # Don't trail-stop within 5 min of TP — avoids whipsaw on volatile candles.
            if pos.tp_hit_ts > 0 and (now_ms - pos.tp_hit_ts) < MOONBAG_GRACE_MS:
                continue
            trail_pct = (cur_price / pos.peak_price_usd - 1) if pos.peak_price_usd > 0 else 0
            if trail_pct <= -MOONBAG_TRAIL_PCT:
                to_close.append((pos, "moonbag_trail"))
                _log("INFO", f"Moonbag trail stop hit for {pos.symbol}: {trail_pct*100:.1f}% off peak")
            continue

        # --- Timeout exit ---
        # price_check_duration_ms overrides per-strategy timeout when > 0
        hold_ms = now_ms - pos.entry_ts
        if cfg.price_check_duration_ms > 0:
            timeout_ms = cfg.price_check_duration_ms
        else:
            timeout_ms = {"pregrad": 1_800_000, "survivor": 3_600_000, "mature": MATURE_TIMEOUT_MS}.get(
                pos.strategy, 3_600_000
            )
        if hold_ms > timeout_ms:
            to_close.append((pos, "timeout"))
            _log("INFO", f"Timeout exit for {pos.symbol} after {hold_ms//60000}min (limit {timeout_ms//60000}min)")
            continue

        # --- Hard stop-loss ---
        if change_pct <= -cfg.stop_loss_pct:
            to_close.append((pos, "stop_loss"))
            _log("INFO", f"Stop-loss hit for {pos.symbol}: {change_pct*100:.1f}%")
            continue

        # --- Take-profit ---
        if change_pct >= cfg.take_profit_pct:
            use_moonbag = cfg.enable_moonbag
            sell_pct = (1 - MOONBAG_PCT) if use_moonbag else 1.0
            if _state.is_simulation:
                trade = _paper_sell(pos, cur_price, sell_pct, "take_profit",
                                    True, cfg.slippage_pct, liquidity_map.get(pos.mint, 0.0))
            else:
                trade = await _live_sell(pos, "take_profit", sell_fraction=sell_pct,
                                        sell_slippage_pct=cfg.sell_slippage_pct)
            if trade is None:
                continue
            _record_closed_trade(trade)
            if use_moonbag:
                # Moonbag path: sell 75%, keep 25% trailing
                pos.tokens_held    = pos.tokens_held * MOONBAG_PCT
                pos.moonbag_tokens = pos.tokens_held
                pos.tp_hit         = True
                pos.tp_hit_ts      = now_ms
                pos.entry_sol     *= MOONBAG_PCT
                _log("INFO", f"Take-profit 75% on {pos.symbol}: {change_pct*100:.1f}%  moonbag left")
                asyncio.create_task(_async_db_save_trade(trade))
                asyncio.create_task(_async_db_upsert_position(pos))
                asyncio.create_task(_sync_trade_to_feedback(trade))
            else:
                # Full exit — no moonbag
                _state.open_positions.remove(pos)
                _recently_traded[pos.mint] = int(time.time() * 1000)
                _log("INFO", f"Take-profit 100% on {pos.symbol}: {change_pct*100:.1f}%")
                asyncio.create_task(_async_db_delete_position(pos.id))
                asyncio.create_task(_async_db_save_trade(trade))
                asyncio.create_task(_sync_trade_to_feedback(trade))
            continue

    # Execute closes
    for pos, reason in to_close:
        cur_price = price_map.get(pos.mint, pos.entry_price_usd)
        if _state.is_simulation:
            trade = _paper_sell(pos, cur_price, 1.0, reason, True,
                                cfg.slippage_pct, liquidity_map.get(pos.mint, 0.0))
        else:
            trade = await _live_sell(pos, reason, sell_fraction=1.0,
                                    sell_slippage_pct=cfg.sell_slippage_pct)
        if trade is None:
            # Live sell failed — stopped_reason already set; skip removal
            # so the position stays tracked (user must handle manually)
            continue
        _record_closed_trade(trade)
        _state.open_positions.remove(pos)
        _recently_traded[pos.mint] = int(time.time() * 1000)
        # Persist: delete open position, save closed trade, notify AI
        asyncio.create_task(_async_db_delete_position(pos.id))
        asyncio.create_task(_async_db_save_trade(trade))
        asyncio.create_task(_sync_trade_to_feedback(trade))


def _record_closed_trade(trade: ClosedTrade) -> None:
    _state.closed_trades.append(trade)
    _state.total_trades += 1
    if trade.pnl_sol > 0:
        _state.wins       += 1
    else:
        _state.losses     += 1
    _state.total_pnl_sol += trade.pnl_sol
    # Rolling window of recent P&L percentages (for adaptive filter tightening)
    _state.recent_trade_pnls.append(trade.pnl_pct)
    if len(_state.recent_trade_pnls) > 10:
        _state.recent_trade_pnls = _state.recent_trade_pnls[-10:]
    _log("INFO", f"Trade recorded: {trade.symbol} {trade.pnl_pct:+.1f}%  |  lifetime PnL: {_state.total_pnl_sol:+.4f} SOL")


def _passes_debug_sanity(c: SniperCandidate) -> tuple[bool, str]:
    """Lightweight gates for debug mode. Rejects un-tradeable garbage
    without applying the full survivor/mature filter stack."""
    mc = c.latest_mc_usd or c.mc_usd
    if mc < 5_000:
        return False, f"MC ${mc:,.0f} < $5k"
    if c.liquidity_usd < 2_000:
        return False, f"Liquidity ${c.liquidity_usd:,.0f} < $2k"
    if c.volume_5m_usd <= 0:
        return False, "Zero 5m volume"
    if 0 < c.buy_pressure_h1 < 0.30:
        return False, f"Buy pressure {c.buy_pressure_h1:.2f} < 0.30"
    if c.price_change_5m < -30:
        return False, f"5m crash {c.price_change_5m:.0f}%"
    return True, "ok"


# ── Candidate evaluation loop ─────────────────────────────────────────────────

async def _evaluate_candidates(cfg: SniperConfig) -> None:
    """
    Evaluate queued candidates and open new positions if criteria are met.
    Processes up to (max_positions - open_positions) candidates per cycle.
    """
    slots_available = cfg.max_positions - len(_state.open_positions)
    if slots_available <= 0:
        _log("DEBUG", f"No position slots available ({cfg.max_positions} max)")
        return

    if not _state.candidates:
        return

    # Deduplicate mints already held or recently traded
    held_mints  = {p.mint for p in _state.open_positions}
    cooldown_ts = int(time.time() * 1000) - _COOLDOWN_MS

    # ── Merge autonomous candidates with frontend-pushed candidates ───────────
    # Update age_seconds for autonomous candidates (was static at creation time)
    now_ms_age = int(time.time() * 1000)
    for c in _autonomous_candidates.values():
        if c.created_ts > 0:
            c.age_seconds = (now_ms_age - c.created_ts) // 1000

    # Frontend-pushed candidates take precedence (deduplicate by mint)
    frontend_mints = {c.mint for c in _state.candidates}
    autonomous_extras = [
        c for m, c in _autonomous_candidates.items()
        if m not in frontend_mints
    ]
    all_candidates = list(_state.candidates) + autonomous_extras

    candidates_to_check = [
        c for c in all_candidates
        if c.mint not in held_mints
        and _recently_traded.get(c.mint, 0) < cooldown_ts
    ]

    if not candidates_to_check:
        return

    _log("DEBUG", f"Evaluating {len(candidates_to_check)} candidates ({slots_available} slots)")

    # ── Adaptive filter tightening ────────────────────────────────────────────
    # If the last 5 trades averaged worse than -10% P&L, the market is unfavourable.
    # Temporarily tighten risk score and buy pressure thresholds for this cycle only.
    effective_max_risk     = cfg.max_risk_score
    effective_min_pressure = cfg.min_buy_pressure
    cold_market = (
        len(_state.recent_trade_pnls) >= 5
        and sum(_state.recent_trade_pnls[-5:]) / 5 < -10.0
    )
    if cold_market:
        effective_max_risk     = max(30.0, cfg.max_risk_score - 10)
        effective_min_pressure = min(0.65,  cfg.min_buy_pressure + 0.10)
        if _state.cycle_count % 10 == 0:
            avg5 = sum(_state.recent_trade_pnls[-5:]) / 5
            _log("WARN", f"Cold market detected (avg5 P&L {avg5:.1f}%) — filters tightened this cycle",
                 {"max_risk": effective_max_risk, "min_pressure": effective_min_pressure})

    # ── Backend enrichment ────────────────────────────────────────────────────
    # Frontend pushes basic WS data; DexScreener fields (liquidity, volume, buy
    # pressure, bot ratio, price changes) are often zero because enrichment only
    # happens on explicit UI selection.  Fetch them here for any candidate that
    # is missing critical filter data, caching for 30 s to avoid rate-limiting.
    now_ms = int(time.time() * 1000)
    ENRICH_TTL_MS = 30_000  # re-fetch at most once per 30 s per mint
    needs_enrich = [
        c.mint for c in candidates_to_check
        if (c.volume_h1_usd == 0 or c.liquidity_usd == 0)
        and (now_ms - c.enriched_at) > ENRICH_TTL_MS
    ]
    if needs_enrich:
        _log("DEBUG", f"Enriching {len(needs_enrich)} candidates via DexScreener")
        dex_data = await _fetch_dex_prices_batch(needs_enrich)
        # Build a lookup keyed by mint for O(1) apply
        for c in candidates_to_check:
            info = dex_data.get(c.mint)
            if not info:
                continue
            # Update price/MC (prefer freshest)
            if info.get("price_usd", 0) > 0:
                c.latest_price_usd = info["price_usd"]
            if info.get("mc_usd", 0) > 0:
                c.latest_mc_usd = info["mc_usd"]
            # Overwrite signal fields only when DexScreener returned real data
            if info.get("liquidity_usd", 0) > 0:
                c.liquidity_usd = info["liquidity_usd"]
            if info.get("volume_h1_usd", 0) > 0:
                c.volume_h1_usd = info["volume_h1_usd"]
            if info.get("volume_h6_usd", 0) > 0:
                c.volume_h6_usd = info["volume_h6_usd"]
            if info.get("price_change_h1", 0) != 0:
                c.price_change_h1 = info["price_change_h1"]
            if info.get("price_change_5m", 0) != 0:
                c.price_change_5m = info["price_change_5m"]
            # buy_pressure / bot_ratio: only override if frontend sent defaults
            if c.buy_pressure_h1 == 0.5:  # 0.5 = hardcoded fallback, not real data
                c.buy_pressure_h1 = info["buy_pressure_h1"]
            if c.bot_volume_ratio == 0:
                c.bot_volume_ratio = info["bot_volume_ratio"]
            c.enriched_at = now_ms

    # Propagate price/MC for candidates that already had data (no enrich needed)
    for c in candidates_to_check:
        if c.price_usd > 0 and c.latest_price_usd == 0:
            c.latest_price_usd = c.price_usd
        if c.mc_usd > 0 and c.latest_mc_usd == 0:
            c.latest_mc_usd = c.mc_usd

    bought_count = 0
    rejection_reasons: dict[str, int] = {}   # reason → count (for compact log)

    # ── Debug bypass: skip heavy filters, apply lightweight sanity gates ────
    if cfg.bypass_filters:
        mode = "LIVE" if not _state.is_simulation else "PAPER"
        _log("WARN", f"[DEBUG:{mode}] Filter bypass active — buying first {slots_available} "
             f"candidates passing sanity checks")
        debug_rejected = 0
        for c in candidates_to_check:
            if bought_count >= slots_available:
                break
            if _state.stopped_reason:
                break
            price = c.latest_price_usd or c.price_usd
            if price <= 0:
                continue
            if not (c.latest_mc_usd or c.mc_usd):
                continue
            # Lightweight sanity — reject un-tradeable garbage
            ok, reason = _passes_debug_sanity(c)
            if not ok:
                debug_rejected += 1
                continue
            # Use live execution when not in simulation mode
            if _state.is_simulation:
                pos = _paper_buy(c, cfg, "survivor")
            else:
                pos = await _live_buy(c, cfg, "survivor")
            if pos:
                _state.open_positions.append(pos)
                asyncio.create_task(_async_db_upsert_position(pos))
                bought_count += 1
                _log("INFO", f"[DEBUG:{mode}] Opened position #{len(_state.open_positions)}/{cfg.max_positions} {c.symbol}")
        if debug_rejected > 0:
            _log("INFO", f"[DEBUG:{mode}] Sanity-rejected {debug_rejected} candidates")
        return

    for c in candidates_to_check:
        if bought_count >= slots_available:
            break

        # Determine which strategy applies.
        # Use adaptively-tightened thresholds when cold_market is detected.
        eval_cfg = (
            _dc_replace(cfg, max_risk_score=effective_max_risk, min_buy_pressure=effective_min_pressure)
            if cold_market else cfg
        )

        strategy_matches: list[str] = []
        if eval_cfg.strategy in ("survivor", "both"):
            ok, reason = _passes_survivor_filter(c, eval_cfg)
            if ok:
                strategy_matches.append("survivor")
            else:
                # Collapse first clause of reason into a bucket key
                bucket = reason.split(" ")[0]
                rejection_reasons[bucket] = rejection_reasons.get(bucket, 0) + 1

        if eval_cfg.strategy in ("pregrad", "both"):
            ok, reason = _passes_pregrad_filter(c, eval_cfg)
            if ok:
                strategy_matches.append("pregrad")
            else:
                bucket = reason.split(" ")[0]
                rejection_reasons[bucket] = rejection_reasons.get(bucket, 0) + 1

        if eval_cfg.strategy == "mature":
            ok, reason = _passes_mature_filter(c, eval_cfg)
            if ok:
                strategy_matches.append("mature")
            else:
                bucket = reason.split(" ")[0]
                rejection_reasons[bucket] = rejection_reasons.get(bucket, 0) + 1

        if not strategy_matches:
            continue

        # Use best matching strategy
        strategy = strategy_matches[0]
        if _state.is_simulation:
            pos = _paper_buy(c, cfg, strategy)
        else:
            pos = await _live_buy(c, cfg, strategy)
        if pos:
            _state.open_positions.append(pos)
            asyncio.create_task(_async_db_upsert_position(pos))  # persist new position
            bought_count += 1
            _log("INFO", f"Opened position #{len(_state.open_positions)}/{cfg.max_positions} [{strategy}] {c.symbol}")

            if bought_count >= slots_available:
                break
        # Check if live buy triggered a stop (e.g. timeout)
        if _state.stopped_reason:
            break

    # Log a single compact rejection summary instead of one line per token
    if rejection_reasons and bought_count == 0:
        summary = ", ".join(f"{k}×{v}" for k, v in sorted(rejection_reasons.items(), key=lambda x: -x[1]))
        _log("DEBUG", f"All {len(candidates_to_check)} candidates filtered — top reasons: {summary}")


# ── Autonomous token feed ──────────────────────────────────────────────────────


def _token_event_to_candidate(event: "_TokenEvent") -> "SniperCandidate":
    """
    Convert a pump_feed TokenEvent into a minimal SniperCandidate.
    DexScreener fields are all zero — the backend enrichment step in
    _evaluate_candidates() will populate them once the token is old enough.
    """
    now_ms = int(time.time() * 1000)
    age_sec = max(0, (now_ms - event.created_ts) // 1000)

    # Approximate MC from bonding curve reserves.
    # v_sol_in_curve is in lamports; v_tokens_in_curve is in token base units.
    # Simple proxy: (SOL in curve) × SOL_price / total_supply_fraction
    # We don't have SOL price here, so use a placeholder. Enrichment will correct it.
    mc_estimate = 0.0
    if event.v_sol_in_curve > 0 and event.market_cap_sol > 0:
        mc_estimate = event.market_cap_sol * _get_sol_price_usd()

    return SniperCandidate(
        mint             = event.mint,
        symbol           = event.symbol or "???",
        name             = event.name   or "",
        mc_usd           = mc_estimate,
        price_usd        = 0.0,
        volume_5m_usd    = 0.0,
        volume_h1_usd    = 0.0,
        volume_h6_usd    = 0.0,
        bot_volume_ratio = 0.0,
        holder_count     = 0,
        liquidity_usd    = 0.0,
        age_seconds      = age_sec,
        risk_score       = 80.0,   # conservative default; enrichment may update via frontend
        mint_revoked     = False,
        mint_revoked_known = False,  # Helius not queried at this stage
        has_socials      = bool(event.uri),  # URI = IPFS metadata likely has socials
        lp_locked        = False,
        dev_hold_pct     = 0.0,
        price_change_5m  = 0.0,
        price_change_h1  = 0.0,
        buy_pressure_h1  = 0.5,
        created_ts       = event.created_ts,
    )


async def _run_autonomous_feed() -> None:
    """
    Subscribe to the pump_feed event queue and accumulate new tokens as
    SniperCandidate objects. The evaluation loop merges these with frontend-
    pushed candidates so the bot can trade without the UI being open.

    Tokens are held until older than SURVIVOR_MAX_AGE_SEC + 5-minute buffer,
    then pruned. DexScreener enrichment happens in _evaluate_candidates().
    """
    global _autonomous_candidates
    q = _pump_subscribe()
    MAX_AGE_MS = (SURVIVOR_MAX_AGE_SEC + 300) * 1000  # prune buffer

    _log("INFO", "Autonomous feed subscribed to pump_feed")

    while _state.is_running:
        try:
            event: "_TokenEvent" = await asyncio.wait_for(q.get(), timeout=1.0)

            # Skip mints already held or on cooldown
            held = {p.mint for p in _state.open_positions}
            if event.mint in held or event.mint in _recently_traded:
                continue

            # Add to pool (overwrites if same mint arrives again with fresher data)
            _autonomous_candidates[event.mint] = _token_event_to_candidate(event)

        except asyncio.TimeoutError:
            # Prune stale candidates once per second (on every timeout)
            now_ms = int(time.time() * 1000)
            _autonomous_candidates = {
                m: c for m, c in _autonomous_candidates.items()
                if c.created_ts == 0 or (now_ms - c.created_ts) < MAX_AGE_MS
            }

        except asyncio.CancelledError:
            break
        except Exception as exc:
            _log("DEBUG", f"Autonomous feed error (non-fatal): {exc}")

    _log("INFO", "Autonomous feed stopped")


# ── Main bot loop ─────────────────────────────────────────────────────────────

async def _run_sniper(cfg: SniperConfig) -> None:
    """Main async loop: manage positions → evaluate candidates → sleep."""
    global _task

    # is_running already set by start_sniper() — preserve it
    live = _is_live()
    _state.is_simulation      = not live
    _state.cycle_count        = 0
    _state.consecutive_errors = 0
    _state.stopped_reason     = None
    _state.error              = None

    mode = "LIVE" if live else "PAPER"
    _log("INFO", f"Sniper started [{mode}] | strategy={cfg.strategy} | bypass_filters={cfg.bypass_filters}", {
        "VITE_SOLANA_CLUSTER": os.environ.get("VITE_SOLANA_CLUSTER", ""),
        "VITE_TRADING_MODE":   os.environ.get("VITE_TRADING_MODE", ""),
    })
    _log("INFO", f"Sniper config | simulation={_state.is_simulation}", {
        "position_sol":     cfg.position_sol,
        "stop_loss_pct":    cfg.stop_loss_pct,
        "take_profit_pct":  cfg.take_profit_pct,
        "max_positions":    cfg.max_positions,
        "interval_ms":      cfg.interval_ms,
    })

    # Refresh SOL price immediately
    await _refresh_sol_price()

    try:
        while _state.is_running:
            cycle_start = time.time()
            _state.cycle_count += 1

            try:
                # Periodically refresh SOL price
                if _state.cycle_count % 12 == 0:
                    await _refresh_sol_price()

                # Phase 1: manage existing positions (stop-loss / TP / trailing)
                await _manage_positions(cfg)

                # Phase 2: evaluate new candidates
                await _evaluate_candidates(cfg)

                _state.consecutive_errors = 0

                # ── Daily loss limit circuit breaker ─────────────────────────
                if cfg.daily_loss_limit_sol < 0:
                    session_pnl = _state.total_pnl_sol - _state.session_start_pnl_sol
                    if session_pnl <= cfg.daily_loss_limit_sol:
                        _state.stopped_reason = (
                            f"Daily loss limit reached: {session_pnl:+.4f} SOL"
                            f" (limit {cfg.daily_loss_limit_sol:+.4f} SOL)"
                        )
                        _log("WARN", _state.stopped_reason)
                        break

            except asyncio.CancelledError:
                raise
            except Exception as exc:
                _state.consecutive_errors += 1
                _log("ERROR", f"Cycle error #{_state.consecutive_errors}: {exc}")
                if _state.consecutive_errors >= 15:
                    _state.error        = str(exc)
                    _state.stopped_reason = f"Too many errors: {exc}"
                    break

            # Sleep for remainder of interval
            # Use price_check_interval_ms when positions are open (faster TP/SL checks),
            # fall back to interval_ms when scanning for new entries only.
            cycle_interval = cfg.interval_ms
            if _state.open_positions and cfg.price_check_interval_ms > 0:
                cycle_interval = cfg.price_check_interval_ms
            elapsed_ms = (time.time() - cycle_start) * 1000
            sleep_ms   = max(0, cycle_interval - elapsed_ms)
            await asyncio.sleep(sleep_ms / 1000)

    except asyncio.CancelledError:
        _log("INFO", "Sniper task cancelled")
    finally:
        _state.is_running = False
        _state.phase = "idle" if hasattr(_state, "phase") else None
        _log("INFO", f"Sniper stopped. Cycles: {_state.cycle_count}. PnL: {_state.total_pnl_sol:+.4f} SOL")


# ── Public API ────────────────────────────────────────────────────────────────

async def start_sniper(config_dict: dict) -> dict:
    """Start the sniper with the given config. Returns immediately (async loop in background)."""
    global _task

    if _state.is_running:
        return {"ok": False, "error": "Sniper already running"}

    cfg = SniperConfig(
        strategy         = config_dict.get("strategy", "survivor"),
        position_sol     = float(config_dict.get("position_sol", DEFAULT_POSITION_SOL)),
        stop_loss_pct    = float(config_dict.get("stop_loss_pct", DEFAULT_STOP_LOSS_PCT)),
        take_profit_pct  = float(config_dict.get("take_profit_pct", DEFAULT_TAKE_PROFIT_PCT)),
        max_positions    = int(config_dict.get("max_positions", MAX_OPEN_POSITIONS)),
        max_bot_ratio    = float(config_dict.get("max_bot_ratio", MAX_BOT_VOLUME_RATIO)),
        min_holder_count = int(config_dict.get("min_holder_count", MIN_HOLDER_COUNT)),
        max_risk_score   = float(config_dict.get("max_risk_score", MAX_RISK_SCORE)),
        min_liquidity_usd= float(config_dict.get("min_liquidity_usd", MIN_LIQUIDITY_USD)),
        interval_ms      = int(config_dict.get("interval_ms", 5_000)),
        require_revoked_mint = bool(config_dict.get("require_revoked_mint", True)),
        mc_min_usd           = float(config_dict.get("mc_min_usd",       SURVIVOR_MC_LOW_USD)),
        mc_max_usd           = float(config_dict.get("mc_max_usd",       SURVIVOR_MC_HIGH_USD)),
        min_age_seconds      = int(config_dict.get("min_age_seconds",    SURVIVOR_MIN_AGE_SEC)),
        max_age_seconds      = int(config_dict.get("max_age_seconds",    SURVIVOR_MAX_AGE_SEC)),
        min_buy_pressure        = float(config_dict.get("min_buy_pressure",        0.45)),
        slippage_pct            = float(config_dict.get("slippage_pct",            0.02)),
        min_volume_h1_usd       = float(config_dict.get("min_volume_h1_usd",       MATURE_MIN_VOL_H1)),
        min_h1_volume_survivor  = float(config_dict.get("min_h1_volume_survivor",  2_000.0)),
        max_h1_dump_pct         = float(config_dict.get("max_h1_dump_pct",        -25.0)),
        daily_loss_limit_sol    = float(config_dict.get("daily_loss_limit_sol",   -0.5)),
        price_check_interval_ms = int(config_dict.get("price_check_interval_ms",  5_000)),
        price_check_duration_ms = int(config_dict.get("price_check_duration_ms",  0)),
        sell_slippage_pct       = float(config_dict.get("sell_slippage_pct",      0.25)),
        bypass_filters          = bool(config_dict.get("bypass_filters",          False)),
        enable_moonbag          = bool(config_dict.get("enable_moonbag",          True)),
    )
    _state.config                = config_dict
    _state.session_start_pnl_sol = _state.total_pnl_sol  # snapshot for daily loss limit
    _state.is_running            = True  # set synchronously so status reads reflect it immediately

    # ── Restore persisted state from DB ───────────────────────────────────────
    try:
        db = SessionLocal()
        try:
            open_rows = db.query(_SPModel).all()
            for row in open_rows:
                _state.open_positions.append(OpenPosition(
                    id              = row.id,
                    mint            = row.mint,
                    symbol          = row.symbol,
                    strategy        = row.strategy,
                    entry_price_usd = row.entry_price_usd,
                    entry_mc_usd    = row.entry_mc_usd,
                    entry_sol       = row.entry_sol,
                    entry_ts        = row.entry_ts,
                    tokens_held     = row.tokens_held,
                    peak_price_usd  = row.peak_price_usd,
                    tp_hit          = bool(row.tp_hit),
                    moonbag_tokens  = row.moonbag_tokens,
                    risk_score      = row.risk_score,
                ))

            # Rebuild closed trade history and aggregate stats from DB
            trade_rows = (
                db.query(_STModel)
                .order_by(_STModel.exit_ts.desc())
                .limit(100)
                .all()
            )
            for row in reversed(trade_rows):
                _state.closed_trades.append(ClosedTrade(
                    id              = row.id,
                    mint            = row.mint,
                    symbol          = row.symbol,
                    strategy        = row.strategy,
                    entry_price_usd = row.entry_price_usd,
                    exit_price_usd  = row.exit_price_usd,
                    entry_mc_usd    = row.entry_mc_usd,
                    exit_mc_usd     = row.exit_mc_usd,
                    entry_sol       = row.entry_sol,
                    exit_sol        = row.exit_sol,
                    pnl_sol         = row.pnl_sol,
                    pnl_pct         = row.pnl_pct,
                    exit_reason     = row.exit_reason,
                    entry_ts        = row.entry_ts,
                    exit_ts         = row.exit_ts,
                    simulated       = bool(row.simulated),
                    risk_score      = row.risk_score,
                ))

            all_trades = db.query(_STModel).all()
            _state.total_trades  = len(all_trades)
            _state.wins          = sum(1 for t in all_trades if t.pnl_sol > 0)
            _state.losses        = sum(1 for t in all_trades if t.pnl_sol <= 0)
            _state.total_pnl_sol = sum(t.pnl_sol for t in all_trades)

            if open_rows:
                _log("INFO", f"Restored {len(open_rows)} open position(s) from DB")
        finally:
            db.close()
    except Exception as exc:
        _log("WARN", f"State restore from DB failed (non-fatal): {exc}")

    # asyncio.create_task() works because this is an async function called from
    # an async FastAPI endpoint — we're already inside the event loop.
    _task = asyncio.create_task(_run_sniper(cfg))
    # Autonomous feed: subscribe to pump_feed so bot works without the frontend tab open
    global _feed_task
    _feed_task = asyncio.create_task(_run_autonomous_feed())

    return {"ok": True, "message": f"Sniper started | strategy={cfg.strategy}"}


async def stop_sniper() -> dict:
    """Stop the sniper gracefully."""
    global _task, _feed_task
    _state.is_running     = False
    _state.stopped_reason = "manual_stop"
    if _task and not _task.done():
        _task.cancel()
    if _feed_task and not _feed_task.done():
        _feed_task.cancel()
    _log("INFO", "Sniper stopped by user")
    return {
        "ok":            True,
        "total_trades":  _state.total_trades,
        "wins":          _state.wins,
        "losses":        _state.losses,
        "total_pnl_sol": _state.total_pnl_sol,
    }


async def reset_sniper() -> dict:
    """Stop the sniper and clear all state (memory + DB)."""
    global _state, _trade_counter, _recently_traded
    await stop_sniper()
    _state           = _SniperState()
    _trade_counter   = 0
    _recently_traded = {}
    _LOG_BUFFER.clear()
    # Clear persisted DB state
    try:
        db = SessionLocal()
        try:
            db.query(_SPModel).delete()
            db.query(_STModel).delete()
            db.commit()
            _log("INFO", "Sniper DB tables cleared on reset")
        finally:
            db.close()
    except Exception as exc:
        _log("WARN", f"DB clear on reset failed (non-fatal): {exc}")
    return {"ok": True, "message": "Sniper reset"}


def update_candidates(candidates_raw: list[dict]) -> dict:
    """
    Accept a list of token candidates from the frontend scanner.
    The frontend pushes this every poll cycle.
    """
    candidates: list[SniperCandidate] = []
    for raw in candidates_raw:
        try:
            c = SniperCandidate(
                mint             = raw["mint"],
                symbol           = raw.get("symbol", "???"),
                name             = raw.get("name", ""),
                mc_usd           = float(raw.get("mc_usd", 0)),
                price_usd        = float(raw.get("price_usd", 0)),
                volume_5m_usd    = float(raw.get("volume_5m_usd", 0)),
                volume_h1_usd    = float(raw.get("volume_h1_usd", 0)),
                volume_h6_usd    = float(raw.get("volume_h6_usd", 0)),
                bot_volume_ratio = float(raw.get("bot_volume_ratio", 0)),
                holder_count     = int(raw.get("holder_count", 0)),
                liquidity_usd    = float(raw.get("liquidity_usd", 0)),
                age_seconds      = int(raw.get("age_seconds", 0)),
                risk_score       = float(raw.get("risk_score", 100)),
                mint_revoked       = bool(raw.get("mint_revoked", False)),
                mint_revoked_known = bool(raw.get("mint_revoked_known", False)),
                has_socials        = bool(raw.get("has_socials", False)),
                lp_locked        = bool(raw.get("lp_locked", False)),
                dev_hold_pct     = float(raw.get("dev_hold_pct", 0)),
                price_change_5m  = float(raw.get("price_change_5m", 0)),
                price_change_h1  = float(raw.get("price_change_h1", 0)),
                buy_pressure_h1  = float(raw.get("buy_pressure_h1", 0.5)),
            )
            candidates.append(c)
        except (KeyError, ValueError, TypeError) as exc:
            _log("WARN", f"Skipping malformed candidate: {exc}")

    _state.candidates = candidates
    _log("DEBUG", f"Candidates updated: {len(candidates)} tokens")
    return {"ok": True, "count": len(candidates)}
