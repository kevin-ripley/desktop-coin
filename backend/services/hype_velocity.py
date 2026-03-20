"""
hype_velocity.py
----------------
Bonding curve velocity and wallet diversity tracker.

Consumes trade events (from pumpportal.fun WS or the Helius feed) and tracks
per-mint in-memory state to classify whether a launch is organic or coordinated.

Key signals:
  sol_per_min           — fill rate of the bonding curve in SOL per minute
  unique_buyers_ratio   — unique wallets / total trades (diversity measure)
  time_to_10_buyers_sec — how quickly did 10 distinct wallets buy?

Scoring (0–10):
  time_to_10_buyers:
    < 30s   → -3  (sniper bot swarm, coordinated)
    30–90s  → +3  (fast but plausible organic)
    > 90s   → +2  (slow/steady organic)
  wallet diversity at 60s:
    > 0.8   → +3  (many distinct buyers)
    < 0.3   → -4  (same wallets recycling)
  sol_per_min:
    2–15    → +2  (healthy fill rate)
    > 30 AND diversity < 0.4 → -3  (coordinated dump setup)
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from typing import Optional

logger = logging.getLogger("hype_velocity")

# ── Per-mint velocity state ───────────────────────────────────────────────────

@dataclass
class _VelocityState:
    first_trade_ts:          int   = 0       # unix ms
    last_sol_in_curve:       float = 0.0     # lamports at last update
    sol_delta_60s:           float = 0.0     # SOL added in last 60s window
    unique_buyers:           set   = field(default_factory=set)
    total_trades:            int   = 0
    time_to_10_buyers_ms:    Optional[int] = None  # ms from first trade
    # Sliding 60s window of (ts_ms, sol_delta) tuples
    trade_window:            list  = field(default_factory=list)


# mint → _VelocityState, TTL 30 minutes
_state: dict[str, _VelocityState] = {}
_STATE_TTL_MS = 1_800_000  # 30 minutes


def _evict_old() -> None:
    cutoff = int(time.time() * 1000) - _STATE_TTL_MS
    stale = [m for m, s in _state.items() if s.first_trade_ts < cutoff]
    for m in stale:
        del _state[m]


# ── Public: ingest a trade event ──────────────────────────────────────────────

def record_trade(
    mint:           str,
    trader_pubkey:  str,
    v_sol_in_curve: float,   # current lamports in bonding curve (from trade event)
    ts_ms:          Optional[int] = None,
) -> None:
    """
    Called for every buy/sell trade event received from the WS feed.
    Updates in-memory velocity state for the given mint.
    """
    now_ms = ts_ms or int(time.time() * 1000)

    if mint not in _state:
        _evict_old()
        _state[mint] = _VelocityState(
            first_trade_ts   = now_ms,
            last_sol_in_curve = v_sol_in_curve,
        )

    st = _state[mint]

    # SOL delta for this trade (lamports → SOL)
    sol_delta = max(0.0, (v_sol_in_curve - st.last_sol_in_curve) / 1_000_000_000)
    st.last_sol_in_curve = v_sol_in_curve

    # Update trade window (last 60s only)
    cutoff_60s = now_ms - 60_000
    st.trade_window.append((now_ms, sol_delta))
    st.trade_window = [(t, s) for t, s in st.trade_window if t >= cutoff_60s]
    st.sol_delta_60s = sum(s for _, s in st.trade_window)

    # Buyer tracking
    st.total_trades += 1
    st.unique_buyers.add(trader_pubkey)

    # Time to 10 unique buyers
    if st.time_to_10_buyers_ms is None and len(st.unique_buyers) >= 10:
        st.time_to_10_buyers_ms = now_ms - st.first_trade_ts


# ── Scoring ───────────────────────────────────────────────────────────────────

def score_velocity(mint: str) -> tuple[float, dict]:
    """
    Return (velocity_score_0_to_10, detail_dict) for a given mint.
    Call this after ~60s of trade event accumulation for best accuracy.
    Returns (5.0, {reason: "no_data"}) if no trades observed yet.
    """
    st = _state.get(mint)
    if not st or st.total_trades == 0:
        return 5.0, {"reason": "no_trade_data"}

    score = 5.0
    detail: dict = {}

    # ── Wallet diversity ──────────────────────────────────────────────────────
    diversity = len(st.unique_buyers) / max(st.total_trades, 1)
    detail["unique_buyers"]    = len(st.unique_buyers)
    detail["total_trades"]     = st.total_trades
    detail["diversity_ratio"]  = round(diversity, 3)

    if diversity > 0.8:
        score += 3   # many distinct buyers — organic signal
    elif diversity < 0.3:
        score -= 4   # same wallets recycling — bot/coordinated

    # ── Time to 10 unique buyers ──────────────────────────────────────────────
    t10 = st.time_to_10_buyers_ms
    if t10 is not None:
        t10_s = t10 / 1000
        detail["time_to_10_buyers_sec"] = round(t10_s, 1)
        if t10_s < 30:
            score -= 3   # sniper swarm
        elif t10_s <= 90:
            score += 3   # fast but organic
        else:
            score += 2   # steady organic

    # ── SOL fill rate ─────────────────────────────────────────────────────────
    elapsed_min = (int(time.time() * 1000) - st.first_trade_ts) / 60_000
    sol_per_min = st.sol_delta_60s / max(elapsed_min, 1.0 / 60)
    detail["sol_per_min"] = round(sol_per_min, 2)

    if 2 <= sol_per_min <= 15:
        score += 2   # healthy fill rate
    elif sol_per_min > 30 and diversity < 0.4:
        score -= 3   # fast fill + low diversity = coordinated dump setup

    return max(0.0, min(10.0, score)), detail


def get_raw_state(mint: str) -> Optional[dict]:
    """Return raw velocity state for a mint (for debugging / API inspection)."""
    st = _state.get(mint)
    if not st:
        return None
    return {
        "first_trade_ts":       st.first_trade_ts,
        "unique_buyers":        len(st.unique_buyers),
        "total_trades":         st.total_trades,
        "sol_delta_60s":        round(st.sol_delta_60s, 4),
        "time_to_10_buyers_ms": st.time_to_10_buyers_ms,
        "trade_window_count":   len(st.trade_window),
    }
