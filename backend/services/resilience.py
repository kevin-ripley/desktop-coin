"""
resilience.py
-------------
Shared resilience utilities for external API calls.

Provides:
  - Exponential backoff with jitter
  - Circuit breaker pattern
  - Retry decorator for async functions
  - Structured request logging
"""

from __future__ import annotations

import asyncio
import logging
import random
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

logger = logging.getLogger("resilience")


# ── Exponential backoff with jitter ──────────────────────────────────────────

def backoff_with_jitter(
    attempt: int,
    base: float = 1.0,
    max_delay: float = 30.0,
    jitter_factor: float = 0.5,
) -> float:
    """
    Calculate a delay with exponential backoff and random jitter.

    Prevents thundering herd by adding uniform jitter around the exponential delay.
    For attempt=0 returns base, for attempt=1 returns ~2*base, etc.

    Args:
        attempt: Zero-based retry attempt number.
        base: Initial delay in seconds.
        max_delay: Maximum delay cap.
        jitter_factor: Fraction of delay to randomize (0.5 = +/-50%).

    Returns:
        Delay in seconds with jitter applied.
    """
    delay = min(base * (2 ** attempt), max_delay)
    jitter = delay * jitter_factor
    return delay + random.uniform(-jitter, jitter)


# ── Circuit breaker ──────────────────────────────────────────────────────────

@dataclass
class CircuitBreaker:
    """
    Simple circuit breaker that opens after consecutive failures
    and half-opens after a cooldown period.

    States:
      - CLOSED: requests flow normally
      - OPEN: requests are rejected immediately (fast-fail)
      - HALF_OPEN: one probe request is allowed through

    Usage:
        cb = CircuitBreaker(name="dexscreener", failure_threshold=5)
        if not cb.allow_request():
            return None  # fast-fail
        try:
            result = await fetch(...)
            cb.record_success()
            return result
        except Exception:
            cb.record_failure()
            raise
    """
    name: str
    failure_threshold: int = 5
    cooldown_seconds: float = 30.0
    _consecutive_failures: int = field(default=0, init=False)
    _last_failure_time: float = field(default=0.0, init=False)
    _state: str = field(default="closed", init=False)  # closed | open | half_open

    def allow_request(self) -> bool:
        if self._state == "closed":
            return True
        if self._state == "open":
            elapsed = time.monotonic() - self._last_failure_time
            if elapsed >= self.cooldown_seconds:
                self._state = "half_open"
                logger.info("Circuit breaker [%s] half-open, allowing probe request", self.name)
                return True
            return False
        # half_open — allow one probe
        return True

    def record_success(self) -> None:
        if self._state == "half_open":
            logger.info("Circuit breaker [%s] closed after successful probe", self.name)
        self._consecutive_failures = 0
        self._state = "closed"

    def record_failure(self) -> None:
        self._consecutive_failures += 1
        self._last_failure_time = time.monotonic()
        if self._consecutive_failures >= self.failure_threshold:
            if self._state != "open":
                logger.warning(
                    "Circuit breaker [%s] OPEN after %d consecutive failures (cooldown %.0fs)",
                    self.name, self._consecutive_failures, self.cooldown_seconds,
                )
            self._state = "open"

    @property
    def state(self) -> str:
        # Re-evaluate in case cooldown expired
        if self._state == "open":
            elapsed = time.monotonic() - self._last_failure_time
            if elapsed >= self.cooldown_seconds:
                return "half_open"
        return self._state

    def get_stats(self) -> dict:
        return {
            "name": self.name,
            "state": self.state,
            "consecutive_failures": self._consecutive_failures,
        }


# ── Retry decorator ─────────────────────────────────────────────────────────

def retry_async(
    max_retries: int = 3,
    base_delay: float = 1.0,
    max_delay: float = 15.0,
    retryable_exceptions: tuple = (Exception,),
    retryable_status_codes: tuple[int, ...] = (429, 500, 502, 503, 504),
    circuit_breaker: Optional[CircuitBreaker] = None,
    label: str = "",
):
    """
    Decorator that retries an async function with exponential backoff + jitter.

    Handles both exceptions and HTTP error status codes (via httpx responses).
    Integrates with CircuitBreaker for fast-fail when endpoint is down.

    Args:
        max_retries: Maximum number of retry attempts (0 = no retries).
        base_delay: Base delay for backoff calculation.
        max_delay: Maximum delay cap.
        retryable_exceptions: Exception types that trigger a retry.
        retryable_status_codes: HTTP status codes that trigger a retry.
        circuit_breaker: Optional circuit breaker instance.
        label: Human-readable label for log messages.
    """
    def decorator(func: Callable) -> Callable:
        async def wrapper(*args: Any, **kwargs: Any) -> Any:
            op_label = label or func.__name__

            if circuit_breaker and not circuit_breaker.allow_request():
                logger.debug("[%s] circuit breaker open — fast-failing", op_label)
                return None

            last_exc: Optional[Exception] = None
            for attempt in range(max_retries + 1):
                try:
                    result = await func(*args, **kwargs)

                    # Check for httpx response with retryable status
                    if hasattr(result, "status_code") and result.status_code in retryable_status_codes:
                        if attempt < max_retries:
                            delay = backoff_with_jitter(attempt, base_delay, max_delay)
                            logger.warning(
                                "[%s] HTTP %d on attempt %d/%d — retrying in %.1fs",
                                op_label, result.status_code, attempt + 1, max_retries + 1, delay,
                            )
                            if circuit_breaker:
                                circuit_breaker.record_failure()
                            await asyncio.sleep(delay)
                            continue
                        # Exhausted retries
                        if circuit_breaker:
                            circuit_breaker.record_failure()
                        logger.error(
                            "[%s] HTTP %d after %d attempts — giving up",
                            op_label, result.status_code, max_retries + 1,
                        )
                        return result

                    # Success
                    if circuit_breaker:
                        circuit_breaker.record_success()
                    return result

                except retryable_exceptions as exc:
                    last_exc = exc
                    if circuit_breaker:
                        circuit_breaker.record_failure()
                    if attempt < max_retries:
                        delay = backoff_with_jitter(attempt, base_delay, max_delay)
                        logger.warning(
                            "[%s] %s on attempt %d/%d — retrying in %.1fs",
                            op_label, type(exc).__name__, attempt + 1, max_retries + 1, delay,
                        )
                        await asyncio.sleep(delay)
                    else:
                        logger.error(
                            "[%s] %s after %d attempts — giving up: %s",
                            op_label, type(exc).__name__, max_retries + 1, exc,
                        )

            # All retries exhausted
            return None

        wrapper.__name__ = func.__name__
        wrapper.__qualname__ = func.__qualname__
        return wrapper
    return decorator


# ── Request metrics tracker ──────────────────────────────────────────────────

@dataclass
class EndpointMetrics:
    """
    Lightweight per-endpoint request metrics.

    Tracks success/failure counts and rolling latency for health monitoring.
    """
    name: str
    _success_count: int = field(default=0, init=False)
    _failure_count: int = field(default=0, init=False)
    _last_latency_ms: float = field(default=0.0, init=False)
    _last_error: str = field(default="", init=False)
    _last_success_time: float = field(default=0.0, init=False)

    def record_request(self, success: bool, latency_ms: float, error: str = "") -> None:
        if success:
            self._success_count += 1
            self._last_success_time = time.monotonic()
        else:
            self._failure_count += 1
            self._last_error = error
        self._last_latency_ms = latency_ms

    def get_stats(self) -> dict:
        total = self._success_count + self._failure_count
        return {
            "name": self.name,
            "total_requests": total,
            "success_count": self._success_count,
            "failure_count": self._failure_count,
            "success_rate": (self._success_count / total * 100) if total > 0 else 0.0,
            "last_latency_ms": round(self._last_latency_ms, 1),
            "last_error": self._last_error,
        }
