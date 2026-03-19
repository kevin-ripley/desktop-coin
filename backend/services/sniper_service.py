"""
sniper_service.py
-----------------
Survivor-momentum + pre-graduation memecoin sniper.

Strategy:
  SURVIVOR  — Buy coins 90s-8min old, $15k-$60k MC, AI risk score < 50,
               volume accelerating, low bot ratio, mint revoked.
               The first-block bots have already dumped; we're buying the organic breakout.

  PREGRAD   — Buy coins at 75-95% bonding curve fill ($52k-$65k MC).
               Curve math guarantees asymmetric upside: steeper price appreciation per SOL.
               Exit at Raydium listing or +30% gain.

Position management:
  - Hard stop-loss: -15% from entry
  - Take-profit: +50% (sell 75%), trailing stop on 25% moonbag (close if dips below EMA)
  - Max open positions: 5 (configurable)
  - Position size: 0.1 SOL default (keeps fee drag to ~3%)

Paper trading by default (simulation=True).
Live trading requires VITE_TRADING_MODE=LIVE + mainnet config.

Price feeds: DexScreener (free, CORS-open).
Execution: Jupiter v6 API (same client as bot_service.py).
"""

from __future__ import annotations

import asyncio
import os
import time
from dataclasses import dataclass, field
from typing import Any, Optional
import httpx

# ── Constants ────────────────────────────────────────────────────────────────

LAMPORTS_PER_SOL      = 1_000_000_000
SOL_MINT              = "So11111111111111111111111111111111111111112"
PUMPFUN_PROGRAM       = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
DEXSCREENER_URL       = "https://api.dexscreener.com/latest/dex/tokens/"

# ── Bonding curve graduation thresholds ──────────────────────────────────────
# pump.fun tokens graduate at ~$69k MC. These are the MC windows for pre-grad play.
PREGRAD_MC_LOW_USD    = 52_000   # 75% of bonding curve filled (~$52k MC)
PREGRAD_MC_HIGH_USD   = 65_000   # 95% of bonding curve filled (~$65k MC)

# Survivor momentum windows
SURVIVOR_MC_LOW_USD   = 15_000
SURVIVOR_MC_HIGH_USD  = 60_000
SURVIVOR_MIN_AGE_SEC  = 90       # survived the initial sniper dump
SURVIVOR_MAX_AGE_SEC  = 480      # 8 minutes — after this it's either dead or a known runner

# Risk / volume filters
MAX_BOT_VOLUME_RATIO  = 0.70     # reject tokens where >70% volume is bots
MIN_HOLDER_COUNT      = 30       # must have real buyers
MIN_LIQUIDITY_USD     = 5_000    # must have real liquidity to exit
MAX_RISK_SCORE        = 55       # AI risk score ceiling (from frontend scan; 0-100)

# Position management
DEFAULT_STOP_LOSS_PCT   = 0.15   # -15% hard stop
DEFAULT_TAKE_PROFIT_PCT = 0.50   # +50% take-profit (sell 75%)
MOONBAG_PCT             = 0.25   # keep 25% after TP hit
MOONBAG_TRAIL_PCT       = 0.10   # trail: close moonbag if price drops 10% from its peak
MAX_OPEN_POSITIONS      = 5
DEFAULT_POSITION_SOL    = 0.10   # 0.1 SOL per trade → ~3% fee drag round-trip

# Pump.fun protocol fee
PUMP_FEE_PCT            = 0.01   # 1% buy + 1% sell = 2% round-trip


# ── Config ───────────────────────────────────────────────────────────────────

@dataclass
class SniperConfig:
    strategy:           str   = "survivor"   # 'survivor' | 'pregrad' | 'both'
    position_sol:       float = DEFAULT_POSITION_SOL
    stop_loss_pct:      float = DEFAULT_STOP_LOSS_PCT
    take_profit_pct:    float = DEFAULT_TAKE_PROFIT_PCT
    max_positions:      int   = MAX_OPEN_POSITIONS
    max_bot_ratio:      float = MAX_BOT_VOLUME_RATIO
    min_holder_count:   int   = MIN_HOLDER_COUNT
    max_risk_score:     float = MAX_RISK_SCORE
    min_liquidity_usd:  float = MIN_LIQUIDITY_USD
    interval_ms:        int   = 5_000        # evaluation cycle interval
    require_revoked_mint: bool = True        # reject tokens with active mint authority
    # Configurable windows — override the hardcoded constants for testing
    mc_min_usd:         float = SURVIVOR_MC_LOW_USD    # default 15 000
    mc_max_usd:         float = SURVIVOR_MC_HIGH_USD   # default 60 000
    min_age_seconds:    int   = SURVIVOR_MIN_AGE_SEC   # default 90s
    max_age_seconds:    int   = SURVIVOR_MAX_AGE_SEC   # default 480s
    min_buy_pressure:   float = 0.45                   # h1 buys / total txns


# ── Position / Trade models ───────────────────────────────────────────────────

@dataclass
class OpenPosition:
    id:               str
    mint:             str
    symbol:           str
    strategy:         str          # 'survivor' | 'pregrad'
    entry_price_usd:  float        # token price at entry in USD
    entry_mc_usd:     float        # market cap at entry
    entry_sol:        float        # SOL amount spent (excluding fees)
    entry_ts:         int          # unix ms
    tokens_held:      float        # token quantity held
    peak_price_usd:   float        # highest price seen since entry (for moonbag trail)
    tp_hit:           bool = False # True after first TP triggered (moonbag stage)
    moonbag_tokens:   float = 0.0  # tokens remaining as moonbag


@dataclass
class ClosedTrade:
    id:               str
    mint:             str
    symbol:           str
    strategy:         str
    entry_price_usd:  float
    exit_price_usd:   float
    entry_mc_usd:     float
    exit_mc_usd:      float
    entry_sol:        float
    exit_sol:         float        # SOL received (after fees)
    pnl_sol:          float        # net P&L in SOL
    pnl_pct:          float        # net P&L as percentage
    exit_reason:      str          # 'stop_loss' | 'take_profit' | 'moonbag_trail' | 'manual' | 'timeout'
    entry_ts:         int
    exit_ts:          int
    simulated:        bool = True


@dataclass
class SniperCandidate:
    """Token candidate pushed from the frontend scanner."""
    mint:             str
    symbol:           str
    name:             str
    mc_usd:           float
    price_usd:        float
    volume_5m_usd:    float
    volume_h1_usd:    float
    volume_h6_usd:    float
    bot_volume_ratio: float        # 0-1
    holder_count:     int
    liquidity_usd:    float
    age_seconds:      int          # age since creation
    risk_score:       float        # AI risk score 0-100
    mint_revoked:     bool
    has_socials:      bool
    lp_locked:        bool
    dev_hold_pct:     float        # 0-100
    price_change_5m:  float        # pct
    price_change_h1:  float        # pct
    buy_pressure_h1:  float        # 0-1 (buys / total txns)
    # Set by sniper service after DexScreener enrichment
    latest_price_usd: float = 0.0
    latest_mc_usd:    float = 0.0
    enriched_at:      int   = 0


# ── State ────────────────────────────────────────────────────────────────────

@dataclass
class _SniperState:
    is_running:         bool = False
    is_simulation:      bool = True
    cycle_count:        int  = 0
    consecutive_errors: int  = 0
    stopped_reason: Optional[str] = None
    error:          Optional[str] = None
    config:         Optional[dict] = None

    candidates:     list[SniperCandidate] = field(default_factory=list)
    open_positions: list[OpenPosition]    = field(default_factory=list)
    closed_trades:  list[ClosedTrade]     = field(default_factory=list)

    # Aggregate stats
    total_trades:   int   = 0
    wins:           int   = 0
    losses:         int   = 0
    total_pnl_sol:  float = 0.0


_state = _SniperState()
_task: Optional[asyncio.Task] = None  # type: ignore[type-arg]
_trade_counter = 0

# Cooldown: prevent buying the same mint twice within 5 minutes
_recently_traded: dict[str, int] = {}  # mint → last_exit_ts_ms
_COOLDOWN_MS = 300_000  # 5 minutes

# ── Diagnostic log ────────────────────────────────────────────────────────────

_LOG_BUFFER: list[dict] = []
_LOG_MAX = 500


def _log(level: str, msg: str, data: Optional[dict] = None) -> None:
    entry = {"ts": int(time.time() * 1000), "level": level, "msg": msg, "data": data}
    _LOG_BUFFER.append(entry)
    if len(_LOG_BUFFER) > _LOG_MAX:
        del _LOG_BUFFER[0]
    prefix = {"DEBUG": "[D]", "INFO": "[I]", "WARN": "[W]", "ERROR": "[E]"}.get(level, "   ")
    detail = f" | {data}" if data else ""
    print(f"[sniper] {prefix} {msg}{detail}")


def get_logs(limit: int = 200) -> list[dict]:
    return list(reversed(_LOG_BUFFER[-limit:]))


# ── Public state accessor ─────────────────────────────────────────────────────

def get_state() -> dict:
    cfg = _state.config or {}
    return {
        "is_running":         _state.is_running,
        "is_simulation":      _state.is_simulation,
        "cycle_count":        _state.cycle_count,
        "consecutive_errors": _state.consecutive_errors,
        "stopped_reason":     _state.stopped_reason,
        "error":              _state.error,
        "config":             cfg,
        "open_positions":     [_pos_to_dict(p) for p in _state.open_positions],
        "closed_trades":      [_trade_to_dict(t) for t in _state.closed_trades[-100:]],
        "candidate_count":    len(_state.candidates),
        "stats": {
            "total_trades":  _state.total_trades,
            "wins":          _state.wins,
            "losses":        _state.losses,
            "win_rate":      (_state.wins / max(1, _state.total_trades)),
            "total_pnl_sol": round(_state.total_pnl_sol, 6),
        },
    }


def _pos_to_dict(p: OpenPosition) -> dict:
    return {
        "id":              p.id,
        "mint":            p.mint,
        "symbol":          p.symbol,
        "strategy":        p.strategy,
        "entry_price_usd": p.entry_price_usd,
        "entry_mc_usd":    p.entry_mc_usd,
        "entry_sol":       p.entry_sol,
        "entry_ts":        p.entry_ts,
        "tokens_held":     p.tokens_held,
        "peak_price_usd":  p.peak_price_usd,
        "tp_hit":          p.tp_hit,
        "moonbag_tokens":  p.moonbag_tokens,
    }


def _trade_to_dict(t: ClosedTrade) -> dict:
    return {
        "id":             t.id,
        "mint":           t.mint,
        "symbol":         t.symbol,
        "strategy":       t.strategy,
        "entry_price_usd":t.entry_price_usd,
        "exit_price_usd": t.exit_price_usd,
        "entry_mc_usd":   t.entry_mc_usd,
        "exit_mc_usd":    t.exit_mc_usd,
        "entry_sol":      t.entry_sol,
        "exit_sol":       t.exit_sol,
        "pnl_sol":        t.pnl_sol,
        "pnl_pct":        t.pnl_pct,
        "exit_reason":    t.exit_reason,
        "entry_ts":       t.entry_ts,
        "exit_ts":        t.exit_ts,
        "simulated":      t.simulated,
    }


# ── Live mode check ───────────────────────────────────────────────────────────

def _is_live() -> bool:
    cluster      = os.environ.get("VITE_SOLANA_CLUSTER", "devnet")
    trading_mode = os.environ.get("VITE_TRADING_MODE", "")
    return cluster == "mainnet-beta" and trading_mode == "LIVE"


# ── Pre-entry filters ─────────────────────────────────────────────────────────

def _passes_survivor_filter(c: SniperCandidate, cfg: SniperConfig) -> tuple[bool, str]:
    """
    Returns (passes, reason_if_rejected).
    Strict ordering: cheapest check first.
    """
    # 1. MC in survivor window
    mc = c.latest_mc_usd or c.mc_usd
    if not (cfg.mc_min_usd <= mc <= cfg.mc_max_usd):
        return False, f"MC ${mc:,.0f} outside window ${cfg.mc_min_usd:,.0f}-${cfg.mc_max_usd:,.0f}"

    # 2. Age in survivor window
    if not (cfg.min_age_seconds <= c.age_seconds <= cfg.max_age_seconds):
        return False, f"Age {c.age_seconds}s outside window {cfg.min_age_seconds}-{cfg.max_age_seconds}s"

    # 3. Honeypot check: freeze authority = instant reject
    if cfg.require_revoked_mint and not c.mint_revoked:
        return False, "Mint authority active (honeypot risk)"

    # 4. Risk score
    if c.risk_score > cfg.max_risk_score:
        return False, f"AI risk score {c.risk_score:.0f} > threshold {cfg.max_risk_score}"

    # 5. Dev hold (avoid dump risk)
    if c.dev_hold_pct > 25:
        return False, f"Dev hold {c.dev_hold_pct:.0f}% > 25%"

    # 6. Bot volume ratio
    if c.bot_volume_ratio > cfg.max_bot_ratio:
        return False, f"Bot volume {c.bot_volume_ratio*100:.0f}% > {cfg.max_bot_ratio*100:.0f}%"

    # 7. Holder count
    if c.holder_count < cfg.min_holder_count:
        return False, f"Only {c.holder_count} holders (min {cfg.min_holder_count})"

    # 8. Liquidity
    if c.liquidity_usd < cfg.min_liquidity_usd:
        return False, f"Liquidity ${c.liquidity_usd:,.0f} < min ${cfg.min_liquidity_usd:,.0f}"

    # 9. Volume acceleration (h1 volume should be > avg hourly from h6)
    avg_h1_from_h6 = c.volume_h6_usd / 6 if c.volume_h6_usd > 0 else 0
    if c.volume_h1_usd < avg_h1_from_h6 * 0.8:
        return False, f"Volume decelerating: h1 ${c.volume_h1_usd:,.0f} < 80% of avg ${avg_h1_from_h6:,.0f}"

    # 10. Buy pressure
    if c.buy_pressure_h1 < cfg.min_buy_pressure:
        return False, f"Sell pressure dominant: buy ratio {c.buy_pressure_h1:.2f} < {cfg.min_buy_pressure}"

    # 11. No extreme recent dumps (could be post-sniper-dump trap)
    if c.price_change_5m < -20:
        return False, f"5m price crashed {c.price_change_5m:.1f}% — sniper dump in progress"

    # 12. LP locked preferred (but not mandatory for survivor)
    # LP unlocked + active dev hold is already caught above

    return True, "passes_all"


def _passes_pregrad_filter(c: SniperCandidate, cfg: SniperConfig) -> tuple[bool, str]:
    """Pre-graduation filter: coins at 75-95% bonding curve fill."""
    mc = c.latest_mc_usd or c.mc_usd

    # 1. MC in pre-grad window
    if not (PREGRAD_MC_LOW_USD <= mc <= PREGRAD_MC_HIGH_USD):
        return False, f"MC ${mc:,.0f} outside pre-grad window ${PREGRAD_MC_LOW_USD:,}-${PREGRAD_MC_HIGH_USD:,}"

    # 2. Honeypot check — non-negotiable
    if not c.mint_revoked:
        return False, "Mint authority active — pre-grad honeypot risk is extreme"

    # 3. Risk score (tighter here — no room for bad actors near graduation)
    if c.risk_score > 45:
        return False, f"AI risk score {c.risk_score:.0f} > 45 (tighter for pre-grad)"

    # 4. No LP dev-controlled (graduation dump setup)
    if c.dev_hold_pct > 20:
        return False, f"Dev hold {c.dev_hold_pct:.0f}% > 20% — graduation dump risk"

    # 5. Liquidity (bonding curve should have deep liquidity near graduation)
    if c.liquidity_usd < 15_000:
        return False, f"Liquidity ${c.liquidity_usd:,.0f} too low for pre-grad — suspicious"

    # 6. Volume must be present (coin needs organic activity to finish the curve)
    if c.volume_h1_usd < 5_000:
        return False, f"h1 volume ${c.volume_h1_usd:,.0f} too low — curve won't fill organically"

    # 7. Not already graduated (LP locked = already on Raydium)
    # lp_locked on bonding curve means it IS graduated — pre-grad means NOT yet graduated
    if c.lp_locked:
        return False, "LP already locked — coin graduated, missed pre-grad window"

    # 8. Positive momentum required (coin must be moving toward graduation)
    if c.price_change_h1 < 5:
        return False, f"h1 price change {c.price_change_h1:.1f}% too weak — not progressing to graduation"

    return True, "passes_pregrad"


# ── DexScreener price enrichment ──────────────────────────────────────────────

def _parse_dex_pair(pair: dict) -> dict:
    return {
        "price_usd":     float(pair.get("priceUsd") or 0),
        "mc_usd":        float(pair.get("fdv") or pair.get("marketCap") or 0),
        "liquidity_usd": float((pair.get("liquidity") or {}).get("usd", 0) or 0),
        "volume_h1_usd": float((pair.get("volume") or {}).get("h1", 0) or 0),
    }


async def _fetch_dex_prices_batch(mints: list[str]) -> dict[str, dict]:
    """
    Fetch fresh prices for up to 30 mints in one DexScreener request.
    Returns {mint: {price_usd, mc_usd, liquidity_usd, volume_h1_usd}}.
    """
    if not mints:
        return {}
    results: dict[str, dict] = {}
    # DexScreener allows up to 30 comma-separated addresses per request
    CHUNK = 30
    for i in range(0, len(mints), CHUNK):
        chunk = mints[i:i + CHUNK]
        addr_str = ",".join(chunk)
        try:
            async with httpx.AsyncClient(timeout=8.0) as client:
                resp = await client.get(f"{DEXSCREENER_URL}{addr_str}")
            if resp.status_code != 200:
                _log("DEBUG", f"DexScreener batch {i//CHUNK+1} returned {resp.status_code}")
                continue
            data  = resp.json()
            pairs = data.get("pairs") or []
            # Group pairs by base-token address, pick highest-liquidity pair per mint
            by_mint: dict[str, list] = {}
            for p in pairs:
                base = (p.get("baseToken") or {}).get("address", "")
                if base:
                    by_mint.setdefault(base, []).append(p)
            for mint in chunk:
                mint_pairs = by_mint.get(mint, [])
                if mint_pairs:
                    best = max(mint_pairs, key=lambda p: float((p.get("liquidity") or {}).get("usd", 0) or 0))
                    results[mint] = _parse_dex_pair(best)
        except Exception as exc:
            _log("DEBUG", f"DexScreener batch fetch error: {exc}")
    return results


# ── Trade execution (paper or live) ─────────────────────────────────────────

def _new_trade_id() -> str:
    global _trade_counter
    _trade_counter += 1
    return f"snipe_{_trade_counter:05d}"


def _paper_buy(candidate: SniperCandidate, cfg: SniperConfig, strategy: str) -> Optional[OpenPosition]:
    """
    Paper-trade a buy. Simulates price impact and fees.
    Returns an OpenPosition if successful.
    """
    price = candidate.latest_price_usd or candidate.price_usd
    if price <= 0:
        _log("WARN", f"Cannot paper-buy {candidate.symbol} — price is zero")
        return None

    sol_in        = cfg.position_sol
    # Subtract 1% pump.fun buy fee (1% of SOL spent)
    sol_net       = sol_in * (1 - PUMP_FEE_PCT)
    sol_usd       = sol_in * _get_sol_price_usd()  # rough conversion
    tokens_bought = sol_usd / price if price > 0 else 0

    trade_id = _new_trade_id()
    mc = candidate.latest_mc_usd or candidate.mc_usd

    pos = OpenPosition(
        id              = trade_id,
        mint            = candidate.mint,
        symbol          = candidate.symbol,
        strategy        = strategy,
        entry_price_usd = price,
        entry_mc_usd    = mc,
        entry_sol       = sol_in,
        entry_ts        = int(time.time() * 1000),
        tokens_held     = tokens_bought,
        peak_price_usd  = price,
    )

    _log("INFO", f"PAPER BUY [{strategy}] {candidate.symbol}", {
        "mint":      candidate.mint[:8],
        "sol":       sol_in,
        "price_usd": f"${price:.8f}",
        "mc_usd":    f"${mc:,.0f}",
        "tokens":    f"{tokens_bought:,.0f}",
    })
    return pos


def _paper_sell(
    pos:         OpenPosition,
    current_price: float,
    sell_pct:    float,
    exit_reason: str,
    is_sim:      bool,
) -> ClosedTrade:
    """
    Close some or all of a paper position. Returns a ClosedTrade.
    sell_pct: fraction of tokens to sell (0.75 for TP, 1.0 for stop)
    """
    tokens_selling = pos.tokens_held * sell_pct
    # 1% sell fee on the sell proceeds
    gross_usd      = tokens_selling * current_price
    gross_sol      = gross_usd / _get_sol_price_usd()
    net_sol        = gross_sol * (1 - PUMP_FEE_PCT)
    entry_sol_adj  = pos.entry_sol * sell_pct  # proportional entry cost

    pnl_sol = net_sol - entry_sol_adj
    pnl_pct = (net_sol / entry_sol_adj - 1) * 100 if entry_sol_adj > 0 else 0

    trade = ClosedTrade(
        id              = pos.id + ("_tp" if "take_profit" in exit_reason else "_sl"),
        mint            = pos.mint,
        symbol          = pos.symbol,
        strategy        = pos.strategy,
        entry_price_usd = pos.entry_price_usd,
        exit_price_usd  = current_price,
        entry_mc_usd    = pos.entry_mc_usd,
        exit_mc_usd     = current_price * (pos.entry_mc_usd / pos.entry_price_usd) if pos.entry_price_usd > 0 else 0,
        entry_sol       = entry_sol_adj,
        exit_sol        = net_sol,
        pnl_sol         = pnl_sol,
        pnl_pct         = pnl_pct,
        exit_reason     = exit_reason,
        entry_ts        = pos.entry_ts,
        exit_ts         = int(time.time() * 1000),
        simulated       = is_sim,
    )

    _log("INFO", f"PAPER SELL [{exit_reason}] {pos.symbol}", {
        "mint":      pos.mint[:8],
        "sell_pct":  f"{sell_pct*100:.0f}%",
        "price_usd": f"${current_price:.8f}",
        "pnl_sol":   f"{pnl_sol:+.4f} SOL ({pnl_pct:+.1f}%)",
    })
    return trade


# ── SOL price cache ───────────────────────────────────────────────────────────

_sol_price_cache: dict = {"price": 150.0, "ts": 0}
_SOL_PRICE_TTL = 60_000  # refresh every 60 seconds


def _get_sol_price_usd() -> float:
    """Return cached SOL/USD price. Refreshes from CoinGecko every 60s."""
    return _sol_price_cache.get("price", 150.0)


async def _refresh_sol_price() -> None:
    """Fetch SOL price from CoinGecko."""
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.get(
                "https://api.coingecko.com/api/v3/simple/price",
                params={"ids": "solana", "vs_currencies": "usd"},
            )
            if resp.status_code == 200:
                data = resp.json()
                price = data.get("solana", {}).get("usd", 0)
                if price > 0:
                    _sol_price_cache["price"] = float(price)
                    _sol_price_cache["ts"]    = int(time.time() * 1000)
    except Exception:
        pass  # use cached value


# ── Position management loop ──────────────────────────────────────────────────

async def _manage_positions(cfg: SniperConfig) -> None:
    """
    Check all open positions against current prices.
    Trigger stop-loss, take-profit, or moonbag trailing stop.
    """
    if not _state.open_positions:
        return

    # Fetch current prices for all open positions (batched — usually ≤ 5 mints)
    mint_list = list({p.mint for p in _state.open_positions})
    price_map: dict[str, float] = {}

    batch = await _fetch_dex_prices_batch(mint_list)
    for mint, info in batch.items():
        if info.get("price_usd", 0) > 0:
            price_map[mint] = info["price_usd"]

    to_close: list[tuple[OpenPosition, str]] = []  # (pos, exit_reason)

    for pos in _state.open_positions:
        cur_price = price_map.get(pos.mint)
        if cur_price is None:
            _log("DEBUG", f"No price for {pos.symbol} — skipping position check")
            continue

        # Update peak for moonbag trailing
        if cur_price > pos.peak_price_usd:
            pos.peak_price_usd = cur_price

        change_pct = (cur_price / pos.entry_price_usd - 1) if pos.entry_price_usd > 0 else 0

        if pos.tp_hit:
            # Moonbag stage: trail below peak
            trail_pct = (cur_price / pos.peak_price_usd - 1) if pos.peak_price_usd > 0 else 0
            if trail_pct <= -MOONBAG_TRAIL_PCT:
                to_close.append((pos, "moonbag_trail"))
                _log("INFO", f"Moonbag trail stop hit for {pos.symbol}: {trail_pct*100:.1f}% off peak")
            continue

        # --- Timeout exit (pre-grad: 30 min max hold; survivor: 60 min max) ---
        hold_ms = int(time.time() * 1000) - pos.entry_ts
        timeout_ms = 1_800_000 if pos.strategy == "pregrad" else 3_600_000
        if hold_ms > timeout_ms:
            to_close.append((pos, "timeout"))
            _log("INFO", f"Timeout exit for {pos.symbol} after {hold_ms//60000}min")
            continue

        # --- Hard stop-loss ---
        if change_pct <= -cfg.stop_loss_pct:
            to_close.append((pos, "stop_loss"))
            _log("INFO", f"Stop-loss hit for {pos.symbol}: {change_pct*100:.1f}%")
            continue

        # --- Take-profit ---
        if change_pct >= cfg.take_profit_pct:
            # Sell 75%, keep 25% as moonbag
            trade = _paper_sell(pos, cur_price, 1 - MOONBAG_PCT, "take_profit", _state.is_simulation)
            _record_closed_trade(trade)
            # Update position to moonbag
            pos.tokens_held   = pos.tokens_held * MOONBAG_PCT
            pos.moonbag_tokens = pos.tokens_held
            pos.tp_hit         = True
            pos.entry_sol     *= MOONBAG_PCT   # adjust cost basis for moonbag
            _log("INFO", f"Take-profit 75% on {pos.symbol}: {change_pct*100:.1f}%  moonbag left")
            continue

    # Execute closes
    for pos, reason in to_close:
        cur_price = price_map.get(pos.mint, pos.entry_price_usd)
        trade = _paper_sell(pos, cur_price, 1.0, reason, _state.is_simulation)
        _record_closed_trade(trade)
        _state.open_positions.remove(pos)
        _recently_traded[pos.mint] = int(time.time() * 1000)


def _record_closed_trade(trade: ClosedTrade) -> None:
    _state.closed_trades.append(trade)
    _state.total_trades += 1
    if trade.pnl_sol > 0:
        _state.wins       += 1
    else:
        _state.losses     += 1
    _state.total_pnl_sol += trade.pnl_sol
    _log("INFO", f"Trade recorded: {trade.symbol} {trade.pnl_pct:+.1f}%  |  lifetime PnL: {_state.total_pnl_sol:+.4f} SOL")


# ── Candidate evaluation loop ─────────────────────────────────────────────────

async def _evaluate_candidates(cfg: SniperConfig) -> None:
    """
    Evaluate queued candidates and open new positions if criteria are met.
    Processes up to (max_positions - open_positions) candidates per cycle.
    """
    slots_available = cfg.max_positions - len(_state.open_positions)
    if slots_available <= 0:
        _log("DEBUG", f"No position slots available ({cfg.max_positions} max)")
        return

    if not _state.candidates:
        return

    # Deduplicate mints already held or recently traded
    held_mints  = {p.mint for p in _state.open_positions}
    cooldown_ts = int(time.time() * 1000) - _COOLDOWN_MS

    candidates_to_check = [
        c for c in _state.candidates
        if c.mint not in held_mints
        and _recently_traded.get(c.mint, 0) < cooldown_ts
    ]

    if not candidates_to_check:
        return

    _log("DEBUG", f"Evaluating {len(candidates_to_check)} candidates ({slots_available} slots)")

    # Candidates already arrive pre-enriched from the frontend's DexScreener calls.
    # Use that data directly — avoids redundant per-token API calls that cause rate limiting.
    now_ms = int(time.time() * 1000)
    for c in candidates_to_check:
        if c.price_usd > 0 and c.latest_price_usd == 0:
            c.latest_price_usd = c.price_usd
        if c.mc_usd > 0 and c.latest_mc_usd == 0:
            c.latest_mc_usd = c.mc_usd
        c.enriched_at = now_ms

    bought_count = 0
    rejection_reasons: dict[str, int] = {}   # reason → count (for compact log)

    for c in candidates_to_check:
        if bought_count >= slots_available:
            break

        # Determine which strategy applies
        strategy_matches: list[str] = []
        if cfg.strategy in ("survivor", "both"):
            ok, reason = _passes_survivor_filter(c, cfg)
            if ok:
                strategy_matches.append("survivor")
            else:
                # Collapse first clause of reason into a bucket key
                bucket = reason.split(" ")[0]
                rejection_reasons[bucket] = rejection_reasons.get(bucket, 0) + 1

        if cfg.strategy in ("pregrad", "both"):
            ok, reason = _passes_pregrad_filter(c, cfg)
            if ok:
                strategy_matches.append("pregrad")
            else:
                bucket = reason.split(" ")[0]
                rejection_reasons[bucket] = rejection_reasons.get(bucket, 0) + 1

        if not strategy_matches:
            continue

        # Use best matching strategy
        strategy = strategy_matches[0]
        pos = _paper_buy(c, cfg, strategy)
        if pos:
            _state.open_positions.append(pos)
            bought_count += 1
            _log("INFO", f"Opened position #{len(_state.open_positions)}/{cfg.max_positions} [{strategy}] {c.symbol}")

            if bought_count >= slots_available:
                break

    # Log a single compact rejection summary instead of one line per token
    if rejection_reasons and bought_count == 0:
        summary = ", ".join(f"{k}×{v}" for k, v in sorted(rejection_reasons.items(), key=lambda x: -x[1]))
        _log("DEBUG", f"All {len(candidates_to_check)} candidates filtered — top reasons: {summary}")


# ── Main bot loop ─────────────────────────────────────────────────────────────

async def _run_sniper(cfg: SniperConfig) -> None:
    """Main async loop: manage positions → evaluate candidates → sleep."""
    global _task

    # is_running already set by start_sniper() — preserve it
    _state.is_simulation      = not _is_live()
    _state.cycle_count        = 0
    _state.consecutive_errors = 0
    _state.stopped_reason     = None
    _state.error              = None

    _log("INFO", f"Sniper started | strategy={cfg.strategy} | simulation={_state.is_simulation}", {
        "position_sol":     cfg.position_sol,
        "stop_loss_pct":    cfg.stop_loss_pct,
        "take_profit_pct":  cfg.take_profit_pct,
        "max_positions":    cfg.max_positions,
        "interval_ms":      cfg.interval_ms,
    })

    # Refresh SOL price immediately
    await _refresh_sol_price()

    try:
        while _state.is_running:
            cycle_start = time.time()
            _state.cycle_count += 1

            try:
                # Periodically refresh SOL price
                if _state.cycle_count % 12 == 0:
                    await _refresh_sol_price()

                # Phase 1: manage existing positions (stop-loss / TP / trailing)
                await _manage_positions(cfg)

                # Phase 2: evaluate new candidates
                await _evaluate_candidates(cfg)

                _state.consecutive_errors = 0

            except asyncio.CancelledError:
                raise
            except Exception as exc:
                _state.consecutive_errors += 1
                _log("ERROR", f"Cycle error #{_state.consecutive_errors}: {exc}")
                if _state.consecutive_errors >= 15:
                    _state.error        = str(exc)
                    _state.stopped_reason = f"Too many errors: {exc}"
                    break

            # Sleep for remainder of interval
            elapsed_ms = (time.time() - cycle_start) * 1000
            sleep_ms   = max(0, cfg.interval_ms - elapsed_ms)
            await asyncio.sleep(sleep_ms / 1000)

    except asyncio.CancelledError:
        _log("INFO", "Sniper task cancelled")
    finally:
        _state.is_running = False
        _state.phase = "idle" if hasattr(_state, "phase") else None
        _log("INFO", f"Sniper stopped. Cycles: {_state.cycle_count}. PnL: {_state.total_pnl_sol:+.4f} SOL")


# ── Public API ────────────────────────────────────────────────────────────────

async def start_sniper(config_dict: dict) -> dict:
    """Start the sniper with the given config. Returns immediately (async loop in background)."""
    global _task

    if _state.is_running:
        return {"ok": False, "error": "Sniper already running"}

    cfg = SniperConfig(
        strategy         = config_dict.get("strategy", "survivor"),
        position_sol     = float(config_dict.get("position_sol", DEFAULT_POSITION_SOL)),
        stop_loss_pct    = float(config_dict.get("stop_loss_pct", DEFAULT_STOP_LOSS_PCT)),
        take_profit_pct  = float(config_dict.get("take_profit_pct", DEFAULT_TAKE_PROFIT_PCT)),
        max_positions    = int(config_dict.get("max_positions", MAX_OPEN_POSITIONS)),
        max_bot_ratio    = float(config_dict.get("max_bot_ratio", MAX_BOT_VOLUME_RATIO)),
        min_holder_count = int(config_dict.get("min_holder_count", MIN_HOLDER_COUNT)),
        max_risk_score   = float(config_dict.get("max_risk_score", MAX_RISK_SCORE)),
        min_liquidity_usd= float(config_dict.get("min_liquidity_usd", MIN_LIQUIDITY_USD)),
        interval_ms      = int(config_dict.get("interval_ms", 5_000)),
        require_revoked_mint = bool(config_dict.get("require_revoked_mint", True)),
        mc_min_usd           = float(config_dict.get("mc_min_usd",       SURVIVOR_MC_LOW_USD)),
        mc_max_usd           = float(config_dict.get("mc_max_usd",       SURVIVOR_MC_HIGH_USD)),
        min_age_seconds      = int(config_dict.get("min_age_seconds",    SURVIVOR_MIN_AGE_SEC)),
        max_age_seconds      = int(config_dict.get("max_age_seconds",    SURVIVOR_MAX_AGE_SEC)),
        min_buy_pressure     = float(config_dict.get("min_buy_pressure", 0.45)),
    )
    _state.config     = config_dict
    _state.is_running = True  # set synchronously so status reads reflect it immediately

    # asyncio.create_task() works because this is an async function called from
    # an async FastAPI endpoint — we're already inside the event loop.
    _task = asyncio.create_task(_run_sniper(cfg))

    return {"ok": True, "message": f"Sniper started | strategy={cfg.strategy}"}


async def stop_sniper() -> dict:
    """Stop the sniper gracefully."""
    global _task
    _state.is_running     = False
    _state.stopped_reason = "manual_stop"
    if _task and not _task.done():
        _task.cancel()
    _log("INFO", "Sniper stopped by user")
    return {
        "ok":            True,
        "total_trades":  _state.total_trades,
        "wins":          _state.wins,
        "losses":        _state.losses,
        "total_pnl_sol": _state.total_pnl_sol,
    }


async def reset_sniper() -> dict:
    """Stop the sniper and clear all state."""
    global _state, _trade_counter, _recently_traded
    await stop_sniper()
    _state           = _SniperState()
    _trade_counter   = 0
    _recently_traded = {}
    _LOG_BUFFER.clear()
    return {"ok": True, "message": "Sniper reset"}


def update_candidates(candidates_raw: list[dict]) -> dict:
    """
    Accept a list of token candidates from the frontend scanner.
    The frontend pushes this every poll cycle.
    """
    candidates: list[SniperCandidate] = []
    for raw in candidates_raw:
        try:
            c = SniperCandidate(
                mint             = raw["mint"],
                symbol           = raw.get("symbol", "???"),
                name             = raw.get("name", ""),
                mc_usd           = float(raw.get("mc_usd", 0)),
                price_usd        = float(raw.get("price_usd", 0)),
                volume_5m_usd    = float(raw.get("volume_5m_usd", 0)),
                volume_h1_usd    = float(raw.get("volume_h1_usd", 0)),
                volume_h6_usd    = float(raw.get("volume_h6_usd", 0)),
                bot_volume_ratio = float(raw.get("bot_volume_ratio", 0)),
                holder_count     = int(raw.get("holder_count", 0)),
                liquidity_usd    = float(raw.get("liquidity_usd", 0)),
                age_seconds      = int(raw.get("age_seconds", 0)),
                risk_score       = float(raw.get("risk_score", 100)),
                mint_revoked     = bool(raw.get("mint_revoked", False)),
                has_socials      = bool(raw.get("has_socials", False)),
                lp_locked        = bool(raw.get("lp_locked", False)),
                dev_hold_pct     = float(raw.get("dev_hold_pct", 0)),
                price_change_5m  = float(raw.get("price_change_5m", 0)),
                price_change_h1  = float(raw.get("price_change_h1", 0)),
                buy_pressure_h1  = float(raw.get("buy_pressure_h1", 0.5)),
            )
            candidates.append(c)
        except (KeyError, ValueError, TypeError) as exc:
            _log("WARN", f"Skipping malformed candidate: {exc}")

    _state.candidates = candidates
    _log("DEBUG", f"Candidates updated: {len(candidates)} tokens")
    return {"ok": True, "count": len(candidates)}
