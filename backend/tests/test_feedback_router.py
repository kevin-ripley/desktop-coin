"""
test_feedback_router.py
-----------------------
Tests for the feedback router — upsert single, batch, and list endpoints.
Uses an in-memory SQLite database to avoid touching the real DB.

Run:
    python -m pytest backend/tests/test_feedback_router.py -v
"""

from __future__ import annotations

import os
import sys

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from backend.db.database import Base, get_db
from backend.main import app

# ── In-memory test DB ────────────────────────────────────────────────────

engine = create_engine(
    "sqlite://",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def override_get_db():
    db = TestingSessionLocal()
    try:
        yield db
    finally:
        db.close()


app.dependency_overrides[get_db] = override_get_db


@pytest.fixture(autouse=True)
def setup_database():
    """Create tables before each test, drop after."""
    Base.metadata.create_all(bind=engine)
    yield
    Base.metadata.drop_all(bind=engine)


client = TestClient(app)


# ── Helpers ───────────────────────────────────────────────────────────────


def _make_entry(mint: str = "mint_abc123", **overrides) -> dict:
    """Build a valid feedback entry payload."""
    entry = {
        "mint_address": mint,
        "coin_name": "TestCoin",
        "predicted_category": "moderate_risk",
        "risk_score": 45.0,
        "confidence_score": 0.7,
        "analysis_timestamp": 1700000000000,
        "outcome": "unknown",
        "outcome_notes": "",
        "model_version": "v1.0",
        "flag_codes": ["LP_UNLOCKED"],
        "source": "frontend",
    }
    entry.update(overrides)
    return entry


# ── POST /api/feedback (single upsert) ───────────────────────────────────


class TestUpsertSingle:
    def test_insert_new_entry(self):
        resp = client.post("/api/feedback", json=_make_entry())
        assert resp.status_code == 200
        data = resp.json()
        assert data["stored"] == 1
        assert data["updated"] == 0
        assert data["skipped"] == 0

    def test_upsert_existing_entry(self):
        entry = _make_entry()
        client.post("/api/feedback", json=entry)
        # Upsert again with updated outcome
        entry["outcome"] = "pumped"
        resp = client.post("/api/feedback", json=entry)
        assert resp.status_code == 200
        data = resp.json()
        assert data["stored"] == 0
        assert data["updated"] == 1

    def test_upsert_preserves_existing_outcome(self):
        """Setting outcome=unknown should NOT overwrite a real outcome."""
        entry = _make_entry(outcome="rugged")
        client.post("/api/feedback", json=entry)

        entry["outcome"] = "unknown"
        client.post("/api/feedback", json=entry)

        # Verify the outcome is still 'rugged'
        resp = client.get("/api/feedback")
        entries = resp.json()["entries"]
        assert len(entries) == 1
        assert entries[0]["outcome"] == "rugged"

    def test_upsert_with_features(self):
        features = {
            "age_minutes": 10.0,
            "market_cap_usd": 50000.0,
            "volume_5m": 1200.0,
            "has_twitter": True,
            "reply_count": 5,
        }
        entry = _make_entry(features=features)
        resp = client.post("/api/feedback", json=entry)
        assert resp.status_code == 200
        assert resp.json()["stored"] == 1


# ── POST /api/feedback/batch ─────────────────────────────────────────────


class TestUpsertBatch:
    def test_batch_insert(self):
        entries = [_make_entry(mint=f"mint_{i}") for i in range(5)]
        resp = client.post("/api/feedback/batch", json={"entries": entries})
        assert resp.status_code == 200
        data = resp.json()
        assert data["stored"] == 5
        assert data["updated"] == 0

    def test_batch_upsert_mix(self):
        # Insert one first
        client.post("/api/feedback", json=_make_entry(mint="mint_existing"))
        # Batch with mix of new and existing
        entries = [
            _make_entry(mint="mint_existing", outcome="pumped"),
            _make_entry(mint="mint_new1"),
            _make_entry(mint="mint_new2"),
        ]
        resp = client.post("/api/feedback/batch", json={"entries": entries})
        data = resp.json()
        assert data["stored"] == 2
        assert data["updated"] == 1

    def test_empty_batch(self):
        resp = client.post("/api/feedback/batch", json={"entries": []})
        assert resp.status_code == 200
        data = resp.json()
        assert data["stored"] == 0
        assert data["updated"] == 0
        assert data["skipped"] == 0


# ── GET /api/feedback ─────────────────────────────────────────────────────


class TestListFeedback:
    def test_list_empty(self):
        resp = client.get("/api/feedback")
        assert resp.status_code == 200
        data = resp.json()
        assert data["total"] == 0
        assert data["entries"] == []

    def test_list_after_inserts(self):
        for i in range(3):
            client.post("/api/feedback", json=_make_entry(mint=f"mint_{i}"))
        resp = client.get("/api/feedback")
        data = resp.json()
        assert data["total"] == 3
        assert len(data["entries"]) == 3

    def test_filter_by_outcome(self):
        client.post("/api/feedback", json=_make_entry(mint="mint_a", outcome="rugged"))
        client.post("/api/feedback", json=_make_entry(mint="mint_b", outcome="pumped"))
        client.post("/api/feedback", json=_make_entry(mint="mint_c", outcome="rugged"))

        resp = client.get("/api/feedback?outcome=rugged")
        data = resp.json()
        assert data["total"] == 2
        assert all(e["outcome"] == "rugged" for e in data["entries"])

    def test_pagination(self):
        for i in range(10):
            client.post("/api/feedback", json=_make_entry(mint=f"mint_{i:03d}"))

        resp = client.get("/api/feedback?limit=3&offset=0")
        data = resp.json()
        assert data["total"] == 10
        assert len(data["entries"]) == 3

        resp2 = client.get("/api/feedback?limit=3&offset=3")
        data2 = resp2.json()
        assert len(data2["entries"]) == 3
        # Should be different entries
        ids1 = {e["id"] for e in data["entries"]}
        ids2 = {e["id"] for e in data2["entries"]}
        assert ids1.isdisjoint(ids2)

    def test_entry_shape(self):
        client.post("/api/feedback", json=_make_entry(
            mint="mint_shape",
            flag_codes=["FLAG_A", "FLAG_B"],
        ))
        resp = client.get("/api/feedback")
        entry = resp.json()["entries"][0]
        assert entry["mint_address"] == "mint_shape"
        assert entry["flag_codes"] == ["FLAG_A", "FLAG_B"]
        assert "created_at" in entry
        assert "id" in entry
