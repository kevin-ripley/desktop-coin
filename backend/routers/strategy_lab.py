"""
strategy_lab.py
---------------
Strategy Lab API routes.

  POST /api/strategy-lab/rug-gate           second-layer rug classifier
  GET  /api/strategy-lab/rug-gate/status    is the model loaded?

  POST /api/strategy-lab/backtest           run paper backtest
  GET  /api/strategy-lab/strategy           get current strategy code
  POST /api/strategy-lab/strategy           overwrite strategy code
  POST /api/strategy-lab/signal             get a single trading signal

  POST /api/strategy-lab/optimizer/start   start LLM optimizer loop
  POST /api/strategy-lab/optimizer/stop    stop optimizer
  GET  /api/strategy-lab/optimizer/status  poll optimizer state + logs
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..services import rug_gate_service, strategy_service
from ..services.backtest_service import run_backtest

router = APIRouter(prefix="/api/strategy-lab", tags=["strategy-lab"])


# ── Rug gate ──────────────────────────────────────────────────────────────

class RugGateRequest(BaseModel):
    mint_address: str
    features: dict[str, Any]


@router.post("/rug-gate")
def rug_gate(req: RugGateRequest) -> dict:
    return rug_gate_service.predict(req.features)


@router.get("/rug-gate/status")
def rug_gate_status() -> dict:
    return {"model_available": rug_gate_service.is_available()}


# ── Backtest ──────────────────────────────────────────────────────────────

class BacktestRequest(BaseModel):
    tokens: list[str]
    lookback_hours: int = 168


@router.post("/backtest")
def backtest(req: BacktestRequest) -> dict:
    if not req.tokens:
        raise HTTPException(status_code=400, detail="tokens list cannot be empty")
    result = run_backtest(req.tokens, req.lookback_hours)
    if "error" in result:
        raise HTTPException(status_code=502, detail=result["error"])
    return result


# ── Strategy management ───────────────────────────────────────────────────

@router.get("/strategy")
def get_strategy() -> dict:
    return {"code": strategy_service.get_current_strategy()}


class SetStrategyRequest(BaseModel):
    code: str


@router.post("/strategy")
def set_strategy(req: SetStrategyRequest) -> dict:
    if "def get_signal" not in req.code:
        raise HTTPException(status_code=400, detail="Strategy must define get_signal()")
    strategy_service.save_strategy(req.code)
    return {"ok": True}


# ── Signal ────────────────────────────────────────────────────────────────

class OHLCVCandle(BaseModel):
    timestamp: int
    open: float
    high: float
    low: float
    close: float
    volume: float


class SignalRequest(BaseModel):
    token: str
    ohlcv: list[OHLCVCandle]
    wallet_data: dict[str, Any] = {}
    social_data: dict[str, Any] = {}


@router.post("/signal")
def get_signal(req: SignalRequest) -> dict:
    import pandas as pd
    df     = pd.DataFrame([c.model_dump() for c in req.ohlcv])
    signal = strategy_service.get_signal(
        df,
        req.wallet_data or None,
        req.social_data or None,
    )
    return signal


# ── Optimizer ─────────────────────────────────────────────────────────────

class OptimizerStartRequest(BaseModel):
    iterations: int = 10
    tokens: list[str]
    model: str = "qwen2.5-coder:latest"


@router.post("/optimizer/start")
def optimizer_start(req: OptimizerStartRequest) -> dict:
    if not req.tokens:
        raise HTTPException(status_code=400, detail="tokens list cannot be empty")
    ok, msg = strategy_service.start_optimizer(req.iterations, req.tokens, req.model)
    if not ok:
        raise HTTPException(status_code=409, detail=msg)
    return {"ok": True, "message": msg}


@router.post("/optimizer/stop")
def optimizer_stop() -> dict:
    strategy_service.stop_optimizer()
    return {"ok": True}


@router.get("/optimizer/status")
def optimizer_status() -> dict:
    return strategy_service.get_optimizer_status()
