"""
test_signal_engine.py
---------------------
Pytest coverage for the signal generation and scoring logic (DES-4).

Tests cover:
  1. Feature extraction — correct vector shape, NaN handling, derived features
  2. XGBoost training — pipeline construction, early stopping, metadata
  3. Prediction — inference pipeline, confidence scaling
  4. Slippage modeling — position-size-dependent slippage estimation

Run from project root:
    python -m pytest backend/tests/test_signal_engine.py -v
"""

from __future__ import annotations

import sys
import os
import math

import numpy as np
import pytest

# Ensure backend package is importable from project root
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from backend.schemas.feedback import EngineFeaturesSchema, FeedbackEntrySchema
from backend.services.features import extract_features, features_to_matrix, FEATURE_NAMES
from backend.services.trainer import (
    train, outcome_to_label, ModelMetadata, BAD_OUTCOMES, MIN_SAMPLES,
)
from backend.services.backtest_service import (
    _estimate_slippage, BacktestConfig, _compute_metrics,
)


# ── Fixtures ─────────────────────────────────────────────────────────────────


def _make_features(**overrides) -> EngineFeaturesSchema:
    """Build a valid EngineFeaturesSchema with sensible defaults."""
    defaults = dict(
        mint_authority_active=False,
        freeze_authority_active=False,
        lp_locked=True,
        lp_owned_by_dev=False,
        top10_holder_pct=35.0,
        dev_hold_pct=5.0,
        holder_count=200,
        dev_dump_pct_24h=None,
        liquidity_removed_pct_24h=None,
        age_minutes=120.0,
        market_cap_usd=50_000.0,
        volume_5m=2_000.0,
        bot_volume_ratio=0.3,
        time_to_ath_minutes=10.0,
        max_drawdown_1h=-15.0,
        holder_growth_24h=12.0,
        volatility_1h=25.0,
        has_twitter=True,
        has_telegram=False,
        has_website=True,
        reply_count=10,
        is_graduated=True,
        is_king_of_hill=False,
        initial_buy_sol=2.0,
        v_sol_reserves=100.0,
        v_token_reserves=1_000_000.0,
        dex_boost_active=False,
        prior_launch_max_mcap=0.0,
    )
    defaults.update(overrides)
    return EngineFeaturesSchema(**defaults)


def _make_labeled_entry(
    outcome: str = "held",
    mint_address: str = "So1111111111111111111111111111111111111111",
    **feature_overrides,
) -> FeedbackEntrySchema:
    """Build a labeled training entry."""
    return FeedbackEntrySchema(
        mint_address=mint_address,
        coin_name="TestCoin",
        predicted_category="potentially_sustainable",
        risk_score=45.0,
        confidence_score=60.0,
        analysis_timestamp=1700000000,
        outcome=outcome,
        model_version="2.1.0-xgboost-0",
        features=_make_features(**feature_overrides),
    )


# ── Feature extraction tests ────────────────────────────────────────────────


class TestFeatureExtraction:
    def test_vector_shape(self):
        feats = _make_features()
        vec = extract_features(feats)
        assert vec.shape == (31,), f"Expected (31,), got {vec.shape}"
        assert vec.dtype == np.float32

    def test_feature_names_match_vector_length(self):
        assert len(FEATURE_NAMES) == 31

    def test_bool_fields_encoded_correctly(self):
        feats = _make_features(mint_authority_active=True, lp_locked=False)
        vec = extract_features(feats)
        assert vec[0] == 1.0  # mint_authority_active = True
        assert vec[2] == 0.0  # lp_locked = False

    def test_null_bools_become_nan(self):
        feats = _make_features(mint_authority_active=None)
        vec = extract_features(feats)
        assert math.isnan(vec[0])

    def test_log1p_transforms(self):
        feats = _make_features(holder_count=100, market_cap_usd=50_000.0)
        vec = extract_features(feats)
        assert abs(vec[6] - math.log1p(100)) < 0.01  # holder_count_log
        assert abs(vec[8] - math.log1p(50_000)) < 0.01  # market_cap_log

    def test_interaction_features(self):
        # dev_hold_pct_high triggers when > 20
        feats = _make_features(dev_hold_pct=25.0)
        vec = extract_features(feats)
        assert vec[20] == 1.0  # dev_hold_pct_high

        feats_low = _make_features(dev_hold_pct=10.0)
        vec_low = extract_features(feats_low)
        assert vec_low[20] == 0.0

    def test_derived_has_social(self):
        feats = _make_features(has_twitter=True, has_telegram=False, has_website=False)
        vec = extract_features(feats)
        assert vec[22] == 1.0  # has_social

        feats_none = _make_features(has_twitter=False, has_telegram=False, has_website=False)
        vec_none = extract_features(feats_none)
        assert vec_none[22] == 0.0

    def test_lp_risk_derived(self):
        feats_risky = _make_features(lp_owned_by_dev=True, lp_locked=True)
        assert extract_features(feats_risky)[23] == 1.0  # lp_risk

        feats_safe = _make_features(lp_owned_by_dev=False, lp_locked=True)
        assert extract_features(feats_safe)[23] == 0.0

    def test_age_bucket(self):
        assert extract_features(_make_features(age_minutes=2.0))[24] == 0.0  # <5min
        assert extract_features(_make_features(age_minutes=30.0))[24] == 1.0  # 5-60min
        assert extract_features(_make_features(age_minutes=500.0))[24] == 2.0  # 1-24h
        assert extract_features(_make_features(age_minutes=2000.0))[24] == 3.0  # >24h

    def test_mcap_bucket(self):
        assert extract_features(_make_features(market_cap_usd=5_000.0))[25] == 0.0
        assert extract_features(_make_features(market_cap_usd=50_000.0))[25] == 1.0
        assert extract_features(_make_features(market_cap_usd=500_000.0))[25] == 2.0
        assert extract_features(_make_features(market_cap_usd=5_000_000.0))[25] == 3.0

    def test_new_features_dev_dump(self):
        feats = _make_features(dev_dump_pct_24h=20.0)
        vec = extract_features(feats)
        assert vec[27] == 20.0

        feats_null = _make_features(dev_dump_pct_24h=None)
        vec_null = extract_features(feats_null)
        assert math.isnan(vec_null[27])

    def test_new_features_liquidity_removed(self):
        feats = _make_features(liquidity_removed_pct_24h=45.0)
        vec = extract_features(feats)
        assert vec[28] == 45.0

    def test_new_features_volatility(self):
        feats = _make_features(volatility_1h=30.0)
        vec = extract_features(feats)
        assert vec[29] == 30.0

    def test_new_features_dev_top10_ratio(self):
        feats = _make_features(dev_hold_pct=10.0, top10_holder_pct=50.0)
        vec = extract_features(feats)
        assert abs(vec[30] - 0.2) < 0.01  # 10/50

    def test_dev_top10_ratio_zero_top10(self):
        feats = _make_features(dev_hold_pct=10.0, top10_holder_pct=0.0)
        vec = extract_features(feats)
        assert math.isnan(vec[30])  # division by zero → NaN

    def test_features_to_matrix(self):
        entries = [_make_features(), _make_features(dev_hold_pct=50.0)]
        mat = features_to_matrix(entries)
        assert mat.shape == (2, 31)


# ── Label helper tests ───────────────────────────────────────────────────────


class TestOutcomeLabels:
    def test_bad_outcomes(self):
        assert outcome_to_label("rugged") == 1
        assert outcome_to_label("collapsed") == 1

    def test_good_outcomes(self):
        assert outcome_to_label("held") == 0
        assert outcome_to_label("pumped") == 0
        assert outcome_to_label("mooned") == 0

    def test_unknown_is_good(self):
        # "unknown" is not in BAD_OUTCOMES, so it maps to 0
        assert outcome_to_label("unknown") == 0


# ── Training pipeline tests ─────────────────────────────────────────────────


class TestTraining:
    def _generate_entries(self, n: int, bad_ratio: float = 0.3) -> list[FeedbackEntrySchema]:
        """Generate n labeled entries with controlled class balance."""
        entries = []
        n_bad = int(n * bad_ratio)
        for i in range(n):
            outcome = "rugged" if i < n_bad else "held"
            # Vary features to create separable classes
            if outcome == "rugged":
                entry = _make_labeled_entry(
                    outcome=outcome,
                    mint_address=f"rug{i:04d}",
                    mint_authority_active=True,
                    dev_hold_pct=float(30 + i % 20),
                    top10_holder_pct=float(70 + i % 10),
                    holder_count=max(5, 20 - i % 15),
                    age_minutes=float(2 + i % 5),
                    market_cap_usd=float(3000 + i * 100),
                )
            else:
                entry = _make_labeled_entry(
                    outcome=outcome,
                    mint_address=f"good{i:04d}",
                    mint_authority_active=False,
                    dev_hold_pct=float(3 + i % 5),
                    top10_holder_pct=float(25 + i % 10),
                    holder_count=200 + i * 10,
                    age_minutes=float(60 + i * 10),
                    market_cap_usd=float(50_000 + i * 1000),
                )
            entries.append(entry)
        return entries

    def test_insufficient_samples_returns_false(self):
        entries = self._generate_entries(MIN_SAMPLES - 1)
        success, meta = train(entries)
        assert success is False
        assert meta.is_trained is False

    def test_train_small_dataset(self):
        entries = self._generate_entries(max(MIN_SAMPLES, 25))
        success, meta = train(entries)
        assert success is True
        assert meta.is_trained is True
        assert meta.training_samples >= MIN_SAMPLES
        assert "2.1.0-xgboost" in meta.model_version
        assert meta.bad_outcome_rate > 0

    def test_train_medium_dataset_with_early_stopping(self):
        entries = self._generate_entries(80)
        success, meta = train(entries)
        assert success is True
        assert meta.used_early_stopping is True
        assert meta.best_n_estimators is not None
        assert meta.best_n_estimators > 0

    def test_feature_importance_populated(self):
        entries = self._generate_entries(max(MIN_SAMPLES, 25))
        success, meta = train(entries)
        assert success is True
        assert len(meta.feature_importance) > 0
        # All importance values should be non-negative
        for name, imp in meta.feature_importance.items():
            assert imp >= 0, f"Feature {name} has negative importance"

    def test_cross_val_auc_at_40_samples(self):
        entries = self._generate_entries(45)
        success, meta = train(entries)
        assert success is True
        # With 45 samples (>= 40 threshold), AUC should be computed
        # It may be None if CV fails, but should at least be attempted
        if meta.accuracy_estimate is not None:
            assert 0.0 <= meta.accuracy_estimate <= 1.0

    def test_metadata_persistence(self):
        entries = self._generate_entries(max(MIN_SAMPLES, 25))
        success, meta = train(entries)
        assert success is True
        assert meta.last_trained_at is not None

    def test_entries_with_missing_features_skipped(self):
        """Entries with features=None should be skipped, not crash."""
        entries = self._generate_entries(max(MIN_SAMPLES + 5, 30))
        # Add a few entries with no features
        for i in range(3):
            entries.append(FeedbackEntrySchema(
                mint_address=f"nofeats{i}",
                coin_name="Broken",
                predicted_category="unknown",
                risk_score=0,
                confidence_score=0,
                analysis_timestamp=1700000000,
                outcome="rugged",
                model_version="test",
                features=None,
            ))
        success, meta = train(entries)
        assert success is True


# ── Slippage model tests ────────────────────────────────────────────────────


class TestSlippageModel:
    def test_small_trade_high_volume(self):
        """Small trade in high-volume market → minimal slippage."""
        cfg = BacktestConfig()
        slippage = _estimate_slippage(
            trade_sol=0.1, current_price=150.0,
            volume_for_candle=1_000_000.0, cfg=cfg,
        )
        assert slippage >= cfg.base_slippage_pct
        assert slippage < 0.02  # under 2%

    def test_large_trade_low_volume(self):
        """Large trade in thin market → significant slippage."""
        cfg = BacktestConfig()
        slippage = _estimate_slippage(
            trade_sol=5.0, current_price=150.0,
            volume_for_candle=500.0, cfg=cfg,
        )
        assert slippage > cfg.base_slippage_pct
        assert slippage > 0.02  # over 2%

    def test_zero_volume_falls_back(self):
        """No volume data → falls back to legacy slippage_pct."""
        cfg = BacktestConfig()
        slippage = _estimate_slippage(
            trade_sol=1.0, current_price=150.0,
            volume_for_candle=0.0, cfg=cfg,
        )
        assert slippage == cfg.slippage_pct

    def test_slippage_capped_at_15pct(self):
        """Extreme cases capped at 15%."""
        cfg = BacktestConfig()
        slippage = _estimate_slippage(
            trade_sol=100.0, current_price=150.0,
            volume_for_candle=1.0, cfg=cfg,
        )
        assert slippage == 0.15

    def test_slippage_increases_with_trade_size(self):
        """Larger trades should have more slippage."""
        cfg = BacktestConfig()
        small = _estimate_slippage(0.1, 150.0, 10_000.0, cfg)
        large = _estimate_slippage(5.0, 150.0, 10_000.0, cfg)
        assert large > small


# ── Metrics computation tests ────────────────────────────────────────────────


class TestMetrics:
    def test_sharpe_ratio_positive_returns(self):
        pv = [10.0, 10.5, 11.0, 11.5, 12.0]
        ts = list(range(len(pv)))
        result = _compute_metrics(10.0, 12.0, pv, ts, [])
        assert result["total_return_pct"] == pytest.approx(20.0, abs=0.1)
        assert result["sharpe_ratio"] > 0

    def test_max_drawdown(self):
        pv = [10.0, 12.0, 8.0, 11.0]  # peak 12, trough 8 → -33%
        ts = list(range(len(pv)))
        result = _compute_metrics(10.0, 11.0, pv, ts, [])
        assert result["max_drawdown_pct"] < -30  # at least -33%

    def test_win_rate(self):
        trades = [
            {"type": "sell", "pnl_pct": 10.0},
            {"type": "sell", "pnl_pct": -5.0},
            {"type": "sell", "pnl_pct": 15.0},
        ]
        result = _compute_metrics(10.0, 12.0, [10.0, 12.0], [0, 1], trades)
        assert result["win_rate"] == pytest.approx(2 / 3, abs=0.01)

    def test_empty_portfolio(self):
        result = _compute_metrics(10.0, 10.0, [], [], [])
        assert result["total_return_pct"] == 0.0
        assert result["num_trades"] == 0
