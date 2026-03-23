"""
test_pnl_outcome.py
-------------------
Unit tests for _pnl_to_outcome() — pure boundary-value function with no side effects.

Boundaries:
    > 150   → pumped
    >= -40  → held    (0 to 150 inclusive)
    >= -85  → collapsed
    < -85   → rugged

Run from project root:
    python -m pytest backend/tests/test_pnl_outcome.py -v
"""

from __future__ import annotations

import sys
import os

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from backend.services.sniper_service import _pnl_to_outcome


class TestPnlToOutcome:
    # ── pumped boundary ───────────────────────────────────────────────────────

    def test_above_150_is_pumped(self):
        assert _pnl_to_outcome(151) == "pumped"

    def test_far_above_150_is_pumped(self):
        assert _pnl_to_outcome(1000) == "pumped"

    def test_exactly_150_is_held(self):
        """150 is NOT pumped — threshold is strictly greater than."""
        assert _pnl_to_outcome(150) == "held"

    # ── held boundary ────────────────────────────────────────────────────────

    def test_zero_is_held(self):
        assert _pnl_to_outcome(0) == "held"

    def test_positive_below_150_is_held(self):
        assert _pnl_to_outcome(50) == "held"

    def test_minus_40_is_held(self):
        """−40 is still held — threshold is strictly less than −40."""
        assert _pnl_to_outcome(-40) == "held"

    # ── collapsed boundary ───────────────────────────────────────────────────

    def test_just_below_minus_40_is_collapsed(self):
        assert _pnl_to_outcome(-40.1) == "collapsed"

    def test_minus_85_is_collapsed(self):
        """−85 is collapsed — threshold for rugged is strictly less than −85."""
        assert _pnl_to_outcome(-85) == "collapsed"

    def test_midrange_loss_is_collapsed(self):
        assert _pnl_to_outcome(-60) == "collapsed"

    # ── rugged boundary ──────────────────────────────────────────────────────

    def test_just_below_minus_85_is_rugged(self):
        assert _pnl_to_outcome(-85.1) == "rugged"

    def test_minus_100_is_rugged(self):
        assert _pnl_to_outcome(-100) == "rugged"

    def test_extreme_loss_is_rugged(self):
        assert _pnl_to_outcome(-999) == "rugged"
