from datetime import datetime
from sqlalchemy import (
    Integer, String, Float, BigInteger, DateTime, Text, Index
)
from sqlalchemy.orm import Mapped, mapped_column
from .database import Base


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
