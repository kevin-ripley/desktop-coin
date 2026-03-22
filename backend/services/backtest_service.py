"""
backtest_service.py
-------------------
Paper-trading backtest engine.
Adapted from TradingAgent/simulate.py.

Fetches Birdeye OHLCV data and runs the current strategy (strategy_service.get_signal)
against it in a rolling hourly loop.
"""

from __future__ import annotations

import numpy as np

from .birdeye_client import get_ohlcv

INITIAL_BALANCE_SOL = 10.0
MAX_POSITION_SIZE   = 0.25   # max 25% of portfolio per trade
STOP_LOSS_PCT       = 0.10   # 10% hard stop-loss


def run_backtest(tokens: list[str], lookback_hours: int = 168) -> dict:
    """Fetch OHLCV data for *tokens* and simulate the current strategy.

    Returns a metrics dict.  If Birdeye returns no data, returns an error dict.
    """
    from .strategy_service import get_signal  # imported here to avoid circular

    ohlcv_data: dict = {}
    for token in tokens:
        df = get_ohlcv(token, lookback_hours=lookback_hours)
        if not df.empty:
            ohlcv_data[token] = df
        else:
            print(f"[backtest] No OHLCV data for {token[:8]}…")

    if not ohlcv_data:
        return {"error": "No OHLCV data fetched. Check BIRDEYE_API_KEY in .env."}

    wallet_data = {t: {} for t in tokens}
    social_data = {t: {"mention_count": 0, "sentiment": 0.0} for t in tokens}

    return _simulate(ohlcv_data, wallet_data, social_data, get_signal)


def _simulate(ohlcv_data: dict, wallet_data: dict, social_data: dict, get_signal) -> dict:
    sol_balance     = INITIAL_BALANCE_SOL
    positions: dict = {}
    trade_log: list = []
    portfolio_values: list = []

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

        # ── Stop-loss check ──────────────────────────────────────────────
        for token in list(positions.keys()):
            df = ohlcv_data.get(token)
            if df is None or df.empty:
                continue
            row = df[df["timestamp"] <= ts]
            if row.empty:
                continue
            current_price = float(row.iloc[-1]["close"])
            pos = positions[token]
            loss_pct = (current_price - pos["avg_price"]) / pos["avg_price"]
            if loss_pct < -STOP_LOSS_PCT:
                proceeds = pos["quantity"] * current_price
                sol_balance += proceeds
                trade_log.append({
                    "type": "sell_stop_loss",
                    "token": token,
                    "price": current_price,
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

            token_wallet = {token: wallet_data.get(token, {})}
            token_social = {token: social_data.get(token, {"mention_count": 0, "sentiment": 0.0})}

            try:
                signal = get_signal(history.copy(), token_wallet, token_social)
            except Exception:
                continue

            action = signal.get("action", "hold")
            size   = min(float(signal.get("size", 0.0)), MAX_POSITION_SIZE)

            if action == "buy" and token not in positions and sol_balance > 0.01:
                spend_sol = sol_balance * size
                if spend_sol < 0.001:
                    continue
                quantity    = spend_sol / next_open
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
                    "reason":     signal.get("reason", ""),
                    "timestamp":  next_ts,
                })

            elif action == "sell" and token in positions:
                pos       = positions[token]
                sell_qty  = pos["quantity"] * size
                proceeds  = sell_qty * next_open
                pnl_pct   = (next_open - pos["avg_price"]) / pos["avg_price"] * 100
                sol_balance += proceeds
                trade_log.append({
                    "type":      "sell",
                    "token":     token,
                    "price":     next_open,
                    "pnl_pct":   round(pnl_pct, 4),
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
        proceeds   = pos["quantity"] * last_price
        pnl_pct    = (last_price - pos["avg_price"]) / pos["avg_price"] * 100
        sol_balance += proceeds
        trade_log.append({
            "type":      "close_eod",
            "token":     token,
            "price":     last_price,
            "pnl_pct":   round(pnl_pct, 4),
            "timestamp": all_timestamps[-1] if all_timestamps else 0,
        })

    return _compute_metrics(INITIAL_BALANCE_SOL, sol_balance, portfolio_values, trade_log)


def _compute_metrics(
    initial: float,
    final: float,
    portfolio_values: list,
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
    }
