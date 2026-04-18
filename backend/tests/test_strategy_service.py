"""
test_strategy_service.py
------------------------
Unit tests for strategy_service.py — covers strategy validation,
I/O, version management, and signal generation.

Run:
    python -m pytest backend/tests/test_strategy_service.py -v
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from backend.services.strategy_service import (
    _validate_strategy,
    _extract_python,
    _get_target_metric,
    _build_prompt,
    _DEFAULT_STRATEGY,
    VALID_TARGETS,
    get_optimizer_status,
    stop_optimizer,
)


# ── Strategy validation ──────────────────────────────────────────────────


class TestValidateStrategy:
    """Tests for _validate_strategy."""

    def test_default_strategy_is_valid(self):
        valid, err = _validate_strategy(_DEFAULT_STRATEGY)
        assert valid, f"Default strategy failed validation: {err}"

    def test_syntax_error_detected(self):
        code = "def get_signal(df):\n    return {bad syntax"
        valid, err = _validate_strategy(code)
        assert not valid
        assert "Syntax error" in err

    def test_missing_get_signal_detected(self):
        code = "def some_other_function(df):\n    return {}"
        valid, err = _validate_strategy(code)
        assert not valid
        assert "get_signal" in err

    def test_forbidden_import_os(self):
        code = (
            "import os\n"
            "import numpy as np\n"
            "def get_signal(df, wallet_data=None, social_data=None):\n"
            "    return {'action': 'hold', 'size': 0.0, 'reason': 'test'}\n"
        )
        valid, err = _validate_strategy(code)
        assert not valid
        assert "Forbidden import" in err
        assert "os" in err

    def test_forbidden_import_subprocess(self):
        code = (
            "import subprocess\n"
            "def get_signal(df, wallet_data=None, social_data=None):\n"
            "    return {'action': 'hold', 'size': 0.0, 'reason': 'test'}\n"
        )
        valid, err = _validate_strategy(code)
        assert not valid
        assert "subprocess" in err

    def test_invalid_action_detected(self):
        code = (
            "import numpy as np\n"
            "def get_signal(df, wallet_data=None, social_data=None):\n"
            "    return {'action': 'YOLO', 'size': 0.5, 'reason': 'test'}\n"
        )
        valid, err = _validate_strategy(code)
        assert not valid
        assert "Invalid action" in err

    def test_missing_return_keys_detected(self):
        code = (
            "import numpy as np\n"
            "def get_signal(df, wallet_data=None, social_data=None):\n"
            "    return {'action': 'buy'}\n"  # missing size and reason
        )
        valid, err = _validate_strategy(code)
        assert not valid
        assert "missing key" in err

    def test_valid_custom_strategy(self):
        code = (
            "import numpy as np\nimport pandas as pd\n"
            "def get_signal(df, wallet_data=None, social_data=None):\n"
            "    close = df['close'].values\n"
            "    if len(close) < 5:\n"
            "        return {'action': 'hold', 'size': 0.0, 'reason': 'Not enough data'}\n"
            "    ma = np.mean(close[-5:])\n"
            "    if close[-1] > ma:\n"
            "        return {'action': 'buy', 'size': 0.3, 'reason': 'Above MA5'}\n"
            "    return {'action': 'hold', 'size': 0.0, 'reason': 'Below MA5'}\n"
        )
        valid, err = _validate_strategy(code)
        assert valid, f"Valid strategy rejected: {err}"

    def test_runtime_error_in_get_signal(self):
        code = (
            "import numpy as np\n"
            "def get_signal(df, wallet_data=None, social_data=None):\n"
            "    raise ValueError('intentional error')\n"
        )
        valid, err = _validate_strategy(code)
        assert not valid
        assert "get_signal() raised" in err

    def test_non_dict_return_detected(self):
        code = (
            "def get_signal(df, wallet_data=None, social_data=None):\n"
            "    return 'not a dict'\n"
        )
        valid, err = _validate_strategy(code)
        assert not valid
        assert "expected dict" in err


# ── Python extraction ─────────────────────────────────────────────────────


class TestExtractPython:
    """Tests for _extract_python (LLM response → code extraction)."""

    def test_extracts_from_fenced_block(self):
        response = "Here is the code:\n```python\ndef get_signal(df):\n    pass\n```\nDone."
        code = _extract_python(response)
        assert code is not None
        assert "def get_signal" in code

    def test_extracts_from_bare_block(self):
        response = "```\ndef get_signal(df):\n    return {}\n```"
        code = _extract_python(response)
        assert code is not None
        assert "def get_signal" in code

    def test_extracts_from_raw_code(self):
        response = "def get_signal(df, wallet_data=None, social_data=None):\n    return {}"
        code = _extract_python(response)
        assert code is not None
        assert "def get_signal" in code

    def test_returns_none_for_no_code(self):
        response = "I can't generate code right now, sorry."
        code = _extract_python(response)
        assert code is None


# ── Target metric extraction ──────────────────────────────────────────────


class TestGetTargetMetric:
    metrics = {
        "sharpe_ratio": 1.5,
        "win_rate": 0.65,
        "total_return_pct": 42.0,
        "max_drawdown_pct": -15.0,
    }

    def test_sharpe(self):
        assert _get_target_metric(self.metrics, "sharpe") == 1.5

    def test_win_rate(self):
        assert _get_target_metric(self.metrics, "win_rate") == 0.65

    def test_total_return(self):
        assert _get_target_metric(self.metrics, "total_return") == 42.0

    def test_min_drawdown_negated(self):
        """Drawdown is negated so less negative = higher score."""
        result = _get_target_metric(self.metrics, "min_drawdown")
        assert result == 15.0  # -(-15)

    def test_unknown_target_defaults_to_sharpe(self):
        result = _get_target_metric(self.metrics, "unknown_target")
        assert result == 1.5

    def test_missing_metric_returns_negative_sentinel(self):
        result = _get_target_metric({}, "sharpe")
        assert result == -999


# ── Build prompt ──────────────────────────────────────────────────────────


class TestBuildPrompt:
    def test_first_iteration_no_metrics(self):
        messages = _build_prompt(1, "def get_signal(): pass", None, "sharpe")
        assert len(messages) == 2
        assert messages[0]["role"] == "system"
        assert messages[1]["role"] == "user"
        assert "Iteration 1" in messages[1]["content"]
        assert "first iteration" in messages[1]["content"].lower()

    def test_with_metrics(self):
        metrics = {"total_return_pct": 5.0, "sharpe_ratio": 0.8, "max_drawdown_pct": -10, "win_rate": 0.5, "num_trades": 10}
        messages = _build_prompt(2, "code", metrics, "sharpe")
        assert "Sharpe Ratio" in messages[1]["content"]
        assert "5.00%" in messages[1]["content"]

    def test_error_feedback_included(self):
        messages = _build_prompt(3, "code", None, "sharpe", last_error="KeyError: -1")
        assert "KeyError" in messages[1]["content"]
        assert "error" in messages[1]["content"].lower()


# ── Strategy I/O (using temp dir) ────────────────────────────────────────


class TestStrategyIO:
    """Test strategy file I/O with a temporary directory."""

    def test_save_and_read_strategy(self, tmp_path, monkeypatch):
        strategy_dir = tmp_path / "strategy"
        strategy_file = strategy_dir / "current_strategy.py"

        monkeypatch.setattr("backend.services.strategy_service.STRATEGY_DIR", strategy_dir)
        monkeypatch.setattr("backend.services.strategy_service.STRATEGY_FILE", strategy_file)

        from backend.services.strategy_service import get_current_strategy, save_strategy

        # First read should auto-create the default strategy
        code = get_current_strategy()
        assert "def get_signal" in code

        # Save custom strategy
        custom = "def get_signal(df, w=None, s=None): return {'action':'hold','size':0,'reason':'x'}"
        save_strategy(custom, {"sharpe_ratio": 1.0})

        assert strategy_file.read_text() == custom

    def test_list_and_restore_versions(self, tmp_path, monkeypatch):
        strategy_dir = tmp_path / "strategy"
        strategy_file = strategy_dir / "current_strategy.py"

        monkeypatch.setattr("backend.services.strategy_service.STRATEGY_DIR", strategy_dir)
        monkeypatch.setattr("backend.services.strategy_service.STRATEGY_FILE", strategy_file)

        from backend.services.strategy_service import (
            save_strategy, list_strategy_versions, restore_strategy,
            get_current_strategy, get_strategy_version_code,
        )

        v1 = "def get_signal(df, w=None, s=None): return {'action':'buy','size':0.1,'reason':'v1'}"
        v2 = "def get_signal(df, w=None, s=None): return {'action':'sell','size':1.0,'reason':'v2'}"

        save_strategy(v1, {"sharpe_ratio": 0.5})
        save_strategy(v2, {"sharpe_ratio": 1.5})

        versions = list_strategy_versions()
        assert len(versions) == 2
        assert versions[0]["version"] == 1
        assert versions[1]["version"] == 2

        # Check version code retrieval
        code_v1 = get_strategy_version_code(1)
        assert code_v1 == v1

        # Restore v1
        assert restore_strategy(1)
        assert get_current_strategy() == v1

        # Non-existent version
        assert not restore_strategy(999)


# ── Optimizer status ──────────────────────────────────────────────────────


class TestOptimizerStatus:
    def test_initial_status(self):
        status = get_optimizer_status()
        assert "running" in status
        assert "current_iteration" in status
        assert "target" in status

    def test_valid_targets(self):
        assert "sharpe" in VALID_TARGETS
        assert "win_rate" in VALID_TARGETS
        assert "total_return" in VALID_TARGETS
        assert "min_drawdown" in VALID_TARGETS
