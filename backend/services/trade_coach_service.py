"""
trade_coach_service.py
----------------------
Analyses imported trades to identify recurring mistakes and generate coaching.

Mistake classifications:
  early_exit   — sold profitably but token went 50%+ higher within 24h
  late_exit    — was profitable during the hold but exited at a loss
  panic_sell   — held < 5 min AND exited at a loss
  baghold      — held > 6 hours and exited at > -50% loss
  fomo_entry   — entry was near the token's local high (top 15% of prior-1h range)
  good_exit    — exited profitably and price dropped or stayed flat after

Post-exit price enrichment uses CoinGecko market_chart/range (primary) with
GeckoTerminal fallback via birdeye_client.get_ohlcv().

Key optimization: OHLCV is fetched ONCE per unique mint address (not per trade).
All trades on the same token share the same cached DataFrame, then slice it for
their specific time windows. This cuts API calls dramatically.

Optional Ollama narrative coaching.
"""

from __future__ import annotations

import os
import time
from dataclasses import dataclass, asdict
from datetime import datetime

import pandas as pd
import requests

from .birdeye_client import get_ohlcv, get_token_overview, batch_token_prices

OLLAMA_BASE_URL = os.getenv("OLLAMA_BASE_URL", "http://localhost:11434")
OLLAMA_MODEL = os.getenv("OLLAMA_MODEL", "llama3.2")


# ── Data classes ──────────────────────────────────────────────────────────────

@dataclass
class TradeVerdict:
    mint: str
    symbol: str
    entry_ts: int       # unix ms
    exit_ts: int        # unix ms
    hold_time_min: float
    pnl_pct: float
    pnl_sol: float
    amount_sol: float
    # Post-exit enrichment
    price_at_exit: float
    price_1h_after: float | None
    price_6h_after: float | None
    price_24h_after: float | None
    max_price_24h_after: float | None
    missed_upside_pct: float | None
    # During-hold enrichment
    max_price_during_hold: float | None
    unrealized_peak_pct: float | None  # best unrealized P&L during hold
    # Classification
    mistake_type: str | None   # early_exit, late_exit, panic_sell, baghold, fomo_entry, good_exit
    mistake_severity: str      # none, minor, major
    coaching_note: str


@dataclass
class CoachingSummary:
    total_analyzed: int
    enriched_count: int
    mistake_counts: dict[str, int]
    avg_hold_winners_min: float
    avg_hold_losers_min: float
    avg_missed_upside_pct: float
    win_rate_by_hold_bucket: dict[str, float]
    win_rate_by_size_bucket: dict[str, float]
    best_trade: dict | None
    worst_trade: dict | None
    biggest_missed: dict | None  # trade with highest missed upside
    most_common_mistake: str
    streak_max_wins: int
    streak_max_losses: int
    total_sol_left_on_table: float


# ── Symbol resolution (DexScreener batch) ─────────────────────────────────────

def _resolve_missing_symbols(trades: list[dict]) -> int:
    """Batch-resolve missing symbols via DexScreener. Mutates in place."""
    import httpx

    unresolved_mints = list(set(
        t["mint_address"]
        for t in trades
        if (t.get("token_symbol") or "???") in ("???", "", "Unknown")
        and len(t.get("mint_address", "")) > 20
    ))
    if not unresolved_mints:
        return 0

    name_map: dict[str, dict[str, str]] = {}
    CHUNK = 30
    for i in range(0, len(unresolved_mints), CHUNK):
        chunk = unresolved_mints[i:i + CHUNK]
        try:
            with httpx.Client(timeout=10) as client:
                resp = client.get(
                    f"https://api.dexscreener.com/latest/dex/tokens/{','.join(chunk)}"
                )
                if resp.status_code != 200:
                    continue
                pairs = resp.json().get("pairs") or []
                for pair in pairs:
                    addr = pair["baseToken"]["address"]
                    if addr not in name_map:
                        name_map[addr] = {
                            "name": pair["baseToken"]["name"],
                            "symbol": pair["baseToken"]["symbol"],
                        }
        except Exception:
            pass

    resolved = 0
    for t in trades:
        info = name_map.get(t.get("mint_address", ""))
        if info and (t.get("token_symbol") or "???") in ("???", "", "Unknown"):
            t["token_symbol"] = info["symbol"]
            t["token_name"] = info["name"]
            resolved += 1
    return resolved


# ── OHLCV pre-fetch (once per mint) ──────────────────────────────────────────

def _prefetch_ohlcv(mints: list[str]) -> dict[str, pd.DataFrame]:
    """
    Fetch OHLCV data for all unique mints. Returns {mint: DataFrame}.

    This is the key optimization: instead of 3 calls per trade, we fetch
    ONCE per unique mint and reuse the DataFrame for all trades on that token.
    """
    cache: dict[str, pd.DataFrame] = {}
    total = len(mints)

    for idx, mint in enumerate(mints):
        if not mint or mint in cache:
            continue
        print(f"[trade_coach] Fetching OHLCV [{idx + 1}/{total}] {mint[:8]}…")
        df = get_ohlcv(mint, "1H", lookback_hours=168)
        cache[mint] = df

    fetched = sum(1 for df in cache.values() if not df.empty)
    print(f"[trade_coach] OHLCV fetched for {fetched}/{total} tokens")
    return cache


# ── Enrichment from cached DataFrame ─────────────────────────────────────────

def _enrich_post_exit(df: pd.DataFrame, exit_ts_ms: int) -> dict:
    """Extract post-exit price data from a pre-fetched DataFrame."""
    result = {
        "price_1h_after": None,
        "price_6h_after": None,
        "price_24h_after": None,
        "max_price_24h_after": None,
    }
    if df.empty:
        return result

    exit_ts_s = exit_ts_ms / 1000
    after = df[df["timestamp"] >= exit_ts_s].sort_values("timestamp")
    if after.empty:
        return result

    # 1h after (first candle after exit)
    if len(after) >= 1:
        result["price_1h_after"] = float(after.iloc[0]["close"])

    # 6h after
    target_6h = exit_ts_s + 6 * 3600
    within_6h = after[after["timestamp"] <= target_6h]
    if not within_6h.empty:
        result["price_6h_after"] = float(within_6h.iloc[-1]["close"])
        result["max_price_24h_after"] = float(within_6h["high"].max())

    # 24h after
    target_24h = exit_ts_s + 24 * 3600
    within_24h = after[after["timestamp"] <= target_24h]
    if not within_24h.empty:
        result["price_24h_after"] = float(within_24h.iloc[-1]["close"])
        result["max_price_24h_after"] = float(within_24h["high"].max())

    return result


def _enrich_during_hold(df: pd.DataFrame, entry_ts_ms: int, exit_ts_ms: int) -> dict:
    """Extract during-hold high/low from a pre-fetched DataFrame."""
    result = {"max_price_during_hold": None, "min_price_during_hold": None}
    if df.empty:
        return result

    entry_s = entry_ts_ms / 1000
    exit_s = exit_ts_ms / 1000
    during = df[(df["timestamp"] >= entry_s) & (df["timestamp"] <= exit_s)]
    if during.empty:
        return result

    result["max_price_during_hold"] = float(during["high"].max())
    result["min_price_during_hold"] = float(during["low"].min())
    return result


def _enrich_pre_entry(df: pd.DataFrame, entry_ts_ms: int) -> dict:
    """Extract 1h of price before entry for FOMO detection."""
    result = {"pre_entry_high": None, "pre_entry_low": None}
    if df.empty:
        return result

    entry_s = entry_ts_ms / 1000
    pre_window = entry_s - 3600
    pre = df[(df["timestamp"] >= pre_window) & (df["timestamp"] < entry_s)]
    if pre.empty:
        return result

    result["pre_entry_high"] = float(pre["high"].max())
    result["pre_entry_low"] = float(pre["low"].min())
    return result


# ── Mistake classification ────────────────────────────────────────────────────

def _classify_mistake(
    pnl_pct: float,
    hold_min: float,
    entry_price: float,
    exit_price: float,
    post_exit: dict,
    during_hold: dict,
    pre_entry: dict,
) -> tuple[str, str, str]:
    """
    Returns (mistake_type, severity, coaching_note).
    """
    max_after = post_exit.get("max_price_24h_after")
    max_during = during_hold.get("max_price_during_hold")
    pre_high = pre_entry.get("pre_entry_high")
    pre_low = pre_entry.get("pre_entry_low")

    # --- PANIC SELL: held < 5 min AND lost money ---
    if hold_min < 5 and pnl_pct < 0:
        return (
            "panic_sell", "major",
            f"Sold after only {hold_min:.0f}min at {pnl_pct:+.1f}%. "
            "Quick exits lock in losses before the trade has time to play out."
        )

    # --- LATE EXIT: was profitable during hold, but exited at a loss ---
    if pnl_pct < -5 and max_during and entry_price > 0:
        unrealized_peak = ((max_during - entry_price) / entry_price) * 100
        if unrealized_peak > 15:
            return (
                "late_exit", "major",
                f"Was up ~{unrealized_peak:.0f}% during the hold but exited at {pnl_pct:+.1f}%. "
                "Consider setting a trailing stop to lock in gains."
            )

    # --- BAGHOLD: held > 6h and exited at > -50% ---
    if hold_min > 360 and pnl_pct < -50:
        return (
            "baghold", "major",
            f"Held for {hold_min / 60:.1f}h and exited at {pnl_pct:+.1f}%. "
            "A stop-loss earlier would have limited the damage."
        )

    # --- EARLY EXIT: sold profitably but token went 50%+ higher after ---
    if pnl_pct > 0 and max_after and exit_price > 0:
        missed = ((max_after - exit_price) / exit_price) * 100
        if missed > 50:
            severity = "major" if missed > 150 else "minor"
            return (
                "early_exit", severity,
                f"Sold at {pnl_pct:+.1f}% but the token went {missed:.0f}% higher after. "
                "Consider using a moonbag or trailing stop for runners."
            )

    # --- FOMO ENTRY: bought near the top of the prior 1h range ---
    if pre_high and pre_low and (pre_high - pre_low) > 0:
        range_pct = (entry_price - pre_low) / (pre_high - pre_low)
        if range_pct > 0.85 and pnl_pct < -10:
            return (
                "fomo_entry", "major" if pnl_pct < -40 else "minor",
                f"Entered near the 1h high (top {(1 - range_pct) * 100:.0f}% of range) "
                f"and ended at {pnl_pct:+.1f}%. Wait for pullbacks before entering."
            )

    # --- GOOD EXIT ---
    if pnl_pct >= 0:
        note = f"Closed at {pnl_pct:+.1f}%."
        if max_after and exit_price > 0:
            after_move = ((max_after - exit_price) / exit_price) * 100
            if after_move < 10:
                note += " Price stayed flat or dropped after — clean exit."
            else:
                note += f" Token went {after_move:.0f}% higher after, but still a profitable trade."
        return ("good_exit", "none", note)

    # --- Default: loss without a specific pattern ---
    return (
        None, "minor",
        f"Closed at {pnl_pct:+.1f}% after {hold_min:.0f}min. "
        "Review entry conditions — was there a clear setup?"
    )


# ── Aggregate stats ──────────────────────────────────────────────────────────

def _compute_summary(verdicts: list[TradeVerdict]) -> CoachingSummary:
    """Compute aggregate coaching statistics from verdicts."""
    if not verdicts:
        return CoachingSummary(
            total_analyzed=0, enriched_count=0, mistake_counts={},
            avg_hold_winners_min=0, avg_hold_losers_min=0,
            avg_missed_upside_pct=0, win_rate_by_hold_bucket={},
            win_rate_by_size_bucket={}, best_trade=None, worst_trade=None,
            biggest_missed=None, most_common_mistake="none",
            streak_max_wins=0, streak_max_losses=0, total_sol_left_on_table=0,
        )

    # Mistake counts
    mistake_counts: dict[str, int] = {}
    for v in verdicts:
        key = v.mistake_type or "unclassified"
        mistake_counts[key] = mistake_counts.get(key, 0) + 1

    # Hold time averages
    winners = [v for v in verdicts if v.pnl_pct >= 0]
    losers = [v for v in verdicts if v.pnl_pct < 0]
    avg_hold_winners = sum(v.hold_time_min for v in winners) / len(winners) if winners else 0
    avg_hold_losers = sum(v.hold_time_min for v in losers) / len(losers) if losers else 0

    # Missed upside
    early_exits = [v for v in verdicts if v.mistake_type == "early_exit" and v.missed_upside_pct]
    avg_missed = sum(v.missed_upside_pct for v in early_exits) / len(early_exits) if early_exits else 0  # type: ignore

    # Win rate by hold duration bucket
    hold_buckets = {"<5m": [], "5-30m": [], "30m-2h": [], "2h-6h": [], "6h+": []}
    for v in verdicts:
        if v.hold_time_min < 5:
            hold_buckets["<5m"].append(v)
        elif v.hold_time_min < 30:
            hold_buckets["5-30m"].append(v)
        elif v.hold_time_min < 120:
            hold_buckets["30m-2h"].append(v)
        elif v.hold_time_min < 360:
            hold_buckets["2h-6h"].append(v)
        else:
            hold_buckets["6h+"].append(v)

    wr_by_hold = {}
    for bucket, trades in hold_buckets.items():
        if trades:
            w = sum(1 for t in trades if t.pnl_pct >= 0)
            wr_by_hold[bucket] = round(w / len(trades) * 100, 1)

    # Win rate by position size bucket
    size_buckets = {"<0.05": [], "0.05-0.2": [], "0.2-0.5": [], "0.5-1": [], "1+": []}
    for v in verdicts:
        if v.amount_sol < 0.05:
            size_buckets["<0.05"].append(v)
        elif v.amount_sol < 0.2:
            size_buckets["0.05-0.2"].append(v)
        elif v.amount_sol < 0.5:
            size_buckets["0.2-0.5"].append(v)
        elif v.amount_sol < 1:
            size_buckets["0.5-1"].append(v)
        else:
            size_buckets["1+"].append(v)

    wr_by_size = {}
    for bucket, trades in size_buckets.items():
        if trades:
            w = sum(1 for t in trades if t.pnl_pct >= 0)
            wr_by_size[bucket] = round(w / len(trades) * 100, 1)

    # Streaks
    max_win_streak = max_loss_streak = cur_win = cur_loss = 0
    sorted_v = sorted(verdicts, key=lambda v: v.entry_ts)
    for v in sorted_v:
        if v.pnl_pct >= 0:
            cur_win += 1
            cur_loss = 0
        else:
            cur_loss += 1
            cur_win = 0
        max_win_streak = max(max_win_streak, cur_win)
        max_loss_streak = max(max_loss_streak, cur_loss)

    # Best / worst / biggest missed
    best = max(verdicts, key=lambda v: v.pnl_pct)
    worst = min(verdicts, key=lambda v: v.pnl_pct)
    missed_candidates = [v for v in verdicts if v.missed_upside_pct and v.missed_upside_pct > 0]
    biggest_missed = max(missed_candidates, key=lambda v: v.missed_upside_pct) if missed_candidates else None  # type: ignore

    # Most common mistake (excluding good_exit and unclassified)
    mistake_only = {k: v for k, v in mistake_counts.items() if k not in ("good_exit", "unclassified")}
    most_common = max(mistake_only, key=mistake_only.get) if mistake_only else "none"  # type: ignore

    # Total SOL left on table (from early exits)
    sol_left = 0.0
    for v in verdicts:
        if v.mistake_type == "early_exit" and v.missed_upside_pct and v.amount_sol > 0:
            sol_left += v.amount_sol * (v.missed_upside_pct / 100) * ((100 + v.pnl_pct) / 100)

    enriched = sum(1 for v in verdicts if v.price_1h_after is not None)

    return CoachingSummary(
        total_analyzed=len(verdicts),
        enriched_count=enriched,
        mistake_counts=mistake_counts,
        avg_hold_winners_min=round(avg_hold_winners, 1),
        avg_hold_losers_min=round(avg_hold_losers, 1),
        avg_missed_upside_pct=round(avg_missed, 1),
        win_rate_by_hold_bucket=wr_by_hold,
        win_rate_by_size_bucket=wr_by_size,
        best_trade=asdict(best),
        worst_trade=asdict(worst),
        biggest_missed=asdict(biggest_missed) if biggest_missed else None,
        most_common_mistake=most_common,
        streak_max_wins=max_win_streak,
        streak_max_losses=max_loss_streak,
        total_sol_left_on_table=round(sol_left, 4),
    )


# ── Ollama coaching narrative ─────────────────────────────────────────────────

_COACHING_TEMPLATE = """Based on {total} analyzed trades:

**Your #1 issue: {mistake}**
{mistake_detail}

**Timing:**
- Winners held avg {win_hold}min vs losers {lose_hold}min
{timing_insight}

**Key numbers:**
- Win rate: {win_rate}%
- Best streak: {best_streak} wins | Worst streak: {worst_streak} losses
{missed_line}

**Action items:**
{actions}"""


def _generate_narrative(summary: CoachingSummary, verdicts: list[TradeVerdict]) -> str:
    """Generate coaching via Ollama, with template fallback."""
    narrative = _try_ollama_coaching(summary, verdicts)
    if narrative:
        return narrative
    return _template_coaching(summary, verdicts)


def _try_ollama_coaching(summary: CoachingSummary, verdicts: list[TradeVerdict]) -> str:
    """Call Ollama for personalized coaching narrative."""
    prompt = _build_coaching_prompt(summary, verdicts)
    try:
        resp = requests.post(
            f"{OLLAMA_BASE_URL}/api/chat",
            json={
                "model": OLLAMA_MODEL,
                "messages": [
                    {"role": "system", "content": (
                        "You are a trading coach analyzing a Solana memecoin trader's history. "
                        "Be direct, specific, and actionable. Reference their actual numbers. "
                        "No generic advice — everything should tie to their data. "
                        "Keep it under 300 words. Use markdown formatting."
                    )},
                    {"role": "user", "content": prompt},
                ],
                "stream": False,
                "options": {"temperature": 0.4, "num_ctx": 4096},
            },
            timeout=120,
        )
        resp.raise_for_status()
        return resp.json().get("message", {}).get("content", "")
    except Exception as e:
        print(f"[trade_coach] Ollama coaching failed: {e}")
        return ""


def _build_coaching_prompt(summary: CoachingSummary, verdicts: list[TradeVerdict]) -> str:
    """Build the prompt with the trader's actual stats."""
    winners = [v for v in verdicts if v.pnl_pct >= 0]
    losers = [v for v in verdicts if v.pnl_pct < 0]

    lines = [
        f"Analyze this trader's {summary.total_analyzed} closed Solana memecoin trades:",
        f"",
        f"Win rate: {len(winners)}/{summary.total_analyzed} ({round(len(winners)/summary.total_analyzed*100, 1)}%)" if summary.total_analyzed > 0 else "",
        f"Avg winner hold: {summary.avg_hold_winners_min:.0f} min",
        f"Avg loser hold: {summary.avg_hold_losers_min:.0f} min",
        f"Best streak: {summary.streak_max_wins} wins | Worst: {summary.streak_max_losses} losses",
        f"Most common mistake: {summary.most_common_mistake}",
        f"",
        f"Mistake breakdown:",
    ]
    for mtype, count in sorted(summary.mistake_counts.items(), key=lambda x: -x[1]):
        lines.append(f"  {mtype}: {count}")

    lines.append("")
    lines.append("Win rate by hold duration:")
    for bucket, wr in summary.win_rate_by_hold_bucket.items():
        lines.append(f"  {bucket}: {wr}%")

    if summary.avg_missed_upside_pct > 0:
        lines.append(f"\nAvg missed upside on early exits: {summary.avg_missed_upside_pct:.0f}%")
        lines.append(f"Total SOL left on table from early exits: {summary.total_sol_left_on_table:.4f} SOL")

    # Include top 5 biggest mistakes
    mistakes = [v for v in verdicts if v.mistake_type and v.mistake_type != "good_exit"]
    mistakes.sort(key=lambda v: abs(v.pnl_pct), reverse=True)
    if mistakes:
        lines.append("\nTop mistakes by impact:")
        for v in mistakes[:5]:
            lines.append(
                f"  {v.symbol}: {v.pnl_pct:+.1f}% ({v.mistake_type}, held {v.hold_time_min:.0f}min)"
                + (f", missed {v.missed_upside_pct:.0f}% upside" if v.missed_upside_pct else "")
            )

    lines.append("\nGive specific, actionable coaching based on these patterns.")
    return "\n".join(lines)


def _template_coaching(summary: CoachingSummary, verdicts: list[TradeVerdict]) -> str:
    """Template-based coaching when Ollama is not available."""
    winners = [v for v in verdicts if v.pnl_pct >= 0]
    win_rate = round(len(winners) / summary.total_analyzed * 100, 1) if summary.total_analyzed > 0 else 0

    mistake_details = {
        "panic_sell": "You're exiting too quickly when trades go against you. Many of these trades would have recovered if given more time.",
        "early_exit": f"You're leaving an average of {summary.avg_missed_upside_pct:.0f}% on the table per early exit. Consider using trailing stops or keeping a moonbag.",
        "late_exit": "You're watching winners turn into losers. Set a trailing stop once a trade is 15%+ in profit.",
        "baghold": "You're holding losers too long hoping for recovery. Set a hard stop-loss (e.g., -30%) and honor it.",
        "fomo_entry": "You're buying near local highs. Wait for pullbacks — a 10-20% dip from the high is a better entry.",
        "none": "No dominant mistake pattern detected. Keep refining your strategy.",
    }

    timing = ""
    if summary.avg_hold_losers_min < 10:
        timing = "- Your losing trades are very short — you may be panic selling."
    elif summary.avg_hold_losers_min > summary.avg_hold_winners_min * 2:
        timing = "- You hold losers much longer than winners — classic loss aversion."

    actions = []
    m = summary.most_common_mistake
    if m == "panic_sell":
        actions = ["1. Set a hard rule: no selling within 10 minutes of entry",
                    "2. Size positions smaller so dips don't trigger panic",
                    "3. Only enter trades with clear SL/TP levels defined"]
    elif m == "early_exit":
        actions = ["1. When in profit, sell 50% and let the rest ride with a trailing stop",
                    "2. Set target MC levels before entering — sell at targets, not on fear",
                    "3. Track your 'missed upside' to stay motivated to hold runners"]
    elif m == "late_exit":
        actions = ["1. Set a trailing stop at -15% from peak once a trade is +15%",
                    "2. If a trade was +30% and is now +5%, take profit immediately",
                    "3. Use the 'if I weren't in this trade, would I enter now?' test"]
    elif m == "baghold":
        actions = ["1. Hard stop-loss at -30% — no exceptions",
                    "2. If volume dies and MC < $5K, exit immediately",
                    "3. Never average down on a memecoin"]
    elif m == "fomo_entry":
        actions = ["1. Wait for a pullback of at least 15% before entering",
                    "2. Check RSI — don't buy when RSI > 70",
                    "3. If you missed the initial move, wait for the next opportunity"]
    else:
        actions = ["1. Continue tracking your trades for more data",
                    "2. Review your best trades to identify what you did right",
                    "3. Focus on consistency over home runs"]

    missed_line = ""
    if summary.avg_missed_upside_pct > 0:
        missed_line = f"- SOL left on table (early exits): {summary.total_sol_left_on_table:.4f} SOL"

    return _COACHING_TEMPLATE.format(
        total=summary.total_analyzed,
        mistake=summary.most_common_mistake.replace("_", " ").title(),
        mistake_detail=mistake_details.get(summary.most_common_mistake, ""),
        win_hold=f"{summary.avg_hold_winners_min:.0f}",
        lose_hold=f"{summary.avg_hold_losers_min:.0f}",
        timing_insight=timing,
        win_rate=win_rate,
        best_streak=summary.streak_max_wins,
        worst_streak=summary.streak_max_losses,
        missed_line=missed_line,
        actions="\n".join(actions),
    )


# ── Main analysis entry point ─────────────────────────────────────────────────

def analyze_trades(
    trades: list[dict],
    include_narrative: bool = True,
    progress_callback=None,
) -> dict:
    """
    Main entry point. Accepts a list of ImportedTrade dicts from the frontend.

    Returns:
        {
            summary: CoachingSummary,
            verdicts: TradeVerdict[],
            narrative: str | null,
            symbols_resolved: int,
        }
    """
    # Filter to closed trades only
    closed = [t for t in trades if t.get("type") == "closed" and t.get("pnl_pct") is not None]
    if not closed:
        return {
            "summary": asdict(CoachingSummary(
                total_analyzed=0, enriched_count=0, mistake_counts={},
                avg_hold_winners_min=0, avg_hold_losers_min=0,
                avg_missed_upside_pct=0, win_rate_by_hold_bucket={},
                win_rate_by_size_bucket={}, best_trade=None, worst_trade=None,
                biggest_missed=None, most_common_mistake="none",
                streak_max_wins=0, streak_max_losses=0, total_sol_left_on_table=0,
            )),
            "verdicts": [],
            "narrative": None,
            "symbols_resolved": 0,
        }

    # Step 1: resolve missing symbols
    symbols_resolved = _resolve_missing_symbols(closed)
    print(f"[trade_coach] Resolved {symbols_resolved} missing symbols")

    # Step 2: Pre-fetch OHLCV ONCE per unique mint (the key optimization)
    mints = list(set(t.get("mint_address", "") for t in closed if t.get("mint_address")))
    print(f"[trade_coach] Analyzing {len(closed)} trades across {len(mints)} unique tokens")
    ohlcv_cache = _prefetch_ohlcv(mints)

    # Step 3: Process each trade using the cached DataFrames
    verdicts: list[TradeVerdict] = []

    for idx, t in enumerate(closed):
        mint = t.get("mint_address", "")
        entry_ts = t.get("timestamp", 0)
        exit_ts = t.get("closed_at") or t.get("closedAt") or entry_ts
        pnl_pct = t.get("pnl_pct") or t.get("pnlPct") or 0
        pnl_sol = t.get("pnl_sol") or t.get("pnlSol") or 0
        amount_sol = t.get("amount_sol") or t.get("amountSol") or 0
        entry_price = t.get("entry_price_sol") or t.get("entryPriceSol") or 0
        exit_price = t.get("exit_price_sol") or t.get("exitPriceSol") or 0
        symbol = t.get("token_symbol") or t.get("tokenSymbol") or "???"
        hold_min = (exit_ts - entry_ts) / 60000 if exit_ts > entry_ts else 0

        if progress_callback:
            progress_callback(idx + 1, len(closed))

        # Use pre-fetched OHLCV (no additional API calls!)
        df = ohlcv_cache.get(mint, pd.DataFrame())
        post_exit = _enrich_post_exit(df, exit_ts)
        during_hold = _enrich_during_hold(df, entry_ts, exit_ts)
        pre_entry = _enrich_pre_entry(df, entry_ts)

        # Compute missed upside
        missed_upside = None
        if post_exit.get("max_price_24h_after") and exit_price > 0:
            missed_upside = round(
                ((post_exit["max_price_24h_after"] - exit_price) / exit_price) * 100, 1
            )
            if missed_upside < 0:
                missed_upside = 0

        # Compute peak unrealized P&L during hold
        unrealized_peak = None
        max_during = during_hold.get("max_price_during_hold")
        if max_during and entry_price > 0:
            unrealized_peak = round(((max_during - entry_price) / entry_price) * 100, 1)

        # Classify
        mistake_type, severity, note = _classify_mistake(
            pnl_pct, hold_min, entry_price, exit_price,
            post_exit, during_hold, pre_entry,
        )

        verdicts.append(TradeVerdict(
            mint=mint,
            symbol=symbol,
            entry_ts=entry_ts,
            exit_ts=exit_ts,
            hold_time_min=round(hold_min, 1),
            pnl_pct=round(pnl_pct, 2),
            pnl_sol=round(pnl_sol, 4),
            amount_sol=round(amount_sol, 4),
            price_at_exit=exit_price,
            price_1h_after=post_exit.get("price_1h_after"),
            price_6h_after=post_exit.get("price_6h_after"),
            price_24h_after=post_exit.get("price_24h_after"),
            max_price_24h_after=post_exit.get("max_price_24h_after"),
            missed_upside_pct=missed_upside,
            max_price_during_hold=max_during,
            unrealized_peak_pct=unrealized_peak,
            mistake_type=mistake_type,
            mistake_severity=severity,
            coaching_note=note,
        ))

        print(f"[trade_coach] [{idx + 1}/{len(closed)}] {symbol}: "
              f"{pnl_pct:+.1f}% → {mistake_type or 'ok'}")

    # Step 4: aggregate
    summary = _compute_summary(verdicts)

    # Step 5: narrative
    narrative = None
    if include_narrative and verdicts:
        print("[trade_coach] Generating coaching narrative…")
        narrative = _generate_narrative(summary, verdicts)

    return {
        "summary": asdict(summary),
        "verdicts": [asdict(v) for v in verdicts],
        "narrative": narrative,
        "symbols_resolved": symbols_resolved,
    }
