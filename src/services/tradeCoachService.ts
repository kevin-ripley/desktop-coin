/**
 * tradeCoachService.ts
 * --------------------
 * Frontend API client for the Trade Coach backend.
 */

import type { ImportedTrade } from './tradeImportService';

const API = 'http://localhost:8000/api/trade-coach';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface TradeVerdict {
  mint: string;
  symbol: string;
  entry_ts: number;
  exit_ts: number;
  hold_time_min: number;
  pnl_pct: number;
  pnl_sol: number;
  amount_sol: number;
  price_at_exit: number;
  price_1h_after: number | null;
  price_6h_after: number | null;
  price_24h_after: number | null;
  max_price_24h_after: number | null;
  missed_upside_pct: number | null;
  max_price_during_hold: number | null;
  unrealized_peak_pct: number | null;
  mistake_type: string | null;
  mistake_severity: string;
  coaching_note: string;
}

export interface CoachingSummary {
  total_analyzed: number;
  enriched_count: number;
  mistake_counts: Record<string, number>;
  avg_hold_winners_min: number;
  avg_hold_losers_min: number;
  avg_missed_upside_pct: number;
  win_rate_by_hold_bucket: Record<string, number>;
  win_rate_by_size_bucket: Record<string, number>;
  best_trade: TradeVerdict | null;
  worst_trade: TradeVerdict | null;
  biggest_missed: TradeVerdict | null;
  most_common_mistake: string;
  streak_max_wins: number;
  streak_max_losses: number;
  total_sol_left_on_table: number;
}

export interface CoachingResult {
  summary: CoachingSummary;
  verdicts: TradeVerdict[];
  narrative: string | null;
  symbols_resolved: number;
}

// ── API call ──────────────────────────────────────────────────────────────────

/**
 * Send trades to the backend for analysis.
 * This can take 1-3 minutes for many trades due to OHLCV rate limits.
 */
export async function analyzeTradesForCoaching(
  trades: ImportedTrade[],
  includeNarrative = true,
): Promise<CoachingResult> {
  // Convert frontend field names to snake_case for the backend
  const payload = trades.map(t => ({
    mint_address: t.mintAddress,
    token_symbol: t.tokenSymbol,
    token_name: t.tokenName,
    type: t.type,
    pnl_pct: t.pnlPct,
    pnl_sol: t.pnlSol,
    amount_sol: t.amountSol,
    entry_price_sol: t.entryPriceSol,
    exit_price_sol: t.exitPriceSol,
    timestamp: t.timestamp,
    closed_at: t.closedAt,
  }));

  const res = await fetch(`${API}/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      trades: payload,
      include_narrative: includeNarrative,
    }),
    signal: AbortSignal.timeout(300_000), // 5 min timeout for large sets
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Trade Coach API error ${res.status}: ${body.slice(0, 200)}`);
  }

  return res.json();
}

// ── Local cache ───────────────────────────────────────────────────────────────

const CACHE_KEY = 'trade_coach_result_v1';

export function cacheCoachingResult(result: CoachingResult): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({
      ...result,
      cached_at: Date.now(),
    }));
  } catch { /* storage full */ }
}

export function loadCachedCoachingResult(): (CoachingResult & { cached_at: number }) | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
