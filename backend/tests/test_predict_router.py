"""
test_predict_router.py
----------------------
Tests for the predict router and predictor service.

Covers:
  1. POST /api/predict — 503 when model not trained
  2. POST /api/predict — successful prediction with mocked model
  3. POST /api/predict — 500 on inference error
  4. Feature extraction (extract_features)
  5. Predictor service (predict function)

Run:
    python -m pytest backend/tests/test_predict_router.py -v
"""

from __future__ import annotations

import math
import os
import sys
from dataclasses import dataclass
from unittest.mock import MagicMock, patch

import numpy as np
import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from backend.schemas.feedback import EngineFeaturesSchema
from backend.services.features import extract_features, FEATURE_NAMES, _bool, _log1p


# ── Feature extraction tests ─────────────────────────────────────────────


class TestExtractFeatures:
    """Tests for extract_features (EngineFeaturesSchema → numpy array)."""

    def test_output_shape(self):
        feats = EngineFeaturesSchema()
        vec = extract_features(feats)
        assert vec.shape == (31,)
        assert vec.dtype == np.float32

    def test_feature_count_matches_names(self):
        assert len(FEATURE_NAMES) == 31

    def test_default_features_no_crash(self):
        """Default (all-None/zero) features should not crash."""
        feats = EngineFeaturesSchema()
        vec = extract_features(feats)
        assert not np.all(np.isnan(vec))  # some defaults are 0, not NaN

    def test_boolean_features_encoded(self):
        feats = EngineFeaturesSchema(
            mint_authority_active=True,
            freeze_authority_active=False,
            lp_locked=True,
            lp_owned_by_dev=False,
        )
        vec = extract_features(feats)
        assert vec[0] == 1.0  # mint_authority_active
        assert vec[1] == 0.0  # freeze_authority_active
        assert vec[2] == 1.0  # lp_locked
        assert vec[3] == 0.0  # lp_owned_by_dev

    def test_log_transforms_applied(self):
        feats = EngineFeaturesSchema(
            holder_count=100,
            age_minutes=60.0,
            market_cap_usd=50000.0,
            volume_5m=1000.0,
        )
        vec = extract_features(feats)
        assert abs(vec[6] - math.log1p(100)) < 0.01   # holder_count_log
        assert abs(vec[7] - math.log1p(60)) < 0.01    # age_minutes_log
        assert abs(vec[8] - math.log1p(50000)) < 0.01 # market_cap_log
        assert abs(vec[9] - math.log1p(1000)) < 0.01  # volume_5m_log

    def test_derived_has_social(self):
        # No social
        feats = EngineFeaturesSchema(has_twitter=False, has_telegram=False, has_website=False)
        vec = extract_features(feats)
        assert vec[22] == 0.0  # has_social

        # Has twitter
        feats = EngineFeaturesSchema(has_twitter=True)
        vec = extract_features(feats)
        assert vec[22] == 1.0

    def test_derived_lp_risk(self):
        # LP owned by dev = risky
        feats = EngineFeaturesSchema(lp_owned_by_dev=True, lp_locked=True)
        vec = extract_features(feats)
        assert vec[23] == 1.0  # lp_risk

        # LP locked and not dev-owned = safe
        feats = EngineFeaturesSchema(lp_owned_by_dev=False, lp_locked=True)
        vec = extract_features(feats)
        assert vec[23] == 0.0

    def test_age_buckets(self):
        # < 5 min → bucket 0
        feats = EngineFeaturesSchema(age_minutes=3.0)
        assert extract_features(feats)[24] == 0.0

        # 5-60 min → bucket 1
        feats = EngineFeaturesSchema(age_minutes=30.0)
        assert extract_features(feats)[24] == 1.0

        # 1-24h → bucket 2
        feats = EngineFeaturesSchema(age_minutes=120.0)
        assert extract_features(feats)[24] == 2.0

        # > 24h → bucket 3
        feats = EngineFeaturesSchema(age_minutes=2000.0)
        assert extract_features(feats)[24] == 3.0

    def test_mcap_buckets(self):
        feats = EngineFeaturesSchema(market_cap_usd=5000.0)
        assert extract_features(feats)[25] == 0.0  # < 10k

        feats = EngineFeaturesSchema(market_cap_usd=50000.0)
        assert extract_features(feats)[25] == 1.0  # 10-100k

        feats = EngineFeaturesSchema(market_cap_usd=500000.0)
        assert extract_features(feats)[25] == 2.0  # 100k-1M

        feats = EngineFeaturesSchema(market_cap_usd=5000000.0)
        assert extract_features(feats)[25] == 3.0  # > 1M

    def test_interaction_features(self):
        feats = EngineFeaturesSchema(dev_hold_pct=25.0, top10_holder_pct=70.0)
        vec = extract_features(feats)
        assert vec[20] == 1.0  # dev_hold_pct > 20
        assert vec[21] == 1.0  # top10 > 60

        feats = EngineFeaturesSchema(dev_hold_pct=10.0, top10_holder_pct=40.0)
        vec = extract_features(feats)
        assert vec[20] == 0.0
        assert vec[21] == 0.0

    def test_reply_has_activity(self):
        feats = EngineFeaturesSchema(reply_count=10)
        assert extract_features(feats)[26] == 1.0

        feats = EngineFeaturesSchema(reply_count=3)
        assert extract_features(feats)[26] == 0.0

    def test_new_features_present(self):
        """DES-4 features: dev_dump, liquidity_removed, volatility, dev_top10_ratio."""
        feats = EngineFeaturesSchema(
            dev_dump_pct_24h=5.0,
            liquidity_removed_pct_24h=10.0,
            volatility_1h=2.5,
            dev_hold_pct=15.0,
            top10_holder_pct=50.0,
        )
        vec = extract_features(feats)
        assert vec[27] == 5.0   # dev_dump_pct_24h
        assert vec[28] == 10.0  # liquidity_removed_pct_24h
        assert vec[29] == 2.5   # volatility_1h
        assert abs(vec[30] - 15.0 / 50.0) < 0.01  # dev/top10 ratio


# ── Helper function tests ────────────────────────────────────────────────


class TestHelpers:
    def test_bool_true(self):
        assert _bool(True) == 1.0

    def test_bool_false(self):
        assert _bool(False) == 0.0

    def test_bool_none_is_nan(self):
        assert math.isnan(_bool(None))

    def test_log1p_normal(self):
        assert abs(_log1p(100.0) - math.log1p(100)) < 0.001

    def test_log1p_none_is_nan(self):
        assert math.isnan(_log1p(None))

    def test_log1p_negative_clamped(self):
        """Negative values should be clamped to 0 before log1p."""
        assert _log1p(-5.0) == 0.0  # log1p(0) = 0

    def test_log1p_nan_input(self):
        assert math.isnan(_log1p(float("nan")))


# ── Predictor service tests ──────────────────────────────────────────────


class TestPredictorService:
    """Tests for the predict() function with mocked model."""

    def test_predict_returns_none_when_untrained(self):
        """predict() should return None when no model is trained."""
        from backend.services.predictor import predict

        mock_meta = MagicMock()
        mock_meta.is_trained = False

        with patch("backend.services.predictor.load_metadata", return_value=mock_meta):
            result = predict(EngineFeaturesSchema(), "mint_test")
            assert result is None

    def test_predict_returns_dict_with_trained_model(self):
        """predict() should return a complete prediction dict."""
        from backend.services.predictor import predict

        mock_meta = MagicMock()
        mock_meta.is_trained = True
        mock_meta.training_samples = 100
        mock_meta.model_version = "test_v1"
        mock_meta.feature_importance = {"holder_count_log": 0.15}

        mock_pipeline = MagicMock()
        mock_pipeline.predict_proba.return_value = np.array([[0.3, 0.7]])

        with (
            patch("backend.services.predictor.load_metadata", return_value=mock_meta),
            patch("backend.services.predictor.MODEL_PATH") as mock_path,
            patch("backend.services.predictor.joblib") as mock_joblib,
        ):
            mock_path.exists.return_value = True
            mock_joblib.load.return_value = mock_pipeline

            result = predict(EngineFeaturesSchema(age_minutes=10, market_cap_usd=50000), "mint_test")

        assert result is not None
        assert result["mint_address"] == "mint_test"
        assert abs(result["rug_probability"] - 0.7) < 0.01
        assert abs(result["sustainability_score"] - 0.3) < 0.01
        assert abs(result["overall_risk_score"] - 70.0) < 1.0
        assert result["model_version"] == "test_v1"
        assert result["training_samples"] == 100
        assert result["is_ml_prediction"] is True
        assert result["confidence"] == 0.5  # 100/200

    def test_predict_raises_on_inference_error(self):
        from backend.services.predictor import predict

        mock_meta = MagicMock()
        mock_meta.is_trained = True

        with (
            patch("backend.services.predictor.load_metadata", return_value=mock_meta),
            patch("backend.services.predictor.MODEL_PATH") as mock_path,
            patch("backend.services.predictor.joblib") as mock_joblib,
        ):
            mock_path.exists.return_value = True
            mock_joblib.load.side_effect = Exception("corrupt model file")

            with pytest.raises(RuntimeError, match="Prediction failed"):
                predict(EngineFeaturesSchema(), "mint_err")


# ── Predict router tests ─────────────────────────────────────────────────


class TestPredictRouter:
    """Integration tests for POST /api/predict endpoint."""

    def test_503_when_model_not_trained(self):
        mock_meta = MagicMock()
        mock_meta.is_trained = False

        with patch("backend.services.predictor.load_metadata", return_value=mock_meta):
            from backend.main import app
            client = TestClient(app)
            resp = client.post("/api/predict", json={
                "mint_address": "mint_503",
                "features": {"age_minutes": 5.0, "market_cap_usd": 10000.0},
            })
            assert resp.status_code == 503
            assert "not trained" in resp.json()["detail"].lower()

    def test_200_with_trained_model(self):
        mock_meta = MagicMock()
        mock_meta.is_trained = True
        mock_meta.training_samples = 50
        mock_meta.model_version = "test_v2"
        mock_meta.feature_importance = None

        mock_pipeline = MagicMock()
        mock_pipeline.predict_proba.return_value = np.array([[0.8, 0.2]])

        with (
            patch("backend.services.predictor.load_metadata", return_value=mock_meta),
            patch("backend.services.predictor.MODEL_PATH") as mock_path,
            patch("backend.services.predictor.joblib") as mock_joblib,
        ):
            mock_path.exists.return_value = True
            mock_joblib.load.return_value = mock_pipeline

            from backend.main import app
            client = TestClient(app)
            resp = client.post("/api/predict", json={
                "mint_address": "mint_200",
                "features": {"age_minutes": 30.0, "market_cap_usd": 50000.0, "volume_5m": 500.0},
            })
            assert resp.status_code == 200
            data = resp.json()
            assert data["mint_address"] == "mint_200"
            assert 0.0 <= data["rug_probability"] <= 1.0
            assert data["is_ml_prediction"] is True
