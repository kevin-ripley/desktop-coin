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

Training improvements (DES-4):
  - Validation split with early stopping when N >= 60
  - Monotonic constraints for domain-informed features
  - Improved hyperparameters for medium datasets (50-200)
  - Cross-validation AUC lowered to N >= 40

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
from sklearn.model_selection import train_test_split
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
        self.model_version: str = "2.1.0-xgboost-0"
        self.training_samples: int = 0
        self.labeled_samples: int = 0
        self.bad_outcome_rate: float = 0.0
        self.last_trained_at: str | None = None
        self.feature_importance: dict[str, float] = {}
        self.accuracy_estimate: float | None = None
        self.best_n_estimators: int | None = None
        self.used_early_stopping: bool = False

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
    # Medium dataset (50-200): moderate depth, early stopping when possible
    # Large dataset (200+): deeper trees, more regularization
    max_depth       = 2 if n < 50 else 3 if n < 200 else 5
    min_child_w     = 1 if n < 50 else 2 if n < 100 else 3
    gamma_val       = 0.0 if n < 50 else 0.03 if n < 200 else 0.1
    n_est           = 100 if n < 50 else 300 if n < 200 else 500
    lr              = 0.1 if n < 50 else 0.05 if n < 200 else 0.02

    # ── Monotonic constraints (domain-informed) ──────────────────────────
    # Higher values of risk indicators should push predictions towards
    # bad outcome (1), and vice versa for protective features.
    # Constraint: 1 = increasing → more bad, -1 = increasing → more good, 0 = no constraint
    # Order matches FEATURE_NAMES in features.py
    monotone_constraints = (
        1,   # mint_authority_active      → higher = more risky
        1,   # freeze_authority_active    → higher = more risky
        -1,  # lp_locked                 → locked = safer
        1,   # lp_owned_by_dev           → dev-owned LP = risky
        1,   # top10_holder_pct          → concentrated = risky
        1,   # dev_hold_pct              → higher dev hold = risky
        -1,  # holder_count_log          → more holders = safer
        0,   # age_minutes_log           → ambiguous (young = risky, very old = stale)
        0,   # market_cap_log            → ambiguous
        0,   # volume_5m_log             → ambiguous
        1,   # bot_volume_ratio          → more bots = risky
        1,   # max_drawdown_1h           → deeper drawdown = risky
        -1,  # has_twitter               → social = safer
        -1,  # has_telegram              → social = safer
        -1,  # has_website               → social = safer
        0,   # reply_count_log           → ambiguous (could be bot spam)
        -1,  # is_graduated              → graduated = safer
        0,   # is_king_of_hill           → ambiguous
        -1,  # dex_boost_active          → paid boost = commitment
        0,   # prior_launch_max_mcap_log → ambiguous
        1,   # dev_hold_pct_high         → interaction: risky
        1,   # top10_concentrated        → interaction: risky
        -1,  # has_social                → social = safer
        1,   # lp_risk                   → risky
        0,   # age_bucket                → ambiguous
        0,   # mcap_bucket               → ambiguous
        0,   # reply_has_activity         → ambiguous
        1,   # dev_dump_pct_24h          → more dev dumping = risky
        1,   # liquidity_removed_pct_24h → more LP removed = risky
        0,   # volatility_1h             → ambiguous (high vol can be pump or dump)
        1,   # dev_top10_ratio           → dev dominates top10 = risky
    )

    # ── Build pipeline ────────────────────────────────────────────────────
    pipeline = Pipeline(
        steps=[
            ("imputer", SimpleImputer(strategy="median", keep_empty_features=True)),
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
                    monotone_constraints=monotone_constraints,
                    early_stopping_rounds=15 if n >= 60 else None,
                    eval_metric="logloss",
                    random_state=42,
                    n_jobs=-1,
                    verbosity=0,
                ),
            ),
        ]
    )

    # ── Early stopping with validation split when enough data ────────────
    use_early_stopping = n >= 60
    if use_early_stopping:
        X_train, X_val, y_train, y_val = train_test_split(
            X, y, test_size=0.15, random_state=42, stratify=y,
        )
        # Impute train/val separately to avoid data leakage
        imputer = pipeline.named_steps["imputer"]
        X_train_imp = imputer.fit_transform(X_train)
        X_val_imp = imputer.transform(X_val)

        pipeline.named_steps["clf"].fit(
            X_train_imp, y_train,
            eval_set=[(X_val_imp, y_val)],
            verbose=False,
        )
        # Record best iteration
        best_iter = pipeline.named_steps["clf"].best_iteration
        meta.best_n_estimators = best_iter + 1 if best_iter is not None else n_est
    else:
        pipeline.fit(X, y)
        meta.best_n_estimators = n_est

    # ── Feature importance ────────────────────────────────────────────────
    importances: np.ndarray = pipeline.named_steps["clf"].feature_importances_
    meta.feature_importance = {
        name: round(float(imp), 4)
        for name, imp in sorted(
            zip(FEATURE_NAMES, importances), key=lambda x: -x[1]
        )
    }

    # ── Optional cross-val AUC (lowered threshold to 40 samples) ────────
    if len(labeled) >= 40:
        try:
            from sklearn.model_selection import cross_val_score, StratifiedKFold  # noqa: PLC0415

            cv = StratifiedKFold(n_splits=3, shuffle=True, random_state=42)
            scores = cross_val_score(pipeline, X, y, cv=cv, scoring="roc_auc")
            meta.accuracy_estimate = round(float(scores.mean()), 3)
        except Exception:
            meta.accuracy_estimate = None
    else:
        meta.accuracy_estimate = None

    meta.used_early_stopping = use_early_stopping

    # ── Persist ───────────────────────────────────────────────────────────
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    joblib.dump(pipeline, MODEL_PATH)

    meta.is_trained = True
    meta.training_samples = len(X_list)
    meta.model_version = f"2.1.0-xgboost-{len(X_list)}"
    meta.last_trained_at = datetime.utcnow().isoformat()
    save_metadata(meta)

    return True, meta
