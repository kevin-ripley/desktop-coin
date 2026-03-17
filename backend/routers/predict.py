"""
routers/predict.py
------------------
POST /api/predict — run the XGBoost model and return a rug probability.
"""

from __future__ import annotations

import logging

from fastapi import HTTPException
from fastapi.routing import APIRouter

from ..schemas.prediction import PredictionRequestSchema, PredictionResponseSchema
from ..services import predictor

logger = logging.getLogger(__name__)
router = APIRouter()


@router.post("/predict", response_model=PredictionResponseSchema, status_code=200)
def predict_coin(body: PredictionRequestSchema) -> PredictionResponseSchema:
    """Return an ML-based rug probability for the supplied feature set.

    Returns HTTP 503 when the model has not been trained yet (not enough
    labeled samples), and HTTP 500 for unexpected inference failures.
    """
    try:
        result = predictor.predict(body.features, body.mint_address)
    except RuntimeError as exc:
        logger.exception("Inference error for %s", body.mint_address)
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    if result is None:
        raise HTTPException(
            status_code=503,
            detail=(
                "ML model is not trained yet. "
                "Sync at least 20 labeled entries and call POST /api/model/train first."
            ),
        )

    return PredictionResponseSchema(**result)
