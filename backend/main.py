"""
main.py
-------
FastAPI application entry point.

Run from project root:
    uvicorn backend.main:app --reload --port 8000

Run from backend/ directory:
    uvicorn main:app --reload --port 8000
    (requires the package to be importable — use `python -m uvicorn main:app` or
     add backend/ to PYTHONPATH if running bare uvicorn)
"""

from __future__ import annotations

import logging
import os
import time
from contextlib import asynccontextmanager

from dotenv import load_dotenv
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware


# ── Quiet noisy access logs ───────────────────────────────────────────────
# Suppress high-frequency polling endpoints that flood the terminal.
# Errors (4xx/5xx) for these routes still show. Other routes log normally.

_NOISY_PATHS = {
    "/api/hype/trade",
    "/api/sniper/status",
    "/api/sniper/logs",
    "/api/sniper/candidates",
    "/api/bot/status",
    "/api/bot/logs",
    "/api/health",
}


class _QuietAccessFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        msg = record.getMessage()
        # Keep all non-200 responses visible (errors, 422s, etc.)
        if "200 OK" not in msg:
            return True
        # Suppress 200 OK for noisy polling endpoints
        for path in _NOISY_PATHS:
            if path in msg:
                return False
        return True


logging.getLogger("uvicorn.access").addFilter(_QuietAccessFilter())

# Load .env first, then .env.local overrides (local settings take precedence)
load_dotenv()
load_dotenv(".env.local", override=True)

# Relative imports work when the package is run as `uvicorn backend.main:app`
# from the project root, which is the recommended invocation.
from .db.database import engine
from .db import models as _models
from .db import hype_models as _hype_models  # registers hype tables with Base
from .services import trade_logger as _trade_logger  # registers BotTrade with Base
from .routers import feedback, predict
from .routers import model as model_router
from .routers import bot as bot_router
from .routers import sniper as sniper_router
from .routers import hype as hype_router
from .routers import strategy_lab as strategy_lab_router
from .routers import trade_coach as trade_coach_router

from .services.bot_keypair import load_or_generate
from .services.bot_jupiter import _CLIENT as _jupiter_client
from .services.bot_rpc import _RPC_CLIENT as _rpc_client
from .services.hype_metadata import seed_rug_templates
from .services.pump_feed import start_feed, stop_feed


# ── Lifespan ──────────────────────────────────────────────────────────────

@asynccontextmanager
async def lifespan(app: FastAPI):  # type: ignore[type-arg]
    """Create DB tables on startup (idempotent). Load/generate bot keypair."""
    _models.Base.metadata.create_all(bind=engine)
    _hype_models.Base.metadata.create_all(bind=engine)

    # Prune SpreadObservation rows older than 7 days to keep the table lean
    try:
        from .db.database import SessionLocal as _SessionLocal
        from .db.models import SpreadObservation as _SpreadObs
        _cutoff_ms = int(time.time() * 1000) - 7 * 24 * 3_600_000
        _db = _SessionLocal()
        try:
            deleted = _db.query(_SpreadObs).filter(_SpreadObs.observed_at < _cutoff_ms).delete()
            _db.commit()
            if deleted:
                print(f"[startup] Pruned {deleted} SpreadObservation rows older than 7 days")
        finally:
            _db.close()
    except Exception as _exc:
        print(f"[startup] SpreadObservation pruning failed (non-fatal): {_exc}")
    # Ensure models/ directory exists so the trainer can write artefacts
    models_dir = os.getenv("MODEL_DIR", "./models")
    os.makedirs(models_dir, exist_ok=True)
    # Load (or generate) the bot signing keypair on startup
    load_or_generate()
    # Seed rug template library (idempotent — skips if already seeded)
    seed_rug_templates()
    # Start dual token feed (Helius primary + pumpportal supplemental)
    start_feed()
    yield
    # Clean shutdown
    stop_feed()
    await _jupiter_client.aclose()
    await _rpc_client.aclose()


# ── App ───────────────────────────────────────────────────────────────────

app = FastAPI(
    title="DesktopCoin ML Backend",
    version="1.0.0",
    description=(
        "FastAPI + XGBoost backend for the DesktopCoin Solana memecoin risk analyser. "
        "Provides persistent training-data storage and ML-based rug-probability inference."
    ),
    lifespan=lifespan,
)

# ── CORS ──────────────────────────────────────────────────────────────────

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",   # Vite dev server (default)
        "http://localhost:4173",   # Vite preview
        "http://localhost:3000",   # CRA / alternate dev
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ── Routers ───────────────────────────────────────────────────────────────

app.include_router(feedback.router,      prefix="/api", tags=["feedback"])
app.include_router(predict.router,       prefix="/api", tags=["predict"])
app.include_router(model_router.router,  prefix="/api", tags=["model"])
app.include_router(bot_router.router)
app.include_router(sniper_router.router)
app.include_router(hype_router.router)
app.include_router(strategy_lab_router.router)
app.include_router(trade_coach_router.router)


# ── Health check ─────────────────────────────────────────────────────────

@app.get("/api/health", tags=["health"])
def health() -> dict:
    return {"status": "ok", "service": "desktopcoin-ml"}


@app.get("/api/health/services", tags=["health"])
def health_services() -> dict:
    """Detailed health report for all external service connections."""
    from .services.pump_feed import get_status as feed_status
    from .services.bot_rpc import get_rpc_health
    from .services.birdeye_client import get_pricing_health
    from .services.dex_discovery import get_discovery_health
    return {
        "status": "ok",
        "feeds": feed_status(),
        "rpc": get_rpc_health(),
        "pricing": get_pricing_health(),
        "discovery": get_discovery_health(),
    }
