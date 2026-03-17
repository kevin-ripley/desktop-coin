"""
predictor.py
------------
Inference service.  Loads the serialised pipeline and returns a probability
dict.  Returns None if the model is not trained yet.
"""

from __future__ import annotations

import joblib
import numpy as np

from .features import extract_features
from .trainer import MODEL_PATH, load_metadata
from ..schemas.feedback import EngineFeaturesSchema


def predict(feats: EngineFeaturesSchema, mint_address: str) -> dict | None:
    """Return a prediction dict or None if no trained model is available."""

    meta = load_metadata()

    if not meta.is_trained or not MODEL_PATH.exists():
        return None

    try:
        pipeline = joblib.load(MODEL_PATH)
        X = extract_features(feats).reshape(1, -1)  # (1, 27)

        proba = pipeline.predict_proba(X)[0]  # [prob_class0, prob_class1]
        rug_prob = float(proba[1])

        # Confidence grows linearly from 0 → 1 as training_samples grows 0 → 200
        confidence = min(1.0, meta.training_samples / 200.0)

        return {
            "mint_address": mint_address,
            "rug_probability": round(rug_prob, 4),
            "collapse_probability": round(rug_prob, 4),
            "sustainability_score": round(1.0 - rug_prob, 4),
            "overall_risk_score": round(rug_prob * 100.0, 1),
            "model_version": meta.model_version,
            "confidence": round(confidence, 3),
            "feature_importance": meta.feature_importance or None,
            "training_samples": meta.training_samples,
            "is_ml_prediction": True,
        }
    except Exception as exc:
        # Log and propagate so the route can return a 500
        raise RuntimeError(f"Prediction failed: {exc}") from exc
