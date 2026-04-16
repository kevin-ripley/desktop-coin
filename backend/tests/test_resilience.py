"""
test_resilience.py
------------------
Unit tests for the resilience module (circuit breaker, backoff, retry, metrics).

Tests run without external connections — all external calls are mocked.

Run: pytest backend/tests/test_resilience.py -v
"""

from __future__ import annotations

import asyncio
import sys
import os
import time

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))

import pytest

from backend.services.resilience import (
    backoff_with_jitter,
    CircuitBreaker,
    EndpointMetrics,
    retry_async,
)


# ── Helpers ──────────────────────────────────────────────────────────────────

def run(coro):
    return asyncio.get_event_loop().run_until_complete(coro)


# ── backoff_with_jitter ──────────────────────────────────────────────────────

class TestBackoffWithJitter:
    def test_first_attempt_near_base(self):
        """Attempt 0 should return a value near the base delay."""
        delays = [backoff_with_jitter(0, base=1.0, jitter_factor=0.5) for _ in range(100)]
        assert all(0.5 <= d <= 1.5 for d in delays), f"Outlier: {min(delays)}, {max(delays)}"

    def test_exponential_growth(self):
        """Higher attempts should produce larger delays (on average)."""
        avg_0 = sum(backoff_with_jitter(0, base=1.0) for _ in range(50)) / 50
        avg_2 = sum(backoff_with_jitter(2, base=1.0) for _ in range(50)) / 50
        assert avg_2 > avg_0 * 2, f"avg_0={avg_0}, avg_2={avg_2}"

    def test_max_delay_cap(self):
        """Delay should never exceed max_delay + jitter."""
        for _ in range(100):
            d = backoff_with_jitter(20, base=1.0, max_delay=10.0, jitter_factor=0.5)
            assert d <= 15.0, f"Delay {d} exceeds max + jitter"

    def test_jitter_produces_variation(self):
        """Multiple calls at the same attempt should produce different values."""
        values = {backoff_with_jitter(3, base=1.0) for _ in range(20)}
        assert len(values) > 5, "Jitter should produce variation"

    def test_zero_jitter(self):
        """With jitter_factor=0, delay should be deterministic."""
        d1 = backoff_with_jitter(2, base=1.0, jitter_factor=0.0)
        d2 = backoff_with_jitter(2, base=1.0, jitter_factor=0.0)
        assert d1 == d2 == 4.0


# ── CircuitBreaker ───────────────────────────────────────────────────────────

class TestCircuitBreaker:
    def test_starts_closed(self):
        cb = CircuitBreaker(name="test", failure_threshold=3)
        assert cb.state == "closed"
        assert cb.allow_request() is True

    def test_opens_after_threshold(self):
        cb = CircuitBreaker(name="test", failure_threshold=3, cooldown_seconds=10.0)
        for _ in range(3):
            cb.record_failure()
        assert cb.state == "open"
        assert cb.allow_request() is False

    def test_success_resets_counter(self):
        cb = CircuitBreaker(name="test", failure_threshold=3)
        cb.record_failure()
        cb.record_failure()
        cb.record_success()
        # Counter should be reset — 2 more failures should not open
        cb.record_failure()
        cb.record_failure()
        assert cb.state == "closed"

    def test_half_open_after_cooldown(self):
        cb = CircuitBreaker(name="test", failure_threshold=2, cooldown_seconds=0.01)
        cb.record_failure()
        cb.record_failure()
        assert cb.state == "open"
        time.sleep(0.02)
        # After cooldown, should transition to half_open
        assert cb.state == "half_open"
        assert cb.allow_request() is True

    def test_half_open_closes_on_success(self):
        cb = CircuitBreaker(name="test", failure_threshold=2, cooldown_seconds=0.01)
        cb.record_failure()
        cb.record_failure()
        time.sleep(0.02)
        assert cb.allow_request() is True  # half_open probe
        cb.record_success()
        assert cb.state == "closed"

    def test_half_open_reopens_on_failure(self):
        cb = CircuitBreaker(name="test", failure_threshold=2, cooldown_seconds=0.01)
        cb.record_failure()
        cb.record_failure()
        time.sleep(0.02)
        cb.allow_request()  # half_open probe
        cb.record_failure()
        # Should go back to open (failures >= threshold)
        assert cb._state == "open"

    def test_get_stats(self):
        cb = CircuitBreaker(name="my_endpoint", failure_threshold=5)
        cb.record_failure()
        stats = cb.get_stats()
        assert stats["name"] == "my_endpoint"
        assert stats["consecutive_failures"] == 1
        assert stats["state"] == "closed"


# ── EndpointMetrics ──────────────────────────────────────────────────────────

class TestEndpointMetrics:
    def test_records_success(self):
        m = EndpointMetrics(name="test")
        m.record_request(True, 150.0)
        stats = m.get_stats()
        assert stats["success_count"] == 1
        assert stats["failure_count"] == 0
        assert stats["success_rate"] == 100.0
        assert stats["last_latency_ms"] == 150.0

    def test_records_failure(self):
        m = EndpointMetrics(name="test")
        m.record_request(False, 5000.0, error="timeout")
        stats = m.get_stats()
        assert stats["failure_count"] == 1
        assert stats["last_error"] == "timeout"
        assert stats["success_rate"] == 0.0

    def test_mixed_requests(self):
        m = EndpointMetrics(name="test")
        m.record_request(True, 100.0)
        m.record_request(True, 120.0)
        m.record_request(False, 5000.0, error="500")
        stats = m.get_stats()
        assert stats["total_requests"] == 3
        assert stats["success_count"] == 2
        assert stats["failure_count"] == 1
        assert round(stats["success_rate"], 1) == 66.7


# ── retry_async decorator ───────────────────────────────────────────────────

class TestRetryAsync:
    def test_succeeds_on_first_try(self):
        call_count = 0

        @retry_async(max_retries=3, base_delay=0.01)
        async def success():
            nonlocal call_count
            call_count += 1
            return "ok"

        result = run(success())
        assert result == "ok"
        assert call_count == 1

    def test_retries_on_exception(self):
        call_count = 0

        @retry_async(max_retries=2, base_delay=0.01, max_delay=0.02)
        async def flaky():
            nonlocal call_count
            call_count += 1
            if call_count < 3:
                raise ConnectionError("fail")
            return "recovered"

        result = run(flaky())
        assert result == "recovered"
        assert call_count == 3

    def test_returns_none_after_exhausting_retries(self):
        call_count = 0

        @retry_async(max_retries=2, base_delay=0.01, max_delay=0.02)
        async def always_fails():
            nonlocal call_count
            call_count += 1
            raise ConnectionError("permanent fail")

        result = run(always_fails())
        assert result is None
        assert call_count == 3  # initial + 2 retries

    def test_respects_circuit_breaker(self):
        cb = CircuitBreaker(name="test", failure_threshold=1, cooldown_seconds=10.0)
        cb.record_failure()  # open the breaker

        call_count = 0

        @retry_async(max_retries=2, base_delay=0.01, circuit_breaker=cb)
        async def guarded():
            nonlocal call_count
            call_count += 1
            return "ok"

        result = run(guarded())
        assert result is None  # fast-failed
        assert call_count == 0  # never called

    def test_only_retries_specified_exceptions(self):
        """Non-retryable exceptions should propagate immediately."""
        call_count = 0

        @retry_async(
            max_retries=3,
            base_delay=0.01,
            retryable_exceptions=(ConnectionError,),
        )
        async def wrong_error():
            nonlocal call_count
            call_count += 1
            raise ValueError("not retryable")

        with pytest.raises(ValueError, match="not retryable"):
            run(wrong_error())
        assert call_count == 1  # no retries for ValueError
