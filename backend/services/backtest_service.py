"""
backtest_service.py
-------------------
Paper-trading backtest engine.
Adapted from TradingAgent/simulate.py.

Fetches OHLCV data and runs the current strategy (strategy_service.get_signal)
against it in a rolling hourly loop.

Supports configurable parameters (initial balance, position size, stop-loss,
slippage, fees), buy-and-hold baseline comparison, walk-forward split, and
returns portfolio value timeseries for equity curve charting.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .birdeye_client import get_ohlcv

# ── Config ─────────────────────────────────────────────────────────────────


@dataclass
class BacktestConfig:
    initial_balance: float = 10.0
    max_position_size: float = 0.25   # max 25% of portfolio per trade
    stop_loss_pct: float = 0.10       # 10% hard stop-loss
    base_slippage_pct: float = 0.005  # 0.5% base slippage (minimum)
    slippage_pct: float = 0.01        # 1% legacy fallback (used when no volume data)
    fee_pct: float = 0.0025           # 0.25% per leg (matches Jupiter)
    market_impact_coeff: float = 0.1  # market impact = coeff * sqrt(trade_usd / volume)


DEFAULT_CONFIG = BacktestConfig()


def _estimate_slippage(
    trade_sol: float,
    current_price: float,
    volume_for_candle: float,
    cfg: BacktestConfig,
) -> float:
    """Estimate realistic slippage as a function of trade size relative to volume.

    Returns a fraction (e.g. 0.015 for 1.5% slippage).

    Model: base_slippage + market_impact_coeff * sqrt(trade_usd / candle_volume)
    - Tiny trades in high-volume tokens → ~base_slippage (0.5%)
    - Large trades in low-volume tokens → can exceed 5%
    - Capped at 15% to avoid unrealistic extreme values
    """
    trade_usd = trade_sol * current_price
    if volume_for_candle > 0:
        participation_rate = trade_usd / volume_for_candle
        market_impact = cfg.market_impact_coeff * (participation_rate ** 0.5)
        slippage = cfg.base_slippage_pct + market_impact
    else:
        # No volume data — fall back to legacy fixed slippage
        slippage = cfg.slippage_pct
    return min(slippage, 0.15)


def fetch_ohlcv_data(tokens: list[str], lookback_hours: int = 168) -> dict:
    """Fetch OHLCV data for all tokens. Returns {token: DataFrame}."""
    ohlcv_data: dict = {}
    for token in tokens:
        df = get_ohlcv(token, lookback_hours=lookback_hours)
        if not df.empty:
            ohlcv_data[token] = df
        else:
            print(f"[backtest] No OHLCV data for {token[:8]}…")
    return ohlcv_data


def run_backtest(
    tokens: list[str],
    lookback_hours: int = 168,
    config: BacktestConfig | None = None,
    preloaded_ohlcv: dict | None = None,
) -> dict:
    """Fetch OHLCV data for *tokens* and simulate the current strategy.

    Returns a metrics dict.  If data source returns no data, returns an error dict.
    Pass *preloaded_ohlcv* to skip fetching (useful for optimizer loops).
    """
    from .strategy_service import get_signal  # imported here to avoid circular

    cfg = config or DEFAULT_CONFIG

    if preloaded_ohlcv is not None:
        ohlcv_data = preloaded_ohlcv
    else:
        ohlcv_data = fetch_ohlcv_data(tokens, lookback_hours)

    if not ohlcv_data:
        return {"error": "No OHLCV data fetched. Check that the backend can reach GeckoTerminal."}

    wallet_data = {t: {} for t in tokens}
    social_data = {t: {"mention_count": 0, "sentiment": 0.0} for t in tokens}

    result = _simulate(ohlcv_data, wallet_data, social_data, get_signal, cfg)

    # Compute buy-and-hold baseline
    baseline = _compute_buy_and_hold(ohlcv_data, cfg.initial_balance)
    result["baseline_return_pct"] = baseline["return_pct"]
    result["baseline_portfolio_values"] = baseline["portfolio_values"]

    return result


def run_backtest_split(
    tokens: list[str],
    lookback_hours: int = 168,
    train_pct: float = 0.7,
    config: BacktestConfig | None = None,
) -> dict:
    """Fetch OHLCV once, split into train/validation, backtest both.

    Returns {"in_sample": metrics, "out_of_sample": metrics}.
    """
    from .strategy_service import get_signal

    cfg = config or DEFAULT_CONFIG
    ohlcv_data: dict = {}
    for token in tokens:
        df = get_ohlcv(token, lookback_hours=lookback_hours)
        if not df.empty:
            ohlcv_data[token] = df

    if not ohlcv_data:
        return {"error": "No OHLCV data fetched."}

    wallet_data = {t: {} for t in tokens}
    social_data = {t: {"mention_count": 0, "sentiment": 0.0} for t in tokens}

    # Split each token's data at the train_pct mark
    train_data: dict = {}
    val_data: dict = {}
    for token, df in ohlcv_data.items():
        split_idx = int(len(df) * train_pct)
        if split_idx < 10 or (len(df) - split_idx) < 24:
            # Not enough data for meaningful split — use all for training
            train_data[token] = df
            continue
        train_data[token] = df.iloc[:split_idx].reset_index(drop=True)
        val_data[token] = df.iloc[split_idx:].reset_index(drop=True)

    in_sample = _simulate(train_data, wallet_data, social_data, get_signal, cfg)
    in_sample_baseline = _compute_buy_and_hold(train_data, cfg.initial_balance)
    in_sample["baseline_return_pct"] = in_sample_baseline["return_pct"]
    in_sample["baseline_portfolio_values"] = in_sample_baseline["portfolio_values"]

    if val_data:
        out_of_sample = _simulate(val_data, wallet_data, social_data, get_signal, cfg)
        oos_baseline = _compute_buy_and_hold(val_data, cfg.initial_balance)
        out_of_sample["baseline_return_pct"] = oos_baseline["return_pct"]
        out_of_sample["baseline_portfolio_values"] = oos_baseline["portfolio_values"]
    else:
        out_of_sample = {"error": "Insufficient data for out-of-sample split."}

    return {"in_sample": in_sample, "out_of_sample": out_of_sample}


# ── Simulation ─────────────────────────────────────────────────────────────


def _simulate(
    ohlcv_data: dict,
    wallet_data: dict,
    social_data: dict,
    get_signal,
    cfg: BacktestConfig,
) -> dict:
    sol_balance = cfg.initial_balance
    positions: dict = {}
    trade_log: list = []
    portfolio_values: list = []
    timestamps: list = []

    all_timestamps = sorted(set(
        ts
        for df in ohlcv_data.values()
        for ts in df["timestamp"].tolist()
    ))

    for ts in all_timestamps:
        # ── Mark-to-market ───────────────────────────────────────────────
        pv = sol_balance
        for token, pos in positions.items():
            df = ohlcv_data.get(token)
            if df is None or df.empty:
                continue
            row = df[df["timestamp"] <= ts]
            if not row.empty:
                pv += pos["quantity"] * float(row.iloc[-1]["close"])
        portfolio_values.append(pv)
        timestamps.append(ts)

        # ── Stop-loss check ──────────────────────────────────────────────
        for token in list(positions.keys()):
            df = ohlcv_data.get(token)
            if df is None or df.empty:
                continue
            row = df[df["timestamp"] <= ts]
            if row.empty:
                continue
            current_price = float(row.iloc[-1]["close"])
            candle_volume = float(row.iloc[-1].get("volume", 0)) if "volume" in row.columns else 0.0
            pos = positions[token]
            loss_pct = (current_price - pos["avg_price"]) / pos["avg_price"]
            if loss_pct < -cfg.stop_loss_pct:
                sell_sol_value = pos["quantity"] * current_price
                slippage = _estimate_slippage(sell_sol_value, current_price, candle_volume, cfg)
                friction = slippage + cfg.fee_pct
                effective_price = current_price * (1 - friction)
                proceeds = pos["quantity"] * effective_price
                sol_balance += proceeds
                trade_log.append({
                    "type": "sell_stop_loss",
                    "token": token,
                    "price": current_price,
                    "slippage_pct": round(slippage * 100, 4),
                    "pnl_pct": round(loss_pct * 100, 4),
                    "timestamp": ts,
                })
                del positions[token]

        # ── Signals ──────────────────────────────────────────────────────
        for token, df in ohlcv_data.items():
            history = df[df["timestamp"] <= ts]
            if len(history) < 2:
                continue
            future = df[df["timestamp"] > ts]
            if future.empty:
                continue
            next_open = float(future.iloc[0]["open"])
            next_ts   = int(future.iloc[0]["timestamp"])
            candle_volume = float(future.iloc[0].get("volume", 0)) if "volume" in future.columns else 0.0

            token_wallet = {token: wallet_data.get(token, {})}
            token_social = {token: social_data.get(token, {"mention_count": 0, "sentiment": 0.0})}

            try:
                signal = get_signal(history.copy(), token_wallet, token_social)
            except Exception:
                continue

            action = signal.get("action", "hold")
            size   = min(float(signal.get("size", 0.0)), cfg.max_position_size)

            if action == "buy" and token not in positions and sol_balance > 0.01:
                spend_sol = sol_balance * size
                if spend_sol < 0.001:
                    continue
                slippage = _estimate_slippage(spend_sol, next_open, candle_volume, cfg)
                friction = slippage + cfg.fee_pct
                effective_price = next_open * (1 + friction)
                quantity    = spend_sol / effective_price
                sol_balance -= spend_sol
                positions[token] = {
                    "quantity":   quantity,
                    "avg_price":  next_open,
                    "entry_time": next_ts,
                }
                trade_log.append({
                    "type":       "buy",
                    "token":      token,
                    "price":      next_open,
                    "spent_sol":  round(spend_sol, 6),
                    "slippage_pct": round(slippage * 100, 4),
                    "reason":     signal.get("reason", ""),
                    "timestamp":  next_ts,
                })

            elif action == "sell" and token in positions:
                pos       = positions[token]
                sell_qty  = pos["quantity"] * size
                sell_sol_value = sell_qty * next_open
                slippage = _estimate_slippage(sell_sol_value, next_open, candle_volume, cfg)
                friction = slippage + cfg.fee_pct
                effective_price = next_open * (1 - friction)
                proceeds  = sell_qty * effective_price
                pnl_pct   = (next_open - pos["avg_price"]) / pos["avg_price"] * 100
                sol_balance += proceeds
                trade_log.append({
                    "type":      "sell",
                    "token":     token,
                    "price":     next_open,
                    "pnl_pct":   round(pnl_pct, 4),
                    "slippage_pct": round(slippage * 100, 4),
                    "reason":    signal.get("reason", ""),
                    "timestamp": next_ts,
                })
                if size >= 1.0:
                    del positions[token]
                else:
                    positions[token]["quantity"] -= sell_qty

    # ── Close remaining positions ────────────────────────────────────────
    for token, pos in positions.items():
        df = ohlcv_data.get(token)
        if df is None or df.empty:
            continue
        last_price = float(df.iloc[-1]["close"])
        candle_volume = float(df.iloc[-1].get("volume", 0)) if "volume" in df.columns else 0.0
        sell_sol_value = pos["quantity"] * last_price
        slippage = _estimate_slippage(sell_sol_value, last_price, candle_volume, cfg)
        friction = slippage + cfg.fee_pct
        effective_price = last_price * (1 - friction)
        proceeds   = pos["quantity"] * effective_price
        pnl_pct    = (last_price - pos["avg_price"]) / pos["avg_price"] * 100
        sol_balance += proceeds
        trade_log.append({
            "type":      "close_eod",
            "token":     token,
            "price":     last_price,
            "pnl_pct":   round(pnl_pct, 4),
            "slippage_pct": round(slippage * 100, 4),
            "timestamp": all_timestamps[-1] if all_timestamps else 0,
        })

    return _compute_metrics(cfg.initial_balance, sol_balance, portfolio_values, timestamps, trade_log)


# ── Buy-and-hold baseline ─────────────────────────────────────────────────


def _compute_buy_and_hold(ohlcv_data: dict, initial_balance: float) -> dict:
    """Simulate equal-weight buy-and-hold across all tokens."""
    if not ohlcv_data:
        return {"return_pct": 0.0, "portfolio_values": []}

    all_timestamps = sorted(set(
        ts for df in ohlcv_data.values() for ts in df["timestamp"].tolist()
    ))
    if not all_timestamps:
        return {"return_pct": 0.0, "portfolio_values": []}

    # Equal-weight buy at first available price for each token
    per_token_alloc = initial_balance / len(ohlcv_data)
    holdings: dict = {}
    for token, df in ohlcv_data.items():
        if df.empty:
            continue
        first_price = float(df.iloc[0]["open"])
        if first_price > 0:
            holdings[token] = per_token_alloc / first_price
        else:
            holdings[token] = 0

    portfolio_values: list[float] = []
    for ts in all_timestamps:
        pv = 0.0
        for token, qty in holdings.items():
            df = ohlcv_data.get(token)
            if df is None or df.empty:
                continue
            row = df[df["timestamp"] <= ts]
            if not row.empty:
                pv += qty * float(row.iloc[-1]["close"])
        portfolio_values.append(pv)

    final_value = portfolio_values[-1] if portfolio_values else initial_balance
    return_pct = (final_value - initial_balance) / initial_balance * 100

    return {"return_pct": round(return_pct, 4), "portfolio_values": portfolio_values}


# ── Metrics ────────────────────────────────────────────────────────────────


def _compute_metrics(
    initial: float,
    final: float,
    portfolio_values: list,
    timestamps: list,
    trade_log: list,
) -> dict:
    total_return_pct = (final - initial) / initial * 100

    pv = np.array(portfolio_values)
    if len(pv) > 1:
        returns = np.diff(pv) / (pv[:-1] + 1e-9)
        sharpe  = float(np.mean(returns) / (np.std(returns) + 1e-9)) * np.sqrt(8760)
    else:
        sharpe = 0.0

    if len(pv) > 0:
        peak        = np.maximum.accumulate(pv)
        drawdown    = (pv - peak) / (peak + 1e-9)
        max_drawdown = float(np.min(drawdown) * 100)
    else:
        max_drawdown = 0.0

    closed   = [t for t in trade_log if t.get("pnl_pct") is not None]
    win_rate = sum(1 for t in closed if t["pnl_pct"] > 0) / len(closed) if closed else 0.0

    return {
        "total_return_pct":  round(total_return_pct, 4),
        "final_balance_sol": round(final, 6),
        "sharpe_ratio":      round(float(sharpe), 4),
        "max_drawdown_pct":  round(max_drawdown, 4),
        "win_rate":          round(win_rate, 4),
        "num_trades":        len(trade_log),
        "num_closed_trades": len(closed),
        "trade_log":         trade_log,
        "portfolio_values":  [round(v, 6) for v in portfolio_values],
        "timestamps":        timestamps,
    }
