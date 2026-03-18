"""
bot.py
------
FastAPI router for the autonomous bot endpoints.

Endpoints:
  POST /api/bot/trades/sync  — frontend syncs its localStorage paper trades to the DB
  GET  /api/bot/trades       — retrieve trade history (query params: status, limit)
  GET  /api/bot/stats        — aggregate P&L stats
  GET  /api/bot/status       — simple health/status check (is_paper flag)

These endpoints are purely informational / persistence — they do NOT
trigger any Solana transactions.  Real trade execution lives in the
frontend (Stage 3, requires VITE_TRADING_MODE=LIVE).
"""

from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from ..db.database import get_db
from ..services.trade_logger import upsert_trade, get_trades, get_stats, BotTrade

router = APIRouter()


# ── Pydantic schemas ───────────────────────────────────────────────────────

class PaperTradeIn(BaseModel):
    model_config = {"protected_namespaces": ()}

    trade_id:         str
    mint:             str
    coin_name:        str
    coin_symbol:      str
    entry_price:      float
    entry_mcap:       float
    paper_sol_amount: float = 0.1
    entry_timestamp:  float          # JS ms
    entry_reason:     Optional[str]  = None
    risk_score:       Optional[float] = None
    sl_price:         Optional[float] = None
    tp_price:         Optional[float] = None
    sl_mcap:          Optional[float] = None
    tp_mcap:          Optional[float] = None
    status:           str            = "open"
    close_price:      Optional[float] = None
    close_mcap:       Optional[float] = None
    close_timestamp:  Optional[float] = None
    pnl_sol:          Optional[float] = None
    pnl_pct:          Optional[float] = None
    is_paper:         bool           = True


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


# ── Routes ─────────────────────────────────────────────────────────────────

@router.post("/bot/trades/sync", tags=["bot"])
def sync_trades(body: SyncBatchIn, db: Session = Depends(get_db)):
    """Sync paper trades from frontend localStorage to the SQLite DB."""
    saved = 0
    for trade_in in body.trades:
        upsert_trade(db, trade_in.model_dump())
        saved += 1
    return {"synced": saved}


@router.get("/bot/trades", tags=["bot"])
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


@router.get("/bot/stats", tags=["bot"])
def bot_stats(db: Session = Depends(get_db)):
    """Return aggregate P&L stats for paper trades."""
    return get_stats(db, is_paper=True)


@router.get("/bot/status", tags=["bot"])
def bot_status():
    """Simple status check — confirms the bot API is available."""
    return {
        "status":   "ok",
        "mode":     "paper",
        "service":  "desktopcoin-bot",
    }
