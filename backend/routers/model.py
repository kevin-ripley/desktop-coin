"""
routers/model.py
----------------
GET  /api/model/status  — return current model metadata
POST /api/model/train   — trigger a retrain from all DB entries that have
                          features + a known outcome
"""

from __future__ import annotations

import json
import logging

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from ..db.database import get_db
from ..db.models import TrainingEntry
from ..schemas.feedback import EngineFeaturesSchema, FeedbackEntrySchema
from ..schemas.prediction import ModelStatusSchema
from ..services import trainer

logger = logging.getLogger(__name__)
router = APIRouter()


def _status_from_meta(meta: trainer.ModelMetadata) -> ModelStatusSchema:
    return ModelStatusSchema(
        is_trained=meta.is_trained,
        model_version=meta.model_version,
        training_samples=meta.training_samples,
        labeled_samples=meta.labeled_samples,
        bad_outcome_rate=meta.bad_outcome_rate,
        last_trained_at=meta.last_trained_at,
        feature_importance=meta.feature_importance or None,
        accuracy_estimate=meta.accuracy_estimate,
    )


@router.get("/model/status", response_model=ModelStatusSchema, status_code=200)
def get_model_status() -> ModelStatusSchema:
    """Return the current model metadata (does NOT retrain)."""
    try:
        meta = trainer.load_metadata()
        return _status_from_meta(meta)
    except Exception as exc:
        logger.exception("Failed to load model metadata")
        raise HTTPException(status_code=500, detail=f"Could not load metadata: {exc}") from exc


@router.post("/model/train", response_model=ModelStatusSchema, status_code=200)
def trigger_train(db: Session = Depends(get_db)) -> ModelStatusSchema:
    """Load all labeled rows from DB and retrain the XGBoost model.

    Returns updated model status.  If there are fewer than MIN_TRAIN_SAMPLES
    labeled entries with features, returns status with ``is_trained=False``.
    """
    try:
        # Fetch every row that has a known outcome and a features snapshot
        rows = (
            db.query(TrainingEntry)
            .filter(
                TrainingEntry.outcome != "unknown",
                TrainingEntry.features_json.isnot(None),
            )
            .all()
        )
    except Exception as exc:
        logger.exception("DB query failed during train request")
        raise HTTPException(status_code=500, detail=f"Database error: {exc}") from exc

    # Deserialise each row into a FeedbackEntrySchema
    entries: list[FeedbackEntrySchema] = []
    for row in rows:
        try:
            feats_dict = json.loads(row.features_json)  # type: ignore[arg-type]
            feats = EngineFeaturesSchema(**feats_dict)
        except Exception:
            logger.warning("Skipping row id=%s — features_json unreadable", row.id)
            continue

        flag_codes = row.flag_codes.split(",") if row.flag_codes else []

        entries.append(
            FeedbackEntrySchema(
                mint_address=row.mint_address,
                coin_name=row.coin_name,
                predicted_category=row.predicted_category,
                risk_score=row.risk_score,
                confidence_score=row.confidence_score,
                analysis_timestamp=row.analysis_timestamp,
                outcome_timestamp=row.outcome_timestamp,
                outcome=row.outcome,
                outcome_notes=row.outcome_notes,
                model_version=row.model_version,
                flag_codes=flag_codes,
                features=feats,
                source=row.source,
            )
        )

    try:
        _success, meta = trainer.train(entries)
    except Exception as exc:
        logger.exception("Training failed")
        raise HTTPException(status_code=500, detail=f"Training error: {exc}") from exc

    return _status_from_meta(meta)
