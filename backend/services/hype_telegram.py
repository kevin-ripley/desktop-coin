"""
hype_telegram.py
----------------
Telegram channel probe — the primary "pre-launch community" edge signal.

Method: scrape https://t.me/s/{handle} (public channels, no auth required).
Parse with Python stdlib html.parser — no extra dependencies.
Cache per handle for 10 minutes.

The key insight: if a Telegram channel existed MORE than 6 hours before the
token launched, there was a pre-existing community. No competitor checks this.

Scoring (0–10):
  +5   channel existed > 6h before token launch (genuine pre-existing community)
  +3   channel existed 1–6h before token launch
  +2   > 200 members
  +1   > 5 posts in last hour (active community)
  -3   channel created same hour as token (day-of pump setup)
  -5   channel does not exist (no community)
   3   scrape fails (private / timeout) → neutral
   3   no telegram handle in metadata → neutral
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from html.parser import HTMLParser
from typing import Optional

import httpx

logger = logging.getLogger("hype_telegram")

# ── Cache ─────────────────────────────────────────────────────────────────────

_cache: dict[str, tuple[dict, int]] = {}   # handle → (result, ts_ms)
_CACHE_TTL_MS = 600_000  # 10 minutes


# ── HTML parser ────────────────────────────────────────────────────────────────

class _TelegramPageParser(HTMLParser):
    """
    Minimal parser for t.me/s/{channel} HTML page.
    Extracts:
      - member count (e.g. "1.2K members")
      - message timestamps (datetime attributes on <time> tags)
      - channel creation date (first <time> tag or meta description)
    """

    def __init__(self) -> None:
        super().__init__()
        self.member_count: int = 0
        self.message_timestamps: list[int] = []   # unix seconds
        self._in_members_div = False
        self._capture_text   = False
        self._pending_tag    = ""

    def handle_starttag(self, tag: str, attrs: list[tuple[str, Optional[str]]]) -> None:
        attr_dict = dict(attrs)

        # Member count lives in a div with class containing "tgme_page_extra"
        cls = attr_dict.get("class", "") or ""
        if "tgme_page_extra" in cls:
            self._in_members_div = True
            self._capture_text   = True
            return

        # Message timestamps — <time datetime="2024-01-15T12:34:56+00:00">
        if tag == "time":
            dt_str = attr_dict.get("datetime", "")
            ts = _parse_iso_ts(dt_str)
            if ts:
                self.message_timestamps.append(ts)

    def handle_endtag(self, tag: str) -> None:
        if self._in_members_div:
            self._in_members_div = False
            self._capture_text   = False

    def handle_data(self, data: str) -> None:
        if not self._capture_text:
            return
        text = data.strip()
        if not text:
            return
        # Parse "1 234 members", "12K members", "1.2K members"
        match = re.search(r"([\d\s.,]+[KkMm]?)\s*member", text, re.IGNORECASE)
        if match:
            raw = match.group(1).strip()
            self.member_count = _parse_count(raw)
        self._capture_text = False


def _parse_iso_ts(dt_str: str) -> Optional[int]:
    """Parse ISO 8601 datetime string → unix seconds. Returns None on failure."""
    if not dt_str:
        return None
    try:
        from datetime import datetime, timezone
        # Strip timezone offset for simple parsing
        clean = re.sub(r"[+-]\d{2}:\d{2}$", "", dt_str).replace("Z", "")
        dt = datetime.fromisoformat(clean)
        return int(dt.replace(tzinfo=timezone.utc).timestamp())
    except Exception:
        return None


def _parse_count(raw: str) -> int:
    """Parse '1.2K' → 1200, '12 345' → 12345, '2M' → 2000000."""
    raw = raw.replace(" ", "").replace(",", "").replace("\xa0", "")
    mult = 1
    if raw.upper().endswith("K"):
        mult = 1_000
        raw = raw[:-1]
    elif raw.upper().endswith("M"):
        mult = 1_000_000
        raw = raw[:-1]
    try:
        return int(float(raw) * mult)
    except ValueError:
        return 0


# ── Scraper ────────────────────────────────────────────────────────────────────

async def _scrape_channel(handle: str) -> Optional[dict]:
    """
    Fetch and parse t.me/s/{handle}.
    Returns dict with member_count, oldest_msg_ts, recent_post_count, or None.
    """
    url = f"https://t.me/s/{handle}"
    try:
        async with httpx.AsyncClient(
            timeout=8.0,
            headers={
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) "
                    "Chrome/120.0.0.0 Safari/537.36"
                ),
                "Accept-Language": "en-US,en;q=0.9",
            },
            follow_redirects=True,
        ) as client:
            resp = await client.get(url)

        if resp.status_code == 404:
            return {"exists": False}
        if resp.status_code != 200:
            return None

        html = resp.text

        # Quick check — private channels show a different page
        if "tgme_page_extra" not in html and "members" not in html.lower():
            # Channel is private or doesn't show public posts
            return {"exists": True, "private": True, "member_count": 0, "message_timestamps": []}

        parser = _TelegramPageParser()
        parser.feed(html)

        now_s    = int(time.time())
        hour_ago = now_s - 3600
        recent_posts = sum(1 for ts in parser.message_timestamps if ts >= hour_ago)

        oldest_ts = min(parser.message_timestamps) if parser.message_timestamps else None

        return {
            "exists":           True,
            "private":          False,
            "member_count":     parser.member_count,
            "message_timestamps": parser.message_timestamps,
            "oldest_msg_ts":    oldest_ts,        # unix seconds
            "recent_posts_1h":  recent_posts,
        }

    except asyncio.TimeoutError:
        logger.debug("Timeout scraping t.me/s/%s", handle)
        return None
    except Exception as exc:
        logger.debug("Error scraping t.me/s/%s: %s", handle, exc)
        return None


# ── Scoring ────────────────────────────────────────────────────────────────────

def _score_telegram(result: Optional[dict], token_launch_ts_ms: int) -> tuple[float, dict]:
    """
    Given a scrape result and the token's creation timestamp (unix ms),
    return (score_0_to_10, detail_dict).
    """
    if result is None:
        return 3.0, {"reason": "scrape_failed"}

    if not result.get("exists"):
        return 5.0 - 5.0, {"reason": "channel_not_found"}  # -5 from neutral baseline 5

    if result.get("private"):
        return 3.0, {"reason": "private_channel"}

    token_launch_ts_s = token_launch_ts_ms / 1000
    score = 5.0   # neutral baseline
    detail: dict = {}

    # ── Pre-launch community check ────────────────────────────────────────────
    oldest_ts = result.get("oldest_msg_ts")
    pre_launch_hours: Optional[float] = None
    if oldest_ts and oldest_ts < token_launch_ts_s:
        pre_launch_hours = (token_launch_ts_s - oldest_ts) / 3600
        detail["pre_launch_hours"] = round(pre_launch_hours, 1)
        if pre_launch_hours > 6:
            score += 5   # genuine pre-existing community
        elif pre_launch_hours > 1:
            score += 3   # likely pre-coordinated but real community
        else:
            # Channel created same hour as token — day-of pump setup
            score -= 3
    elif oldest_ts and oldest_ts >= token_launch_ts_s:
        # Channel's first visible post is AFTER token launch
        score -= 3
        detail["pre_launch_hours"] = 0

    # ── Member count ──────────────────────────────────────────────────────────
    members = result.get("member_count", 0)
    detail["member_count"] = members
    if members > 200:
        score += 2
    elif members > 50:
        score += 1

    # ── Recent activity ───────────────────────────────────────────────────────
    recent = result.get("recent_posts_1h", 0)
    detail["recent_posts_1h"] = recent
    if recent > 5:
        score += 1

    return max(0.0, min(10.0, score)), detail


# ── Public API ─────────────────────────────────────────────────────────────────

async def score_telegram(
    handle: Optional[str],
    token_launch_ts_ms: int,
) -> tuple[float, dict]:
    """
    Return (community_score_0_to_10, detail_dict).

    handle: the Telegram handle from IPFS metadata (e.g. "mytoken" from t.me/mytoken)
            May be a full URL — we strip to just the handle.
    token_launch_ts_ms: unix ms when the token was created (from creation event).
    """
    if not handle:
        return 3.0, {"reason": "no_telegram_handle"}

    # Normalise: "https://t.me/mytoken" → "mytoken"
    clean = handle.strip().rstrip("/")
    clean = re.sub(r"^https?://(t\.me|telegram\.me)/", "", clean)
    clean = clean.lstrip("@")
    if not clean:
        return 3.0, {"reason": "invalid_handle"}

    # ── Cache ─────────────────────────────────────────────────────────────────
    cached = _cache.get(clean)
    now_ms = int(time.time() * 1000)
    if cached:
        result_data, cached_ts = cached
        if now_ms - cached_ts < _CACHE_TTL_MS:
            score, detail = _score_telegram(result_data, token_launch_ts_ms)
            detail["cached"] = True
            return score, detail

    # ── Live scrape ───────────────────────────────────────────────────────────
    result_data = await _scrape_channel(clean)
    _cache[clean] = (result_data or {}, now_ms)

    score, detail = _score_telegram(result_data, token_launch_ts_ms)
    detail["cached"] = False
    detail["handle"] = clean
    return score, detail
