"""
strategy_service.py
-------------------
Trading strategy management + LLM optimizer loop.
Adapted from TradingAgent strategy.py and agent.py.

The current strategy lives in STRATEGY_DIR/current_strategy.py (auto-created
on first request with a sensible default).

The optimizer runs in a background thread and iteratively rewrites the
strategy using a local Ollama model.
"""

from __future__ import annotations

import importlib.util
import os
import re
import threading
import time
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd
import requests

# ── Config ─────────────────────────────────────────────────────────────────

STRATEGY_DIR  = Path(os.getenv("STRATEGY_DIR", "./strategy"))
STRATEGY_FILE = STRATEGY_DIR / "current_strategy.py"

OLLAMA_BASE_URL = os.getenv("OLLAMA_BASE_URL", "http://localhost:11434")
OLLAMA_MODEL    = os.getenv("OLLAMA_MODEL", "qwen2.5-coder:latest")

_DEFAULT_STRATEGY = '''\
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
'''


# ── Strategy I/O ───────────────────────────────────────────────────────────

def _ensure_strategy() -> None:
    STRATEGY_DIR.mkdir(parents=True, exist_ok=True)
    if not STRATEGY_FILE.exists():
        STRATEGY_FILE.write_text(_DEFAULT_STRATEGY, encoding="utf-8")


def get_current_strategy() -> str:
    _ensure_strategy()
    return STRATEGY_FILE.read_text(encoding="utf-8")


def save_strategy(code: str) -> None:
    _ensure_strategy()
    STRATEGY_FILE.write_text(code, encoding="utf-8")


def _load_strategy_module():
    _ensure_strategy()
    spec = importlib.util.spec_from_file_location("current_strategy", STRATEGY_FILE)
    mod  = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)  # type: ignore[union-attr]
    return mod


def get_signal(df: pd.DataFrame, wallet_data: dict | None = None, social_data: dict | None = None) -> dict:
    """Load the current strategy module and call get_signal()."""
    try:
        mod = _load_strategy_module()
        return mod.get_signal(df, wallet_data, social_data)
    except Exception as e:
        return {"action": "hold", "size": 0.0, "reason": f"Strategy error: {e}"}


# ── Optimizer state ─────────────────────────────────────────────────────────

_lock: threading.Lock = threading.Lock()
_state: dict = {
    "running":           False,
    "current_iteration": 0,
    "total_iterations":  0,
    "model":             OLLAMA_MODEL,
    "last_metrics":      None,
    "logs":              [],
    "started_at":        None,
    "stopped_at":        None,
}


def get_optimizer_status() -> dict:
    with _lock:
        return dict(_state)


def stop_optimizer() -> None:
    with _lock:
        _state["running"] = False


# ── Optimizer internals ─────────────────────────────────────────────────────

def _log(msg: str) -> None:
    ts    = datetime.utcnow().strftime("%H:%M:%S")
    entry = f"[{ts}] {msg}"
    with _lock:
        _state["logs"].append(entry)
        if len(_state["logs"]) > 300:
            _state["logs"] = _state["logs"][-300:]
    print(f"[strategy_optimizer] {msg}")


def _call_ollama(messages: list[dict], model: str) -> str:
    url     = f"{OLLAMA_BASE_URL}/api/chat"
    payload = {
        "model":    model,
        "messages": messages,
        "stream":   False,
        "options":  {"temperature": 0.7, "num_ctx": 8192},
    }
    try:
        resp = requests.post(url, json=payload, timeout=300)
        resp.raise_for_status()
        return resp.json().get("message", {}).get("content", "")
    except Exception as e:
        _log(f"Ollama error: {e}")
        return ""


def _extract_python(response: str) -> str | None:
    matches = re.findall(r"```(?:python)?\n(.*?)```", response, re.DOTALL)
    if matches:
        return matches[0].strip()
    if "def get_signal" in response:
        return response.strip()
    return None


def _build_prompt(iteration: int, current_strategy: str, last_metrics: dict | None) -> list[dict]:
    if last_metrics:
        summary = (
            f"Last backtest results:\n"
            f"  Total Return : {last_metrics.get('total_return_pct', 0):+.2f}%\n"
            f"  Sharpe Ratio : {last_metrics.get('sharpe_ratio', 0):.3f}\n"
            f"  Max Drawdown : {last_metrics.get('max_drawdown_pct', 0):.2f}%\n"
            f"  Win Rate     : {last_metrics.get('win_rate', 0)*100:.1f}%\n"
            f"  Num Trades   : {last_metrics.get('num_trades', 0)}"
        )
    else:
        summary = "No previous results yet (first iteration)."

    system_prompt = (
        "You are an expert quantitative trading researcher specialising in Solana memecoin strategies.\n\n"
        "Your task: improve the trading strategy to maximise Sharpe ratio.\n\n"
        "Rules:\n"
        "- Output ONLY the complete Python strategy code inside a fenced code block (```python ... ```)\n"
        "- Define get_signal(df, wallet_data=None, social_data=None) -> dict\n"
        "- Return dict keys: action ('buy'|'sell'|'hold'), size (0.0-1.0), reason (str)\n"
        "- Make meaningful changes — don't just tweak numbers slightly\n"
        "- Add concise comments explaining reasoning"
    )

    user_message = (
        f"## Iteration {iteration}\n\n"
        f"{summary}\n\n"
        f"## Current strategy\n```python\n{current_strategy}\n```\n\n"
        "Provide an improved version:"
    )

    return [
        {"role": "system", "content": system_prompt},
        {"role": "user",   "content": user_message},
    ]


def _optimizer_loop(iterations: int, tokens: list[str], model: str) -> None:
    from .backtest_service import run_backtest  # late import avoids circular

    with _lock:
        _state.update({
            "running":           True,
            "started_at":        datetime.utcnow().isoformat(),
            "total_iterations":  iterations,
            "current_iteration": 0,
        })

    _log(f"Optimizer started: {iterations} iterations, model={model}")

    for i in range(iterations):
        with _lock:
            if not _state["running"]:
                _log("Stopped by user.")
                break

        _log(f"Iteration {i + 1}/{iterations}: running backtest…")
        try:
            metrics = run_backtest(tokens, lookback_hours=168)
            safe    = {k: v for k, v in metrics.items() if k != "trade_log"}
            with _lock:
                _state["last_metrics"] = safe
            _log(
                f"  Sharpe={metrics.get('sharpe_ratio', 0):.3f}  "
                f"Return={metrics.get('total_return_pct', 0):+.2f}%  "
                f"Trades={metrics.get('num_trades', 0)}"
            )
        except Exception as e:
            _log(f"  Backtest failed: {e}")
            metrics = {}

        _log("  Calling Ollama for strategy improvement…")
        current  = get_current_strategy()
        messages = _build_prompt(i + 1, current, metrics or None)
        response = _call_ollama(messages, model)

        if not response:
            _log("  Empty response from Ollama. Skipping iteration.")
            continue

        new_code = _extract_python(response)
        if not new_code or "def get_signal" not in new_code:
            _log("  Could not extract valid strategy code. Skipping.")
            continue

        save_strategy(new_code)
        _log(f"  Strategy updated ({len(new_code)} chars).")

        with _lock:
            _state["current_iteration"] = i + 1

        time.sleep(1)

    with _lock:
        _state["running"]    = False
        _state["stopped_at"] = datetime.utcnow().isoformat()

    _log("Optimizer loop complete.")


def start_optimizer(
    iterations: int,
    tokens: list[str],
    model: str = OLLAMA_MODEL,
) -> tuple[bool, str]:
    with _lock:
        if _state["running"]:
            return False, "Optimizer already running"

    t = threading.Thread(
        target=_optimizer_loop,
        args=(iterations, tokens, model),
        daemon=True,
        name="strategy-optimizer",
    )
    t.start()
    return True, "Optimizer started"
