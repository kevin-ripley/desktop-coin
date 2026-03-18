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

import os
from contextlib import asynccontextmanager

from dotenv import load_dotenv
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

# Load .env first, then .env.local (override=False keeps .env values if both set)
load_dotenv()
load_dotenv(".env.local", override=False)

# Relative imports work when the package is run as `uvicorn backend.main:app`
# from the project root, which is the recommended invocation.
from .db.database import engine
from .db import models as _models
from .services import trade_logger as _trade_logger  # registers BotTrade with Base
from .routers import feedback, predict
from .routers import model as model_router
from .routers import bot as bot_router
from .routers import sniper as sniper_router
from .services.bot_keypair import load_or_generate
from .services.bot_jupiter import _CLIENT as _jupiter_client
from .services.bot_rpc import _RPC_CLIENT as _rpc_client


# ── Lifespan ──────────────────────────────────────────────────────────────

@asynccontextmanager
async def lifespan(app: FastAPI):  # type: ignore[type-arg]
    """Create DB tables on startup (idempotent). Load/generate bot keypair."""
    _models.Base.metadata.create_all(bind=engine)
    # Ensure models/ directory exists so the trainer can write artefacts
    models_dir = os.getenv("MODEL_DIR", "./models")
    os.makedirs(models_dir, exist_ok=True)
    # Load (or generate) the bot signing keypair on startup
    load_or_generate()
    yield
    # Clean shutdown — close shared HTTP clients so connections drain gracefully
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


# ── Health check ─────────────────────────────────────────────────────────

@app.get("/api/health", tags=["health"])
def health() -> dict:
    return {"status": "ok", "service": "desktopcoin-ml"}
