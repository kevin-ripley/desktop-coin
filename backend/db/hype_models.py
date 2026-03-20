"""
hype_models.py
--------------
SQLAlchemy ORM models for the Hype Sentiment Engine's local knowledge graph.

Tables:
  dev_wallets    — per-developer reputation record, built from observed launches
  dev_tokens     — each token a dev has launched (outcome updated over time)
  rug_templates  — known-rug description text, used for similarity fingerprinting
  image_hashes   — perceptual hashes of token images from known-rug tokens
  hype_results   — computed HypeScore + HypeGrade per token (cache)

These tables compound in value over time: the more tokens we observe, the more
dev wallets we know about and the richer the rug-template library becomes.
"""

from __future__ import annotations

from datetime import datetime
from sqlalchemy import (
    BigInteger, DateTime, Float, Index, Integer,
    String, Text, UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from .database import Base


# ── Dev wallet reputation ──────────────────────────────────────────────────────

class DevWallet(Base):
    """
    One row per unique developer pubkey seen on pump.fun.
    Updated in-place whenever the same dev launches a new token.
    """
    __tablename__ = "dev_wallets"

    pubkey:          Mapped[str]   = mapped_column(String, primary_key=True)
    first_seen_ts:   Mapped[int]   = mapped_column(BigInteger, nullable=False, default=0)
    sol_balance:     Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    total_launches:  Mapped[int]   = mapped_column(Integer, nullable=False, default=0)
    graduated_count: Mapped[int]   = mapped_column(Integer, nullable=False, default=0)
    rug_count:       Mapped[int]   = mapped_column(Integer, nullable=False, default=0)
    wallet_age_days: Mapped[float] = mapped_column(Float, nullable=False, default=-1.0)
    # Unix ms of the most recent Helius lookup (so we know when to refresh)
    last_updated_ts: Mapped[int]   = mapped_column(BigInteger, nullable=False, default=0)
    created_at:      Mapped[datetime] = mapped_column(
        DateTime, nullable=False, default=datetime.utcnow
    )

    def __repr__(self) -> str:
        return (
            f"<DevWallet pubkey={self.pubkey[:8]}… "
            f"launches={self.total_launches} graduated={self.graduated_count}>"
        )


class DevToken(Base):
    """
    One row per (dev, token) pair.
    outcome is filled in when we later label the token via /api/hype/outcome.
    """
    __tablename__ = "dev_tokens"
    __table_args__ = (
        UniqueConstraint("pubkey", "mint", name="uq_dev_token"),
        Index("ix_dev_tokens_pubkey", "pubkey"),
        Index("ix_dev_tokens_mint", "mint"),
    )

    id:        Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    pubkey:    Mapped[str] = mapped_column(String, nullable=False)
    mint:      Mapped[str] = mapped_column(String, nullable=False)
    launch_ts: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    # 'unknown' | 'rugged' | 'collapsed' | 'held' | 'pumped'
    outcome:   Mapped[str] = mapped_column(String, nullable=False, default="unknown")
    # Whether this token graduated to Raydium
    graduated: Mapped[int] = mapped_column(Integer, nullable=False, default=0)  # 0/1 bool
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, default=datetime.utcnow
    )

    def __repr__(self) -> str:
        return f"<DevToken mint={self.mint[:8]}… outcome={self.outcome}>"


# ── Rug-template fingerprint library ─────────────────────────────────────────

class RugTemplate(Base):
    """
    Known rug token descriptions used for Jaccard similarity matching.
    Seeded with 50 known-rug descriptions at startup; auto-grows as tokens
    are labeled 'rugged' via the outcome feedback endpoint.
    """
    __tablename__ = "rug_templates"

    id:          Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    description: Mapped[str] = mapped_column(Text, nullable=False)
    source_mint: Mapped[str] = mapped_column(String, nullable=False, default="seed")
    added_ts:    Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)

    def __repr__(self) -> str:
        return f"<RugTemplate id={self.id} mint={self.source_mint[:8]}…>"


# ── Image perceptual hash library ─────────────────────────────────────────────

class ImageHash(Base):
    """
    64-bit perceptual hash (pHash) of each token's logo image.
    Used to detect when a dev reuses the same (or near-identical) image
    across multiple rug launches.
    """
    __tablename__ = "image_hashes"

    mint:    Mapped[str] = mapped_column(String, primary_key=True)
    phash:   Mapped[str] = mapped_column(String, nullable=False)  # hex-encoded 64-bit hash
    # 'unknown' | 'rugged' | 'collapsed' | 'held' | 'pumped'
    outcome: Mapped[str] = mapped_column(String, nullable=False, default="unknown")
    added_ts: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)

    __table_args__ = (
        Index("ix_image_hashes_outcome", "outcome"),
    )

    def __repr__(self) -> str:
        return f"<ImageHash mint={self.mint[:8]}… phash={self.phash[:16]}>"


# ── Hype score cache ──────────────────────────────────────────────────────────

class HypeResult(Base):
    """
    Computed HypeScore and HypeGrade for each token.
    Acts as a cache — re-computed if older than 5 minutes for a live token.
    """
    __tablename__ = "hype_results"
    __table_args__ = (
        Index("ix_hype_results_grade", "hype_grade"),
        Index("ix_hype_results_computed_at", "computed_at"),
    )

    mint:               Mapped[str]   = mapped_column(String, primary_key=True)
    hype_score:         Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    # 'S' | 'A' | 'B' | 'C' | 'D'
    hype_grade:         Mapped[str]   = mapped_column(String, nullable=False, default="C")

    # Per-dimension scores (0–10 each)
    meta_score:         Mapped[float] = mapped_column(Float, nullable=False, default=5.0)
    dev_score:          Mapped[float] = mapped_column(Float, nullable=False, default=5.0)
    community_score:    Mapped[float] = mapped_column(Float, nullable=False, default=5.0)
    velocity_score:     Mapped[float] = mapped_column(Float, nullable=False, default=5.0)

    # Ollama enrichment (may be empty if score was too low to invoke LLM)
    ollama_type:        Mapped[str]   = mapped_column(String, nullable=False, default="")
    ollama_confidence:  Mapped[int]   = mapped_column(Integer, nullable=False, default=0)

    # Comma-separated flag codes that fired (e.g. "TEMPLATE_MATCH,DUPLICATE_IMAGE")
    flags:              Mapped[str]   = mapped_column(String, nullable=False, default="")

    # Computed at (unix ms) — used to detect stale cache entries
    computed_at:        Mapped[int]   = mapped_column(BigInteger, nullable=False, default=0)

    # Outcome recorded later via /api/hype/outcome
    outcome:            Mapped[str]   = mapped_column(String, nullable=False, default="unknown")

    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, default=datetime.utcnow
    )

    def to_dict(self) -> dict:
        return {
            "mint":             self.mint,
            "hype_score":       self.hype_score,
            "hype_grade":       self.hype_grade,
            "meta_score":       self.meta_score,
            "dev_score":        self.dev_score,
            "community_score":  self.community_score,
            "velocity_score":   self.velocity_score,
            "ollama_type":      self.ollama_type,
            "ollama_confidence":self.ollama_confidence,
            "flags":            self.flags.split(",") if self.flags else [],
            "computed_at":      self.computed_at,
            "outcome":          self.outcome,
        }

    def __repr__(self) -> str:
        return (
            f"<HypeResult mint={self.mint[:8]}… "
            f"grade={self.hype_grade} score={self.hype_score:.1f}>"
        )
