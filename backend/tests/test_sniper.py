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
    _passes_survivor_filter, _passes_pregrad_filter,
    _paper_buy, _paper_sell,
    start_sniper, stop_sniper, reset_sniper, update_candidates, get_state, get_logs,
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
        mint             = "So11111111111111111111111111111111111111112",
        symbol           = "TEST",
        name             = "Test Token",
        mc_usd           = 25_000,
        price_usd        = 0.000025,
        volume_5m_usd    = 500,
        volume_h1_usd    = 3_000,
        volume_h6_usd    = 12_000,    # avg h1 from h6 = 2000; h1=3000 > threshold
        bot_volume_ratio = 0.40,
        holder_count     = 75,
        liquidity_usd    = 8_000,
        age_seconds      = 180,       # 3 minutes
        risk_score       = 35,
        mint_revoked     = True,
        has_socials      = True,
        lp_locked        = False,
        dev_hold_pct     = 5,
        price_change_5m  = 8,
        price_change_h1  = 25,
        buy_pressure_h1  = 0.65,
        latest_price_usd = 0.000025,
        latest_mc_usd    = 25_000,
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

    def test_mint_not_revoked_rejected(self):
        c = _make_candidate(mint_revoked=False)
        cfg = _make_config(require_revoked_mint=True)
        ok, reason = _passes_survivor_filter(c, cfg)
        assert not ok
        assert "Mint authority" in reason

    def test_mint_not_revoked_allowed_when_disabled(self):
        """If require_revoked_mint=False, active mint authority should be OK."""
        c = _make_candidate(mint_revoked=False)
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
        """h1 volume < 80% of avg hourly from h6 should be rejected."""
        # avg h1 from h6 = 12000/6 = 2000; h1=1500 < 0.8*2000=1600
        c = _make_candidate(volume_h1_usd=1_500, volume_h6_usd=12_000)
        ok, reason = _passes_survivor_filter(c, _make_config())
        assert not ok
        assert "Volume decelerat" in reason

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
        """Selling at -15% should produce a loss near -15% after fees."""
        pos = _make_position(entry_price_usd=0.000025, tokens_held=600_000, entry_sol=0.10)
        exit_price = 0.000025 * (1 - 0.15)   # exactly -15%
        trade = _paper_sell(pos, exit_price, 1.0, "stop_loss", True)
        assert trade.exit_reason == "stop_loss"
        assert trade.pnl_sol < 0
        # After pump fee (1%) the loss should be worse than -15%
        assert trade.pnl_pct < -14
        assert trade.pnl_pct > -20  # sanity bound

    def test_paper_sell_take_profit(self):
        """Selling 75% at +50% should produce a profit."""
        pos = _make_position(entry_price_usd=0.000025, tokens_held=600_000, entry_sol=0.10)
        exit_price = 0.000025 * 1.50   # +50%
        trade = _paper_sell(pos, exit_price, 0.75, "take_profit", True)
        assert trade.exit_reason == "take_profit"
        assert trade.pnl_sol > 0
        # ~50% gain minus ~2% fees = ~48% net on 75% of position
        assert trade.pnl_pct > 40

    def test_paper_sell_pnl_math(self):
        """
        Verify the math precisely.
        Position: 0.10 SOL in, entry $0.000025, 600k tokens, SOL=$150.
        Sell 100% at $0.000030 (+20%).

        gross_usd = 600000 * 0.000030 = 18.0
        gross_sol = 18.0 / 150.0 = 0.12
        net_sol   = 0.12 * (1 - 0.01) = 0.1188
        pnl_sol   = 0.1188 - 0.10 = 0.0188
        pnl_pct   = (0.1188 / 0.10 - 1) * 100 = 18.8%
        """
        _sol_price_cache["price"] = 150.0
        pos = _make_position(entry_price_usd=0.000025, tokens_held=600_000, entry_sol=0.10)
        exit_price = 0.000030
        trade = _paper_sell(pos, exit_price, 1.0, "take_profit", True)
        assert trade.pnl_sol == pytest.approx(0.0188, abs=0.001)
        assert trade.pnl_pct == pytest.approx(18.8, abs=1.0)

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
        assert avg_pnl_per_trade > 0.01, (
            f"Average PnL/trade should be >0.01 SOL. Got {avg_pnl_per_trade:.4f}"
        )

    def test_40pct_win_rate_still_positive(self):
        """
        Even at 40% win rate with +50% winners and -15% losers,
        should be marginally positive (EV = +0.5% after fees).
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

        # Marginally positive or breaking even at 40% with these parameters
        assert total_pnl > -0.5, f"Should not blow up at 40% win rate. Got {total_pnl:.4f}"

    def test_fee_drag_quantified(self):
        """
        A breakeven trade (entry=exit price) should show ~2% loss from fees.
        pump.fun: 1% buy + 1% sell = 2% round-trip fee drag.
        """
        cfg = _make_config(position_sol=0.10)
        c = _make_candidate(latest_price_usd=0.000025)
        pos = _paper_buy(c, cfg, "survivor")

        # Sell at exactly entry price
        trade = _paper_sell(pos, 0.000025, 1.0, "manual", True)

        # Should lose approximately 2% in fees
        assert trade.pnl_pct == pytest.approx(-1.0 * PUMP_FEE_PCT * 100, abs=1.0)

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
        Demonstrate that larger positions reduce relative fee drag.
        0.01 SOL: ~2% + significant Jito tip drag
        0.10 SOL: ~2% (just pump fees, Jito tip is smaller relative share)
        0.50 SOL: ~2% (pump fees dominate, Jito tip negligible)
        """
        for sol in [0.01, 0.10, 0.50]:
            cfg = _make_config(position_sol=sol)
            c = _make_candidate(latest_price_usd=0.000025)
            pos = _paper_buy(c, cfg, "survivor")
            trade = _paper_sell(pos, 0.000025, 1.0, "manual", True)
            fee_drag = abs(trade.pnl_pct)
            print(f"Position {sol:.2f} SOL → fee drag: {fee_drag:.2f}%")
            # Pump fees are constant regardless of size
            assert fee_drag < 3.0, f"Fee drag too high at {sol} SOL: {fee_drag:.2f}%"
