/**
 * strategyLabService.ts
 * ---------------------
 * HTTP client for the Strategy Lab backend endpoints.
 *
 * All functions return null / false on network failure so the UI degrades
 * gracefully when the backend is not running.
 */

import type { EngineFeatures } from '../engine/types';

const BACKEND =
  (import.meta.env.VITE_BACKEND_URL as string | undefined) ?? 'http://localhost:8000';

function fetchWithTimeout(
  url: string,
  init?: RequestInit,
  timeoutMs = 5_000,
): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

// ── Rug gate ───────────────────────────────────────────────────────────────

export interface RugGateResult {
  is_rug: boolean;
  probability: number;
  threshold: number;
  model_available: boolean;
}

/** Map enriched EngineFeatures to the flat dict the rug gate expects. */
function buildRugGateFeatures(f: EngineFeatures): Record<string, unknown> {
  return {
    market_cap_usd:         f.marketCapUsd,
    market_cap:             f.marketCapUsd,
    holder_count:           f.holderCount,
    top10_holder_pct:       f.top10HolderPct,
    buy_pressure:           f.buyPressureH1,
    buy_pressure_h1:        f.buyPressureH1,
    volatility_score:       f.volatility1h,
    volatility_1h:          f.volatility1h,
    volume_24h:             f.volumeH1usd,
    volume_5m:              f.volume5m,
    dev_volume_24h:         f.devExitScore ?? 0,   // proxy: exit-score as dev pressure
    cluster_concentration:  f.clusterConcentration ?? 0,
    launch_velocity:        f.launchVelocityScore  ?? 0,
    // Fields the rug detector uses that aren't directly in EngineFeatures
    bonding_progress:       0,
    buys_24h:               0,
    sells_24h:              0,
    quality_score:          0,
    price_usd:              0,
    liquidity:              0,
    sentiment:              'neutral',
  };
}

export async function getRugGatePrediction(
  mintAddress: string,
  features: EngineFeatures,
): Promise<RugGateResult | null> {
  try {
    const res = await fetchWithTimeout(
      `${BACKEND}/api/strategy-lab/rug-gate`,
      {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          mint_address: mintAddress,
          features:     buildRugGateFeatures(features),
        }),
      },
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function getRugGateStatus(): Promise<{ model_available: boolean } | null> {
  try {
    const res = await fetchWithTimeout(`${BACKEND}/api/strategy-lab/rug-gate/status`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// ── Backtest ───────────────────────────────────────────────────────────────

export interface TradeLogEntry {
  type:       string;
  token:      string;
  price:      number;
  pnl_pct?:   number;
  reason?:    string;
  timestamp:  number;
}

export interface BacktestResult {
  total_return_pct:  number;
  final_balance_sol: number;
  sharpe_ratio:      number;
  max_drawdown_pct:  number;
  win_rate:          number;
  num_trades:        number;
  num_closed_trades: number;
  trade_log:         TradeLogEntry[];
}

export async function runBacktest(
  tokens: string[],
  lookbackHours = 168,
): Promise<BacktestResult | null> {
  try {
    const res = await fetchWithTimeout(
      `${BACKEND}/api/strategy-lab/backtest`,
      {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ tokens, lookback_hours: lookbackHours }),
      },
      60_000, // backtest can be slow
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// ── Strategy management ────────────────────────────────────────────────────

export async function getCurrentStrategy(): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(`${BACKEND}/api/strategy-lab/strategy`);
    if (!res.ok) return null;
    const data = await res.json();
    return (data.code as string) ?? null;
  } catch {
    return null;
  }
}

export async function saveStrategy(code: string): Promise<boolean> {
  try {
    const res = await fetchWithTimeout(`${BACKEND}/api/strategy-lab/strategy`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ code }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// ── Optimizer ─────────────────────────────────────────────────────────────

export interface OptimizerStatus {
  running:            boolean;
  current_iteration:  number;
  total_iterations:   number;
  model:              string;
  last_metrics:       Omit<BacktestResult, 'trade_log'> | null;
  logs:               string[];
  started_at:         string | null;
  stopped_at:         string | null;
}

export async function startOptimizer(
  iterations: number,
  tokens: string[],
  model = 'qwen2.5-coder:latest',
): Promise<boolean> {
  try {
    const res = await fetchWithTimeout(
      `${BACKEND}/api/strategy-lab/optimizer/start`,
      {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ iterations, tokens, model }),
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}

export async function stopOptimizer(): Promise<boolean> {
  try {
    const res = await fetchWithTimeout(
      `${BACKEND}/api/strategy-lab/optimizer/stop`,
      { method: 'POST' },
    );
    return res.ok;
  } catch {
    return false;
  }
}

export async function getOptimizerStatus(): Promise<OptimizerStatus | null> {
  try {
    const res = await fetchWithTimeout(`${BACKEND}/api/strategy-lab/optimizer/status`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}
