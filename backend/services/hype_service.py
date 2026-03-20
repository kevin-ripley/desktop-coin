"""
hype_service.py
---------------
Hype Sentiment Engine — 4-dimension score aggregator.

Combines scores from:
  meta_score      (20%)  hype_metadata.py  — description, image, quality
  dev_score       (35%)  hype_dev.py       — wallet reputation, launch history
  community_score (30%)  hype_telegram.py  — pre-launch community detection
  velocity_score  (15%)  hype_velocity.py  — bonding curve wallet diversity

Final HypeScore (0–100):
  (meta×2 + dev×3.5 + community×3 + velocity×1.5) × 10

HypeGrade:
  S  85–100   bright green
  A  70–84    green
  B  50–69    amber
  C  30–49    gray
  D  0–29     red

Instant-force-D flags (from hype_metadata):
  IMPERSONATION, NUMBERED_COPY, TRIPLE_RUG_TEMPLATE

Ollama enrichment (only if preliminary score > 45):
  Model: llama3.2 (already hot from existing explain.ts integration)
  Adds up to +14 pts (organic) or -50 pts (scam) to the final score.

Result is cached in SQLite hype_results table for fast lookup.
Cache TTL: 5 minutes for live tokens, permanent after outcome is known.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any, Optional

import httpx
from sqlalchemy.orm import Session

from ..db.database import SessionLocal
from ..db.hype_models import HypeResult
from . import hype_dev, hype_metadata, hype_telegram, hype_velocity

logger = logging.getLogger("hype_service")

# ── Constants ─────────────────────────────────────────────────────────────────

CACHE_TTL_MS   = 300_000   # 5 minutes
OLLAMA_URL     = "http://localhost:11434/api/generate"
OLLAMA_MODEL   = "llama3.2"
OLLAMA_TIMEOUT = 10.0

_GRADE_FORCE_D_FLAGS = {"IMPERSONATION", "NUMBERED_COPY", "TRIPLE_RUG_TEMPLATE"}

# ── Ollama enrichment ─────────────────────────────────────────────────────────

async def _ollama_classify(
    name:           str,
    symbol:         str,
    description:    str,
    dev_detail:     dict,
    tg_detail:      dict,
    vel_detail:     dict,
) -> Optional[dict]:
    """
    Send token context to Ollama for hype classification.
    Returns {"hype_type": str, "signals": list[str], "confidence": int} or None.
    """
    prompt = (
        f"name={name} symbol={symbol}\n"
        f'description="{(description or "")[:300]}"\n'
        f"dev_launches={dev_detail.get('total_launches', 0)} "
        f"dev_graduated={dev_detail.get('graduated_count', 0)}\n"
        f"tg_members={tg_detail.get('member_count', 0)} "
        f"tg_pre_launch_hours={tg_detail.get('pre_launch_hours', 'unknown')}\n"
        f"fill_rate_sol_per_min={vel_detail.get('sol_per_min', 0)} "
        f"wallet_diversity={vel_detail.get('diversity_ratio', 0)}"
    )
    system = (
        "Crypto token hype classifier. Respond ONLY with valid JSON. No prose. "
        'Schema: {"hype_type":"organic|coordinated|scam","signals":["..."],"confidence":0-10}'
    )
    try:
        async with httpx.AsyncClient(timeout=OLLAMA_TIMEOUT) as client:
            resp = await client.post(OLLAMA_URL, json={
                "model":    OLLAMA_MODEL,
                "system":   system,
                "prompt":   prompt,
                "stream":   False,
                "options":  {"temperature": 0.1, "num_predict": 80},
                "keep_alive": "10m",
            })
            if resp.status_code != 200:
                return None
            raw = resp.json().get("response", "").strip()
            # Extract first JSON object from response
            start = raw.find("{")
            end   = raw.rfind("}") + 1
            if start < 0 or end <= start:
                return None
            return json.loads(raw[start:end])
    except Exception as exc:
        logger.debug("Ollama classify failed: %s", exc)
        return None


# ── Grade calculation ─────────────────────────────────────────────────────────

def _to_grade(score: float, has_force_d: bool) -> str:
    if has_force_d:
        return "D"
    if score >= 85:
        return "S"
    if score >= 70:
        return "A"
    if score >= 50:
        return "B"
    if score >= 30:
        return "C"
    return "D"


# ── Main analysis pipeline ────────────────────────────────────────────────────

async def analyze(
    mint:           str,
    name:           str,
    symbol:         str,
    description:    Optional[str],
    image_url:      Optional[str],
    website:        Optional[str],
    telegram:       Optional[str],
    dev_pubkey:     str,
    created_ts_ms:  int,
) -> dict:
    """
    Run all 4 scoring dimensions in parallel, aggregate, optionally run Ollama.
    Persists result to SQLite. Returns HypeResult.to_dict().
    """
    # ── 1. Parallel dimension scoring ─────────────────────────────────────────
    meta_task = asyncio.create_task(
        hype_metadata.score_metadata(mint, name, description, image_url, website)
    )
    dev_task = asyncio.create_task(
        hype_dev.score_dev(dev_pubkey, mint, created_ts_ms)
    )
    tg_task = asyncio.create_task(
        hype_telegram.score_telegram(telegram, created_ts_ms)
    )

    # Velocity score is synchronous (reads in-memory state already populated by trade events)
    vel_score, vel_detail = hype_velocity.score_velocity(mint)

    # Await the async tasks
    meta_score, meta_flags, meta_detail = await meta_task
    dev_score,  dev_detail              = await dev_task
    tg_score,   tg_detail               = await tg_task

    all_flags = list(meta_flags)

    # ── 2. Weighted aggregate ─────────────────────────────────────────────────
    # weights: meta=20%, dev=35%, community=30%, velocity=15%
    preliminary = (
        meta_score  * 2.0  +
        dev_score   * 3.5  +
        tg_score    * 3.0  +
        vel_score   * 1.5
    ) * 10.0   # scale to 0–100

    # ── 3. Ollama enrichment (only if score warrants it) ──────────────────────
    ollama_type       = ""
    ollama_confidence = 0

    if preliminary > 45 and not any(f in _GRADE_FORCE_D_FLAGS for f in all_flags):
        llm = await _ollama_classify(
            name, symbol, description or "", dev_detail, tg_detail, vel_detail
        )
        if llm:
            ollama_type       = llm.get("hype_type", "")
            ollama_confidence = int(llm.get("confidence", 0))
            if ollama_type == "organic":
                preliminary += ollama_confidence * 2    # max +14 pts
            elif ollama_type == "scam":
                preliminary -= ollama_confidence * 5    # max -50 pts
                all_flags.append("LLM_SCAM")

    # ── 4. Clamp + grade ──────────────────────────────────────────────────────
    final_score = max(0.0, min(100.0, preliminary))
    has_force_d = bool(set(all_flags) & _GRADE_FORCE_D_FLAGS)
    grade       = _to_grade(final_score, has_force_d)
    if has_force_d:
        final_score = min(final_score, 25.0)

    # ── 5. Persist to SQLite ──────────────────────────────────────────────────
    _upsert_result(
        mint             = mint,
        hype_score       = final_score,
        hype_grade       = grade,
        meta_score       = meta_score,
        dev_score        = dev_score,
        community_score  = tg_score,
        velocity_score   = vel_score,
        ollama_type      = ollama_type,
        ollama_confidence= ollama_confidence,
        flags            = all_flags,
    )

    return {
        "mint":             mint,
        "hype_score":       round(final_score, 1),
        "hype_grade":       grade,
        "meta_score":       round(meta_score, 2),
        "dev_score":        round(dev_score, 2),
        "community_score":  round(tg_score, 2),
        "velocity_score":   round(vel_score, 2),
        "ollama_type":      ollama_type,
        "ollama_confidence":ollama_confidence,
        "flags":            all_flags,
        "computed_at":      int(time.time() * 1000),
        "detail": {
            "metadata":   meta_detail,
            "dev":        dev_detail,
            "telegram":   tg_detail,
            "velocity":   vel_detail,
        },
    }


# ── SQLite persistence ────────────────────────────────────────────────────────

def _upsert_result(
    mint: str,
    hype_score: float, hype_grade: str,
    meta_score: float, dev_score: float,
    community_score: float, velocity_score: float,
    ollama_type: str, ollama_confidence: int,
    flags: list[str],
) -> None:
    db: Session = SessionLocal()
    try:
        existing = db.get(HypeResult, mint)
        now_ms   = int(time.time() * 1000)
        if existing:
            existing.hype_score        = hype_score
            existing.hype_grade        = hype_grade
            existing.meta_score        = meta_score
            existing.dev_score         = dev_score
            existing.community_score   = community_score
            existing.velocity_score    = velocity_score
            existing.ollama_type       = ollama_type
            existing.ollama_confidence = ollama_confidence
            existing.flags             = ",".join(flags)
            existing.computed_at       = now_ms
        else:
            db.add(HypeResult(
                mint              = mint,
                hype_score        = hype_score,
                hype_grade        = hype_grade,
                meta_score        = meta_score,
                dev_score         = dev_score,
                community_score   = community_score,
                velocity_score    = velocity_score,
                ollama_type       = ollama_type,
                ollama_confidence = ollama_confidence,
                flags             = ",".join(flags),
                computed_at       = now_ms,
            ))
        db.commit()
    except Exception as exc:
        logger.warning("_upsert_result error: %s", exc)
        db.rollback()
    finally:
        db.close()


def get_cached_result(mint: str) -> Optional[dict]:
    """Return cached HypeResult if it exists and is < 5 min old."""
    db: Session = SessionLocal()
    try:
        row = db.get(HypeResult, mint)
        if not row:
            return None
        age_ms = int(time.time() * 1000) - row.computed_at
        if age_ms > CACHE_TTL_MS and row.outcome == "unknown":
            return None   # stale — caller should re-analyze
        return row.to_dict()
    finally:
        db.close()


def record_outcome(mint: str, outcome: str, dev_pubkey: str = "", description: str = "") -> None:
    """
    Record the real-world outcome for a token.
    Propagates to dev reputation + rug template library as needed.
    """
    db: Session = SessionLocal()
    try:
        row = db.get(HypeResult, mint)
        if row:
            row.outcome = outcome
            db.commit()
    finally:
        db.close()

    # Propagate to dev reputation
    if dev_pubkey:
        hype_dev.update_dev_outcome(dev_pubkey, mint, outcome)

    # Add to rug template library
    if outcome == "rugged" and description:
        hype_metadata.add_rug_template(description, mint)

    # Update image hash outcome
    hype_metadata.update_image_outcome(mint, outcome)
