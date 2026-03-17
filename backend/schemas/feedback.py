from __future__ import annotations

from typing import Optional
from pydantic import BaseModel, ConfigDict


class EngineFeaturesSchema(BaseModel):
    """Mirrors the TypeScript EngineFeatures interface exactly.
    All optional/nullable fields use Optional with a None default.
    """

    # On-chain structural
    mint_authority_active: Optional[bool] = None
    freeze_authority_active: Optional[bool] = None
    lp_locked: Optional[bool] = None
    lp_owned_by_dev: Optional[bool] = None

    # Holder distribution
    top10_holder_pct: Optional[float] = None
    dev_hold_pct: Optional[float] = None
    holder_count: Optional[int] = None
    dev_dump_pct_24h: Optional[float] = None
    liquidity_removed_pct_24h: Optional[float] = None

    # Behavioral / time-series
    age_minutes: float = 0.0
    market_cap_usd: float = 0.0
    volume_5m: float = 0.0
    bot_volume_ratio: Optional[float] = None
    time_to_ath_minutes: Optional[float] = None
    max_drawdown_1h: Optional[float] = None
    holder_growth_24h: Optional[float] = None
    volatility_1h: Optional[float] = None

    # Social signals
    has_twitter: bool = False
    has_telegram: bool = False
    has_website: bool = False
    reply_count: int = 0

    # pump.fun launch signals
    is_graduated: bool = False
    is_king_of_hill: bool = False
    initial_buy_sol: float = 0.0
    v_sol_reserves: float = 0.0
    v_token_reserves: float = 0.0

    # DexScreener market signals
    dex_boost_active: Optional[bool] = None
    prior_launch_max_mcap: Optional[float] = None


class FeedbackEntrySchema(BaseModel):
    model_config = ConfigDict(protected_namespaces=())
    """Single labeled training entry received from the frontend."""

    mint_address: str
    coin_name: str
    predicted_category: str
    risk_score: float
    confidence_score: float
    analysis_timestamp: int
    outcome_timestamp: Optional[int] = None
    outcome: str = "unknown"
    outcome_notes: str = ""
    model_version: str
    flag_codes: Optional[list[str]] = None
    features: Optional[EngineFeaturesSchema] = None
    source: str = "frontend"


class FeedbackBatchSchema(BaseModel):
    """Batch of labeled entries — the main sync payload from the frontend."""

    entries: list[FeedbackEntrySchema]


class FeedbackResponseSchema(BaseModel):
    """Summary of what happened during an upsert operation."""

    stored: int    # newly inserted rows
    updated: int   # existing rows that were updated
    skipped: int   # entries that failed validation / couldn't be saved
