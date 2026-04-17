"""
strategy_lab.py
---------------
Strategy Lab API routes.

  POST /api/strategy-lab/backtest           run paper backtest
  POST /api/strategy-lab/backtest/split     run walk-forward split backtest
  GET  /api/strategy-lab/strategy           get current strategy code
  POST /api/strategy-lab/strategy           overwrite strategy code
  GET  /api/strategy-lab/strategy/versions  list archived versions
  POST /api/strategy-lab/strategy/restore/{version}  restore a version
  GET  /api/strategy-lab/strategy/version/{version}  get code for a version
  POST /api/strategy-lab/signal             get a single trading signal

  POST /api/strategy-lab/optimizer/start   start LLM optimizer loop
  POST /api/strategy-lab/optimizer/stop    stop optimizer
  GET  /api/strategy-lab/optimizer/status  poll optimizer state + logs
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..services import strategy_service
from ..services.backtest_service import BacktestConfig, run_backtest, run_backtest_split

router = APIRouter(prefix="/api/strategy-lab", tags=["strategy-lab"])


# ── Backtest ──────────────────────────────────────────────────────────────

class BacktestRequest(BaseModel):
    tokens: list[str]
    lookback_hours: int = 168
    # Configurable backtest parameters (all optional, defaults used if omitted)
    initial_balance: float | None = None
    max_position_size: float | None = None
    stop_loss_pct: float | None = None
    slippage_pct: float | None = None
    fee_pct: float | None = None
    # Walk-forward split (None = no split)
    split_pct: float | None = None


def _build_config(req: BacktestRequest) -> BacktestConfig:
    cfg = BacktestConfig()
    if req.initial_balance is not None:
        cfg.initial_balance = req.initial_balance
    if req.max_position_size is not None:
        cfg.max_position_size = req.max_position_size
    if req.stop_loss_pct is not None:
        cfg.stop_loss_pct = req.stop_loss_pct
    if req.slippage_pct is not None:
        cfg.slippage_pct = req.slippage_pct
    if req.fee_pct is not None:
        cfg.fee_pct = req.fee_pct
    return cfg


@router.post("/backtest")
def backtest(req: BacktestRequest) -> dict:
    if not req.tokens:
        raise HTTPException(status_code=400, detail="tokens list cannot be empty")
    cfg = _build_config(req)
    result = run_backtest(req.tokens, req.lookback_hours, cfg)
    if "error" in result:
        raise HTTPException(status_code=502, detail=result["error"])
    return result


@router.post("/backtest/split")
def backtest_split(req: BacktestRequest) -> dict:
    if not req.tokens:
        raise HTTPException(status_code=400, detail="tokens list cannot be empty")
    cfg = _build_config(req)
    split = req.split_pct if req.split_pct and 0.3 <= req.split_pct <= 0.9 else 0.7
    result = run_backtest_split(req.tokens, req.lookback_hours, split, cfg)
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
    # Validate before saving
    valid, error = strategy_service._validate_strategy(req.code)
    if not valid:
        raise HTTPException(status_code=400, detail=f"Validation failed: {error}")
    strategy_service.save_strategy(req.code)
    return {"ok": True}


@router.get("/strategy/versions")
def list_versions() -> dict:
    return {"versions": strategy_service.list_strategy_versions()}


@router.post("/strategy/restore/{version}")
def restore_version(version: int) -> dict:
    ok = strategy_service.restore_strategy(version)
    if not ok:
        raise HTTPException(status_code=404, detail=f"Version {version} not found")
    return {"ok": True, "version": version}


@router.get("/strategy/version/{version}")
def get_version_code(version: int) -> dict:
    code = strategy_service.get_strategy_version_code(version)
    if code is None:
        raise HTTPException(status_code=404, detail=f"Version {version} not found")
    return {"version": version, "code": code}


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
    model: str = "llama3.2"
    target: str = "sharpe"


@router.post("/optimizer/start")
def optimizer_start(req: OptimizerStartRequest) -> dict:
    if not req.tokens:
        raise HTTPException(status_code=400, detail="tokens list cannot be empty")
    ok, msg = strategy_service.start_optimizer(req.iterations, req.tokens, req.model, req.target)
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
