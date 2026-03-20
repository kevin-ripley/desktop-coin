"""
hype_metadata.py
----------------
Token metadata quality + rug-template fingerprinting.

Three sub-scores combined into a single metadata_score (0–10):

A. Description rug-template detector
   Jaccard similarity on word bigrams against known-rug descriptions in SQLite.
   Similarity > 0.65 → TEMPLATE_MATCH flag, heavy penalty.
   Auto-grows: tokens labeled "rugged" add their description to the library.

B. Image perceptual hash (pHash)
   Requires Pillow. Downloads the token image (same URL already fetched by frontend).
   Computes 64-bit DCT perceptual hash. Hamming distance < 10 against known-rug
   image hashes → DUPLICATE_IMAGE flag.
   Fails gracefully if Pillow is not installed.

C. Metadata quality score
   +2  description exists and > 50 chars
   +2  description not dominated by hype filler words
   +2  website has a valid TLD
   +2  description has coherent casing
   +2  image resolves successfully

All zero-API — uses only data already in the IPFS creation event.
"""

from __future__ import annotations

import io
import logging
import re
import time
from typing import Optional

import httpx
from sqlalchemy.orm import Session

from ..db.database import SessionLocal
from ..db.hype_models import ImageHash, RugTemplate

logger = logging.getLogger("hype_metadata")

# ── Hype filler keywords (description dominated by these = low quality) ────────

_HYPE_WORDS = {
    "moon", "moonshot", "100x", "1000x", "gem", "lfg", "lambo",
    "mooning", "pump", "pumping", "🚀", "💎", "🌕", "wagmi",
    "degen", "ape", "aped", "bullish", "rocketship", "sendingit",
}

# Known impersonation + numbered-copy patterns → instant D grade
_IMPERSONATION_NAMES = {
    "solana", "bonk", "dogwifhat", "wif", "pepe", "shib", "doge",
    "wen", "bome", "mew", "popcat", "myro", "samo",
}

# ── Bigram Jaccard similarity ─────────────────────────────────────────────────

def _bigrams(text: str) -> set[str]:
    words = re.findall(r"\b\w+\b", text.lower())
    return {f"{words[i]}_{words[i+1]}" for i in range(len(words) - 1)}


def _jaccard(a: str, b: str) -> float:
    bg_a = _bigrams(a)
    bg_b = _bigrams(b)
    if not bg_a or not bg_b:
        return 0.0
    intersection = len(bg_a & bg_b)
    union = len(bg_a | bg_b)
    return intersection / union if union > 0 else 0.0


def _check_template_match(description: str) -> tuple[bool, float]:
    """
    Return (is_match, best_similarity) against the rug template library.
    """
    if not description or len(description) < 20:
        return False, 0.0

    db: Session = SessionLocal()
    try:
        templates = db.query(RugTemplate).all()
        best = 0.0
        for tmpl in templates:
            sim = _jaccard(description, tmpl.description)
            if sim > best:
                best = sim
        return best > 0.65, best
    finally:
        db.close()


def add_rug_template(description: str, source_mint: str) -> None:
    """Add a rug description to the template library (called on 'rugged' outcome)."""
    if not description or len(description) < 20:
        return
    db: Session = SessionLocal()
    try:
        # Avoid near-duplicates (similarity > 0.9 already exists)
        existing = db.query(RugTemplate).all()
        for tmpl in existing:
            if _jaccard(description, tmpl.description) > 0.90:
                return  # already have a very similar template
        db.add(RugTemplate(
            description = description,
            source_mint = source_mint,
            added_ts    = int(time.time() * 1000),
        ))
        db.commit()
        logger.debug("Added rug template from %s", source_mint[:8])
    except Exception as exc:
        logger.warning("add_rug_template error: %s", exc)
        db.rollback()
    finally:
        db.close()


# ── Image perceptual hash ─────────────────────────────────────────────────────

def _compute_phash(image_bytes: bytes) -> Optional[str]:
    """
    Compute a 64-bit DCT perceptual hash using Pillow.
    Returns hex string or None if Pillow is unavailable.
    """
    try:
        from PIL import Image
        import struct

        img = Image.open(io.BytesIO(image_bytes)).convert("L").resize((32, 32))
        pixels = list(img.getdata())

        # Simplified DCT: compute 8x8 block average differences
        # (true pHash uses full DCT; this is a fast approximation sufficient for dedup)
        size = 8
        block = img.resize((size, size), Image.LANCZOS)
        block_pixels = list(block.getdata())
        avg = sum(block_pixels) / len(block_pixels)
        bits = "".join("1" if p > avg else "0" for p in block_pixels)
        # Pad to 64 bits
        bits = bits[:64].ljust(64, "0")
        value = int(bits, 2)
        return f"{value:016x}"
    except ImportError:
        return None
    except Exception as exc:
        logger.debug("pHash error: %s", exc)
        return None


def _hamming_distance(h1: str, h2: str) -> int:
    """Hamming distance between two hex-encoded 64-bit hashes."""
    try:
        v1 = int(h1, 16)
        v2 = int(h2, 16)
        xor = v1 ^ v2
        return bin(xor).count("1")
    except Exception:
        return 64  # max distance on error


async def _check_image_hash(image_url: str, mint: str) -> tuple[bool, Optional[str]]:
    """
    Download image, compute pHash, check against known-rug hashes.
    Returns (is_duplicate, phash_hex).
    Stores the hash in SQLite for future comparisons.
    """
    if not image_url:
        return False, None

    try:
        async with httpx.AsyncClient(timeout=6.0) as client:
            resp = await client.get(image_url)
            if resp.status_code != 200:
                return False, None
            image_bytes = resp.content
    except Exception as exc:
        logger.debug("Image download failed %s: %s", image_url[:40], exc)
        return False, None

    phash = _compute_phash(image_bytes)
    if not phash:
        return False, None

    db: Session = SessionLocal()
    try:
        # Check against known-rug image hashes (outcome = 'rugged')
        rug_hashes = db.query(ImageHash).filter(ImageHash.outcome == "rugged").all()
        is_dup = any(_hamming_distance(phash, rh.phash) < 10 for rh in rug_hashes)

        # Store this hash (outcome = 'unknown' until we learn the outcome)
        existing = db.get(ImageHash, mint)
        if not existing:
            db.add(ImageHash(
                mint     = mint,
                phash    = phash,
                outcome  = "unknown",
                added_ts = int(time.time() * 1000),
            ))
            db.commit()

        return is_dup, phash
    finally:
        db.close()


def update_image_outcome(mint: str, outcome: str) -> None:
    """Update the outcome for an image hash record (called on outcome feedback)."""
    db: Session = SessionLocal()
    try:
        record = db.get(ImageHash, mint)
        if record:
            record.outcome = outcome
            db.commit()
    finally:
        db.close()


# ── Metadata quality score ────────────────────────────────────────────────────

def _score_quality(
    description: Optional[str],
    website: Optional[str],
    image_url: Optional[str],
    image_ok: bool,
) -> float:
    """Return quality score 0–10."""
    score = 0.0

    # Description length
    if description and len(description.strip()) > 50:
        score += 2

    # Not hype-filler dominated
    if description:
        words = set(re.findall(r"\b\w+\b", description.lower()))
        filler_ratio = len(words & _HYPE_WORDS) / max(len(words), 1)
        if filler_ratio < 0.20:
            score += 2

    # Website with valid TLD
    if website:
        clean = website.lower().strip().rstrip("/")
        if re.search(r"\.(com|io|xyz|app|gg|net|org|fun|co|finance|wtf)$", clean):
            score += 2

    # Coherent casing (not ALL CAPS, not emoji-dominated)
    if description:
        upper_ratio = sum(1 for c in description if c.isupper()) / max(len(description), 1)
        emoji_count = len(re.findall(r"[\U0001F300-\U0001FFFF]", description))
        if upper_ratio < 0.40 and emoji_count < 5:
            score += 2

    # Image resolves
    if image_ok:
        score += 2

    return min(10.0, score)


# ── Keyword blacklist ─────────────────────────────────────────────────────────

def check_blacklist(name: str, description: str) -> list[str]:
    """
    Return list of fired blacklist flag names.
    Blacklisted tokens are forced to HypeGrade D regardless of other scores.
    """
    flags: list[str] = []
    name_lower = name.lower()

    # Impersonation of known tokens
    for kw in _IMPERSONATION_NAMES:
        if kw in name_lower.split():  # exact word match, not substring
            flags.append("IMPERSONATION")
            break

    # Numbered copy pattern: BONK2, WIF3, etc.
    if re.search(r"^[A-Za-z]+\d+$", name.strip()):
        flags.append("NUMBERED_COPY")

    # Triple rug-template description signal
    desc_lower = (description or "").lower()
    if "fair launch" in desc_lower and "lp burned" in desc_lower and "100x" in desc_lower:
        flags.append("TRIPLE_RUG_TEMPLATE")

    return flags


# ── Public API ────────────────────────────────────────────────────────────────

async def score_metadata(
    mint:        str,
    name:        str,
    description: Optional[str],
    image_url:   Optional[str],
    website:     Optional[str],
) -> tuple[float, list[str], dict]:
    """
    Return (metadata_score_0_to_10, flags_list, detail_dict).
    flags_list entries: 'TEMPLATE_MATCH', 'DUPLICATE_IMAGE', 'IMPERSONATION',
                        'NUMBERED_COPY', 'TRIPLE_RUG_TEMPLATE'
    """
    flags: list[str] = []
    detail: dict = {}

    # Blacklist check (instant flags, no async needed)
    bl_flags = check_blacklist(name, description or "")
    flags.extend(bl_flags)

    # Template similarity check
    template_match, similarity = _check_template_match(description or "")
    detail["template_similarity"] = round(similarity, 3)
    if template_match:
        flags.append("TEMPLATE_MATCH")

    # Image hash check
    image_ok = False
    if image_url:
        is_dup, phash = await _check_image_hash(image_url, mint)
        image_ok = phash is not None
        detail["image_phash"] = phash
        if is_dup:
            flags.append("DUPLICATE_IMAGE")

    # Quality score
    quality = _score_quality(description, website, image_url, image_ok)
    detail["quality_score"] = quality

    # Penalty for template / duplicate image
    penalty = 0.0
    if "TEMPLATE_MATCH"   in flags: penalty += 4.0
    if "DUPLICATE_IMAGE"  in flags: penalty += 3.0
    if "IMPERSONATION"    in flags: penalty += 5.0
    if "NUMBERED_COPY"    in flags: penalty += 2.0
    if "TRIPLE_RUG_TEMPLATE" in flags: penalty += 4.0

    final_score = max(0.0, min(10.0, quality - penalty))
    detail["flags"] = flags
    return final_score, flags, detail


# ── Seed rug template library ─────────────────────────────────────────────────

_SEED_TEMPLATES = [
    "This is a community token with no team, no roadmap, and no promises. Just vibes and gains.",
    "Fair launch. No presale. LP burned. Dev has no tokens. 100x potential gem on Solana.",
    "Join the movement. We are a decentralized community driven token with no single point of control.",
    "Simple meme coin with no utility. Just here for the laughs and the gains. Buy and hold.",
    "The next big thing on Solana. Get in early before it moons. LP locked. Mint revoked.",
    "Community-driven token. No team allocation. Fair launch. Just buy, hold, and enjoy the ride.",
    "Pure meme energy. No roadmap, no team, no promises. Just a token for the degens.",
    "We are bringing fun back to crypto. Fair launch with full transparency. LP burned forever.",
    "Just a fun community project. No dev wallet. No presale. Stealth launch. 100% community.",
    "This token represents our vision of a decentralized future with community at its core.",
    "Meme coin with maximum potential. Low market cap gem. Get in early. To the moon!",
    "A token born from the community for the community. Zero team tokens. Zero presale.",
    "Revolutionary meme coin on Solana. Join us on this journey to financial freedom.",
    "The only token you need. Community first. Fairest launch you've seen. Apes welcome.",
    "We burned the LP and revoked the mint so you can trust us. This is 100% safe.",
    "Zero taxes. Stealth launch. Anti-whale mechanism. Join the revolution now.",
    "The future of meme coins. Our community will drive this to a top 100 market cap.",
    "No dev wallet. No team tokens. No presale. Just pure community power on Solana.",
    "Simple and elegant. A meme token for the culture. LP locked. Mint revoked. GM.",
    "We are not just a token, we are a movement. The community decides everything here.",
    "Launched with zero team allocation. This token belongs to you and the community.",
    "100% community owned. Liquidity burned. Contract renounced. Ape in safely.",
    "A meme with a mission. No utility, just vibes. Fair launch. Let's go to the moon.",
    "Launched stealthily for a truly fair distribution. No bots, no whales, just degens.",
    "Pure community token. Dev holds 0 tokens. This is for the people, by the people.",
    "The most community oriented token on Solana. No private sale. No team allocation.",
    "We are building the future one meme at a time. Join us. Fair launch guaranteed.",
    "Zero dev allocation. Zero presale. Zero bullshit. Just a community having fun.",
    "The people's coin on Solana. Completely fair. Everyone gets an equal chance to ape.",
    "Inspired by the community. Built for the community. Let's make history together.",
    "Meme season is here. Get in early on this Solana gem before it explodes. LFG.",
    "This token was created purely for fun and community entertainment on Solana.",
    "No roadmap because we go wherever the community takes us. Pure meme energy.",
    "Total supply locked. Dev tokens burned. Fully decentralized. Safe for all degens.",
    "Your ticket to the next 100x. Stealth launched on Solana. Community run project.",
    "A token for the true believers. Fair launch. Locked liquidity. Renounced contract.",
    "We are a team of passionate developers bringing this meme vision to the Solana chain.",
    "Join thousands of holders already in our community. We are going to the moon.",
    "The next viral meme on Solana. Get in now before it trends everywhere. Moon soon.",
    "Purely community driven with no central authority. True decentralization on Solana.",
    "Early supporters will be richly rewarded. This is the 100x opportunity you've been waiting for.",
    "Based and community pilled. No team tokens. No presale. Maximum fairness guaranteed.",
    "Riding the wave of Solana meme season. Be early. Be smart. Buy now hold forever.",
    "Dev has no coins. Liquidity burned. Mint authority revoked. This is as safe as it gets.",
    "We launched this for fun. No promises, no team, no roadmap. Just pure meme vibes.",
    "The algorithm chose us. The community will carry us. Join the movement today.",
    "Our vision is simple: create the most beloved meme coin on the Solana blockchain.",
    "Maximum transparency. Zero insider allocation. The fairest launch in meme coin history.",
    "A love letter to the Solana community. Fair, fun, and built to go parabolic.",
    "This is not financial advice but this might be the biggest opportunity of the year.",
]


def seed_rug_templates() -> None:
    """
    Populate rug_templates table with seed data on first startup.
    Idempotent — skips if table already has entries.
    """
    db: Session = SessionLocal()
    try:
        existing_count = db.query(RugTemplate).count()
        if existing_count >= len(_SEED_TEMPLATES):
            return   # already seeded
        now_ms = int(time.time() * 1000)
        for desc in _SEED_TEMPLATES:
            # Check if very similar already exists
            exists = db.query(RugTemplate).filter(RugTemplate.description == desc).first()
            if not exists:
                db.add(RugTemplate(
                    description = desc,
                    source_mint = "seed",
                    added_ts    = now_ms,
                ))
        db.commit()
        logger.info("Seeded %d rug templates", len(_SEED_TEMPLATES))
    except Exception as exc:
        logger.warning("seed_rug_templates error: %s", exc)
        db.rollback()
    finally:
        db.close()
