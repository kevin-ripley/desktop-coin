"""
bot.py
------
FastAPI router for the autonomous bot endpoints.

Arbitrage bot control:
  GET  /api/bot/pubkey        — return the bot's public key (safe to expose)
  GET  /api/bot/status        — return the current bot state
  POST /api/bot/start         — start the bot with the given config
  POST /api/bot/stop          — stop the bot gracefully
  POST /api/bot/reset         — stop and clear all history

Paper trade persistence:
  POST /api/bot/trades/sync   — frontend syncs its localStorage paper trades to the DB
  GET  /api/bot/trades        — retrieve trade history (query params: status, limit)
  GET  /api/bot/stats         — aggregate P&L stats
"""

from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from ..db.database import get_db
from ..db.models import SpreadObservation
from ..services import bot_service
from ..services.bot_service import get_logs
from ..services.bot_keypair import get_public_key_str
from ..services.trade_logger import upsert_trade, get_trades, get_stats, BotTrade

router = APIRouter(prefix="/api/bot", tags=["bot"])


# ── Arbitrage bot request schema ────────────────────────────────────────────

class StartBotRequest(BaseModel):
    # Strategy
    strategy:                 str        = "crossdex"   # 'roundtrip' | 'crossdex' | 'lst'

    # Trading pair (roundtrip)
    input_mint:               str        = bot_service.SOL_MINT
    output_mint:              str        = bot_service.USDC_MINT
    input_amount_sol:         float      = 0.05

    # Cross-DEX / LST
    target_mints:             list[str]  = []
    max_targets_per_cycle:    int        = 10
    min_spread_pct:           float      = 0.5
    max_spread_pct:           float      = 30.0

    # Execution
    slippage_bps:             int        = 50
    dynamic_slippage_max_bps: int        = 500
    priority_fee_level:       str        = "medium"
    min_profit_lamports:      int        = 1_000
    max_price_impact_pct:     float      = 1.0
    min_pool_depth_sol:       float      = 5.0
    min_sol_reserve_lamports: int        = 50_000
    max_consecutive_errors:   int        = 10
    tp_lamports:              int        = 0
    sl_lamports:              int        = 0
    use_jito:                 bool       = False
    interval_ms:              int        = 4_000


class UpdateTargetsRequest(BaseModel):
    mints: list[str]


# ── Paper trade schemas ─────────────────────────────────────────────────────

class PaperTradeIn(BaseModel):
    model_config = {"protected_namespaces": ()}

    trade_id:         str
    mint:             str
    coin_name:        str
    coin_symbol:      str
    entry_price:      float
    entry_mcap:       float
    paper_sol_amount: float          = 0.1
    entry_timestamp:  float
    entry_reason:     Optional[str]   = None
    risk_score:       Optional[float] = None
    sl_price:         Optional[float] = None
    tp_price:         Optional[float] = None
    sl_mcap:          Optional[float] = None
    tp_mcap:          Optional[float] = None
    status:           str             = "open"
    close_price:      Optional[float] = None
    close_mcap:       Optional[float] = None
    close_timestamp:  Optional[float] = None
    pnl_sol:          Optional[float] = None
    pnl_pct:          Optional[float] = None
    is_paper:         bool            = True


class SyncBatchIn(BaseModel):
    trades: list[PaperTradeIn]


class TradeOut(BaseModel):
    model_config = {"protected_namespaces": ()}

    trade_id:         str
    mint:             str
    coin_name:        str
    coin_symbol:      str
    entry_price:      float
    entry_mcap:       float
    paper_sol_amount: float
    entry_reason:     Optional[str]
    risk_score:       Optional[float]
    sl_mcap:          Optional[float]
    tp_mcap:          Optional[float]
    status:           str
    close_price:      Optional[float]
    close_mcap:       Optional[float]
    pnl_sol:          Optional[float]
    pnl_pct:          Optional[float]
    is_paper:         bool


def _to_out(t: BotTrade) -> TradeOut:
    return TradeOut(
        trade_id         = t.trade_id,
        mint             = t.mint,
        coin_name        = t.coin_name,
        coin_symbol      = t.coin_symbol,
        entry_price      = t.entry_price,
        entry_mcap       = t.entry_mcap,
        paper_sol_amount = t.paper_sol_amount,
        entry_reason     = t.entry_reason,
        risk_score       = t.risk_score,
        sl_mcap          = t.sl_mcap,
        tp_mcap          = t.tp_mcap,
        status           = t.status,
        close_price      = t.close_price,
        close_mcap       = t.close_mcap,
        pnl_sol          = t.pnl_sol,
        pnl_pct          = t.pnl_pct,
        is_paper         = t.is_paper,
    )


# ── Arbitrage bot endpoints ─────────────────────────────────────────────────

@router.get("/pubkey")
async def get_pubkey() -> dict:
    """Return the bot's Solana public key. Fund this address before going live."""
    return {"public_key": get_public_key_str()}


@router.get("/status")
async def get_status() -> dict:
    """Return the full current bot state including round-trip history."""
    return bot_service.get_state()


@router.post("/start")
async def start_bot(req: StartBotRequest) -> dict:
    """Start the bot with the provided configuration."""
    return await bot_service.start_bot(req.model_dump())


@router.post("/stop")
async def stop_bot() -> dict:
    """Stop the running bot gracefully."""
    return await bot_service.stop_bot()


@router.post("/reset")
async def reset_bot() -> dict:
    """Stop the bot and clear all round-trip history."""
    return await bot_service.reset_bot()


@router.get("/logs")
async def get_bot_logs(limit: int = 200) -> dict:
    """Return the most recent diagnostic log entries from the bot (newest first)."""
    if limit > 500:
        raise HTTPException(status_code=400, detail="limit max 500")
    return {"logs": get_logs(limit)}


@router.patch("/targets")
async def update_targets(req: UpdateTargetsRequest) -> dict:
    """
    Live-update the target mint list while the bot is running.
    The pump.fun feed calls this to push the top-volume tokens each scan cycle.
    """
    return bot_service.update_targets(req.mints)


# ── Spread history endpoint (7B) ────────────────────────────────────────────

@router.get("/spread-history")
def spread_history(
    mint:  Optional[str] = None,
    hours: int = 24,
    limit: int = 500,
    db: Session = Depends(get_db),
) -> dict:
    """Return recent SpreadObservation rows, optionally filtered by mint and time window."""
    import time as _time
    if hours < 1 or hours > 168:
        raise HTTPException(status_code=400, detail="hours must be 1–168")
    if limit > 2000:
        raise HTTPException(status_code=400, detail="limit max 2000")

    cutoff_ms = int(_time.time() * 1000) - (hours * 3_600_000)
    q = db.query(SpreadObservation).filter(SpreadObservation.observed_at >= cutoff_ms)
    if mint:
        q = q.filter(SpreadObservation.mint == mint)
    rows = q.order_by(SpreadObservation.observed_at.desc()).limit(limit).all()

    return {
        "count": len(rows),
        "hours": hours,
        "observations": [
            {
                "id":           row.id,
                "mint":         row.mint,
                "observed_at":  row.observed_at,
                "spread_pct":   row.spread_pct,
                "net_pct":      row.net_pct,
                "was_executed": bool(row.was_executed),
            }
            for row in rows
        ],
    }


# ── Paper trade persistence endpoints ──────────────────────────────────────

@router.post("/trades/sync")
def sync_trades(body: SyncBatchIn, db: Session = Depends(get_db)):
    """Sync paper trades from frontend localStorage to the SQLite DB."""
    saved = 0
    for trade_in in body.trades:
        upsert_trade(db, trade_in.model_dump())
        saved += 1
    return {"synced": saved}


@router.get("/trades")
def list_trades(
    status: Optional[str] = None,
    limit: int = 100,
    db: Session = Depends(get_db),
):
    """Return paper trade history."""
    if limit > 500:
        raise HTTPException(status_code=400, detail="limit max 500")
    trades = get_trades(db, limit=limit, status=status, is_paper=True)
    return {"trades": [_to_out(t) for t in trades]}


@router.get("/stats")
def bot_stats(db: Session = Depends(get_db)):
    """Return aggregate P&L stats for paper trades."""
    return get_stats(db, is_paper=True)
