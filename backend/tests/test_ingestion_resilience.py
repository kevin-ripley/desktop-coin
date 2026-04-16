"""
test_ingestion_resilience.py
----------------------------
Tests for data ingestion pipeline resilience — rate limiting, retry, circuit
breaker behavior, and error recovery in dex_discovery, bot_rpc, birdeye_client.

All external HTTP calls are mocked using httpx.MockTransport.

Run: pytest backend/tests/test_ingestion_resilience.py -v
"""

from __future__ import annotations

import asyncio
import sys
import os
import time
from unittest.mock import patch, AsyncMock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))

import pytest
import httpx


# ── Helpers ──────────────────────────────────────────────────────────────────

def run(coro):
    return asyncio.get_event_loop().run_until_complete(coro)


# ── DexScreener discovery resilience ────────────────────────────────────────

class TestDexDiscoveryResilience:
    """Tests that dex_discovery handles API failures gracefully."""

    def setup_method(self):
        """Reset circuit breakers between tests."""
        from backend.services.dex_discovery import _cb_profiles, _cb_boosts, _cb_tokens
        for cb in (_cb_profiles, _cb_boosts, _cb_tokens):
            cb._consecutive_failures = 0
            cb._state = "closed"

    def test_returns_empty_on_all_endpoints_down(self):
        """When all DexScreener endpoints fail, returns empty list without crashing."""
        from backend.services import dex_discovery

        async def mock_get(*args, **kwargs):
            raise httpx.ConnectError("connection refused")

        with patch.object(httpx.AsyncClient, "get", side_effect=mock_get):
            result = run(dex_discovery.poll_dexscreener_candidates())
        assert result == []

    def test_returns_empty_on_429(self):
        """When DexScreener returns 429, retries and eventually returns empty."""
        from backend.services import dex_discovery

        call_count = 0

        async def mock_get(*args, **kwargs):
            nonlocal call_count
            call_count += 1
            resp = httpx.Response(429, request=httpx.Request("GET", args[0] if args else ""))
            return resp

        # Patch at the _fetch_with_retry level — it creates its own client
        with patch.object(httpx.AsyncClient, "get", side_effect=mock_get):
            result = run(dex_discovery.poll_dexscreener_candidates())

        assert result == []
        # Should have retried multiple times
        assert call_count >= 2

    def test_circuit_breaker_opens_on_repeated_failures(self):
        """After threshold failures, circuit breaker fast-fails."""
        from backend.services.dex_discovery import _cb_profiles

        for _ in range(5):
            _cb_profiles.record_failure()
        assert _cb_profiles.state == "open"
        assert _cb_profiles.allow_request() is False

    def test_health_endpoint_returns_stats(self):
        """get_discovery_health() returns structured health data."""
        from backend.services.dex_discovery import get_discovery_health

        health = get_discovery_health()
        assert "circuit_breakers" in health
        assert "metrics" in health
        assert "profiles" in health["circuit_breakers"]
        assert "boosts" in health["circuit_breakers"]
        assert "tokens" in health["circuit_breakers"]


# ── Solana RPC resilience ───────────────────────────────────────────────────

class TestBotRpcResilience:
    """Tests that bot_rpc handles RPC failures with retry and circuit breaker."""

    def setup_method(self):
        from backend.services.bot_rpc import _cb_rpc
        _cb_rpc._consecutive_failures = 0
        _cb_rpc._state = "closed"

    def test_get_balance_returns_none_on_timeout(self):
        """RPC timeout should return None after retries, not crash."""
        from backend.services import bot_rpc

        async def mock_post(*args, **kwargs):
            raise httpx.TimeoutException("read timeout")

        with patch.object(bot_rpc._RPC_CLIENT, "post", side_effect=mock_post):
            result = run(bot_rpc.get_balance("11111111111111111111111111111111"))
        assert result is None

    def test_read_methods_are_retried(self):
        """Read-only methods like getBalance should be retried on failure."""
        from backend.services import bot_rpc

        call_count = 0

        async def mock_post(*args, **kwargs):
            nonlocal call_count
            call_count += 1
            if call_count < 3:
                raise httpx.ConnectError("connection failed")
            return httpx.Response(
                200,
                json={"jsonrpc": "2.0", "result": {"value": 1000000}},
                request=httpx.Request("POST", "https://rpc"),
            )

        with patch.object(bot_rpc._RPC_CLIENT, "post", side_effect=mock_post):
            result = run(bot_rpc.get_balance("11111111111111111111111111111111"))

        assert result == 1000000
        assert call_count == 3  # 2 failures + 1 success

    def test_send_transaction_not_retried(self):
        """sendTransaction should NOT be retried to avoid double-submission."""
        from backend.services import bot_rpc

        call_count = 0

        async def mock_post(*args, **kwargs):
            nonlocal call_count
            call_count += 1
            raise httpx.TimeoutException("timeout")

        with patch.object(bot_rpc._RPC_CLIENT, "post", side_effect=mock_post):
            # sendTransaction uses max_retries=0 (not in _RETRYABLE_METHODS)
            result = run(bot_rpc._rpc("sendTransaction", [b"tx", {}]))

        assert result is None
        assert call_count == 1  # no retries

    def test_circuit_breaker_fast_fails(self):
        """When circuit breaker is open, RPC calls return None immediately."""
        from backend.services.bot_rpc import _cb_rpc
        from backend.services import bot_rpc

        # Open the circuit breaker
        for _ in range(10):
            _cb_rpc.record_failure()
        assert _cb_rpc.state == "open"

        call_count = 0

        async def mock_post(*args, **kwargs):
            nonlocal call_count
            call_count += 1
            return httpx.Response(200, json={}, request=httpx.Request("POST", ""))

        with patch.object(bot_rpc._RPC_CLIENT, "post", side_effect=mock_post):
            result = run(bot_rpc.get_balance("11111111111111111111111111111111"))

        assert result is None
        assert call_count == 0  # fast-failed, never called

    def test_rpc_health_returns_stats(self):
        """get_rpc_health() returns structured health data."""
        from backend.services.bot_rpc import get_rpc_health

        health = get_rpc_health()
        assert "circuit_breaker" in health
        assert "metrics" in health
        assert "endpoint" in health


# ── Birdeye client resilience ────────────────────────────────────────────────

class TestBirdeyeResilience:
    """Tests that birdeye_client handles pricing API failures gracefully."""

    def setup_method(self):
        from backend.services.birdeye_client import _cb_coingecko, _cb_geckoterminal, _cb_dexscreener
        for cb in (_cb_coingecko, _cb_geckoterminal, _cb_dexscreener):
            cb._consecutive_failures = 0
            cb._state = "closed"

    def test_overview_returns_empty_on_failure(self):
        """get_token_overview returns {} on DexScreener failure."""
        from backend.services import birdeye_client

        with patch("backend.services.birdeye_client._retry_on_429", side_effect=httpx.ConnectError("refused")):
            result = birdeye_client.get_token_overview("So111111111111")
        assert result == {}

    def test_pricing_health_returns_stats(self):
        """get_pricing_health() returns structured health data."""
        from backend.services.birdeye_client import get_pricing_health

        health = get_pricing_health()
        assert "circuit_breakers" in health
        assert "metrics" in health
        assert "coingecko" in health["circuit_breakers"]
        assert "geckoterminal" in health["circuit_breakers"]
        assert "dexscreener" in health["circuit_breakers"]

    def test_circuit_breaker_skips_coingecko_when_open(self):
        """When CoinGecko circuit breaker is open, market_chart is skipped."""
        from backend.services.birdeye_client import _cb_coingecko

        for _ in range(5):
            _cb_coingecko.record_failure()
        assert _cb_coingecko.state == "open"

        from backend.services.birdeye_client import _cg_market_chart_range
        import pandas as pd

        result = _cg_market_chart_range("So111111", 0, int(time.time()))
        assert isinstance(result, pd.DataFrame)
        assert result.empty
