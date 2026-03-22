"""
rug_gate_service.py
-------------------
Second-layer GradientBoosting rug classifier from TradingAgent.

Model file: controlled by RUG_GATE_MODEL_PATH env var.
Defaults to ./models/rug_detector.joblib (same MODEL_DIR used by XGBoost).

To populate the model:
  1. Run templates/experiment.py in TradingAgent with val_precision >= 0.80
  2. Copy (or symlink) TradingAgent/models/rug_detector.joblib → backend/models/
     OR set RUG_GATE_MODEL_PATH=<absolute path to rug_detector.joblib> in .env
"""

from __future__ import annotations

import os
from pathlib import Path

import numpy as np

_MODEL_DIR  = Path(os.getenv("MODEL_DIR", "./models"))
_MODEL_PATH = Path(os.getenv("RUG_GATE_MODEL_PATH", str(_MODEL_DIR / "rug_detector.joblib")))

_SENTIMENT_MAP = {"bearish": 0, "neutral": 1, "bullish": 2}

_detector = None


def load_detector() -> bool:
    """Attempt to load the model from disk.  Returns True if successful."""
    global _detector
    try:
        import joblib
        _detector = joblib.load(_MODEL_PATH)
        print(f"[rug_gate] Model loaded from {_MODEL_PATH}")
        return True
    except Exception as e:
        print(f"[rug_gate] Model not loaded ({_MODEL_PATH}): {e}")
        _detector = None
        return False


def is_available() -> bool:
    return _detector is not None


def predict(features: dict) -> dict:
    """
    Run the rug gate on a flat snake_case features dict.

    Accepts the same key names produced by backendService.featuresToSnake()
    plus a few rug-detector-specific fields (bonding_progress, buys_24h, etc.)
    that default to 0 when absent.

    Returns:
        {is_rug, probability, threshold, model_available}
    """
    if _detector is None:
        return {
            "is_rug": False,
            "probability": 0.0,
            "threshold": 0.5,
            "model_available": False,
        }

    b = _detector
    eps = 1e-9
    m = features

    def _f(key: str, fallback: float = 0.0) -> float:
        v = m.get(key)
        return float(v) if v is not None else fallback

    sentiment_enc = _SENTIMENT_MAP.get(str(m.get("sentiment", "neutral")), 1)
    bp      = _f("bonding_progress")
    buys    = _f("buys_24h")
    sells   = _f("sells_24h")
    holders = _f("holder_count")
    top10   = _f("top10_holder_pct")
    dev_vol = _f("dev_volume_24h")
    buy_p   = _f("buy_pressure") or _f("buy_pressure_h1")
    vs      = _f("volatility_score") or _f("volatility_1h")
    mc      = _f("market_cap_usd") or _f("market_cap")
    vol24   = _f("volume_24h") or _f("volume_5m")

    lv  = bp / (buys + sells + eps)
    cc  = top10 / (dev_vol + eps)
    lwd = bp / (holders + eps)

    v99 = float(b.get("launch_velocity_p99", lv * 2))
    vbf = int(lv > v99 and holders < 50)

    row = np.array([[
        _f("price_usd"),
        mc,
        vol24,
        _f("liquidity"),
        holders, top10, buy_p, vs, bp,
        _f("quality_score"),
        buys, sells, dev_vol,
        sentiment_enc,
        cc, lv, lwd, vbf,
        cc * lv, buy_p ** 2, vs ** 3,
    ]])

    try:
        proba = float(b["model"].predict_proba(b["scaler"].transform(row))[0, 1])
        threshold = float(b["threshold"])
        return {
            "is_rug": bool(proba >= threshold),
            "probability": round(proba, 4),
            "threshold": round(threshold, 4),
            "model_available": True,
        }
    except Exception as exc:
        return {
            "is_rug": False,
            "probability": 0.0,
            "threshold": 0.5,
            "model_available": False,
            "error": str(exc),
        }
