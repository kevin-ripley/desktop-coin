"""
trainer.py
----------
XGBoost training service.

Binary classification:
  label = 1  →  bad outcome  (rugged / collapsed)
  label = 0  →  good outcome (held / pumped)

The pipeline is:
  SimpleImputer(strategy='median')  — fills any remaining NaNs
  XGBClassifier(...)                — XGBoost handles NaN natively too,
                                      imputer is a safety net

Model artefacts are persisted in MODEL_DIR (default ./models/).
"""

from __future__ import annotations

import json
import os
from datetime import datetime
from pathlib import Path

import joblib
import numpy as np
import xgboost as xgb
from sklearn.impute import SimpleImputer
from sklearn.pipeline import Pipeline

from ..schemas.feedback import EngineFeaturesSchema, FeedbackEntrySchema
from .features import extract_features, FEATURE_NAMES

# ── Config ────────────────────────────────────────────────────────────────

MODEL_DIR  = Path(os.getenv("MODEL_DIR", "./models"))
MODEL_PATH = MODEL_DIR / "model.joblib"
META_PATH  = MODEL_DIR / "metadata.json"

BAD_OUTCOMES: frozenset[str] = frozenset({"rugged", "collapsed"})
MIN_SAMPLES = int(os.getenv("MIN_TRAIN_SAMPLES", "20"))

# ── Metadata dataclass ────────────────────────────────────────────────────


class ModelMetadata:
    """Lightweight metadata persisted alongside the serialised model."""

    def __init__(self) -> None:
        self.is_trained: bool = False
        self.model_version: str = "2.0.0-xgboost-0"
        self.training_samples: int = 0
        self.labeled_samples: int = 0
        self.bad_outcome_rate: float = 0.0
        self.last_trained_at: str | None = None
        self.feature_importance: dict[str, float] = {}
        self.accuracy_estimate: float | None = None

    def to_dict(self) -> dict:
        return self.__dict__.copy()

    @classmethod
    def from_dict(cls, d: dict) -> "ModelMetadata":
        m = cls()
        for k, v in d.items():
            if hasattr(m, k):
                setattr(m, k, v)
        return m


def load_metadata() -> ModelMetadata:
    if META_PATH.exists():
        try:
            return ModelMetadata.from_dict(json.loads(META_PATH.read_text(encoding="utf-8")))
        except Exception:
            pass
    return ModelMetadata()


def save_metadata(meta: ModelMetadata) -> None:
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    META_PATH.write_text(
        json.dumps(meta.to_dict(), indent=2),
        encoding="utf-8",
    )


# ── Label helper ─────────────────────────────────────────────────────────


def outcome_to_label(outcome: str) -> int:
    return 1 if outcome in BAD_OUTCOMES else 0


# ── Training ──────────────────────────────────────────────────────────────


def train(entries: list[FeedbackEntrySchema]) -> tuple[bool, ModelMetadata]:
    """Train (or retrain) the XGBoost model from the supplied entries.

    Returns ``(success, metadata)``.
    ``success=False`` means not enough labeled samples yet.
    """
    meta = load_metadata()

    # Filter to entries that have both a known outcome and features
    labeled = [
        e for e in entries
        if e.outcome != "unknown" and e.features is not None
    ]
    meta.labeled_samples = len(labeled)

    if len(labeled) < MIN_SAMPLES:
        meta.is_trained = False
        save_metadata(meta)
        return False, meta

    # ── Build feature matrix ──────────────────────────────────────────────
    X_list: list[np.ndarray] = []
    y_list: list[int] = []

    for entry in labeled:
        try:
            vec = extract_features(entry.features)  # type: ignore[arg-type]
            X_list.append(vec)
            y_list.append(outcome_to_label(entry.outcome))
        except Exception:
            # Skip malformed entries rather than aborting the whole train
            meta.labeled_samples -= 1
            continue

    if len(X_list) < MIN_SAMPLES:
        meta.is_trained = False
        save_metadata(meta)
        return False, meta

    X = np.vstack(X_list)                       # (N, 27)
    y = np.array(y_list, dtype=np.int32)         # (N,)

    bad_rate = float(y.mean())
    meta.bad_outcome_rate = round(bad_rate, 4)

    # Scale pos_weight to handle class imbalance gracefully
    if bad_rate > 0:
        pos_weight = (1.0 - bad_rate) / bad_rate
    else:
        pos_weight = 1.0

    # ── Hyperparams scale with dataset size ───────────────────────────────
    n = len(X_list)
    # Small dataset (<50): shallow trees, allow any split
    # Large dataset (200+): deeper trees, more regularization
    max_depth       = 2 if n < 50 else 3 if n < 200 else 4
    min_child_w     = 1 if n < 50 else 2 if n < 100 else 3
    gamma_val       = 0.0 if n < 50 else 0.05 if n < 200 else 0.1
    n_est           = 100 if n < 50 else 200 if n < 200 else 300
    lr              = 0.1 if n < 50 else 0.05 if n < 200 else 0.03

    # ── Build pipeline ────────────────────────────────────────────────────
    pipeline = Pipeline(
        steps=[
            ("imputer", SimpleImputer(strategy="median")),
            (
                "clf",
                xgb.XGBClassifier(
                    n_estimators=n_est,
                    max_depth=max_depth,
                    learning_rate=lr,
                    subsample=0.8,
                    colsample_bytree=0.8,
                    min_child_weight=min_child_w,
                    gamma=gamma_val,
                    reg_alpha=0.1,
                    reg_lambda=1.0,
                    scale_pos_weight=pos_weight,
                    eval_metric="logloss",
                    random_state=42,
                    n_jobs=-1,
                    verbosity=0,
                ),
            ),
        ]
    )

    pipeline.fit(X, y)

    # ── Feature importance ────────────────────────────────────────────────
    importances: np.ndarray = pipeline.named_steps["clf"].feature_importances_
    meta.feature_importance = {
        name: round(float(imp), 4)
        for name, imp in sorted(
            zip(FEATURE_NAMES, importances), key=lambda x: -x[1]
        )
    }

    # ── Optional cross-val AUC (only when there are enough samples) ───────
    if len(labeled) >= 50:
        try:
            from sklearn.model_selection import cross_val_score  # noqa: PLC0415

            scores = cross_val_score(pipeline, X, y, cv=3, scoring="roc_auc")
            meta.accuracy_estimate = round(float(scores.mean()), 3)
        except Exception:
            meta.accuracy_estimate = None
    else:
        meta.accuracy_estimate = None

    # ── Persist ───────────────────────────────────────────────────────────
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    joblib.dump(pipeline, MODEL_PATH)

    meta.is_trained = True
    meta.training_samples = len(X_list)
    meta.model_version = f"2.0.0-xgboost-{len(X_list)}"
    meta.last_trained_at = datetime.utcnow().isoformat()
    save_metadata(meta)

    return True, meta
