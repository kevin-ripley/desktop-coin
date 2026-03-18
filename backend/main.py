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

# Load .env before anything that reads env vars
load_dotenv()

# Relative imports work when the package is run as `uvicorn backend.main:app`
# from the project root, which is the recommended invocation.
from .db.database import engine
from .db import models as _models
from .services import trade_logger as _trade_logger  # registers BotTrade with Base
from .routers import feedback, predict
from .routers import model as model_router
from .routers import bot as bot_router


# ── Lifespan ──────────────────────────────────────────────────────────────

@asynccontextmanager
async def lifespan(app: FastAPI):  # type: ignore[type-arg]
    """Create DB tables on startup (idempotent)."""
    _models.Base.metadata.create_all(bind=engine)
    # Ensure models/ directory exists so the trainer can write artefacts
    models_dir = os.getenv("MODEL_DIR", "./models")
    os.makedirs(models_dir, exist_ok=True)
    yield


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
app.include_router(bot_router.router,    prefix="/api", tags=["bot"])


# ── Health check ─────────────────────────────────────────────────────────

@app.get("/api/health", tags=["health"])
def health() -> dict:
    return {"status": "ok", "service": "desktopcoin-ml"}
