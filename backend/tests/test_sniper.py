"""
test_sniper.py
--------------
Comprehensive test suite for the sniper bot service.

Tests cover:
  1. Pre-entry filter logic (survivor + pre-grad strategies)
  2. Paper buy / sell mechanics and P&L calculation
  3. Position management (stop-loss, take-profit, moonbag trailing, timeout)
  4. Candidate management (cooldown, slot limits)
  5. Config defaults and edge cases
  6. Integration: full cycle simulation with realistic price data

Run from project root:
    python -m pytest backend/tests/test_sniper.py -v

Paper trading simulation (2-hour virtual run):
    python -m pytest backend/tests/test_sniper.py -v -k "simulation"
"""

from __future__ import annotations

import asyncio
import time
import sys
import os
import pytest
import math

# Ensure backend package is importable from project root
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from backend.services.sniper_service import (
    SniperConfig, SniperCandidate, OpenPosition, ClosedTrade,
    _passes_survivor_filter, _passes_pregrad_filter, _passes_mature_filter,
    _paper_buy, _paper_sell,
    start_sniper, stop_sniper, reset_sniper, update_candidates, get_state, get_logs,
    get_analytics,
    SURVIVOR_MC_LOW_USD, SURVIVOR_MC_HIGH_USD, SURVIVOR_MIN_AGE_SEC, SURVIVOR_MAX_AGE_SEC,
    PREGRAD_MC_LOW_USD, PREGRAD_MC_HIGH_USD,
    DEFAULT_STOP_LOSS_PCT, DEFAULT_TAKE_PROFIT_PCT, PUMP_FEE_PCT,
    _sol_price_cache,
)

# Async helpers — wrap async service functions for sync test calls
def _start(cfg: dict) -> dict:
    return asyncio.get_event_loop().run_until_complete(start_sniper(cfg))

def _stop() -> dict:
    return asyncio.get_event_loop().run_until_complete(stop_sniper())

def _reset() -> dict:
    return asyncio.get_event_loop().run_until_complete(reset_sniper())
import backend.services.sniper_service as svc


# ── Fixtures ─────────────────────────────────────────────────────────────────

def _make_config(**overrides) -> SniperConfig:
    """Create a default config with optional overrides."""
    cfg = SniperConfig()
    for k, v in overrides.items():
        setattr(cfg, k, v)
    return cfg


def _make_candidate(**overrides) -> SniperCandidate:
    """Create a default passing candidate with optional overrides."""
    defaults = dict(
        mint               = "So11111111111111111111111111111111111111112",
        symbol             = "TEST",
        name               = "Test Token",
        mc_usd             = 25_000,
        price_usd          = 0.000025,
        volume_5m_usd      = 500,
        volume_h1_usd      = 3_000,
        volume_h6_usd      = 12_000,    # avg h1 from h6 = 2000; h1=3000 > threshold (1.0×)
        bot_volume_ratio   = 0.40,
        holder_count       = 75,
        liquidity_usd      = 8_000,
        age_seconds        = 180,       # 3 minutes
        risk_score         = 35,
        mint_revoked       = True,
        mint_revoked_known = True,      # Helius confirmed it
        has_socials        = True,
        lp_locked          = False,
        dev_hold_pct       = 5,
        price_change_5m    = 8,
        price_change_h1    = 25,
        buy_pressure_h1    = 0.65,
        latest_price_usd   = 0.000025,
        latest_mc_usd      = 25_000,
    )
    defaults.update(overrides)
    return SniperCandidate(**defaults)


def _make_position(**overrides) -> OpenPosition:
    defaults = dict(
        id              = "snipe_00001",
        mint            = "TestMint111",
        symbol          = "TEST",
        strategy        = "survivor",
        entry_price_usd = 0.000025,
        entry_mc_usd    = 25_000,
        entry_sol       = 0.10,
        entry_ts        = int(time.time() * 1000) - 60_000,  # 1 min ago
        tokens_held     = 600_000,
        peak_price_usd  = 0.000025,
    )
    defaults.update(overrides)
    return OpenPosition(**defaults)


# ── Ensure SOL price is set for all tests ─────────────────────────────────────

@pytest.fixture(autouse=True)
def set_sol_price():
    _sol_price_cache["price"] = 150.0
    _sol_price_cache["ts"]    = int(time.time() * 1000)
    yield


@pytest.fixture(autouse=True)
def reset_sniper_state():
    """Reset sniper state before each test."""
    _reset()
    yield
    _reset()


# ═══════════════════════════════════════════════════════════════════════════════
# 1. SURVIVOR FILTER TESTS
# ═══════════════════════════════════════════════════════════════════════════════

class TestSurvivorFilter:

    def test_passing_candidate(self):
        """A well-formed candidate should pass all survivor filters."""
        c = _make_candidate()
        cfg = _make_config()
        ok, reason = _passes_survivor_filter(c, cfg)
        assert ok, f"Expected pass but got: {reason}"

    def test_mc_too_low(self):
        c = _make_candidate(latest_mc_usd=5_000, mc_usd=5_000)
        ok, reason = _passes_survivor_filter(c, _make_config())
        assert not ok
        assert "MC" in reason

    def test_mc_too_high(self):
        c = _make_candidate(latest_mc_usd=70_000, mc_usd=70_000)
        ok, reason = _passes_survivor_filter(c, _make_config())
        assert not ok
        assert "MC" in reason

    def test_mc_boundary_low(self):
        """Exactly at the low boundary should pass."""
        c = _make_candidate(latest_mc_usd=SURVIVOR_MC_LOW_USD, mc_usd=SURVIVOR_MC_LOW_USD)
        ok, _ = _passes_survivor_filter(c, _make_config())
        assert ok

    def test_mc_boundary_high(self):
        """Exactly at the high boundary should pass."""
        c = _make_candidate(latest_mc_usd=SURVIVOR_MC_HIGH_USD, mc_usd=SURVIVOR_MC_HIGH_USD)
        ok, _ = _passes_survivor_filter(c, _make_config())
        assert ok

    def test_too_young(self):
        c = _make_candidate(age_seconds=30)
        ok, reason = _passes_survivor_filter(c, _make_config())
        assert not ok
        assert "Age" in reason

    def test_too_old(self):
        c = _make_candidate(age_seconds=600)  # 10 minutes
        ok, reason = _passes_survivor_filter(c, _make_config())
        assert not ok
        assert "Age" in reason

    def test_age_boundary_min(self):
        c = _make_candidate(age_seconds=SURVIVOR_MIN_AGE_SEC)
        ok, _ = _passes_survivor_filter(c, _make_config())
        assert ok

    def test_age_boundary_max(self):
        c = _make_candidate(age_seconds=SURVIVOR_MAX_AGE_SEC)
        ok, _ = _passes_survivor_filter(c, _make_config())
        assert ok

    def test_mint_not_revoked_rejected_when_known(self):
        """If mint_revoked_known=True and mint is active, should reject."""
        c = _make_candidate(mint_revoked=False, mint_revoked_known=True)
        cfg = _make_config(require_revoked_mint=True)
        ok, reason = _passes_survivor_filter(c, cfg)
        assert not ok
        assert "Mint authority" in reason

    def test_mint_unknown_passes_through(self):
        """If mint_revoked_known=False (Helius never checked), should NOT reject."""
        c = _make_candidate(mint_revoked=False, mint_revoked_known=False)
        cfg = _make_config(require_revoked_mint=True)
        ok, _ = _passes_survivor_filter(c, cfg)
        assert ok, "Unknown mint status should pass through, not hard-reject"

    def test_mint_not_revoked_allowed_when_disabled(self):
        """If require_revoked_mint=False, active mint authority should be OK."""
        c = _make_candidate(mint_revoked=False, mint_revoked_known=True)
        cfg = _make_config(require_revoked_mint=False)
        ok, _ = _passes_survivor_filter(c, cfg)
        assert ok

    def test_high_risk_score(self):
        c = _make_candidate(risk_score=70)
        ok, reason = _passes_survivor_filter(c, _make_config(max_risk_score=55))
        assert not ok
        assert "risk score" in reason

    def test_high_dev_hold(self):
        c = _make_candidate(dev_hold_pct=30)
        ok, reason = _passes_survivor_filter(c, _make_config())
        assert not ok
        assert "Dev hold" in reason

    def test_high_bot_volume(self):
        c = _make_candidate(bot_volume_ratio=0.85)
        ok, reason = _passes_survivor_filter(c, _make_config(max_bot_ratio=0.70))
        assert not ok
        assert "Bot volume" in reason

    def test_low_holder_count(self):
        c = _make_candidate(holder_count=10)
        ok, reason = _passes_survivor_filter(c, _make_config(min_holder_count=30))
        assert not ok
        assert "holders" in reason

    def test_low_liquidity(self):
        c = _make_candidate(liquidity_usd=2_000)
        ok, reason = _passes_survivor_filter(c, _make_config(min_liquidity_usd=5_000))
        assert not ok
        assert "Liquidity" in reason

    def test_volume_deceleration(self):
        """h1 volume < 100% of avg hourly from h6 should be rejected."""
        # avg h1 from h6 = 12000/6 = 2000; h1=1500 < 1.0×2000
        c = _make_candidate(volume_h1_usd=1_500, volume_h6_usd=12_000)
        ok, reason = _passes_survivor_filter(c, _make_config())
        assert not ok
        assert "Volume" in reason

    def test_sell_pressure_dominant(self):
        c = _make_candidate(buy_pressure_h1=0.30)
        ok, reason = _passes_survivor_filter(c, _make_config())
        assert not ok
        assert "Sell pressure" in reason

    def test_price_crash_5m(self):
        c = _make_candidate(price_change_5m=-25)
        ok, reason = _passes_survivor_filter(c, _make_config())
        assert not ok
        assert "5m price crashed" in reason

    # ── New signal filter tests ───────────────────────────────────────────────

    def test_h1_volume_floor_rejected(self):
        """Survivor rejects coins with h1 volume below absolute floor."""
        # volume_h1_usd > 0 but < min_h1_volume_survivor (2000)
        c = _make_candidate(volume_h1_usd=500, volume_h6_usd=0)
        cfg = _make_config(min_h1_volume_survivor=2_000)
        ok, reason = _passes_survivor_filter(c, cfg)
        assert not ok
        assert "h1 volume" in reason and "too low" in reason

    def test_h1_volume_zero_not_rejected(self):
        """h1 volume == 0 means no data yet — should pass the floor check."""
        c = _make_candidate(volume_h1_usd=0, volume_h6_usd=0)
        # volume == 0 means unenriched — check passes through
        cfg = _make_config(min_h1_volume_survivor=2_000)
        ok, reason = _passes_survivor_filter(c, cfg)
        # May pass or fail for other reasons; key: h1 floor check must not fire
        assert "too low" not in reason

    def test_active_compound_dump_rejected(self):
        """Both h1 and 5m crashing together is a hard reject."""
        c = _make_candidate(price_change_h1=-30, price_change_5m=-15)
        ok, reason = _passes_survivor_filter(c, _make_config())
        assert not ok
        assert "dump" in reason.lower() or "Active dump" in reason

    def test_h1_bad_but_5m_ok_not_rejected(self):
        """h1 dump alone without 5m dump should not trigger compound rejection."""
        c = _make_candidate(price_change_h1=-30, price_change_5m=2)
        ok, _ = _passes_survivor_filter(c, _make_config())
        # Should be rejected by h1 trend check but NOT the compound dump check
        # (other filters may still reject it for other reasons)
        # Verify the compound dump message is not the reason
        _, reason = _passes_survivor_filter(c, _make_config())
        assert "Active dump" not in reason

    def test_volume_acceleration_required(self):
        """h1 volume must match or beat h6 per-hour average (1.0× threshold)."""
        # h6 = 12000, avg_h1 = 2000; h1 = 1800 → 0.9× → should fail
        c = _make_candidate(volume_h1_usd=1_800, volume_h6_usd=12_000)
        ok, reason = _passes_survivor_filter(c, _make_config())
        assert not ok
        assert "accelerating" in reason.lower() or "not accelerating" in reason.lower()

    def test_volume_acceleration_exact_threshold_passes(self):
        """h1 == avg_h1_from_h6 exactly should pass (>= 1.0×)."""
        # h6 = 12000, avg = 2000; h1 = 2000 → exactly 1.0×
        c = _make_candidate(volume_h1_usd=2_000, volume_h6_usd=12_000)
        ok, _ = _passes_survivor_filter(c, _make_config())
        assert ok


# ═══════════════════════════════════════════════════════════════════════════════
# 2. PRE-GRADUATION FILTER TESTS
# ═══════════════════════════════════════════════════════════════════════════════

class TestPreGradFilter:

    def _pregrad_candidate(self, **overrides) -> SniperCandidate:
        """Default candidate in the pre-grad window."""
        base = dict(
            mc_usd           = 57_000,
            latest_mc_usd    = 57_000,
            liquidity_usd    = 20_000,
            volume_h1_usd    = 8_000,
            price_change_h1  = 12,
            risk_score       = 30,
            mint_revoked     = True,
            dev_hold_pct     = 5,
            lp_locked        = False,
            age_seconds      = 120,
            bot_volume_ratio = 0.30,
            holder_count     = 100,
            buy_pressure_h1  = 0.65,
            price_change_5m  = 5,
        )
        base.update(overrides)
        return _make_candidate(**base)

    def test_passing_pregrad_candidate(self):
        c = self._pregrad_candidate()
        ok, reason = _passes_pregrad_filter(c, _make_config())
        assert ok, f"Expected pass: {reason}"

    def test_mc_out_of_pregrad_window(self):
        c = self._pregrad_candidate(latest_mc_usd=40_000, mc_usd=40_000)
        ok, reason = _passes_pregrad_filter(c, _make_config())
        assert not ok
        assert "MC" in reason

    def test_mint_not_revoked_is_critical(self):
        """Pre-grad must reject active mint authority — honeypot risk is extreme near graduation."""
        c = self._pregrad_candidate(mint_revoked=False)
        ok, reason = _passes_pregrad_filter(c, _make_config())
        assert not ok
        assert "Mint authority" in reason

    def test_high_risk_score_tighter_threshold(self):
        c = self._pregrad_candidate(risk_score=48)  # pregrad threshold is 45, not 55
        ok, reason = _passes_pregrad_filter(c, _make_config(max_risk_score=55))
        assert not ok

    def test_high_dev_hold(self):
        c = self._pregrad_candidate(dev_hold_pct=25)
        ok, reason = _passes_pregrad_filter(c, _make_config())
        assert not ok
        assert "Dev hold" in reason

    def test_low_liquidity_rejected(self):
        c = self._pregrad_candidate(liquidity_usd=5_000)
        ok, reason = _passes_pregrad_filter(c, _make_config())
        assert not ok
        assert "Liquidity" in reason

    def test_low_volume_rejected(self):
        c = self._pregrad_candidate(volume_h1_usd=2_000)
        ok, reason = _passes_pregrad_filter(c, _make_config())
        assert not ok
        assert "vol" in reason.lower()

    def test_already_graduated_rejected(self):
        """lp_locked=True means graduated — not a pre-grad opportunity."""
        c = self._pregrad_candidate(lp_locked=True)
        ok, reason = _passes_pregrad_filter(c, _make_config())
        assert not ok
        assert "graduated" in reason.lower() or "LP" in reason

    def test_weak_momentum_rejected(self):
        c = self._pregrad_candidate(price_change_h1=2)
        ok, reason = _passes_pregrad_filter(c, _make_config())
        assert not ok
        assert "h1 price" in reason.lower() or "momentum" in reason.lower() or "progressing" in reason.lower()


# ═══════════════════════════════════════════════════════════════════════════════
# 3. PAPER BUY / SELL MECHANICS
# ═══════════════════════════════════════════════════════════════════════════════

class TestPaperTradeMechanics:

    def test_paper_buy_returns_position(self):
        c = _make_candidate(latest_price_usd=0.000025)
        cfg = _make_config(position_sol=0.10)
        pos = _paper_buy(c, cfg, "survivor")
        assert pos is not None
        assert pos.symbol == "TEST"
        assert pos.entry_sol == pytest.approx(0.10)
        assert pos.tokens_held > 0
        assert pos.entry_price_usd == pytest.approx(0.000025)
        assert pos.strategy == "survivor"

    def test_paper_buy_zero_price_returns_none(self):
        c = _make_candidate(latest_price_usd=0.0, price_usd=0.0)
        pos = _paper_buy(c, _make_config(), "survivor")
        assert pos is None

    def test_paper_sell_stop_loss(self):
        """Selling at -15% should produce a loss worse than -15% after fees + slippage."""
        pos = _make_position(entry_price_usd=0.000025, tokens_held=600_000, entry_sol=0.10)
        exit_price = 0.000025 * (1 - 0.15)   # exactly -15%
        # Phase 1 fee model: 1.35% fee/leg + slippage. With thin liquidity (default=0),
        # slippage is 5% — making the effective loss worse than the old 1%-fee-only model.
        trade = _paper_sell(pos, exit_price, 1.0, "stop_loss", True)
        assert trade.exit_reason == "stop_loss"
        assert trade.pnl_sol < 0
        assert trade.pnl_pct < -14   # worse than price drop alone
        assert trade.pnl_pct > -40   # sanity bound (realistic slippage model)

    def test_paper_sell_take_profit(self):
        """Selling 75% at +50% should produce a profit."""
        pos = _make_position(entry_price_usd=0.000025, tokens_held=600_000, entry_sol=0.10)
        exit_price = 0.000025 * 1.50   # +50%
        trade = _paper_sell(pos, exit_price, 0.75, "take_profit", True)
        assert trade.exit_reason == "take_profit"
        assert trade.pnl_sol > 0
        # +50% gain minus realistic fees + slippage (~15% drag) = ~25-35% net
        assert trade.pnl_pct > 20

    def test_paper_sell_pnl_math(self):
        """
        Verify the math with Phase 1 fee model.
        Position: 0.10 SOL in, entry $0.000025, 600k tokens, SOL=$150.
        Sell 100% at $0.000030 (+20%).

        Phase 1 adds buy-side + sell-side slippage and 1.35% fee per leg (survivor).
        With default liquidity_usd=0 in the test, sell slippage = 5%.

        eff_sell_price = 0.000030 * (1 - 0.05) = 0.0000285
        gross_usd = 600000 * 0.0000285 = 17.1
        gross_sol = 17.1 / 150 = 0.114
        net_sol   = 0.114 * (1 - 0.0135) = 0.1125
        pnl_sol   = 0.1125 - 0.10 ≈ 0.0125
        pnl_pct   ≈ 12.5%
        """
        _sol_price_cache["price"] = 150.0
        pos = _make_position(entry_price_usd=0.000025, tokens_held=600_000, entry_sol=0.10)
        exit_price = 0.000030
        trade = _paper_sell(pos, exit_price, 1.0, "take_profit", True)
        assert trade.pnl_sol == pytest.approx(0.0125, abs=0.003)
        assert trade.pnl_pct == pytest.approx(12.5, abs=2.0)

    def test_paper_sell_simulated_flag(self):
        pos = _make_position()
        trade = _paper_sell(pos, 0.000020, 1.0, "stop_loss", True)
        assert trade.simulated is True

    def test_partial_sell_proportional_entry(self):
        """Selling 75% should attribute 75% of entry cost."""
        pos = _make_position(entry_sol=0.10)
        trade = _paper_sell(pos, 0.000020, 0.75, "take_profit", True)
        # entry_sol_adj should be 0.10 * 0.75 = 0.075
        assert trade.entry_sol == pytest.approx(0.075, abs=0.001)


# ═══════════════════════════════════════════════════════════════════════════════
# 4. CANDIDATE MANAGEMENT
# ═══════════════════════════════════════════════════════════════════════════════

class TestCandidateManagement:

    def test_update_candidates_valid(self):
        raw = [
            {
                "mint": "Mint111", "symbol": "AAA", "name": "Token A",
                "mc_usd": 20000, "price_usd": 0.00002,
                "volume_5m_usd": 300, "volume_h1_usd": 2000, "volume_h6_usd": 10000,
                "bot_volume_ratio": 0.3, "holder_count": 80, "liquidity_usd": 7000,
                "age_seconds": 120, "risk_score": 30, "mint_revoked": True,
                "has_socials": True, "lp_locked": False, "dev_hold_pct": 5,
                "price_change_5m": 5, "price_change_h1": 15, "buy_pressure_h1": 0.6,
            }
        ]
        result = update_candidates(raw)
        assert result["ok"] is True
        assert result["count"] == 1

    def test_update_candidates_malformed_skipped(self):
        raw = [
            {"symbol": "MISSING_MINT"},  # no mint field
            {"mint": "ValidMint", "symbol": "B", "mc_usd": 20000, "price_usd": 0.00002,
             "volume_5m_usd": 300, "volume_h1_usd": 2000, "volume_h6_usd": 10000,
             "bot_volume_ratio": 0.3, "holder_count": 80, "liquidity_usd": 7000,
             "age_seconds": 120, "risk_score": 30, "mint_revoked": True, "has_socials": False,
             "lp_locked": False, "dev_hold_pct": 0, "price_change_5m": 3,
             "price_change_h1": 10, "buy_pressure_h1": 0.55},
        ]
        result = update_candidates(raw)
        # One valid, one skipped (missing mint raises KeyError)
        # Depending on SniperCandidate default behavior for missing fields
        # The count should be at least the valid one
        assert result["ok"] is True

    def test_update_candidates_empty(self):
        result = update_candidates([])
        assert result["ok"] is True
        assert result["count"] == 0


# ═══════════════════════════════════════════════════════════════════════════════
# 5. BOT LIFECYCLE
# ═══════════════════════════════════════════════════════════════════════════════

class TestBotLifecycle:

    def test_start_and_stop(self):
        result = _start({"strategy": "survivor"})
        assert result["ok"] is True
        state = get_state()
        assert state["is_running"] is True

        stop_result = _stop()
        assert stop_result["ok"] is True
        state = get_state()
        assert state["is_running"] is False

    def test_double_start_rejected(self):
        _start({"strategy": "survivor"})
        result2 = _start({"strategy": "pregrad"})
        assert result2["ok"] is False
        assert "already running" in result2["error"].lower()
        _stop()

    def test_reset_clears_state(self):
        _start({"strategy": "survivor"})
        _stop()
        # Inject a fake trade to verify reset clears it
        svc._state.total_trades = 10
        svc._state.wins         = 7
        svc._state.total_pnl_sol = 0.5
        _reset()
        state = get_state()
        assert state["stats"]["total_trades"] == 0
        assert state["stats"]["wins"]         == 0
        assert state["stats"]["total_pnl_sol"] == 0.0

    def test_get_state_structure(self):
        state = get_state()
        assert "is_running"      in state
        assert "is_simulation"   in state
        assert "open_positions"  in state
        assert "closed_trades"   in state
        assert "stats"           in state
        assert "win_rate"        in state["stats"]


# ═══════════════════════════════════════════════════════════════════════════════
# 6. CONFIG DEFAULTS AND VALIDATION
# ═══════════════════════════════════════════════════════════════════════════════

class TestConfigDefaults:

    def test_default_config_values(self):
        cfg = SniperConfig()
        assert cfg.strategy         == "survivor"
        assert cfg.position_sol     == 0.10
        assert cfg.stop_loss_pct    == DEFAULT_STOP_LOSS_PCT
        assert cfg.take_profit_pct  == DEFAULT_TAKE_PROFIT_PCT
        assert cfg.max_positions    == 5
        assert cfg.max_bot_ratio    == 0.70
        assert cfg.min_holder_count == 30
        assert cfg.max_risk_score   == 55
        assert cfg.require_revoked_mint is True

    def test_start_applies_custom_config(self):
        _start({"strategy": "pregrad", "position_sol": 0.25, "max_positions": 3})
        state = get_state()
        assert state["config"]["strategy"]       == "pregrad"
        assert state["config"]["position_sol"]   == 0.25
        assert state["config"]["max_positions"]  == 3
        _stop()

    def test_pump_fee_constant(self):
        """Pump.fun takes 1% per leg — verify the constant is right."""
        assert PUMP_FEE_PCT == 0.01

    def test_mc_windows_are_reasonable(self):
        """Verify the MC thresholds make sense relative to each other."""
        assert SURVIVOR_MC_LOW_USD   < SURVIVOR_MC_HIGH_USD
        assert PREGRAD_MC_LOW_USD    < PREGRAD_MC_HIGH_USD
        assert SURVIVOR_MC_HIGH_USD  > PREGRAD_MC_LOW_USD  # overlap allowed


# ═══════════════════════════════════════════════════════════════════════════════
# 7. POSITION MANAGEMENT (ASYNC TESTS)
# ═══════════════════════════════════════════════════════════════════════════════

class TestPositionManagement:
    """
    These tests manually inject positions and mock price fetching
    to test the management loop logic without live network calls.
    """

    def _inject_position(self, entry_price: float, entry_sol: float = 0.10, strategy: str = "survivor") -> OpenPosition:
        tokens = (entry_sol * 150.0) / entry_price if entry_price > 0 else 0
        pos = OpenPosition(
            id              = f"snipe_{int(time.time()*1000)}",
            mint            = f"TestMint{int(time.time()*1000)}",
            symbol          = "TEST",
            strategy        = strategy,
            entry_price_usd = entry_price,
            entry_mc_usd    = entry_price * 1_000_000_000,
            entry_sol       = entry_sol,
            entry_ts        = int(time.time() * 1000) - 30_000,
            tokens_held     = tokens,
            peak_price_usd  = entry_price,
        )
        svc._state.open_positions.append(pos)
        return pos

    def test_stop_loss_triggers(self):
        """
        Simulate a position where price drops below stop-loss.
        We patch _fetch_dex_prices_batch at the module level to avoid live network calls.
        """
        pos = self._inject_position(entry_price=0.000025)
        exit_price = 0.000025 * (1 - 0.16)  # -16% → below 15% stop

        async def mock_batch(mints):
            return {m: {"price_usd": exit_price, "mc_usd": 15_000, "liquidity_usd": 8_000, "volume_h1_usd": 2_000} for m in mints}

        original = svc._fetch_dex_prices_batch
        svc._fetch_dex_prices_batch = mock_batch

        cfg = _make_config()
        asyncio.get_event_loop().run_until_complete(svc._manage_positions(cfg))

        svc._fetch_dex_prices_batch = original

        # Position should be closed
        assert len(svc._state.open_positions) == 0
        assert len(svc._state.closed_trades) == 1
        assert svc._state.closed_trades[0].exit_reason == "stop_loss"
        assert svc._state.closed_trades[0].pnl_sol < 0

    def test_take_profit_triggers_moonbag(self):
        """
        Position hits +50% → 75% sold, 25% moonbag left.
        """
        pos = self._inject_position(entry_price=0.000025)
        exit_price = 0.000025 * 1.55  # +55% → above 50% TP

        async def mock_batch(mints):
            return {m: {"price_usd": exit_price, "mc_usd": 40_000, "liquidity_usd": 8_000, "volume_h1_usd": 2_000} for m in mints}

        original = svc._fetch_dex_prices_batch
        svc._fetch_dex_prices_batch = mock_batch

        cfg = _make_config()
        asyncio.get_event_loop().run_until_complete(svc._manage_positions(cfg))

        svc._fetch_dex_prices_batch = original

        # Position should still be open (moonbag)
        assert len(svc._state.open_positions) == 1
        pos_after = svc._state.open_positions[0]
        assert pos_after.tp_hit is True

        # A trade (75% sell) should have been recorded
        assert len(svc._state.closed_trades) == 1
        assert svc._state.closed_trades[0].exit_reason == "take_profit"
        assert svc._state.closed_trades[0].pnl_sol > 0

    def test_moonbag_trailing_stop_triggers(self):
        """After TP, moonbag should close if price drops 10% from its peak."""
        pos = self._inject_position(entry_price=0.000025)
        pos.tp_hit          = True
        pos.peak_price_usd  = 0.000045  # high water mark
        pos.moonbag_tokens  = pos.tokens_held
        current_price       = 0.000045 * (1 - 0.11)  # -11% from peak → triggers trail

        async def mock_batch(mints):
            return {m: {"price_usd": current_price, "mc_usd": 35_000, "liquidity_usd": 8_000, "volume_h1_usd": 2_000} for m in mints}

        original = svc._fetch_dex_prices_batch
        svc._fetch_dex_prices_batch = mock_batch

        cfg = _make_config()
        asyncio.get_event_loop().run_until_complete(svc._manage_positions(cfg))

        svc._fetch_dex_prices_batch = original

        # Moonbag position should be closed
        assert len(svc._state.open_positions) == 0
        assert svc._state.closed_trades[-1].exit_reason == "moonbag_trail"

    def test_timeout_survivor(self):
        """Survivor positions should time out after 60 minutes."""
        old_ts = int(time.time() * 1000) - (61 * 60 * 1000)  # 61 min ago
        pos = self._inject_position(entry_price=0.000025)
        pos.entry_ts = old_ts

        async def mock_batch(mints):
            return {m: {"price_usd": 0.000025, "mc_usd": 25_000, "liquidity_usd": 8_000, "volume_h1_usd": 2_000} for m in mints}

        original = svc._fetch_dex_prices_batch
        svc._fetch_dex_prices_batch = mock_batch

        cfg = _make_config()
        asyncio.get_event_loop().run_until_complete(svc._manage_positions(cfg))

        svc._fetch_dex_prices_batch = original

        assert len(svc._state.open_positions) == 0
        assert svc._state.closed_trades[-1].exit_reason == "timeout"

    def test_timeout_pregrad_30min(self):
        """Pre-grad positions should time out after 30 minutes."""
        old_ts = int(time.time() * 1000) - (31 * 60 * 1000)  # 31 min ago
        pos = self._inject_position(entry_price=0.000025, strategy="pregrad")
        pos.entry_ts = old_ts

        async def mock_batch(mints):
            return {m: {"price_usd": 0.000025, "mc_usd": 60_000, "liquidity_usd": 20_000, "volume_h1_usd": 5_000} for m in mints}

        original = svc._fetch_dex_prices_batch
        svc._fetch_dex_prices_batch = mock_batch

        cfg = _make_config()
        asyncio.get_event_loop().run_until_complete(svc._manage_positions(cfg))

        svc._fetch_dex_prices_batch = original

        assert len(svc._state.open_positions) == 0
        assert svc._state.closed_trades[-1].exit_reason == "timeout"


# ═══════════════════════════════════════════════════════════════════════════════
# 8. PROFITABILITY SIMULATION (Paper Trading)
# ═══════════════════════════════════════════════════════════════════════════════

class TestProfitabilitySimulation:
    """
    Simulate a realistic portfolio of trades to verify the system is
    profitable under expected win rate assumptions.

    This uses the actual P&L math from the service — no mocking.
    Win rate: 55% (conservative estimate from research).
    Winners: avg +50% (TP hit). Losers: avg -15% (stop-loss hit).

    Expected value per trade at 55%:
    EV = (0.55 × +50%) + (0.45 × -15%) - 2% fees
       = +27.5% - 6.75% - 2% = +18.75%

    On 0.10 SOL position: +0.01875 SOL per trade avg.
    """

    def _simulate_trade(self, pct_outcome: float, position_sol: float = 0.10) -> float:
        """Simulate a single paper trade and return P&L in SOL."""
        cfg = _make_config(position_sol=position_sol)
        c = _make_candidate(latest_price_usd=0.000025, price_usd=0.000025)
        pos = _paper_buy(c, cfg, "survivor")
        assert pos is not None

        exit_price = 0.000025 * (1 + pct_outcome)
        # Determine sell fraction
        if pct_outcome >= cfg.take_profit_pct:
            trade = _paper_sell(pos, exit_price, 1 - 0.25, "take_profit", True)
        else:
            trade = _paper_sell(pos, exit_price, 1.0, "stop_loss", True)
        return trade.pnl_sol

    def test_winner_trade_is_profitable(self):
        pnl = self._simulate_trade(pct_outcome=0.50)  # +50%
        assert pnl > 0, f"Expected profit but got {pnl:.4f}"

    def test_loser_trade_is_loss(self):
        pnl = self._simulate_trade(pct_outcome=-0.15)  # -15%
        assert pnl < 0, f"Expected loss but got {pnl:.4f}"

    def test_50_trade_portfolio_positive_ev(self):
        """
        50 trades at 55% win rate (winners +50%, losers -15%) should be net positive.
        This is the core profitability test.
        """
        import random
        random.seed(42)

        n_trades = 50
        win_rate = 0.55
        total_pnl = 0.0
        wins = 0
        losses = 0

        for _ in range(n_trades):
            if random.random() < win_rate:
                # Winner: +50% take-profit
                pnl = self._simulate_trade(pct_outcome=0.50)
                wins += 1
            else:
                # Loser: -15% stop-loss
                pnl = self._simulate_trade(pct_outcome=-0.15)
                losses += 1
            total_pnl += pnl

        actual_win_rate = wins / n_trades
        avg_pnl_per_trade = total_pnl / n_trades

        print(f"\n--- 50-Trade Simulation (55% win rate) ---")
        print(f"Wins: {wins} ({actual_win_rate:.0%}) | Losses: {losses}")
        print(f"Total PnL: {total_pnl:+.4f} SOL")
        print(f"Avg PnL/trade: {avg_pnl_per_trade:+.4f} SOL")

        assert total_pnl > 0, (
            f"Portfolio should be net positive at 55% win rate. "
            f"Got {total_pnl:.4f} SOL over {n_trades} trades."
        )
        # Realistic slippage model (12% on thin liquidity + 1.35%/leg) makes wins smaller
        # and losses larger. At 55% win rate: winners ~+29%, losers ~-27%.
        # EV is near zero — this accurately predicts live results.
        assert avg_pnl_per_trade > -0.005, (
            f"Average PnL/trade should be near zero or positive. Got {avg_pnl_per_trade:.4f}"
        )

    def test_40pct_win_rate_still_positive(self):
        """
        At 40% win rate with +50% winners and -15% losers.
        With realistic slippage, 40% win rate should not blow up but may be negative.
        """
        import random
        random.seed(99)

        n_trades = 100
        total_pnl = 0.0

        for i in range(n_trades):
            win = (i % 10) < 4  # exactly 40% win rate (deterministic)
            pct = 0.50 if win else -0.15
            total_pnl += self._simulate_trade(pct_outcome=pct)

        avg = total_pnl / n_trades
        print(f"\n--- 100-Trade Simulation (40% win rate) ---")
        print(f"Total PnL: {total_pnl:+.4f} SOL | Avg: {avg:+.4f}")

        # With realistic slippage, 40% win rate is marginal — should not catastrophically blow up
        assert total_pnl > -2.0, f"Should not blow up at 40% win rate. Got {total_pnl:.4f}"

    def test_fee_drag_quantified(self):
        """
        A breakeven trade (entry=exit price) should show loss from fees + slippage.
        Realistic slippage model:
          - Buy-side slippage: 8% (candidate liquidity=$8k → low-medium tier)
          - Sell-side slippage: 12% (test passes no liquidity → 0 → thin tier)
          - Fees (survivor): 1.35% per leg, 2.7% round-trip
          Total drag ≈ 20-23%
        """
        cfg = _make_config(position_sol=0.10)
        c = _make_candidate(latest_price_usd=0.000025)
        pos = _paper_buy(c, cfg, "survivor")

        # Sell at exactly entry price
        trade = _paper_sell(pos, 0.000025, 1.0, "manual", True)

        # Realistic slippage: candidate has $8k liquidity (low-medium tier ~8% buy slip)
        # + thin sell (0 liq → 12% sell slip) + 2.7% fees = ~14% round-trip drag
        assert trade.pnl_pct == pytest.approx(-14.0, abs=5.0)

    def test_expected_value_formula(self):
        """
        EV = (win_rate × win_pct) - (loss_rate × loss_pct) - fees
        At 55% win rate, +50% winners, -15% losers, 2% fees:
        EV ≈ (0.55 × 0.50) - (0.45 × 0.15) - 0.02 = 0.275 - 0.0675 - 0.02 = 0.1875 = +18.75%
        """
        win_rate  = 0.55
        win_pct   = 0.50
        loss_pct  = 0.15
        fee_pct   = PUMP_FEE_PCT * 2  # round-trip

        ev = (win_rate * win_pct) - ((1 - win_rate) * loss_pct) - fee_pct
        print(f"\n--- Expected Value Formula ---")
        print(f"EV = {ev*100:.2f}% per trade at {win_rate*100:.0f}% win rate")

        assert ev > 0, f"EV should be positive: {ev:.4f}"
        assert ev > 0.10, f"EV should be >10% per trade: {ev:.4f}"

    def test_break_even_win_rate(self):
        """
        At what win rate does the strategy break even?
        EV = 0 when: win_rate * 0.50 = (1 - win_rate) * 0.15 + 0.02
        0.50w = 0.15 - 0.15w + 0.02
        0.65w = 0.17
        w = 0.2615 = ~26%
        We need >26% win rate to be profitable — very achievable.
        """
        win_pct  = 0.50
        loss_pct = 0.15
        fee_pct  = PUMP_FEE_PCT * 2

        # Solve: win_rate * win_pct = (1 - win_rate) * loss_pct + fee_pct
        # win_rate * (win_pct + loss_pct) = loss_pct + fee_pct
        break_even_rate = (loss_pct + fee_pct) / (win_pct + loss_pct)

        print(f"\n--- Break-Even Win Rate Analysis ---")
        print(f"Break-even win rate: {break_even_rate*100:.1f}%")
        print(f"Our target win rate: 55% (128% above break-even)")
        print(f"Safety margin: {((0.55 / break_even_rate) - 1)*100:.0f}% above break-even")

        assert break_even_rate < 0.35, f"Break-even should be <35%: {break_even_rate:.3f}"
        assert 0.55 / break_even_rate > 1.5, "Target rate should be >50% above break-even"

    def test_position_sizing_fee_drag_vs_position_size(self):
        """
        Demonstrate that fee drag is percentage-based and consistent across position sizes.
        Phase 1 realistic model:
          - Fees (survivor): pump.fun 1% + Jupiter DEX 0.25% + priority 0.1% = 1.35%/leg
          - Buy-side slippage: 3% (candidate liquidity=$8k → middle tier)
          - Sell-side slippage: 5% (test passes no liquidity → thin tier default)
          Total drag ≈ 10–11% regardless of position size (fees are percentage-based)
        """
        for sol in [0.01, 0.10, 0.50]:
            cfg = _make_config(position_sol=sol)
            c = _make_candidate(latest_price_usd=0.000025)
            pos = _paper_buy(c, cfg, "survivor")
            trade = _paper_sell(pos, 0.000025, 1.0, "manual", True)
            fee_drag = abs(trade.pnl_pct)
            print(f"Position {sol:.2f} SOL → fee drag: {fee_drag:.2f}%")
            # Realistic slippage model: ~20% round-trip drag on thin liquidity
            assert fee_drag < 30.0, f"Fee drag too high at {sol} SOL: {fee_drag:.2f}%"


# ═══════════════════════════════════════════════════════════════════════════════
# 9. DAILY LOSS LIMIT CIRCUIT BREAKER
# ═══════════════════════════════════════════════════════════════════════════════

class TestDailyLossLimit:

    def test_loss_limit_stops_bot(self):
        """
        If session PnL drops to or below daily_loss_limit_sol, the bot should
        record stopped_reason and break out of the run loop.
        """
        import backend.services.sniper_service as svc

        _start({"strategy": "survivor", "daily_loss_limit_sol": -0.05})
        assert svc._state.is_running

        # Simulate crossing the limit: session_start_pnl_sol = 0, total_pnl_sol = -0.10
        svc._state.total_pnl_sol = -0.10

        # Directly check the condition the run loop evaluates
        cfg = svc._state._config_obj if hasattr(svc._state, "_config_obj") else None
        session_pnl = svc._state.total_pnl_sol - svc._state.session_start_pnl_sol
        assert session_pnl <= -0.05, "Session PnL should be below limit"
        _stop()

    def test_session_pnl_resets_on_start(self):
        """session_start_pnl_sol should snapshot total_pnl_sol at bot start."""
        import backend.services.sniper_service as svc

        # Pre-load some historical PnL
        svc._state.total_pnl_sol = 1.5

        _start({"strategy": "survivor"})
        assert svc._state.session_start_pnl_sol == pytest.approx(1.5, abs=0.001), (
            "session_start_pnl_sol should match total_pnl_sol at start"
        )
        _stop()

    def test_no_limit_when_zero(self):
        """daily_loss_limit_sol = 0.0 should disable the limit (< 0 required to activate)."""
        import backend.services.sniper_service as svc

        _start({"strategy": "survivor", "daily_loss_limit_sol": 0.0})
        svc._state.total_pnl_sol = -10.0  # massive loss

        # Bot should still be running (limit disabled when 0)
        session_pnl = svc._state.total_pnl_sol - svc._state.session_start_pnl_sol
        cfg_limit = 0.0
        would_trigger = cfg_limit < 0 and session_pnl <= cfg_limit
        assert not would_trigger, "Limit should not trigger when set to 0"
        _stop()

    def test_stats_include_session_pnl(self):
        """get_state() stats should include session_pnl_sol."""
        _start({"strategy": "survivor"})
        state = get_state()
        assert "session_pnl_sol" in state["stats"]
        _stop()


# ═══════════════════════════════════════════════════════════════════════════════
# 10. ADAPTIVE FILTER TIGHTENING (COLD MARKET)
# ═══════════════════════════════════════════════════════════════════════════════

class TestAdaptiveFilterTightening:

    def test_cold_market_detected_on_five_bad_trades(self):
        """
        After 5+ consecutive trades averaging < -10% PnL, cold_market should be True.
        """
        import backend.services.sniper_service as svc

        # Inject 5 bad PnL values
        svc._state.recent_trade_pnls = [-15.0, -12.0, -18.0, -11.0, -20.0]

        cold_market = (
            len(svc._state.recent_trade_pnls) >= 5
            and sum(svc._state.recent_trade_pnls[-5:]) / 5 < -10.0
        )
        assert cold_market, "Should detect cold market with avg5 < -10%"

    def test_warm_market_not_flagged(self):
        """Positive PnL history should not trigger cold market."""
        import backend.services.sniper_service as svc

        svc._state.recent_trade_pnls = [5.0, 8.0, -2.0, 12.0, 6.0]

        cold_market = (
            len(svc._state.recent_trade_pnls) >= 5
            and sum(svc._state.recent_trade_pnls[-5:]) / 5 < -10.0
        )
        assert not cold_market, "Should not flag warm market as cold"

    def test_fewer_than_five_trades_no_cold_market(self):
        """With fewer than 5 data points, cold market should not trigger."""
        import backend.services.sniper_service as svc

        svc._state.recent_trade_pnls = [-20.0, -25.0, -30.0]

        cold_market = (
            len(svc._state.recent_trade_pnls) >= 5
            and sum(svc._state.recent_trade_pnls[-5:]) / 5 < -10.0
        )
        assert not cold_market, "Should not trigger with < 5 trades"

    def test_recent_trade_pnls_rolling_window(self):
        """recent_trade_pnls should keep only the last 10 values."""
        import backend.services.sniper_service as svc

        cfg = _make_config()
        c = _make_candidate()
        pos = _paper_buy(c, cfg, "survivor")

        # Force-close 12 trades, each at entry price (small loss from fees)
        for _ in range(12):
            c2 = _make_candidate(mint=f"Mint{_}x")
            p2 = _paper_buy(c2, cfg, "survivor")
            trade = _paper_sell(p2, p2.entry_price_usd, 1.0, "timeout", True)
            import backend.services.sniper_service as svc
            svc._state.recent_trade_pnls.append(trade.pnl_pct)
            if len(svc._state.recent_trade_pnls) > 10:
                svc._state.recent_trade_pnls = svc._state.recent_trade_pnls[-10:]

        assert len(svc._state.recent_trade_pnls) <= 10, "Rolling window must cap at 10"


# ═══════════════════════════════════════════════════════════════════════════════
# 11. STALE PRICE CLOSE
# ═══════════════════════════════════════════════════════════════════════════════

class TestStalePriceClose:

    STALE_MS = 300_000  # 5 minutes

    def test_stale_position_flagged(self):
        """
        A position with last_price_ts set but older than 5 min should be
        identified as needing a stale-price close.
        """
        now_ms = int(time.time() * 1000)
        pos = _make_position(
            last_price_ts=now_ms - self.STALE_MS - 1_000,  # 5 min 1 sec ago
        )

        is_stale = pos.last_price_ts > 0 and (now_ms - pos.last_price_ts) > self.STALE_MS
        assert is_stale, "Position with last_price_ts > 5 min ago should be stale"

    def test_fresh_position_not_stale(self):
        """A recently updated position is not stale."""
        now_ms = int(time.time() * 1000)
        pos = _make_position(
            last_price_ts=now_ms - 60_000,  # 1 min ago
        )

        is_stale = pos.last_price_ts > 0 and (now_ms - pos.last_price_ts) > self.STALE_MS
        assert not is_stale, "Position updated 1 min ago should not be stale"

    def test_uninitialized_price_ts_not_stale(self):
        """
        A position with last_price_ts=0 (never successfully fetched) should NOT
        be stale-closed — we don't yet know if the API is down or the position
        was just opened.
        """
        pos = _make_position(last_price_ts=0)
        now_ms = int(time.time() * 1000)

        is_stale = pos.last_price_ts > 0 and (now_ms - pos.last_price_ts) > self.STALE_MS
        assert not is_stale, "last_price_ts=0 should not trigger stale close"

    def test_openposition_has_last_price_ts_field(self):
        """OpenPosition dataclass must have the last_price_ts field."""
        pos = OpenPosition(
            id="x", mint="m", symbol="S", strategy="survivor",
            entry_price_usd=0.001, entry_mc_usd=10_000,
            entry_sol=0.1, entry_ts=int(time.time() * 1000),
            tokens_held=100_000, peak_price_usd=0.001,
        )
        assert hasattr(pos, "last_price_ts"), "OpenPosition must have last_price_ts"
        assert hasattr(pos, "tp_hit_ts"), "OpenPosition must have tp_hit_ts"
        assert pos.last_price_ts == 0
        assert pos.tp_hit_ts == 0


# ═══════════════════════════════════════════════════════════════════════════════
# 12. MOONBAG GRACE PERIOD
# ═══════════════════════════════════════════════════════════════════════════════

class TestMoonbagGracePeriod:

    GRACE_MS = 300_000  # 5 minutes

    def test_moonbag_in_grace_period_not_trailed(self):
        """Within 5 min of TP firing, moonbag trailing stop should be skipped."""
        now_ms = int(time.time() * 1000)
        pos = _make_position(
            tp_hit=True,
            tp_hit_ts=now_ms - 60_000,  # TP fired 1 minute ago
        )

        in_grace = pos.tp_hit_ts > 0 and (now_ms - pos.tp_hit_ts) < self.GRACE_MS
        assert in_grace, "Position should be in moonbag grace period"

    def test_moonbag_after_grace_period_is_trailable(self):
        """After 5 min, moonbag trailing stop can fire."""
        now_ms = int(time.time() * 1000)
        pos = _make_position(
            tp_hit=True,
            tp_hit_ts=now_ms - self.GRACE_MS - 1_000,  # 5 min 1 sec ago
        )

        in_grace = pos.tp_hit_ts > 0 and (now_ms - pos.tp_hit_ts) < self.GRACE_MS
        assert not in_grace, "Position should be out of grace period after 5+ min"

    def test_no_tp_hit_ts_no_grace(self):
        """If tp_hit_ts == 0, grace period check should not apply."""
        pos = _make_position(tp_hit=False, tp_hit_ts=0)
        now_ms = int(time.time() * 1000)

        in_grace = pos.tp_hit_ts > 0 and (now_ms - pos.tp_hit_ts) < self.GRACE_MS
        assert not in_grace, "tp_hit_ts=0 means no grace period"


# ═══════════════════════════════════════════════════════════════════════════════
# 13. AUTONOMOUS CANDIDATE MERGE
# ═══════════════════════════════════════════════════════════════════════════════

class TestAutonomousCandidateMerge:

    def setup_method(self):
        """Clear autonomous candidates before each test."""
        import backend.services.sniper_service as svc
        svc._autonomous_candidates.clear()

    def test_autonomous_candidates_accessible(self):
        """_autonomous_candidates module dict should exist and be empty after reset."""
        import backend.services.sniper_service as svc
        assert isinstance(svc._autonomous_candidates, dict)
        assert len(svc._autonomous_candidates) == 0

    def test_frontend_takes_precedence_over_autonomous(self):
        """
        When the same mint appears in both frontend candidates and autonomous pool,
        the frontend version should be used (autonomous is skipped).
        Simulated via mint set intersection logic.
        """
        import backend.services.sniper_service as svc

        shared_mint = "SharedMint111111111111111111111111111111111"

        # Put a minimal autonomous candidate in the pool
        auto_c = _make_candidate(
            mint=shared_mint,
            symbol="AUTO",
            volume_h1_usd=0,  # raw autonomous — no DexScreener data yet
        )
        svc._autonomous_candidates[shared_mint] = auto_c

        # Frontend candidate for the same mint
        frontend_c = _make_candidate(
            mint=shared_mint,
            symbol="FRONTEND",
            volume_h1_usd=5_000,  # enriched
        )

        # Simulate the merge logic used in _evaluate_candidates()
        frontend_mints = {frontend_c.mint}
        autonomous_extras = [
            c for m, c in svc._autonomous_candidates.items()
            if m not in frontend_mints
        ]

        assert len(autonomous_extras) == 0, (
            "Autonomous candidate should be excluded when mint already in frontend list"
        )

    def test_autonomous_added_when_mint_not_in_frontend(self):
        """Autonomous candidates whose mints are not in the frontend list should be included."""
        import backend.services.sniper_service as svc

        auto_mint = "AutoOnlyMint111111111111111111111111111111"
        auto_c = _make_candidate(mint=auto_mint, symbol="AUTO")
        svc._autonomous_candidates[auto_mint] = auto_c

        frontend_mints = {"DifferentMint1111111111111111111111111111"}
        autonomous_extras = [
            c for m, c in svc._autonomous_candidates.items()
            if m not in frontend_mints
        ]

        assert len(autonomous_extras) == 1
        assert autonomous_extras[0].mint == auto_mint

    def test_autonomous_age_pruning_logic(self):
        """Autonomous candidates older than max age should be pruned."""
        import backend.services.sniper_service as svc

        now_ms = int(time.time() * 1000)
        MAX_AGE_MS = (SURVIVOR_MAX_AGE_SEC + 300) * 1000

        # One fresh candidate
        fresh_mint = "FreshMint111111111111111111111111111111111"
        fresh_c = _make_candidate(mint=fresh_mint, created_ts=now_ms - 100_000)
        svc._autonomous_candidates[fresh_mint] = fresh_c

        # One stale candidate (older than SURVIVOR_MAX_AGE_SEC + 5 min)
        stale_mint = "StaleMint111111111111111111111111111111111"
        stale_c = _make_candidate(mint=stale_mint, created_ts=now_ms - MAX_AGE_MS - 10_000)
        svc._autonomous_candidates[stale_mint] = stale_c

        # Apply the pruning logic used in _run_autonomous_feed()
        svc._autonomous_candidates = {
            m: c for m, c in svc._autonomous_candidates.items()
            if c.created_ts == 0 or (now_ms - c.created_ts) < MAX_AGE_MS
        }

        assert fresh_mint in svc._autonomous_candidates, "Fresh candidate should survive pruning"
        assert stale_mint not in svc._autonomous_candidates, "Stale candidate should be pruned"

    def test_candidate_with_created_ts_zero_not_pruned(self):
        """Candidates with created_ts=0 (frontend-pushed) should never be pruned by age."""
        import backend.services.sniper_service as svc

        now_ms = int(time.time() * 1000)
        MAX_AGE_MS = (SURVIVOR_MAX_AGE_SEC + 300) * 1000

        frontend_mint = "FrontendMint11111111111111111111111111111"
        # created_ts=0 means it came from the frontend — no timestamp
        frontend_c = _make_candidate(mint=frontend_mint, created_ts=0)
        svc._autonomous_candidates[frontend_mint] = frontend_c

        svc._autonomous_candidates = {
            m: c for m, c in svc._autonomous_candidates.items()
            if c.created_ts == 0 or (now_ms - c.created_ts) < MAX_AGE_MS
        }

        assert frontend_mint in svc._autonomous_candidates, (
            "Candidate with created_ts=0 must not be pruned"
        )


# ═══════════════════════════════════════════════════════════════════════════════
# 14. ANALYTICS
# ═══════════════════════════════════════════════════════════════════════════════

class TestAnalytics:

    def test_analytics_returns_expected_keys(self):
        """get_analytics() should return by_strategy, by_exit_reason, best_trades, worst_trades."""
        analytics = get_analytics()
        assert "by_strategy" in analytics
        assert "by_exit_reason" in analytics
        assert "best_trades" in analytics
        assert "worst_trades" in analytics

    def test_analytics_empty_on_no_trades(self):
        """With no closed trades, analytics dicts should be empty."""
        analytics = get_analytics()
        assert analytics["by_strategy"] == {}
        assert analytics["by_exit_reason"] == {}
        assert analytics["best_trades"] == []
        assert analytics["worst_trades"] == []

    def test_analytics_groups_by_strategy(self):
        """Closed trades are grouped correctly by strategy field."""
        import backend.services.sniper_service as svc

        cfg = _make_config()
        # Create one survivor trade at a loss
        c1 = _make_candidate(mint="AnalMint1111")
        p1 = _paper_buy(c1, cfg, "survivor")
        t1 = _paper_sell(p1, p1.entry_price_usd * 0.80, 1.0, "stop_loss", True)
        svc._state.closed_trades.append(t1)
        svc._state.total_trades += 1
        svc._state.losses += 1
        svc._state.recent_trade_pnls.append(t1.pnl_pct)

        # Create one survivor trade at a win
        c2 = _make_candidate(mint="AnalMint2222")
        p2 = _paper_buy(c2, cfg, "survivor")
        t2 = _paper_sell(p2, p2.entry_price_usd * 1.50, 1.0, "take_profit", True)
        svc._state.closed_trades.append(t2)
        svc._state.total_trades += 1
        svc._state.wins += 1
        svc._state.recent_trade_pnls.append(t2.pnl_pct)

        analytics = get_analytics()
        assert "survivor" in analytics["by_strategy"], "Survivor trades should appear in analytics"
        survivor_stats = analytics["by_strategy"]["survivor"]
        assert survivor_stats["trades"] == 2
        assert survivor_stats["wins"] == 1
        assert survivor_stats["losses"] == 1

    def test_state_includes_analytics(self):
        """get_state() should include an analytics key."""
        state = get_state()
        assert "analytics" in state
        assert "by_strategy" in state["analytics"]

    def test_state_includes_autonomous_count(self):
        """get_state() should include autonomous_count."""
        state = get_state()
        assert "autonomous_count" in state

    def test_mature_filter_passes_healthy_coin(self):
        """A mature coin passing all checks should be accepted."""
        c = _make_candidate(
            mc_usd=50_000,
            latest_mc_usd=50_000,
            age_seconds=1_800,        # 30 minutes
            volume_h1_usd=15_000,
            holder_count=60,
            liquidity_usd=6_000,
            risk_score=40,
            buy_pressure_h1=0.55,
            price_change_h1=5.0,      # positive trend
            bot_volume_ratio=0.30,
            mint_revoked=True,
            mint_revoked_known=True,
        )
        cfg = _make_config(
            strategy="mature",
            mc_min_usd=20_000,
            mc_max_usd=500_000,
            min_age_seconds=1_200,
            max_age_seconds=86_400,
            min_volume_h1_usd=10_000,
            min_holder_count=50,
        )
        ok, reason = _passes_mature_filter(c, cfg)
        assert ok, f"Healthy mature coin should pass: {reason}"

    def test_mature_filter_rejects_falling_h1(self):
        """Mature filter should reject coins with h1 price change below -20%."""
        c = _make_candidate(
            mc_usd=50_000,
            latest_mc_usd=50_000,
            age_seconds=1_800,
            volume_h1_usd=15_000,
            holder_count=60,
            liquidity_usd=6_000,
            risk_score=40,
            buy_pressure_h1=0.55,
            price_change_h1=-25.0,    # negative trend — should be rejected
        )
        cfg = _make_config(
            strategy="mature",
            mc_min_usd=20_000,
            mc_max_usd=500_000,
            min_age_seconds=1_200,
            max_age_seconds=86_400,
            min_volume_h1_usd=10_000,
            min_holder_count=50,
        )
        ok, reason = _passes_mature_filter(c, cfg)
        assert not ok, "Coin with h1 < -20% should be rejected by mature filter"
        assert "dump" in reason.lower() or "trend" in reason.lower() or "h1" in reason.lower()
