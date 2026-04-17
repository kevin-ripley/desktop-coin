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
import json
import os
import re
import threading
import time
import traceback
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd
import requests

# ── Config ─────────────────────────────────────────────────────────────────

STRATEGY_DIR  = Path(os.getenv("STRATEGY_DIR", "./strategy"))
STRATEGY_FILE = STRATEGY_DIR / "current_strategy.py"

OLLAMA_BASE_URL = os.getenv("OLLAMA_BASE_URL", "http://localhost:11434")
OLLAMA_MODEL    = os.getenv("OLLAMA_MODEL", "llama3.2")

# Optimizer targets
VALID_TARGETS = ("sharpe", "win_rate", "total_return", "min_drawdown")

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


def save_strategy(code: str, metrics: dict | None = None) -> None:
    _ensure_strategy()
    STRATEGY_FILE.write_text(code, encoding="utf-8")
    # Version archival — save a numbered copy + metrics sidecar
    _archive_strategy_version(code, metrics)


def _archive_strategy_version(code: str, metrics: dict | None = None) -> None:
    """Save a numbered archive copy of the strategy + optional metrics."""
    versions_dir = STRATEGY_DIR / "versions"
    versions_dir.mkdir(parents=True, exist_ok=True)
    # Determine next version number
    existing = sorted(versions_dir.glob("strategy_v*.py"))
    if existing:
        last = existing[-1].stem  # e.g. "strategy_v12"
        try:
            n = int(last.split("_v")[1]) + 1
        except (IndexError, ValueError):
            n = 1
    else:
        n = 1
    (versions_dir / f"strategy_v{n}.py").write_text(code, encoding="utf-8")
    sidecar = {
        "version": n,
        "saved_at": datetime.utcnow().isoformat(),
        "metrics": metrics,
    }
    (versions_dir / f"strategy_v{n}.json").write_text(
        json.dumps(sidecar, indent=2), encoding="utf-8"
    )


def list_strategy_versions() -> list[dict]:
    """Return all archived strategy versions with their metrics."""
    versions_dir = STRATEGY_DIR / "versions"
    if not versions_dir.exists():
        return []
    result = []
    for meta_path in sorted(versions_dir.glob("strategy_v*.json")):
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            code_path = meta_path.with_suffix(".py")
            meta["has_code"] = code_path.exists()
            result.append(meta)
        except Exception:
            continue
    return result


def restore_strategy(version: int) -> bool:
    """Copy an archived strategy version to current_strategy.py."""
    code_path = STRATEGY_DIR / "versions" / f"strategy_v{version}.py"
    if not code_path.exists():
        return False
    code = code_path.read_text(encoding="utf-8")
    _ensure_strategy()
    STRATEGY_FILE.write_text(code, encoding="utf-8")
    return True


def get_strategy_version_code(version: int) -> str | None:
    """Read the code of a specific archived strategy version."""
    code_path = STRATEGY_DIR / "versions" / f"strategy_v{version}.py"
    if not code_path.exists():
        return None
    return code_path.read_text(encoding="utf-8")


# ── Strategy validation ────────────────────────────────────────────────────

# Modules denied in strategy execution namespace
_DENIED_MODULES = {"os", "subprocess", "shutil", "sys", "pathlib", "socket", "http"}


def _validate_strategy(code: str) -> tuple[bool, str]:
    """Validate strategy code: syntax, execution, and return value.

    Returns (True, "") on success, or (False, error_description) on failure.
    """
    # 1. Syntax check
    try:
        compile(code, "<strategy>", "exec")
    except SyntaxError as e:
        return False, f"Syntax error at line {e.lineno}: {e.msg}"

    # 2. Check for denied imports
    for mod in _DENIED_MODULES:
        if re.search(rf"\bimport\s+{mod}\b", code) or re.search(rf"\bfrom\s+{mod}\b", code):
            return False, f"Forbidden import: {mod}"

    # 3. Build a sample DataFrame and execute
    # Use 48 rows with realistic price progression to exercise more code paths.
    # Integer index 0..47 matches what the backtest passes — this catches
    # pandas negative-indexing bugs like series[-1] (KeyError on int index).
    n = 48
    base_price = 1.0
    closes = base_price + np.cumsum(np.random.normal(0, 0.05, n))
    closes = np.maximum(closes, 0.01)  # keep positive
    sample_df = pd.DataFrame({
        "timestamp": list(range(n)),
        "open":      (closes + np.random.normal(0, 0.02, n)).tolist(),
        "high":      (closes + abs(np.random.normal(0.05, 0.02, n))).tolist(),
        "low":       (closes - abs(np.random.normal(0.05, 0.02, n))).tolist(),
        "close":     closes.tolist(),
        "volume":    np.random.uniform(100, 10000, n).tolist(),
    })

    try:
        namespace: dict = {"np": np, "pd": pd, "numpy": np, "pandas": pd}
        exec(code, namespace)  # noqa: S102
        get_signal_fn = namespace.get("get_signal")
        if not callable(get_signal_fn):
            return False, "Code does not define a callable get_signal() function"
    except Exception as e:
        return False, f"Execution error: {e}"

    # 4. Test-call get_signal
    try:
        result = get_signal_fn(sample_df.copy(), {}, {})
    except Exception as e:
        tb = traceback.format_exc().split("\n")[-3:]
        return False, f"get_signal() raised: {e}\n{''.join(tb)}"

    if not isinstance(result, dict):
        return False, f"get_signal() returned {type(result).__name__}, expected dict"
    for key in ("action", "size", "reason"):
        if key not in result:
            return False, f"get_signal() return dict missing key: '{key}'"
    if result["action"] not in ("buy", "sell", "hold"):
        return False, f"Invalid action: '{result['action']}' (must be buy/sell/hold)"

    return True, ""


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
    "best_metrics":      None,
    "best_iteration":    0,
    "target":            "sharpe",
    "last_error":        None,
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


def _build_prompt(
    iteration: int,
    current_strategy: str,
    last_metrics: dict | None,
    target: str = "sharpe",
    last_error: str | None = None,
) -> list[dict]:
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

    target_descriptions = {
        "sharpe":       "maximise Sharpe ratio (risk-adjusted returns)",
        "win_rate":     "maximise win rate (percentage of profitable trades)",
        "total_return": "maximise total return percentage",
        "min_drawdown": "minimise maximum drawdown (reduce worst-case losses)",
    }
    target_desc = target_descriptions.get(target, target_descriptions["sharpe"])

    system_prompt = (
        "You are an expert quantitative trading researcher specialising in Solana memecoin strategies.\n\n"
        f"Your task: improve the trading strategy to {target_desc}.\n\n"
        "Rules:\n"
        "- Output ONLY the complete Python strategy code inside a fenced code block (```python ... ```)\n"
        "- Define get_signal(df, wallet_data=None, social_data=None) -> dict\n"
        "- df is a pandas DataFrame with columns: timestamp, open, high, low, close, volume (1H candles)\n"
        "- Return dict keys: action ('buy'|'sell'|'hold'), size (0.0-1.0), reason (str)\n"
        "- You may only import numpy and pandas — no other libraries\n"
        "- IMPORTANT: Use .values to get numpy arrays from DataFrame columns, then use numpy indexing (arr[-1]).\n"
        "  Do NOT use pandas negative indexing like series[-1] — it causes KeyError. Use .iloc[-1] or .values[-1] instead.\n"
        "- Make meaningful changes — don't just tweak numbers slightly\n"
        "- Add concise comments explaining reasoning"
    )

    error_section = ""
    if last_error:
        error_section = (
            f"\n## Previous strategy had an error\n"
            f"```\n{last_error}\n```\n"
            f"Fix this error in your improved version.\n"
        )

    user_message = (
        f"## Iteration {iteration}\n\n"
        f"{summary}\n"
        f"{error_section}\n"
        f"## Current strategy\n```python\n{current_strategy}\n```\n\n"
        "Provide an improved version:"
    )

    return [
        {"role": "system", "content": system_prompt},
        {"role": "user",   "content": user_message},
    ]


def _get_target_metric(metrics: dict, target: str) -> float:
    """Extract the metric value used for best-strategy comparison."""
    if target == "sharpe":
        return metrics.get("sharpe_ratio", -999)
    elif target == "win_rate":
        return metrics.get("win_rate", -999)
    elif target == "total_return":
        return metrics.get("total_return_pct", -999)
    elif target == "min_drawdown":
        # For drawdown, less negative = better, so negate for comparison
        return -(metrics.get("max_drawdown_pct", -999))
    return metrics.get("sharpe_ratio", -999)


def _optimizer_loop(iterations: int, tokens: list[str], model: str, target: str) -> None:
    from .backtest_service import run_backtest, fetch_ohlcv_data  # late import avoids circular

    with _lock:
        _state.update({
            "running":           True,
            "started_at":        datetime.utcnow().isoformat(),
            "total_iterations":  iterations,
            "current_iteration": 0,
            "best_metrics":      None,
            "best_iteration":    0,
            "target":            target,
            "last_error":        None,
            "logs":              [],
        })

    best_score = -999.0
    best_code: str | None = None

    _log(f"Optimizer started: {iterations} iterations, model={model}, target={target}")

    # Pre-fetch OHLCV data once — reuse across all iterations to avoid rate limiting
    _log("Fetching OHLCV data (this may take a moment for multiple tokens)…")
    ohlcv_data = fetch_ohlcv_data(tokens, lookback_hours=168)
    if not ohlcv_data:
        _log("ERROR: No OHLCV data fetched. Check that GeckoTerminal is reachable.")
        with _lock:
            _state["running"] = False
            _state["stopped_at"] = datetime.utcnow().isoformat()
        return
    _log(f"OHLCV data loaded for {len(ohlcv_data)} token(s). Starting optimization loop.")

    for i in range(iterations):
        with _lock:
            if not _state["running"]:
                _log("Stopped by user.")
                break

        _log(f"Iteration {i + 1}/{iterations}: running backtest…")
        try:
            metrics = run_backtest(tokens, lookback_hours=168, preloaded_ohlcv=ohlcv_data)
            if "error" in metrics:
                _log(f"  Backtest error: {metrics['error']}")
                metrics = {}
            else:
                safe = {k: v for k, v in metrics.items() if k not in ("trade_log", "portfolio_values", "timestamps", "baseline_portfolio_values")}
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

        # Read current error feedback for the prompt
        with _lock:
            current_error = _state.get("last_error")

        _log("  Calling Ollama for strategy improvement…")
        current = get_current_strategy()
        messages = _build_prompt(i + 1, current, metrics or None, target, current_error)
        response = _call_ollama(messages, model)

        if not response:
            _log("  Empty response from Ollama. Skipping iteration.")
            with _lock:
                _state["current_iteration"] = i + 1
            continue

        new_code = _extract_python(response)
        if not new_code or "def get_signal" not in new_code:
            _log("  Could not extract valid strategy code. Skipping.")
            with _lock:
                _state["current_iteration"] = i + 1
            continue

        # Validate the strategy before saving
        valid, error_msg = _validate_strategy(new_code)
        if not valid:
            _log(f"  Strategy validation failed: {error_msg}")
            with _lock:
                _state["last_error"] = error_msg
                _state["current_iteration"] = i + 1
            continue

        # Clear error on success
        with _lock:
            _state["last_error"] = None

        # Best-strategy tracking: only save if this iteration improved the target metric
        if metrics:
            current_score = _get_target_metric(metrics, target)
            if current_score > best_score:
                best_score = current_score
                best_code = new_code
                safe_metrics = {k: v for k, v in metrics.items() if k not in ("trade_log", "portfolio_values", "timestamps", "baseline_portfolio_values")}
                save_strategy(new_code, safe_metrics)
                with _lock:
                    _state["best_metrics"] = safe_metrics
                    _state["best_iteration"] = i + 1
                _log(f"  New best! Strategy saved ({len(new_code)} chars). {target}={current_score:.4f}")
            else:
                _log(f"  No improvement ({target}: {current_score:.4f} vs best {best_score:.4f}). Keeping best strategy.")
                # Still update current_strategy.py so the next backtest tests the new code
                # but only temporarily — we'll restore the best at the end
                save_strategy(new_code, None)
        else:
            save_strategy(new_code, None)
            _log(f"  Strategy updated ({len(new_code)} chars).")

        with _lock:
            _state["current_iteration"] = i + 1

        time.sleep(1)

    # Restore the best strategy at the end of the run
    if best_code:
        STRATEGY_FILE.write_text(best_code, encoding="utf-8")
        _log(f"Restored best strategy (iteration {_state.get('best_iteration', '?')}).")

    with _lock:
        _state["running"]    = False
        _state["stopped_at"] = datetime.utcnow().isoformat()

    _log("Optimizer loop complete.")


def start_optimizer(
    iterations: int,
    tokens: list[str],
    model: str = OLLAMA_MODEL,
    target: str = "sharpe",
) -> tuple[bool, str]:
    with _lock:
        if _state["running"]:
            return False, "Optimizer already running"

    if target not in VALID_TARGETS:
        target = "sharpe"

    t = threading.Thread(
        target=_optimizer_loop,
        args=(iterations, tokens, model, target),
        daemon=True,
        name="strategy-optimizer",
    )
    t.start()
    return True, "Optimizer started"
