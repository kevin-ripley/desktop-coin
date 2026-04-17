"""
trade_coach.py
--------------
Trade Coach API routes.

  POST /api/trade-coach/analyze    analyze trades + generate coaching
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..services.trade_coach_service import analyze_trades

router = APIRouter(prefix="/api/trade-coach", tags=["trade-coach"])


class TradeCoachRequest(BaseModel):
    trades: list[dict[str, Any]]
    include_narrative: bool = True


@router.post("/analyze")
def analyze(req: TradeCoachRequest) -> dict:
    """Analyze imported trades and return coaching insights."""
    if not req.trades:
        raise HTTPException(status_code=400, detail="trades list cannot be empty")

    try:
        result = analyze_trades(req.trades, req.include_narrative)
        return result
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Analysis failed: {e}")
