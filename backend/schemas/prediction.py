from __future__ import annotations

from typing import Optional
from pydantic import BaseModel, ConfigDict
from .feedback import EngineFeaturesSchema


class PredictionRequestSchema(BaseModel):
    mint_address: str
    features: EngineFeaturesSchema


class PredictionResponseSchema(BaseModel):
    model_config = ConfigDict(protected_namespaces=())
    mint_address: str
    rug_probability: float          # 0–1 (XGBoost prob for class=1)
    collapse_probability: float     # same as rug_prob for binary model
    sustainability_score: float     # 1 - rug_probability
    overall_risk_score: float       # rug_probability * 100
    model_version: str
    confidence: float               # grows with training sample count (0–1)
    feature_importance: Optional[dict[str, float]] = None
    training_samples: int
    is_ml_prediction: bool = True


class ModelStatusSchema(BaseModel):
    model_config = ConfigDict(protected_namespaces=())
    is_trained: bool
    model_version: str
    training_samples: int
    labeled_samples: int
    bad_outcome_rate: float
    last_trained_at: Optional[str]
    feature_importance: Optional[dict[str, float]]
    accuracy_estimate: Optional[float]
