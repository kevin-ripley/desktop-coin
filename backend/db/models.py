from datetime import datetime
from sqlalchemy import (
    Integer, String, Float, BigInteger, DateTime, Text, Index
)
from sqlalchemy.orm import Mapped, mapped_column
from .database import Base


class SniperPosition(Base):
    """Open sniper paper-trading position — persisted across backend restarts."""

    __tablename__ = "sniper_positions"

    id: Mapped[str]   = mapped_column(String, primary_key=True)
    mint: Mapped[str] = mapped_column(String, index=True, nullable=False)
    symbol: Mapped[str]   = mapped_column(String, nullable=False, default="?")
    strategy: Mapped[str] = mapped_column(String, nullable=False)

    entry_price_usd: Mapped[float] = mapped_column(Float, nullable=False)
    entry_mc_usd:    Mapped[float] = mapped_column(Float, nullable=False)
    entry_sol:       Mapped[float] = mapped_column(Float, nullable=False)
    entry_ts:        Mapped[int]   = mapped_column(BigInteger, nullable=False)

    tokens_held:     Mapped[float] = mapped_column(Float, nullable=False)
    peak_price_usd:  Mapped[float] = mapped_column(Float, nullable=False)
    tp_hit:          Mapped[int]   = mapped_column(Integer, nullable=False, default=0)
    moonbag_tokens:  Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    risk_score:      Mapped[float] = mapped_column(Float, nullable=False, default=0.0)

    def __repr__(self) -> str:
        return f"<SniperPosition id={self.id!r} mint={self.mint[:8]!r} strategy={self.strategy!r}>"


class SniperTrade(Base):
    """Closed sniper trade — persisted for history and AI learning."""

    __tablename__ = "sniper_trades"

    id: Mapped[str]   = mapped_column(String, primary_key=True)
    mint: Mapped[str] = mapped_column(String, index=True, nullable=False)
    symbol: Mapped[str]   = mapped_column(String, nullable=False, default="?")
    strategy: Mapped[str] = mapped_column(String, nullable=False)

    entry_price_usd: Mapped[float] = mapped_column(Float, nullable=False)
    exit_price_usd:  Mapped[float] = mapped_column(Float, nullable=False)
    entry_mc_usd:    Mapped[float] = mapped_column(Float, nullable=False)
    exit_mc_usd:     Mapped[float] = mapped_column(Float, nullable=False)
    entry_sol:       Mapped[float] = mapped_column(Float, nullable=False)
    exit_sol:        Mapped[float] = mapped_column(Float, nullable=False)
    pnl_sol:         Mapped[float] = mapped_column(Float, nullable=False)
    pnl_pct:         Mapped[float] = mapped_column(Float, nullable=False)
    exit_reason:     Mapped[str]   = mapped_column(String, nullable=False)
    entry_ts:        Mapped[int]   = mapped_column(BigInteger, nullable=False)
    exit_ts:         Mapped[int]   = mapped_column(BigInteger, nullable=False)
    simulated:       Mapped[int]   = mapped_column(Integer, nullable=False, default=1)
    risk_score:      Mapped[float] = mapped_column(Float, nullable=False, default=0.0)

    __table_args__ = (
        Index("ix_sniper_trades_exit_ts", "exit_ts"),
    )

    def __repr__(self) -> str:
        return f"<SniperTrade id={self.id!r} pnl_pct={self.pnl_pct:.1f}%>"


class SpreadObservation(Base):
    """Per-mint spread observation logged by the Jupiter bot each scan cycle.

    Used to identify tokens with recurring spread windows and tune strategy.
    Pruned to 7 days on startup.
    """

    __tablename__ = "spread_observations"

    id: Mapped[int]   = mapped_column(Integer, primary_key=True, autoincrement=True)
    mint: Mapped[str] = mapped_column(String, index=True, nullable=False)
    observed_at: Mapped[int]   = mapped_column(BigInteger, nullable=False)   # unix ms
    spread_pct:  Mapped[float] = mapped_column(Float, nullable=False)
    net_pct:     Mapped[float] = mapped_column(Float, nullable=False)
    was_executed: Mapped[int]  = mapped_column(Integer, nullable=False, default=0)

    __table_args__ = (
        Index("ix_spread_observations_mint_ts", "mint", "observed_at"),
    )

    def __repr__(self) -> str:
        return f"<SpreadObservation mint={self.mint[:8]!r} spread={self.spread_pct:.3f}%>"


class TrainingEntry(Base):
    """Persistent record of every coin analysis + its eventual outcome."""

    __tablename__ = "training_entries"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)

    # Coin identity
    mint_address: Mapped[str] = mapped_column(String, unique=True, index=True, nullable=False)
    coin_name: Mapped[str] = mapped_column(String, nullable=False, default="")

    # Risk engine output at analysis time
    risk_score: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    confidence_score: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    predicted_category: Mapped[str] = mapped_column(String, nullable=False, default="insufficient_data")
    model_version: Mapped[str] = mapped_column(String, nullable=False, default="")

    # Which heuristic flags fired (comma-separated codes)
    flag_codes: Mapped[str] = mapped_column(String, nullable=False, default="")

    # What actually happened
    outcome: Mapped[str] = mapped_column(
        String, nullable=False, default="unknown",
        # values: 'rugged' | 'collapsed' | 'held' | 'pumped' | 'unknown'
    )
    outcome_notes: Mapped[str] = mapped_column(String, nullable=False, default="")

    # Timestamps (unix milliseconds)
    analysis_timestamp: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    outcome_timestamp: Mapped[int | None] = mapped_column(BigInteger, nullable=True)

    # Full JSON-encoded EngineFeatures snapshot (for ML training)
    features_json: Mapped[str | None] = mapped_column(Text, nullable=True)

    # Metadata
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, default=datetime.utcnow
    )
    # 'frontend' = synced from browser localStorage
    # 'auto'     = recorded by an automated scanner
    # 'manual'   = entered directly via API
    source: Mapped[str] = mapped_column(String, nullable=False, default="frontend")

    # Extra index for fast outcome-filtered queries
    __table_args__ = (
        Index("ix_training_entries_outcome", "outcome"),
    )

    def __repr__(self) -> str:
        return (
            f"<TrainingEntry mint={self.mint_address!r} "
            f"outcome={self.outcome!r} score={self.risk_score}>"
        )
