"""
test_bot_service.py
-------------------
Unit tests for bot_service.py — covers pure functions and config logic.

Does NOT test live/async execution paths (those require network mocks).
Focuses on:
  1. Fee drag calculation (_compute_fee_drag_pct)
  2. Unit conversion (_ui_to_raw)
  3. BotConfig defaults and construction
  4. Auto-stop logic (_check_auto_stop)
  5. State accessor (get_state)
  6. Live-mode detection (_is_live)
  7. Logging buffer (get_logs, _log)
  8. Target update (update_targets)

Run:
    python -m pytest backend/tests/test_bot_service.py -v
"""

from __future__ import annotations

import os
import sys

import pytest

# Ensure backend package is importable from project root
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from backend.services.bot_service import (
    BotConfig,
    SOL_MINT,
    USDC_MINT,
    USDT_MINT,
    LAMPORTS_PER_SOL,
    USDC_DECIMALS,
    PRIORITY_FEE_LEVELS,
    _compute_fee_drag_pct,
    _ui_to_raw,
    _is_live,
    _check_auto_stop,
    _stop_internal,
    _log,
    _LOG_BUFFER,
    get_logs,
    get_state,
    update_targets,
    _state,
    _BotState,
)


# ── Fee drag calculation ──────────────────────────────────────────────────


class TestComputeFeeDragPct:
    """Tests for _compute_fee_drag_pct."""

    def test_medium_priority_on_small_position(self):
        """50k priority × 2 legs + 10k base = 110k on 10M lamports = 1.1%."""
        priority_fee = 50_000  # medium
        amount_raw = 10_000_000  # 0.01 SOL
        result = _compute_fee_drag_pct(priority_fee, amount_raw)
        expected = (50_000 * 2 + 10_000) / 10_000_000 * 100  # 1.1%
        assert abs(result - expected) < 0.0001

    def test_high_priority_on_small_position(self):
        """200k priority × 2 + 10k = 410k on 10M = 4.1%."""
        result = _compute_fee_drag_pct(200_000, 10_000_000)
        expected = (200_000 * 2 + 10_000) / 10_000_000 * 100
        assert abs(result - expected) < 0.0001

    def test_medium_priority_on_larger_position(self):
        """50k × 2 + 10k = 110k on 50M (0.05 SOL) = 0.22%."""
        result = _compute_fee_drag_pct(50_000, 50_000_000)
        expected = 110_000 / 50_000_000 * 100
        assert abs(result - expected) < 0.0001

    def test_zero_amount_returns_safe_fallback(self):
        """Zero amount should return 2.0% (safe fallback)."""
        assert _compute_fee_drag_pct(50_000, 0) == 2.0

    def test_negative_amount_returns_safe_fallback(self):
        assert _compute_fee_drag_pct(50_000, -100) == 2.0

    def test_low_priority(self):
        result = _compute_fee_drag_pct(10_000, 50_000_000)
        expected = (10_000 * 2 + 10_000) / 50_000_000 * 100
        assert abs(result - expected) < 0.0001


# ── Unit conversion ───────────────────────────────────────────────────────


class TestUiToRaw:
    """Tests for _ui_to_raw (UI units → raw lamports/smallest unit)."""

    def test_sol_conversion(self):
        assert _ui_to_raw(1.0, SOL_MINT) == LAMPORTS_PER_SOL

    def test_sol_fractional(self):
        assert _ui_to_raw(0.05, SOL_MINT) == 50_000_000

    def test_usdc_conversion(self):
        assert _ui_to_raw(1.0, USDC_MINT) == USDC_DECIMALS

    def test_usdt_conversion(self):
        assert _ui_to_raw(100.0, USDT_MINT) == 100 * USDC_DECIMALS

    def test_unknown_mint_passes_through(self):
        """Unknown mints should just round the raw value."""
        assert _ui_to_raw(42.6, "unknownMint123") == 43


# ── BotConfig defaults ────────────────────────────────────────────────────


class TestBotConfig:
    """Verify BotConfig dataclass defaults."""

    def test_defaults(self):
        cfg = BotConfig()
        assert cfg.strategy == "crossdex"
        assert cfg.input_mint == SOL_MINT
        assert cfg.output_mint == USDC_MINT
        assert cfg.slippage_bps == 50
        assert cfg.min_profit_lamports == 1_000
        assert cfg.max_consecutive_errors == 10
        assert cfg.interval_ms == 4_000

    def test_override(self):
        cfg = BotConfig(strategy="roundtrip", input_amount_sol=0.1, slippage_bps=100)
        assert cfg.strategy == "roundtrip"
        assert cfg.input_amount_sol == 0.1
        assert cfg.slippage_bps == 100

    def test_priority_fee_levels_mapping(self):
        assert "low" in PRIORITY_FEE_LEVELS
        assert "medium" in PRIORITY_FEE_LEVELS
        assert "high" in PRIORITY_FEE_LEVELS
        assert PRIORITY_FEE_LEVELS["low"] < PRIORITY_FEE_LEVELS["medium"] < PRIORITY_FEE_LEVELS["high"]


# ── Auto-stop logic ──────────────────────────────────────────────────────


class TestCheckAutoStop:
    """Tests for _check_auto_stop (take-profit / stop-loss)."""

    def setup_method(self):
        """Reset bot state before each test."""
        _state.is_running = True
        _state.phase = "idle"
        _state.stopped_reason = None
        _state.total_profit_lamports = 0

    def test_take_profit_triggers(self):
        cfg = BotConfig(tp_lamports=100_000, sl_lamports=0)
        _state.total_profit_lamports = 100_000
        _check_auto_stop(cfg)
        assert not _state.is_running
        assert "Take-profit" in (_state.stopped_reason or "")

    def test_take_profit_does_not_trigger_below_threshold(self):
        cfg = BotConfig(tp_lamports=100_000, sl_lamports=0)
        _state.total_profit_lamports = 99_999
        _check_auto_stop(cfg)
        assert _state.is_running

    def test_stop_loss_triggers(self):
        cfg = BotConfig(tp_lamports=0, sl_lamports=-50_000)
        _state.total_profit_lamports = -50_000
        _check_auto_stop(cfg)
        assert not _state.is_running
        assert "Stop-loss" in (_state.stopped_reason or "")

    def test_stop_loss_does_not_trigger_above_threshold(self):
        cfg = BotConfig(tp_lamports=0, sl_lamports=-50_000)
        _state.total_profit_lamports = -49_999
        _check_auto_stop(cfg)
        assert _state.is_running

    def test_zero_thresholds_no_stop(self):
        """With TP=0 and SL=0, auto-stop should never trigger."""
        cfg = BotConfig(tp_lamports=0, sl_lamports=0)
        _state.total_profit_lamports = 1_000_000
        _check_auto_stop(cfg)
        assert _state.is_running


# ── Live mode detection ───────────────────────────────────────────────────


class TestIsLive:
    def test_devnet_is_not_live(self, monkeypatch):
        monkeypatch.setenv("VITE_SOLANA_CLUSTER", "devnet")
        monkeypatch.setenv("VITE_TRADING_MODE", "LIVE")
        assert not _is_live()

    def test_mainnet_without_live_mode_is_not_live(self, monkeypatch):
        monkeypatch.setenv("VITE_SOLANA_CLUSTER", "mainnet-beta")
        monkeypatch.setenv("VITE_TRADING_MODE", "PAPER")
        assert not _is_live()

    def test_mainnet_live_is_live(self, monkeypatch):
        monkeypatch.setenv("VITE_SOLANA_CLUSTER", "mainnet-beta")
        monkeypatch.setenv("VITE_TRADING_MODE", "LIVE")
        assert _is_live()

    def test_missing_env_defaults_to_not_live(self, monkeypatch):
        monkeypatch.delenv("VITE_SOLANA_CLUSTER", raising=False)
        monkeypatch.delenv("VITE_TRADING_MODE", raising=False)
        assert not _is_live()


# ── State accessor ────────────────────────────────────────────────────────


class TestGetState:
    def test_returns_expected_keys(self):
        state = get_state()
        expected_keys = {
            "phase", "is_simulation", "is_running", "round_trips",
            "current_round_trip_id", "last_checked_at", "last_round_trip_check",
            "consecutive_errors", "skipped_count", "sol_balance_lamports",
            "starting_sol_balance_lamports", "total_profit_lamports",
            "cycle_count", "error", "stopped_reason", "public_key",
            "config", "swept_lamports", "sweep_tx_sig", "cumulative_wallet",
        }
        assert set(state.keys()) == expected_keys

    def test_round_trips_capped_at_100(self):
        """Round trips should be capped at 100 in get_state()."""
        original = _state.round_trips
        _state.round_trips = [{"id": i} for i in range(150)]
        state = get_state()
        assert len(state["round_trips"]) == 100
        _state.round_trips = original  # restore


# ── Logging ───────────────────────────────────────────────────────────────


class TestLogging:
    def test_log_appends_entry(self):
        initial_len = len(_LOG_BUFFER)
        _log("INFO", "test message", {"key": "val"})
        assert len(_LOG_BUFFER) > initial_len
        last = _LOG_BUFFER[-1]
        assert last["level"] == "INFO"
        assert last["msg"] == "test message"
        assert last["data"] == {"key": "val"}

    def test_get_logs_returns_newest_first(self):
        _log("DEBUG", "first")
        _log("DEBUG", "second")
        logs = get_logs(limit=2)
        assert logs[0]["msg"] == "second"
        assert logs[1]["msg"] == "first"


# ── Target update ─────────────────────────────────────────────────────────


class TestUpdateTargets:
    def test_updates_config_targets(self):
        _state.config = {"target_mints": []}
        result = update_targets(["mint1", "mint2", "mint3"])
        assert result == {"ok": True, "count": 3}
        assert _state.config["target_mints"] == ["mint1", "mint2", "mint3"]

    def test_returns_ok_even_with_no_config(self):
        _state.config = None
        result = update_targets(["mint1"])
        assert result["ok"] is True
