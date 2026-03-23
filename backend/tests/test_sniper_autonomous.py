"""
test_sniper_autonomous.py
--------------------------
Tests for the autonomous token discovery feed in the sniper service.

Covers:
  1. _token_event_to_candidate() conversion
  2. Autonomous candidate pruning logic
  3. Frontend-vs-autonomous merge deduplication
  4. Age updating for autonomous candidates

Run:
    python -m pytest backend/tests/test_sniper_autonomous.py -v
"""

from __future__ import annotations

import asyncio
import time
import sys
import os
import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from backend.services.pump_feed import TokenEvent
from backend.services.sniper_service import (
    SniperCandidate,
    _token_event_to_candidate,
    SURVIVOR_MAX_AGE_SEC,
    _sol_price_cache,
)
import backend.services.sniper_service as svc


# ── Fixtures ────────────────────────────────────────────────────────────────────

@pytest.fixture(autouse=True)
def set_sol_price():
    _sol_price_cache["price"] = 150.0
    _sol_price_cache["ts"]    = int(time.time() * 1000)
    yield


@pytest.fixture(autouse=True)
def clear_autonomous_pool():
    """Ensure the autonomous candidate pool is clean before each test."""
    svc._autonomous_candidates.clear()
    yield
    svc._autonomous_candidates.clear()


def _make_token_event(**overrides) -> TokenEvent:
    """Build a minimal TokenEvent for testing."""
    now_ms = int(time.time() * 1000)
    defaults = dict(
        mint              = "AutoMint1111111111111111111111111111111111",
        dev_pubkey        = "DevPubkey111111111111111111111111111111111",
        uri               = "https://ipfs.io/ipfs/abc123",
        name              = "Auto Token",
        symbol            = "AUTO",
        initial_buy_sol   = 0.1,
        market_cap_sol    = 100.0,   # ~$15k at $150/SOL
        bonding_curve_key = "BondingCurve111",
        v_sol_in_curve    = 100 * 1e9,  # 100 SOL in lamports
        v_tokens_in_curve = 800_000_000.0,
        created_ts        = now_ms - 5_000,  # 5 seconds old
        source            = "pumpportal",
        raw               = {},
    )
    defaults.update(overrides)
    return TokenEvent(**defaults)


# ═══════════════════════════════════════════════════════════════════════════════
# 1. TOKEN EVENT TO CANDIDATE CONVERSION
# ═══════════════════════════════════════════════════════════════════════════════

class TestTokenEventToCandidate:

    def test_basic_conversion(self):
        """_token_event_to_candidate() should produce a valid SniperCandidate."""
        event = _make_token_event()
        candidate = _token_event_to_candidate(event)

        assert isinstance(candidate, SniperCandidate)
        assert candidate.mint   == event.mint
        assert candidate.symbol == event.symbol
        assert candidate.name   == event.name

    def test_age_computed_from_created_ts(self):
        """age_seconds should be derived from event.created_ts."""
        now_ms = int(time.time() * 1000)
        event = _make_token_event(created_ts=now_ms - 120_000)  # 2 minutes old

        candidate = _token_event_to_candidate(event)

        # Allow ±5s tolerance for test execution time
        assert 115 <= candidate.age_seconds <= 125, (
            f"Expected ~120s age, got {candidate.age_seconds}"
        )

    def test_created_ts_preserved(self):
        """created_ts from the event should be copied onto the candidate."""
        event = _make_token_event()
        candidate = _token_event_to_candidate(event)
        assert candidate.created_ts == event.created_ts

    def test_mc_estimated_from_market_cap_sol(self):
        """mc_usd should be estimated from market_cap_sol × SOL price."""
        # market_cap_sol=100, SOL=$150 → MC ≈ $15,000
        event = _make_token_event(market_cap_sol=100.0)
        candidate = _token_event_to_candidate(event)

        assert candidate.mc_usd == pytest.approx(15_000, rel=0.01)

    def test_mc_zero_when_no_sol_in_curve(self):
        """If v_sol_in_curve = 0, mc_usd should be 0 (no estimation possible)."""
        event = _make_token_event(v_sol_in_curve=0.0, market_cap_sol=0.0)
        candidate = _token_event_to_candidate(event)
        assert candidate.mc_usd == 0.0

    def test_dexscreener_fields_default_to_zero(self):
        """All DexScreener-sourced fields should start at 0 — enrichment fills them later."""
        event = _make_token_event()
        c = _token_event_to_candidate(event)

        assert c.price_usd       == 0.0
        assert c.volume_5m_usd   == 0.0
        assert c.volume_h1_usd   == 0.0
        assert c.volume_h6_usd   == 0.0
        assert c.liquidity_usd   == 0.0
        assert c.price_change_5m == 0.0
        assert c.price_change_h1 == 0.0

    def test_mint_revoked_unknown_by_default(self):
        """Autonomous candidates should have mint_revoked_known=False (Helius not queried)."""
        event = _make_token_event()
        c = _token_event_to_candidate(event)
        assert c.mint_revoked       is False
        assert c.mint_revoked_known is False

    def test_has_socials_true_when_uri_present(self):
        """If the event has a URI (IPFS metadata), has_socials should be True."""
        event = _make_token_event(uri="https://ipfs.io/ipfs/abc123")
        c = _token_event_to_candidate(event)
        assert c.has_socials is True

    def test_has_socials_false_when_no_uri(self):
        """If the event has no URI, has_socials should be False."""
        event = _make_token_event(uri="")
        c = _token_event_to_candidate(event)
        assert c.has_socials is False

    def test_risk_score_conservative_default(self):
        """Autonomous candidates should default to risk_score=80 (conservative)."""
        event = _make_token_event()
        c = _token_event_to_candidate(event)
        assert c.risk_score == 80.0

    def test_buy_pressure_neutral_default(self):
        """buy_pressure_h1 should default to 0.5 (neutral) before enrichment."""
        event = _make_token_event()
        c = _token_event_to_candidate(event)
        assert c.buy_pressure_h1 == 0.5

    def test_symbol_defaults_on_missing(self):
        """If event.symbol is empty, symbol should default to '???'."""
        event = _make_token_event(symbol="")
        c = _token_event_to_candidate(event)
        assert c.symbol == "???"

    def test_name_defaults_on_none(self):
        """If event.name is None or empty, name should default to empty string."""
        event = _make_token_event(name="")
        c = _token_event_to_candidate(event)
        assert c.name == ""


# ═══════════════════════════════════════════════════════════════════════════════
# 2. AUTONOMOUS CANDIDATE POOL MANAGEMENT
# ═══════════════════════════════════════════════════════════════════════════════

class TestAutonomousPool:

    MAX_AGE_MS = (SURVIVOR_MAX_AGE_SEC + 300) * 1000

    def test_pool_starts_empty(self):
        """After clearing, the pool should be empty."""
        assert len(svc._autonomous_candidates) == 0

    def test_add_candidate_to_pool(self):
        """Adding a candidate to the pool should make it retrievable."""
        event = _make_token_event(mint="Mint1111111111111111111111111111111111111A")
        c = _token_event_to_candidate(event)
        svc._autonomous_candidates[c.mint] = c

        assert c.mint in svc._autonomous_candidates
        assert svc._autonomous_candidates[c.mint].symbol == c.symbol

    def test_same_mint_overwrites(self):
        """Adding the same mint twice should overwrite with the newer data."""
        mint = "Mint2222222222222222222222222222222222222B"
        event1 = _make_token_event(mint=mint, symbol="OLD")
        event2 = _make_token_event(mint=mint, symbol="NEW")

        svc._autonomous_candidates[mint] = _token_event_to_candidate(event1)
        svc._autonomous_candidates[mint] = _token_event_to_candidate(event2)

        assert svc._autonomous_candidates[mint].symbol == "NEW"
        assert len(svc._autonomous_candidates) == 1

    def test_stale_candidates_pruned(self):
        """Candidates older than MAX_AGE_MS should be removed by pruning logic."""
        now_ms = int(time.time() * 1000)

        # Fresh (100s old — well within any window)
        fresh_mint = "FreshMint1111111111111111111111111111111C"
        fresh_event = _make_token_event(mint=fresh_mint, created_ts=now_ms - 100_000)
        svc._autonomous_candidates[fresh_mint] = _token_event_to_candidate(fresh_event)

        # Stale (way past MAX_AGE_MS)
        stale_mint = "StaleMint1111111111111111111111111111111D"
        stale_event = _make_token_event(
            mint=stale_mint,
            created_ts=now_ms - self.MAX_AGE_MS - 60_000,  # 1 min past the limit
        )
        svc._autonomous_candidates[stale_mint] = _token_event_to_candidate(stale_event)

        # Apply prune logic (mirrors _run_autonomous_feed)
        svc._autonomous_candidates = {
            m: c for m, c in svc._autonomous_candidates.items()
            if c.created_ts == 0 or (now_ms - c.created_ts) < self.MAX_AGE_MS
        }

        assert fresh_mint in svc._autonomous_candidates
        assert stale_mint not in svc._autonomous_candidates

    def test_created_ts_zero_survives_pruning(self):
        """Candidates with created_ts=0 are never pruned (frontend-pushed)."""
        now_ms = int(time.time() * 1000)
        mint = "FrontendMint11111111111111111111111111111E"
        c = SniperCandidate(
            mint=mint, symbol="FE", name="Frontend",
            mc_usd=25_000, price_usd=0.0, volume_5m_usd=0,
            volume_h1_usd=0, volume_h6_usd=0, bot_volume_ratio=0,
            holder_count=0, liquidity_usd=0, age_seconds=0,
            risk_score=80, mint_revoked=False, mint_revoked_known=False,
            has_socials=False, lp_locked=False, dev_hold_pct=0,
            price_change_5m=0, price_change_h1=0, buy_pressure_h1=0.5,
            created_ts=0,  # no timestamp
        )
        svc._autonomous_candidates[mint] = c

        svc._autonomous_candidates = {
            m: c for m, c in svc._autonomous_candidates.items()
            if c.created_ts == 0 or (now_ms - c.created_ts) < self.MAX_AGE_MS
        }

        assert mint in svc._autonomous_candidates, "created_ts=0 must not be pruned"


# ═══════════════════════════════════════════════════════════════════════════════
# 3. MERGE LOGIC — FRONTEND vs AUTONOMOUS
# ═══════════════════════════════════════════════════════════════════════════════

class TestMergeLogic:

    def test_autonomous_excluded_when_frontend_has_same_mint(self):
        """
        Mirrors _evaluate_candidates() merge logic:
        frontend candidates take precedence — autonomous entry for the same mint is dropped.
        """
        shared_mint = "SharedMint111111111111111111111111111111F"

        # Autonomous pool has the token (unenriched)
        event = _make_token_event(mint=shared_mint, symbol="AUTO_VERSION")
        svc._autonomous_candidates[shared_mint] = _token_event_to_candidate(event)

        # Frontend also has it (enriched)
        from backend.services.sniper_service import SniperCandidate
        frontend_c = SniperCandidate(
            mint=shared_mint, symbol="FRONTEND_VERSION", name="",
            mc_usd=25_000, price_usd=0.000025,
            volume_5m_usd=500, volume_h1_usd=3_000, volume_h6_usd=12_000,
            bot_volume_ratio=0.3, holder_count=80, liquidity_usd=8_000,
            age_seconds=200, risk_score=30,
            mint_revoked=True, mint_revoked_known=True,
            has_socials=True, lp_locked=False, dev_hold_pct=5,
            price_change_5m=5, price_change_h1=20, buy_pressure_h1=0.6,
        )

        frontend_mints = {frontend_c.mint}
        autonomous_extras = [
            c for m, c in svc._autonomous_candidates.items()
            if m not in frontend_mints
        ]

        assert len(autonomous_extras) == 0, (
            "Autonomous entry for shared mint must not duplicate frontend entry"
        )

    def test_autonomous_included_when_not_in_frontend(self):
        """Autonomous candidates absent from the frontend list should be merged in."""
        auto_mint = "AutoOnlyMint1111111111111111111111111111G"
        event = _make_token_event(mint=auto_mint)
        svc._autonomous_candidates[auto_mint] = _token_event_to_candidate(event)

        # Frontend has a completely different mint
        frontend_mints = {"DifferentMint11111111111111111111111111H"}

        autonomous_extras = [
            c for m, c in svc._autonomous_candidates.items()
            if m not in frontend_mints
        ]

        assert len(autonomous_extras) == 1
        assert autonomous_extras[0].mint == auto_mint

    def test_merge_all_candidates_combined(self):
        """Total candidate pool = frontend + autonomous extras (no shared mints)."""
        mint_frontend = "FrontendMint1111111111111111111111111111I"
        mint_auto1    = "AutoMint1111111111111111111111111111111AJ"
        mint_auto2    = "AutoMint2222222222222222222222222222222BK"

        for mint in [mint_auto1, mint_auto2]:
            ev = _make_token_event(mint=mint)
            svc._autonomous_candidates[mint] = _token_event_to_candidate(ev)

        frontend_mints = {mint_frontend}
        autonomous_extras = [
            c for m, c in svc._autonomous_candidates.items()
            if m not in frontend_mints
        ]

        # 1 frontend + 2 autonomous extras = 3 total
        total = 1 + len(autonomous_extras)
        assert total == 3


# ═══════════════════════════════════════════════════════════════════════════════
# 4. AGE UPDATING
# ═══════════════════════════════════════════════════════════════════════════════

class TestAgeUpdating:

    def test_age_seconds_updates_correctly(self):
        """
        Simulates the age update step in _evaluate_candidates():
        age_seconds = (now_ms - created_ts) // 1000
        """
        now_ms = int(time.time() * 1000)
        created_ms = now_ms - 200_000  # created 200 seconds ago

        event = _make_token_event(created_ts=created_ms)
        c = _token_event_to_candidate(event)

        # At creation time, age was ~0 (well, actually set to age at event creation)
        # Simulate the update loop
        c.age_seconds = (now_ms - c.created_ts) // 1000

        assert 195 <= c.age_seconds <= 205, (
            f"Expected ~200s age after update, got {c.age_seconds}"
        )

    def test_candidate_with_created_ts_zero_not_updated(self):
        """Frontend candidates (created_ts=0) should not have age overwritten."""
        c = SniperCandidate(
            mint="m", symbol="T", name="",
            mc_usd=25_000, price_usd=0.0,
            volume_5m_usd=0, volume_h1_usd=0, volume_h6_usd=0,
            bot_volume_ratio=0, holder_count=0, liquidity_usd=0,
            age_seconds=300,  # frontend says 300s
            risk_score=50,
            mint_revoked=False, mint_revoked_known=False,
            has_socials=False, lp_locked=False, dev_hold_pct=0,
            price_change_5m=0, price_change_h1=0, buy_pressure_h1=0.5,
            created_ts=0,
        )

        now_ms = int(time.time() * 1000)
        # Mirrors the conditional in _evaluate_candidates()
        if c.created_ts > 0:
            c.age_seconds = (now_ms - c.created_ts) // 1000

        # age_seconds should be unchanged (still 300)
        assert c.age_seconds == 300, (
            "Candidate with created_ts=0 must not have age_seconds overwritten"
        )
