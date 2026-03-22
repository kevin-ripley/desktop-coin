"""Current trading strategy — managed by the Strategy Lab optimizer.

This file is rewritten by the AI optimizer each iteration.
DO NOT change the get_signal() signature.
"""

import numpy as np
import pandas as pd


def get_signal(df, wallet_data=None, social_data=None):
    """
    Args:
        df:          DataFrame with [timestamp, open, high, low, close, volume] — 1H candles
        wallet_data: {token_address: {...}} from smart money wallets
        social_data: {token_address: {"mention_count": int, "sentiment": float}}

    Returns:
        {"action": "buy" | "sell" | "hold", "size": 0.0-1.0, "reason": str}
    """
    if len(df) < 24:
        return {"action": "hold", "size": 0.0, "reason": "Insufficient history"}

    close  = df["close"].values
    volume = df["volume"].values

    ma20         = np.mean(close[-20:])
    current      = close[-1]
    prev         = close[-2]
    avg_vol      = np.mean(volume[-20:])
    cur_vol      = volume[-1]
    price_above  = current > ma20
    vol_surge    = cur_vol > avg_vol * 1.5
    rising       = current > prev

    # 14-period RSI
    deltas   = np.diff(close[-15:])
    gains    = np.where(deltas > 0, deltas, 0)
    losses   = np.where(deltas < 0, -deltas, 0)
    avg_gain = np.mean(gains)  if gains.any()  else 1e-9
    avg_loss = np.mean(losses) if losses.any() else 1e-9
    rsi      = 100 - (100 / (1 + avg_gain / avg_loss))

    if price_above and vol_surge and rising and rsi < 70:
        return {"action": "buy",  "size": 0.2, "reason": f"MA breakout, RSI {rsi:.0f}"}
    if not price_above and not rising and rsi > 60:
        return {"action": "sell", "size": 1.0, "reason": f"Momentum fade, RSI {rsi:.0f}"}
    return {"action": "hold", "size": 0.0, "reason": f"No signal (RSI {rsi:.0f})"}
