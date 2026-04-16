"""
features.py
-----------
Converts an EngineFeaturesSchema into a fixed-length numpy vector
suitable for XGBoost training and inference.

NaN values are left as NaN — XGBoost handles missing values natively.
The SimpleImputer in the training pipeline is a belt-and-suspenders
fallback in case a scikit-learn scorer is used downstream.
"""

from __future__ import annotations

import math
import numpy as np

# Avoid circular import — features.py is imported by trainer.py and predictor.py
from ..schemas.feedback import EngineFeaturesSchema

# ── Feature name registry (order must match extract_features) ─────────────

FEATURE_NAMES: list[str] = [
    "mint_authority_active",
    "freeze_authority_active",
    "lp_locked",
    "lp_owned_by_dev",
    "top10_holder_pct",
    "dev_hold_pct",
    "holder_count_log",         # log1p(holder_count)
    "age_minutes_log",          # log1p(age_minutes)
    "market_cap_log",           # log1p(market_cap_usd)
    "volume_5m_log",            # log1p(volume_5m)
    "bot_volume_ratio",
    "max_drawdown_1h",          # 0 when null
    "has_twitter",
    "has_telegram",
    "has_website",
    "reply_count_log",          # log1p(reply_count)
    "is_graduated",
    "is_king_of_hill",
    "dex_boost_active",
    "prior_launch_max_mcap_log",  # log1p
    "dev_hold_pct_high",        # interaction: dev_hold_pct > 20
    "top10_concentrated",       # interaction: top10_holder_pct > 60
    # Derived features (added in Phase 2)
    "has_social",               # has_twitter OR has_telegram OR has_website
    "lp_risk",                  # 1 if lp_owned_by_dev OR lp_locked=False, 0 otherwise
    "age_bucket",               # 0=<5min, 1=5-60min, 2=1-24h, 3=>24h
    "mcap_bucket",              # 0=<10k, 1=10-100k, 2=100k-1M, 3=>1M
    "reply_has_activity",       # reply_count > 5 as 0/1
    # New features (DES-4: signal engine improvement)
    "dev_dump_pct_24h",         # % of supply sold by dev in 24h (formerly dormant)
    "liquidity_removed_pct_24h",  # % of liquidity removed in 24h (formerly dormant)
    "volatility_1h",            # hourly price volatility %
    "dev_top10_ratio",          # dev_hold_pct / top10_holder_pct — insider concentration
]

assert len(FEATURE_NAMES) == 31, "FEATURE_NAMES length mismatch"

NAN = float("nan")


def _bool(val: bool | None) -> float:
    """bool/None → 1.0 / 0.0 / nan."""
    if val is None:
        return NAN
    return 1.0 if val else 0.0


def _log1p(val: float | None, default: float | None = None) -> float:
    """Safe log1p.  If val is None use default; if default is also None → NaN."""
    if val is None:
        return NAN if default is None else math.log1p(default)
    if math.isnan(val):
        return NAN
    return math.log1p(max(val, 0.0))


def extract_features(feats: EngineFeaturesSchema) -> np.ndarray:
    """Return a (31,) float32 array for one coin."""

    dev_hold = feats.dev_hold_pct   # may be None
    top10    = feats.top10_holder_pct  # may be None
    hc       = feats.holder_count      # may be None
    prior    = feats.prior_launch_max_mcap or 0.0
    age      = feats.age_minutes       # float
    mcap     = feats.market_cap_usd    # float

    # Derived: has_social
    has_social = 1.0 if (feats.has_twitter or feats.has_telegram or feats.has_website) else 0.0

    # Derived: lp_risk — 1 if LP is risky (owned by dev or known not locked)
    if feats.lp_owned_by_dev is True or feats.lp_locked is False:
        lp_risk = 1.0
    elif feats.lp_locked is True:
        lp_risk = 0.0
    else:
        lp_risk = NAN  # unknown

    # Derived: age_bucket (0=<5min, 1=5-60min, 2=1-24h, 3=>24h)
    if age < 5:
        age_bucket = 0.0
    elif age < 60:
        age_bucket = 1.0
    elif age < 1440:
        age_bucket = 2.0
    else:
        age_bucket = 3.0

    # Derived: mcap_bucket (0=<10k, 1=10-100k, 2=100k-1M, 3=>1M)
    if mcap < 10_000:
        mcap_bucket = 0.0
    elif mcap < 100_000:
        mcap_bucket = 1.0
    elif mcap < 1_000_000:
        mcap_bucket = 2.0
    else:
        mcap_bucket = 3.0

    # Derived: reply_has_activity
    reply_has_activity = 1.0 if feats.reply_count > 5 else 0.0

    vec: list[float] = [
        _bool(feats.mint_authority_active),           # 0
        _bool(feats.freeze_authority_active),          # 1
        _bool(feats.lp_locked),                        # 2
        _bool(feats.lp_owned_by_dev),                  # 3
        top10 if top10 is not None else NAN,           # 4
        dev_hold if dev_hold is not None else NAN,     # 5
        _log1p(float(hc) if hc is not None else None), # 6 holder_count_log
        _log1p(feats.age_minutes),                     # 7
        _log1p(feats.market_cap_usd),                  # 8
        _log1p(feats.volume_5m),                       # 9
        feats.bot_volume_ratio if feats.bot_volume_ratio is not None else NAN,  # 10
        feats.max_drawdown_1h if feats.max_drawdown_1h is not None else 0.0,    # 11
        float(feats.has_twitter),                      # 12
        float(feats.has_telegram),                     # 13
        float(feats.has_website),                      # 14
        _log1p(float(feats.reply_count)),              # 15
        float(feats.is_graduated),                     # 16
        float(feats.is_king_of_hill),                  # 17
        _bool(feats.dex_boost_active),                 # 18
        _log1p(prior, 0.0),                            # 19 prior_launch_max_mcap_log
        # Interaction features
        (1.0 if dev_hold > 20 else 0.0) if dev_hold is not None else NAN,   # 20
        (1.0 if top10 > 60 else 0.0) if top10 is not None else NAN,         # 21
        # Derived features
        has_social,        # 22
        lp_risk,           # 23
        age_bucket,        # 24
        mcap_bucket,       # 25
        reply_has_activity, # 26
        # New features (DES-4)
        feats.dev_dump_pct_24h if feats.dev_dump_pct_24h is not None else NAN,  # 27
        feats.liquidity_removed_pct_24h if feats.liquidity_removed_pct_24h is not None else NAN,  # 28
        feats.volatility_1h if feats.volatility_1h is not None else NAN,  # 29
        # dev/top10 insider ratio: high = dev dominates the top10
        (dev_hold / top10 if top10 > 0 else NAN) if (dev_hold is not None and top10 is not None) else NAN,  # 30
    ]

    return np.array(vec, dtype=np.float32)


def features_to_matrix(features_list: list[EngineFeaturesSchema]) -> np.ndarray:
    """Stack a list of feature schemas into a (N, 31) matrix."""
    return np.vstack([extract_features(f) for f in features_list])
