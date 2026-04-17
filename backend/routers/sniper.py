"""
sniper.py
---------
FastAPI router for the memecoin sniper bot.

Endpoints:
  GET  /api/sniper/status       — current sniper state, positions, and stats
  POST /api/sniper/start        — start the sniper with a config
  POST /api/sniper/stop         — stop gracefully
  POST /api/sniper/reset        — stop and wipe all history
  PATCH /api/sniper/candidates  — frontend pushes token candidates from its scanner
  GET  /api/sniper/trades       — closed trade history (limit, strategy filter)
  GET  /api/sniper/logs         — diagnostic log buffer (newest first)
"""

from __future__ import annotations

from typing import Optional
from fastapi import APIRouter
from pydantic import BaseModel

from ..services import sniper_service

router = APIRouter(prefix="/api/sniper", tags=["sniper"])


# ── Request schemas ─────────────────────────────────────────────────────────

class StartSniperRequest(BaseModel):
    strategy:            str   = "survivor"   # 'survivor' | 'pregrad' | 'both' | 'mature'
    position_sol:        float = 0.10
    stop_loss_pct:       float = 0.15
    take_profit_pct:     float = 0.35
    max_positions:       int   = 5
    max_bot_ratio:       float = 0.70
    min_holder_count:    int   = 30
    max_risk_score:      float = 55.0
    min_liquidity_usd:   float = 5_000.0
    interval_ms:         int   = 5_000
    require_revoked_mint: bool = True
    # Configurable windows (widen for testing)
    mc_min_usd:          float = 15_000.0
    mc_max_usd:          float = 60_000.0
    min_age_seconds:     int   = 90
    max_age_seconds:     int   = 480
    min_buy_pressure:        float = 0.45
    min_volume_h1_usd:       float = 10_000.0
    min_h1_volume_survivor:  float = 2_000.0
    max_h1_dump_pct:         float = -25.0
    daily_loss_limit_sol:    float = -0.5
    price_check_interval_ms: int   = 5000
    price_check_duration_ms: int   = 0
    sell_slippage_pct:       float = 0.25
    bypass_filters:          bool  = False
    enable_moonbag:          bool  = True
    # Pump.fun MC-based strategy
    pump_fun_only:           bool  = False
    target_mc_usd:           float = 0
    # Watchlist strategy filters
    max_dev_hold_pct:        float = 15.0
    max_bundler_hold_pct:    float = 40.0
    max_insider_hold_pct:    float = 40.0
    min_watchlist_volume_usd: float = 2_000.0
    min_watchlist_mc_usd:     float = 5_500.0
    # Snipe mode settings (active when bypass_filters=True)
    snipe_priority_fee_lam:  int   = 200_000
    snipe_slippage_bps:      int   = 1500
    use_jito:                bool  = True
    snipe_safety_strict:     bool  = False


class CandidateSchema(BaseModel):
    mint:             str
    symbol:           str   = "???"
    name:             str   = ""
    mc_usd:           float = 0.0
    price_usd:        float = 0.0
    volume_5m_usd:    float = 0.0
    volume_h1_usd:    float = 0.0
    volume_h6_usd:    float = 0.0
    bot_volume_ratio: float = 0.0
    holder_count:     int   = 0
    liquidity_usd:    float = 0.0
    age_seconds:      int   = 0
    risk_score:       float = 100.0
    mint_revoked:       bool  = False
    mint_revoked_known: bool  = False   # True only when Helius confirmed the status
    has_socials:        bool  = False
    lp_locked:        bool  = False
    dev_hold_pct:     float = 0.0
    price_change_5m:  float = 0.0
    price_change_h1:  float = 0.0
    buy_pressure_h1:  float = 0.5


class UpdateCandidatesRequest(BaseModel):
    candidates: list[CandidateSchema]


# ── Endpoints ───────────────────────────────────────────────────────────────

@router.get("/status")
async def sniper_status() -> dict:
    """Return full sniper state: running status, open positions, stats."""
    # Refresh position prices from DexScreener before returning state.
    # This ensures P&L is current even when the bot loop isn't running.
    await sniper_service.refresh_position_prices()
    return sniper_service.get_state()


@router.post("/start")
async def start_sniper(req: StartSniperRequest) -> dict:
    """Start the sniper with the given configuration."""
    return await sniper_service.start_sniper(req.model_dump())


@router.post("/stop")
async def stop_sniper() -> dict:
    """Stop the sniper gracefully and return final stats."""
    return await sniper_service.stop_sniper()


@router.post("/reset")
async def reset_sniper() -> dict:
    """Stop the sniper and clear all positions, trades, and logs."""
    return await sniper_service.reset_sniper()


@router.patch("/candidates")
async def update_candidates(req: UpdateCandidatesRequest) -> dict:
    """
    Frontend pushes its current scanner token list here every poll cycle.
    The sniper service evaluates these against its entry filters.
    """
    raw_list = [c.model_dump() for c in req.candidates]
    return sniper_service.update_candidates(raw_list)


@router.get("/trades")
async def get_trades(
    limit:    int           = 100,
    strategy: Optional[str] = None,
) -> dict:
    """
    Return closed trade history.
    Optional filter: strategy='survivor' | 'pregrad'
    """
    state = sniper_service.get_state()
    trades = state["closed_trades"]

    if strategy:
        trades = [t for t in trades if t.get("strategy") == strategy]

    return {
        "trades": trades[-limit:],
        "total":  len(trades),
        "stats":  state["stats"],
    }


@router.get("/logs")
async def get_logs(limit: int = 200) -> dict:
    """Return diagnostic log buffer, newest first."""
    return {"logs": sniper_service.get_logs(limit=limit)}


@router.get("/analytics")
async def get_analytics() -> dict:
    """
    Return per-strategy and per-exit-reason performance breakdowns.
    Also includes best/worst 5 trades by P&L.
    """
    return sniper_service.get_analytics()


@router.post("/close-all")
async def close_all() -> dict:
    """Immediately close all open positions (live sell or paper sell)."""
    return await sniper_service.close_all_positions()


class SellTokenRequest(BaseModel):
    mint: str


@router.post("/sell-token")
async def sell_token(req: SellTokenRequest) -> dict:
    """Sell all of a specific token from the bot wallet."""
    return await sniper_service.sell_token_by_mint(req.mint)


@router.post("/sync-wallet")
async def sync_wallet() -> dict:
    """Scan bot wallet on-chain holdings and reconcile with tracked positions."""
    return await sniper_service.sync_wallet_positions()


@router.post("/sweep")
async def sweep_profits() -> dict:
    """Transfer withdrawable balance (above 0.1 SOL reserve) from bot wallet to CUMULITIVE_WALLET."""
    return await sniper_service.sweep_to_cumulative()
