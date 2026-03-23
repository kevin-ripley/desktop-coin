"""
routers/feedback.py
--------------------
Endpoints for storing and retrieving labeled training entries.

POST /api/feedback         — upsert a single entry
POST /api/feedback/batch   — upsert many entries (main sync endpoint)
GET  /api/feedback         — list all entries (optional ?outcome= filter)
"""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..db.database import get_db
from ..db.models import TrainingEntry
from ..schemas.feedback import (
    FeedbackBatchSchema,
    FeedbackEntrySchema,
    FeedbackResponseSchema,
)

logger = logging.getLogger(__name__)
router = APIRouter()

# ── Auto-retrain debounce ─────────────────────────────────────────────────
# Trigger a retrain 60 s after any new labeled outcome is stored.
# Debounced so rapid imports don't fire multiple retrains in parallel.

_RETRAIN_DEBOUNCE_SEC: float = 60.0
_last_retrain_trigger: float = 0.0


async def _debounced_retrain() -> None:
    """Sleep 60 s, then retrain if no newer trigger has fired."""
    global _last_retrain_trigger
    triggered_at = _last_retrain_trigger
    await asyncio.sleep(_RETRAIN_DEBOUNCE_SEC)
    # If another trigger arrived during the sleep, skip — it will handle retraining
    if _last_retrain_trigger != triggered_at:
        return
    try:
        from ..services import trainer as _trainer
        loop = asyncio.get_event_loop()
        await loop.run_in_executor(None, _trainer.train)
        logger.info("[auto-retrain] Model retrained after labeled outcome was stored")
    except Exception as exc:
        logger.warning("[auto-retrain] Retrain failed: %s", exc)


# ── Helpers ──────────────────────────────────────────────────────────────


def _entry_to_row(entry: FeedbackEntrySchema) -> dict:
    """Convert a schema entry to a dict suitable for ORM assignment."""
    features_json: Optional[str] = None
    if entry.features is not None:
        try:
            features_json = entry.features.model_dump_json()
        except Exception:
            features_json = None

    flag_codes_str = ",".join(entry.flag_codes) if entry.flag_codes else ""

    return {
        "mint_address": entry.mint_address,
        "coin_name": entry.coin_name,
        "risk_score": entry.risk_score,
        "confidence_score": entry.confidence_score,
        "predicted_category": entry.predicted_category,
        "model_version": entry.model_version,
        "flag_codes": flag_codes_str,
        "outcome": entry.outcome,
        "outcome_notes": entry.outcome_notes,
        "analysis_timestamp": entry.analysis_timestamp,
        "outcome_timestamp": entry.outcome_timestamp,
        "features_json": features_json,
        "source": entry.source,
    }


def _upsert_entry(
    db: Session,
    entry: FeedbackEntrySchema,
) -> tuple[str, bool]:
    """Upsert a single entry.  Returns (mint_address, is_new)."""
    row_data = _entry_to_row(entry)

    existing = (
        db.query(TrainingEntry)
        .filter(TrainingEntry.mint_address == entry.mint_address)
        .first()
    )

    def _apply_update(target: TrainingEntry) -> None:
        for k, v in row_data.items():
            if k == "mint_address":
                continue
            if k == "features_json" and v is None and target.features_json is not None:
                continue
            if k == "outcome" and v == "unknown" and target.outcome != "unknown":
                continue
            setattr(target, k, v)

    if existing is not None:
        _apply_update(existing)
        return entry.mint_address, False
    else:
        row = TrainingEntry(**row_data)
        try:
            db.add(row)
            db.flush()   # detect UNIQUE violation before commit
            return entry.mint_address, True
        except IntegrityError:
            db.rollback()
            # Another concurrent request beat us — fetch and update instead
            existing = (
                db.query(TrainingEntry)
                .filter(TrainingEntry.mint_address == entry.mint_address)
                .first()
            )
            if existing:
                _apply_update(existing)
            return entry.mint_address, False


# ── Routes ────────────────────────────────────────────────────────────────


@router.post("/feedback", response_model=FeedbackResponseSchema, status_code=200)
async def upsert_single(
    entry: FeedbackEntrySchema,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
) -> FeedbackResponseSchema:
    """Upsert a single labeled entry."""
    global _last_retrain_trigger
    try:
        _, is_new = _upsert_entry(db, entry)
        db.commit()
    except Exception as exc:
        db.rollback()
        logger.exception("Failed to upsert feedback entry %s", entry.mint_address)
        raise HTTPException(status_code=500, detail=f"Database error: {exc}") from exc

    # Schedule a debounced retrain whenever a real outcome label is stored
    if entry.outcome and entry.outcome not in ("unknown", ""):
        _last_retrain_trigger = time.time()
        background_tasks.add_task(_debounced_retrain)

    return FeedbackResponseSchema(
        stored=1 if is_new else 0,
        updated=0 if is_new else 1,
        skipped=0,
    )


@router.post("/feedback/batch", response_model=FeedbackResponseSchema, status_code=200)
def upsert_batch(
    batch: FeedbackBatchSchema,
    db: Session = Depends(get_db),
) -> FeedbackResponseSchema:
    """Upsert many labeled entries in a single transaction.

    This is the primary sync endpoint called by the frontend on load/save.
    """
    stored = updated = skipped = 0

    for entry in batch.entries:
        try:
            _, is_new = _upsert_entry(db, entry)
            if is_new:
                stored += 1
            else:
                updated += 1
        except Exception:
            logger.exception("Skipping malformed entry %s", entry.mint_address)
            skipped += 1

    try:
        db.commit()
    except Exception as exc:
        db.rollback()
        logger.exception("Batch commit failed")
        raise HTTPException(status_code=500, detail=f"Database commit error: {exc}") from exc

    return FeedbackResponseSchema(stored=stored, updated=updated, skipped=skipped)


@router.get("/feedback", status_code=200)
def list_feedback(
    outcome: Optional[str] = Query(default=None, description="Filter by outcome value"),
    limit: int = Query(default=500, ge=1, le=5000),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
) -> dict:
    """Return all feedback entries, optionally filtered by outcome."""
    try:
        q = db.query(TrainingEntry)
        if outcome:
            q = q.filter(TrainingEntry.outcome == outcome)
        total = q.count()
        rows = q.order_by(TrainingEntry.analysis_timestamp.desc()).offset(offset).limit(limit).all()
    except Exception as exc:
        logger.exception("Failed to list feedback")
        raise HTTPException(status_code=500, detail=f"Database error: {exc}") from exc

    entries = []
    for row in rows:
        entries.append(
            {
                "id": row.id,
                "mint_address": row.mint_address,
                "coin_name": row.coin_name,
                "risk_score": row.risk_score,
                "confidence_score": row.confidence_score,
                "predicted_category": row.predicted_category,
                "model_version": row.model_version,
                "flag_codes": row.flag_codes.split(",") if row.flag_codes else [],
                "outcome": row.outcome,
                "outcome_notes": row.outcome_notes,
                "analysis_timestamp": row.analysis_timestamp,
                "outcome_timestamp": row.outcome_timestamp,
                "source": row.source,
                "created_at": row.created_at.isoformat() if row.created_at else None,
            }
        )

    return {"total": total, "entries": entries}
