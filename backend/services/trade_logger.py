"""
trade_logger.py
---------------
SQLite trade log for the autonomous bot (paper + future live trades).

Schema mirrors the frontend PaperTrade interface so the backend can serve
trade history even if localStorage is cleared.
"""

from __future__ import annotations

from datetime import datetime
from typing import Optional

from sqlalchemy import (
    Boolean,
    Column,
    DateTime,
    Float,
    Integer,
    String,
    Text,
    func,
)
from sqlalchemy.orm import Session

from ..db.database import Base


# ── ORM Model ──────────────────────────────────────────────────────────────

class BotTrade(Base):
    __tablename__ = "bot_trades"

    id               = Column(Integer, primary_key=True, autoincrement=True)
    trade_id         = Column(String(64),  unique=True, nullable=False, index=True)  # frontend id
    mint             = Column(String(64),  nullable=False, index=True)
    coin_name        = Column(String(128), nullable=False)
    coin_symbol      = Column(String(32),  nullable=False)

    # Entry
    entry_price      = Column(Float, nullable=False)
    entry_mcap       = Column(Float, nullable=False)
    paper_sol_amount = Column(Float, nullable=False, default=0.1)
    entry_timestamp  = Column(DateTime, nullable=False)
    entry_reason     = Column(Text, nullable=True)
    risk_score       = Column(Float, nullable=True)

    # Levels
    sl_price         = Column(Float, nullable=True)
    tp_price         = Column(Float, nullable=True)
    sl_mcap          = Column(Float, nullable=True)
    tp_mcap          = Column(Float, nullable=True)

    # Close
    status           = Column(String(32), nullable=False, default="open")
    close_price      = Column(Float, nullable=True)
    close_mcap       = Column(Float, nullable=True)
    close_timestamp  = Column(DateTime, nullable=True)

    # P&L
    pnl_sol          = Column(Float, nullable=True)
    pnl_pct          = Column(Float, nullable=True)

    is_paper         = Column(Boolean, nullable=False, default=True)
    created_at       = Column(DateTime, server_default=func.now())


# ── Service functions ──────────────────────────────────────────────────────

def upsert_trade(db: Session, trade_data: dict) -> BotTrade:
    """Insert or update a trade record (keyed on trade_id)."""
    trade = db.query(BotTrade).filter_by(trade_id=trade_data["trade_id"]).first()
    if trade is None:
        trade = BotTrade()
        db.add(trade)

    trade.trade_id         = trade_data["trade_id"]
    trade.mint             = trade_data["mint"]
    trade.coin_name        = trade_data.get("coin_name", "")
    trade.coin_symbol      = trade_data.get("coin_symbol", "")
    trade.entry_price      = trade_data.get("entry_price", 0.0)
    trade.entry_mcap       = trade_data.get("entry_mcap", 0.0)
    trade.paper_sol_amount = trade_data.get("paper_sol_amount", 0.1)
    trade.entry_timestamp  = _parse_ts(trade_data.get("entry_timestamp"))
    trade.entry_reason     = trade_data.get("entry_reason")
    trade.risk_score       = trade_data.get("risk_score")
    trade.sl_price         = trade_data.get("sl_price")
    trade.tp_price         = trade_data.get("tp_price")
    trade.sl_mcap          = trade_data.get("sl_mcap")
    trade.tp_mcap          = trade_data.get("tp_mcap")
    trade.status           = trade_data.get("status", "open")
    trade.close_price      = trade_data.get("close_price")
    trade.close_mcap       = trade_data.get("close_mcap")
    trade.close_timestamp  = _parse_ts(trade_data.get("close_timestamp"))
    trade.pnl_sol          = trade_data.get("pnl_sol")
    trade.pnl_pct          = trade_data.get("pnl_pct")
    trade.is_paper         = trade_data.get("is_paper", True)

    db.commit()
    db.refresh(trade)
    return trade


def get_trades(
    db: Session,
    limit: int = 100,
    status: Optional[str] = None,
    is_paper: Optional[bool] = True,
) -> list[BotTrade]:
    q = db.query(BotTrade)
    if status:
        q = q.filter(BotTrade.status == status)
    if is_paper is not None:
        q = q.filter(BotTrade.is_paper == is_paper)
    return q.order_by(BotTrade.entry_timestamp.desc()).limit(limit).all()


def get_stats(db: Session, is_paper: bool = True) -> dict:
    trades = get_trades(db, limit=10_000, is_paper=is_paper)
    closed = [t for t in trades if t.status != "open"]
    wins   = [t for t in closed if (t.pnl_pct or 0) > 0]

    total_pnl_sol = sum(t.pnl_sol or 0 for t in closed)
    avg_pnl_pct   = (
        sum(t.pnl_pct or 0 for t in closed) / len(closed)
        if closed else 0.0
    )

    return {
        "total_trades":  len(trades),
        "open_trades":   sum(1 for t in trades if t.status == "open"),
        "closed_trades": len(closed),
        "win_trades":    len(wins),
        "loss_trades":   len(closed) - len(wins),
        "win_rate":      len(wins) / len(closed) if closed else 0.0,
        "total_pnl_sol": total_pnl_sol,
        "avg_pnl_pct":   avg_pnl_pct,
    }


# ── Private ────────────────────────────────────────────────────────────────

def _parse_ts(ts) -> Optional[datetime]:
    if ts is None:
        return None
    if isinstance(ts, (int, float)):
        # JS millisecond timestamp
        try:
            return datetime.fromtimestamp(ts / 1000.0)
        except (ValueError, OSError):
            return None
    if isinstance(ts, datetime):
        return ts
    return None
