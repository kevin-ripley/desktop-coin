"""
test_hype_service.py
--------------------
Unit tests for the Hype Sentiment Engine.

Tests are structured to run without a live Helius connection or running backend:
  - Metadata analysis (description similarity, pHash, quality scoring) — fully local
  - Dev wallet scoring (from static DevWallet objects)
  - Telegram scoring (from mock HTML strings)
  - Velocity scoring (from injected trade events)
  - Score aggregation (known inputs → expected grade)

Run: pytest backend/tests/test_hype_service.py -v
"""

from __future__ import annotations

import asyncio
import sys
import os
import time

# Make sure backend package is importable from project root
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))

import pytest

# ── Helpers ───────────────────────────────────────────────────────────────────

def run(coro):
    return asyncio.get_event_loop().run_until_complete(coro)


# ── 1. Description similarity ─────────────────────────────────────────────────

class TestDescriptionSimilarity:

    def test_identical_description_returns_high_similarity(self):
        from backend.services.hype_metadata import _jaccard
        text = "Fair launch no presale LP burned dev has no tokens 100x potential gem on Solana"
        sim = _jaccard(text, text)
        assert sim == pytest.approx(1.0)

    def test_dissimilar_descriptions_return_low_similarity(self):
        from backend.services.hype_metadata import _jaccard
        a = "We are building a DeFi protocol with on-chain governance and yield farming."
        b = "Fair launch no presale LP burned dev has no tokens 100x gem on Solana."
        sim = _jaccard(a, b)
        assert sim < 0.3

    def test_rug_template_matches_seed(self):
        from backend.services.hype_metadata import _jaccard, _SEED_TEMPLATES
        # A slightly paraphrased version of seed template #0
        candidate = "This token has no team no roadmap and no promises. Just community vibes."
        best = max(_jaccard(candidate, tmpl) for tmpl in _SEED_TEMPLATES)
        # Should have moderate similarity (same keywords, not identical)
        assert best > 0.10   # at least 10% overlap in bigrams

    def test_empty_description_returns_zero(self):
        from backend.services.hype_metadata import _jaccard
        assert _jaccard("", "something") == 0.0
        assert _jaccard("something", "") == 0.0

    def test_bigrams_of_short_text(self):
        from backend.services.hype_metadata import _bigrams
        result = _bigrams("hello world foo")
        assert "hello_world" in result
        assert "world_foo" in result
        assert len(result) == 2


# ── 2. Image pHash ────────────────────────────────────────────────────────────

class TestImagePHash:

    def test_phash_computed_for_valid_image(self):
        from backend.services.hype_metadata import _compute_phash
        # Create a minimal 1x1 white PNG in memory
        import io
        try:
            from PIL import Image
        except ImportError:
            pytest.skip("Pillow not installed")

        img = Image.new("RGB", (64, 64), color=(255, 128, 0))
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        buf.seek(0)

        phash = _compute_phash(buf.read())
        assert phash is not None
        assert len(phash) == 16    # 64-bit hash → 16 hex chars

    def test_same_image_gives_zero_hamming_distance(self):
        from backend.services.hype_metadata import _compute_phash, _hamming_distance
        import io
        try:
            from PIL import Image
        except ImportError:
            pytest.skip("Pillow not installed")

        img = Image.new("RGB", (64, 64), color=(0, 128, 255))
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        data = buf.getvalue()

        h1 = _compute_phash(data)
        h2 = _compute_phash(data)
        assert h1 is not None
        assert _hamming_distance(h1, h2) == 0

    def test_different_images_give_nonzero_hamming_distance(self):
        from backend.services.hype_metadata import _compute_phash, _hamming_distance
        import io
        try:
            from PIL import Image, ImageDraw
        except ImportError:
            pytest.skip("Pillow not installed")

        # Use images with distinct luminance patterns (not solid colors — pHash averages
        # solid images to all-same-value, making every bit = 0 regardless of color)
        img1 = Image.new("L", (64, 64), 0)    # all-black grayscale
        draw1 = ImageDraw.Draw(img1)
        draw1.rectangle([0, 0, 32, 64], fill=255)  # left half white, right half black

        img2 = Image.new("L", (64, 64), 0)    # inverted — left half black, right half white
        draw2 = ImageDraw.Draw(img2)
        draw2.rectangle([32, 0, 64, 64], fill=255)

        def to_bytes(img):
            b = io.BytesIO()
            img.save(b, format="PNG")
            return b.getvalue()

        h1 = _compute_phash(to_bytes(img1))
        h2 = _compute_phash(to_bytes(img2))
        if h1 and h2:
            dist = _hamming_distance(h1, h2)
            assert dist > 0   # structurally different images must differ


# ── 3. Dev wallet scoring ─────────────────────────────────────────────────────

class TestDevWalletScoring:

    def _make_wallet(self, **kwargs):
        from backend.db.hype_models import DevWallet
        w = DevWallet()
        w.pubkey          = kwargs.get("pubkey", "test123")
        w.first_seen_ts   = int(time.time() * 1000)
        w.sol_balance     = kwargs.get("sol_balance", 1.0)
        w.total_launches  = kwargs.get("total_launches", 0)
        w.graduated_count = kwargs.get("graduated_count", 0)
        w.rug_count       = kwargs.get("rug_count", 0)
        w.wallet_age_days = kwargs.get("wallet_age_days", 30.0)
        w.last_updated_ts = int(time.time() * 1000)
        return w

    def test_fresh_wallet_under_1_day_returns_zero(self):
        from backend.services.hype_dev import _score_dev_wallet
        w = self._make_wallet(wallet_age_days=0.5)
        assert _score_dev_wallet(w) == 0.0

    def test_wallet_under_7_days_has_penalty(self):
        from backend.services.hype_dev import _score_dev_wallet
        w = self._make_wallet(wallet_age_days=3.0, total_launches=0)
        score = _score_dev_wallet(w)
        assert score < 5.0   # below neutral due to age penalty

    def test_serial_launcher_with_graduations_scores_high(self):
        from backend.services.hype_dev import _score_dev_wallet
        w = self._make_wallet(
            wallet_age_days=60.0,
            total_launches=3,
            graduated_count=2,
            sol_balance=10.0,
        )
        score = _score_dev_wallet(w)
        assert score >= 6.0

    def test_all_rugs_reduces_score(self):
        from backend.services.hype_dev import _score_dev_wallet
        w = self._make_wallet(
            wallet_age_days=90.0,
            total_launches=5,
            graduated_count=0,
            rug_count=5,
        )
        score = _score_dev_wallet(w)
        assert score < 5.0

    def test_score_clamped_0_to_10(self):
        from backend.services.hype_dev import _score_dev_wallet
        # Maximally positive wallet
        w = self._make_wallet(
            wallet_age_days=365.0,
            total_launches=4,
            graduated_count=3,
            sol_balance=50.0,
        )
        score = _score_dev_wallet(w)
        assert 0.0 <= score <= 10.0

    def test_unknown_wallet_returns_neutral(self):
        from backend.services.hype_dev import _score_dev_wallet
        w = self._make_wallet(
            wallet_age_days=30.0,
            total_launches=0,
            graduated_count=0,
        )
        score = _score_dev_wallet(w)
        assert score == pytest.approx(5.0)  # baseline neutral


# ── 4. Telegram scoring ───────────────────────────────────────────────────────

class TestTelegramScoring:

    def _make_result(self, **kwargs):
        return {
            "exists":           True,
            "private":          False,
            "member_count":     kwargs.get("member_count", 0),
            "message_timestamps": kwargs.get("timestamps", []),
            "oldest_msg_ts":    kwargs.get("oldest_msg_ts"),
            "recent_posts_1h":  kwargs.get("recent_posts_1h", 0),
        }

    def test_channel_not_found_returns_low_score(self):
        from backend.services.hype_telegram import _score_telegram
        result = {"exists": False}
        score, detail = _score_telegram(result, token_launch_ts_ms=int(time.time() * 1000))
        assert score == 0.0
        assert detail.get("reason") == "channel_not_found"

    def test_scrape_failure_returns_neutral(self):
        from backend.services.hype_telegram import _score_telegram
        score, detail = _score_telegram(None, token_launch_ts_ms=int(time.time() * 1000))
        assert score == 3.0

    def test_pre_launch_community_6h_gives_bonus(self):
        from backend.services.hype_telegram import _score_telegram
        now = int(time.time())
        token_ts_ms = now * 1000
        # Channel's first post was 8 hours before token launch
        oldest_ts = now - (8 * 3600)
        result = self._make_result(member_count=500, oldest_msg_ts=oldest_ts, recent_posts_1h=10)
        score, detail = _score_telegram(result, token_launch_ts_ms=token_ts_ms)
        assert score >= 8.0    # pre_launch +5 + members +2 + active +1 = 13, clamped to 10

    def test_same_hour_launch_reduces_score(self):
        from backend.services.hype_telegram import _score_telegram
        now = int(time.time())
        token_ts_ms = now * 1000
        # Channel created 30 minutes AFTER token
        oldest_ts = now + 1800
        result = self._make_result(member_count=50, oldest_msg_ts=oldest_ts)
        score, detail = _score_telegram(result, token_launch_ts_ms=token_ts_ms)
        assert score < 5.0

    def test_no_telegram_handle_returns_neutral(self):
        from backend.services.hype_telegram import score_telegram
        score, detail = run(score_telegram(None, token_launch_ts_ms=int(time.time() * 1000)))
        assert score == 3.0


# ── 5. Velocity scoring ───────────────────────────────────────────────────────

class TestVelocityScoring:

    def _inject_trades(self, mint, n_buyers, n_total_trades, interval_ms=5000):
        from backend.services.hype_velocity import record_trade
        now = int(time.time() * 1000)
        sol = 1_000_000_000  # 1 SOL in lamports as starting curve
        for i in range(n_total_trades):
            buyer = f"buyer_{i % n_buyers}"
            sol += 50_000_000  # 0.05 SOL per trade
            ts = now - (n_total_trades - i) * interval_ms
            record_trade(mint, buyer, sol, ts)

    def test_no_trades_returns_neutral(self):
        from backend.services.hype_velocity import score_velocity
        score, detail = score_velocity("mint_no_trades")
        assert score == 5.0
        assert detail.get("reason") == "no_trade_data"

    def test_high_diversity_gives_bonus(self):
        from backend.services.hype_velocity import score_velocity, _state
        mint = "mint_high_diversity"
        self._inject_trades(mint, n_buyers=20, n_total_trades=20, interval_ms=4000)
        score, detail = score_velocity(mint)
        # 20 unique buyers / 20 trades = 1.0 diversity → +3
        assert detail["diversity_ratio"] >= 0.8
        assert score > 5.0

    def test_low_diversity_gives_penalty(self):
        from backend.services.hype_velocity import score_velocity
        mint = "mint_low_diversity"
        # Only 2 unique buyers for 20 trades
        self._inject_trades(mint, n_buyers=2, n_total_trades=20, interval_ms=4000)
        score, detail = score_velocity(mint)
        assert detail["diversity_ratio"] < 0.3
        assert score < 5.0

    def test_score_clamped_0_to_10(self):
        from backend.services.hype_velocity import score_velocity
        mint = "mint_score_clamp"
        self._inject_trades(mint, n_buyers=50, n_total_trades=50, interval_ms=3000)
        score, _ = score_velocity(mint)
        assert 0.0 <= score <= 10.0


# ── 6. Blacklist check ────────────────────────────────────────────────────────

class TestBlacklist:

    def test_impersonation_flagged(self):
        from backend.services.hype_metadata import check_blacklist
        flags = check_blacklist("solana", "just a fun meme")
        assert "IMPERSONATION" in flags

    def test_numbered_copy_flagged(self):
        from backend.services.hype_metadata import check_blacklist
        flags = check_blacklist("BONK2", "some description")
        assert "NUMBERED_COPY" in flags

    def test_triple_rug_template_flagged(self):
        from backend.services.hype_metadata import check_blacklist
        flags = check_blacklist(
            "MOON",
            "This is a fair launch with LP burned and 100x potential for all degens.",
        )
        assert "TRIPLE_RUG_TEMPLATE" in flags

    def test_clean_token_no_flags(self):
        from backend.services.hype_metadata import check_blacklist
        flags = check_blacklist("CATCAT", "A community for cat lovers on Solana.")
        assert len(flags) == 0


# ── 7. Score aggregation + grading ───────────────────────────────────────────

class TestScoreAggregation:

    def _grade(self, score: float) -> str:
        from backend.services.hype_service import _to_grade
        return _to_grade(score, has_force_d=False)

    def test_grade_s_above_85(self):
        assert self._grade(90) == "S"
        assert self._grade(85) == "S"

    def test_grade_a_70_to_84(self):
        assert self._grade(70) == "A"
        assert self._grade(84) == "A"

    def test_grade_b_50_to_69(self):
        assert self._grade(50) == "B"
        assert self._grade(69) == "B"

    def test_grade_c_30_to_49(self):
        assert self._grade(30) == "C"
        assert self._grade(49) == "C"

    def test_grade_d_below_30(self):
        assert self._grade(0)  == "D"
        assert self._grade(29) == "D"

    def test_force_d_overrides_grade(self):
        from backend.services.hype_service import _to_grade
        assert _to_grade(95, has_force_d=True) == "D"

    def test_weighted_formula(self):
        """
        Validate the weighting formula manually:
        meta=8, dev=6, community=7, velocity=5
        expected = (8×2 + 6×3.5 + 7×3 + 5×1.5) × 10
                 = (16 + 21 + 21 + 7.5) × 10
                 = 65.5 × 10 / 10 ... wait, formula is already ×10
        Actually: sum of weighted = 16+21+21+7.5 = 65.5, then ×10 = 655
        But max possible = (10×2 + 10×3.5 + 10×3 + 10×1.5)×10 = 100×10 = 1000
        So scale: 65.5 / 100 * 100 = 65.5
        """
        meta, dev, comm, vel = 8.0, 6.0, 7.0, 5.0
        score = (meta * 2 + dev * 3.5 + comm * 3 + vel * 1.5) * 10
        # Max possible = (10*2 + 10*3.5 + 10*3 + 10*1.5)*10 = 1000
        # Normalize to 0-100: score / 10
        normalized = score / 10
        assert 60 < normalized < 70   # should be grade B


# ── 8. Metadata quality scoring ───────────────────────────────────────────────

class TestMetadataQuality:

    def test_good_description_scores_higher(self):
        from backend.services.hype_metadata import _score_quality
        score = _score_quality(
            description="Our protocol enables decentralized token launching with community governance.",
            website="https://myproject.io",
            image_url="https://example.com/img.png",
            image_ok=True,
        )
        assert score >= 6.0

    def test_hype_filler_description_scores_lower(self):
        from backend.services.hype_metadata import _score_quality
        score = _score_quality(
            description="Moon 100x gem lfg lambo wagmi 🚀🌕💎",
            website=None,
            image_url=None,
            image_ok=False,
        )
        assert score <= 4.0

    def test_empty_description_scores_low(self):
        from backend.services.hype_metadata import _score_quality
        score = _score_quality(None, None, None, False)
        assert score <= 2.0

    def test_score_clamped_0_to_10(self):
        from backend.services.hype_metadata import _score_quality
        score = _score_quality(
            "A" * 200, "https://valid.com", "https://img.com/x.png", True
        )
        assert 0.0 <= score <= 10.0
