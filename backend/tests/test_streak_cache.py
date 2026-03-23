"""
test_streak_cache.py
--------------------
Unit tests for _save_streak_cache() and _load_streak_cache() helpers.

Patches module-level globals in bot_service so tests are fully isolated:
  - _STREAK_CACHE_PATH → tmp_path / "spread_streak.json"
  - _spread_streak     → a fresh dict for each test

Run from project root:
    python -m pytest backend/tests/test_streak_cache.py -v
"""

from __future__ import annotations

import json
import sys
import os
import time
from pathlib import Path
from unittest.mock import patch

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

import backend.services.bot_service as bot_svc


# ── Helper: patch both the cache path and the streak dict ─────────────────────

def _run_save(tmp_path: Path, streak: dict) -> None:
    """Call _save_streak_cache() with patched globals."""
    with (
        patch.object(bot_svc, "_STREAK_CACHE_PATH", tmp_path / "spread_streak.json"),
        patch.object(bot_svc, "_spread_streak", streak),
    ):
        bot_svc._save_streak_cache()


def _run_load(tmp_path: Path, streak: dict) -> None:
    """Call _load_streak_cache() with patched globals."""
    with (
        patch.object(bot_svc, "_STREAK_CACHE_PATH", tmp_path / "spread_streak.json"),
        patch.object(bot_svc, "_spread_streak", streak),
    ):
        bot_svc._load_streak_cache()


# ═══════════════════════════════════════════════════════════════════════════════
# _save_streak_cache
# ═══════════════════════════════════════════════════════════════════════════════

def test_save_creates_json_file(tmp_path):
    cache_file = tmp_path / "spread_streak.json"
    assert not cache_file.exists()

    _run_save(tmp_path, {"So1111": 2, "So2222": 3})

    assert cache_file.exists()


def test_save_writes_correct_data(tmp_path):
    streak = {"mint_aaa": 1, "mint_bbb": 5}
    _run_save(tmp_path, streak)

    written = json.loads((tmp_path / "spread_streak.json").read_text())
    assert written == streak


def test_save_no_op_when_streak_is_empty(tmp_path):
    _run_save(tmp_path, {})

    # File must NOT be created for an empty streak
    assert not (tmp_path / "spread_streak.json").exists()


# ═══════════════════════════════════════════════════════════════════════════════
# _load_streak_cache
# ═══════════════════════════════════════════════════════════════════════════════

def test_load_restores_data_when_file_is_recent(tmp_path):
    cache_file = tmp_path / "spread_streak.json"
    cache_file.write_text(json.dumps({"mint_xyz": 3}))

    target = {}
    _run_load(tmp_path, target)

    assert target == {"mint_xyz": 3}


def test_load_skips_when_file_is_too_old(tmp_path):
    cache_file = tmp_path / "spread_streak.json"
    cache_file.write_text(json.dumps({"mint_xyz": 3}))

    # Back-date the file's mtime beyond _STREAK_CACHE_MAX_AGE_SEC (600s)
    old_mtime = time.time() - 700
    os.utime(cache_file, (old_mtime, old_mtime))

    target = {}
    _run_load(tmp_path, target)

    assert target == {}  # nothing restored


def test_load_skips_when_file_does_not_exist(tmp_path):
    target = {}
    _run_load(tmp_path, target)

    assert target == {}  # no crash, nothing added


def test_load_handles_corrupt_json(tmp_path):
    cache_file = tmp_path / "spread_streak.json"
    cache_file.write_text("INVALID JSON {{{{")

    target = {}
    # Must NOT raise — fail silently
    _run_load(tmp_path, target)

    assert target == {}


def test_load_merges_into_existing_streak(tmp_path):
    cache_file = tmp_path / "spread_streak.json"
    cache_file.write_text(json.dumps({"mint_new": 2}))

    target = {"mint_existing": 4}
    _run_load(tmp_path, target)

    # Both old and restored keys present
    assert target["mint_existing"] == 4
    assert target["mint_new"] == 2
