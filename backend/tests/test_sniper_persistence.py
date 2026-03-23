"""
test_sniper_persistence.py
--------------------------
Integration tests for sniper DB persistence helpers using an in-memory SQLite DB.

Patches `backend.services.sniper_service.SessionLocal` so no real DB file is created.

Run from project root:
    python -m pytest backend/tests/test_sniper_persistence.py -v
"""

from __future__ import annotations

import sys
import os
import time
import uuid

import pytest
from unittest.mock import patch
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from backend.db.models import Base, SniperPosition as _SPModel, SniperTrade as _STModel
from backend.services.sniper_service import (
    OpenPosition,
    ClosedTrade,
    _db_upsert_position_sync,
    _db_delete_position_sync,
    _db_save_trade_sync,
)


# ── Pytest fixture: in-memory SQLite session ──────────────────────────────────

@pytest.fixture
def in_memory_session():
    """Create an isolated in-memory SQLite DB for each test."""
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
    )
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autocommit=False, autoflush=False)

    with patch("backend.services.sniper_service.SessionLocal", Session):
        yield Session


# ── Factory helpers ───────────────────────────────────────────────────────────

def make_open_position(**overrides) -> OpenPosition:
    defaults = dict(
        id=str(uuid.uuid4()),
        mint="SomeMint123",
        symbol="TST",
        strategy="survivor",
        entry_price_usd=0.00005,
        entry_mc_usd=25_000.0,
        entry_sol=0.1,
        entry_ts=int(time.time() * 1000),
        tokens_held=2_000_000.0,
        peak_price_usd=0.00005,
        tp_hit=False,
        moonbag_tokens=0.0,
        risk_score=42.0,
    )
    defaults.update(overrides)
    return OpenPosition(**defaults)


def make_closed_trade(**overrides) -> ClosedTrade:
    defaults = dict(
        id=str(uuid.uuid4()),
        mint="SomeMint123",
        symbol="TST",
        strategy="survivor",
        entry_price_usd=0.00005,
        exit_price_usd=0.000075,
        entry_mc_usd=25_000.0,
        exit_mc_usd=37_500.0,
        entry_sol=0.1,
        exit_sol=0.148,
        pnl_sol=0.048,
        pnl_pct=48.0,
        exit_reason="take_profit",
        entry_ts=int(time.time() * 1000) - 300_000,
        exit_ts=int(time.time() * 1000),
        simulated=True,
        risk_score=42.0,
    )
    defaults.update(overrides)
    return ClosedTrade(**defaults)


# ═══════════════════════════════════════════════════════════════════════════════
# _db_upsert_position_sync
# ═══════════════════════════════════════════════════════════════════════════════

class TestDbUpsertPosition:
    def test_insert_new_position(self, in_memory_session):
        pos = make_open_position()
        _db_upsert_position_sync(pos)

        db = in_memory_session()
        row = db.query(_SPModel).filter(_SPModel.id == pos.id).first()
        db.close()

        assert row is not None
        assert row.mint == pos.mint
        assert row.symbol == pos.symbol
        assert row.strategy == pos.strategy
        assert pytest.approx(row.entry_price_usd) == pos.entry_price_usd
        assert pytest.approx(row.entry_mc_usd) == pos.entry_mc_usd
        assert pytest.approx(row.entry_sol) == pos.entry_sol
        assert row.entry_ts == pos.entry_ts

    def test_update_existing_position_mutable_fields(self, in_memory_session):
        pos = make_open_position()
        _db_upsert_position_sync(pos)

        # Mutate mutable fields and upsert again
        pos.tokens_held = 500_000.0
        pos.peak_price_usd = 0.0001
        pos.tp_hit = True
        pos.moonbag_tokens = 125_000.0
        _db_upsert_position_sync(pos)

        db = in_memory_session()
        row = db.query(_SPModel).filter(_SPModel.id == pos.id).first()
        db.close()

        assert pytest.approx(row.tokens_held) == 500_000.0
        assert pytest.approx(row.peak_price_usd) == 0.0001
        assert row.tp_hit == 1  # stored as integer
        assert pytest.approx(row.moonbag_tokens) == 125_000.0

    def test_update_does_not_change_entry_price(self, in_memory_session):
        pos = make_open_position(entry_price_usd=0.00005)
        _db_upsert_position_sync(pos)

        # Upsert with a different entry_price_usd (simulate mistake)
        pos.entry_price_usd = 0.0001
        _db_upsert_position_sync(pos)

        db = in_memory_session()
        row = db.query(_SPModel).filter(_SPModel.id == pos.id).first()
        db.close()

        # entry_price_usd must NOT be updated on upsert (write-once field)
        assert pytest.approx(row.entry_price_usd) == 0.00005

    def test_tp_hit_stored_and_loaded_correctly(self, in_memory_session):
        pos = make_open_position(tp_hit=True)
        _db_upsert_position_sync(pos)

        db = in_memory_session()
        row = db.query(_SPModel).filter(_SPModel.id == pos.id).first()
        db.close()

        assert row.tp_hit  # truthy (stored as 1)

    def test_risk_score_stored_correctly(self, in_memory_session):
        pos = make_open_position(risk_score=77.5)
        _db_upsert_position_sync(pos)

        db = in_memory_session()
        row = db.query(_SPModel).filter(_SPModel.id == pos.id).first()
        db.close()

        assert pytest.approx(row.risk_score) == 77.5


# ═══════════════════════════════════════════════════════════════════════════════
# _db_delete_position_sync
# ═══════════════════════════════════════════════════════════════════════════════

class TestDbDeletePosition:
    def test_delete_existing_row(self, in_memory_session):
        pos = make_open_position()
        _db_upsert_position_sync(pos)
        _db_delete_position_sync(pos.id)

        db = in_memory_session()
        row = db.query(_SPModel).filter(_SPModel.id == pos.id).first()
        db.close()

        assert row is None

    def test_delete_nonexistent_id_does_not_raise(self, in_memory_session):
        # Should be a no-op — no exception
        _db_delete_position_sync("nonexistent-id-xyz")


# ═══════════════════════════════════════════════════════════════════════════════
# _db_save_trade_sync
# ═══════════════════════════════════════════════════════════════════════════════

class TestDbSaveTrade:
    def test_save_new_trade(self, in_memory_session):
        trade = make_closed_trade()
        _db_save_trade_sync(trade)

        db = in_memory_session()
        row = db.query(_STModel).filter(_STModel.id == trade.id).first()
        db.close()

        assert row is not None
        assert row.mint == trade.mint
        assert row.exit_reason == trade.exit_reason
        assert pytest.approx(row.pnl_sol) == trade.pnl_sol
        assert pytest.approx(row.pnl_pct) == trade.pnl_pct

    def test_save_twice_is_idempotent(self, in_memory_session):
        trade = make_closed_trade()
        _db_save_trade_sync(trade)
        _db_save_trade_sync(trade)  # second call must be a no-op

        db = in_memory_session()
        count = db.query(_STModel).filter(_STModel.id == trade.id).count()
        db.close()

        assert count == 1

    def test_simulated_flag_stored_as_integer(self, in_memory_session):
        trade = make_closed_trade(simulated=True)
        _db_save_trade_sync(trade)

        db = in_memory_session()
        row = db.query(_STModel).filter(_STModel.id == trade.id).first()
        db.close()

        assert row.simulated == 1

    def test_negative_pnl_stored_correctly(self, in_memory_session):
        trade = make_closed_trade(pnl_sol=-0.015, pnl_pct=-15.0)
        _db_save_trade_sync(trade)

        db = in_memory_session()
        row = db.query(_STModel).filter(_STModel.id == trade.id).first()
        db.close()

        assert pytest.approx(row.pnl_sol) == -0.015
        assert pytest.approx(row.pnl_pct) == -15.0
