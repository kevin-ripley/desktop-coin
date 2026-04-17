/**
 * strategyLabService.ts
 * ---------------------
 * HTTP client for the Strategy Lab backend endpoints.
 *
 * All functions return null / false on network failure so the UI degrades
 * gracefully when the backend is not running.
 */

const BACKEND =
  (import.meta.env.VITE_BACKEND_URL as string | undefined) ?? 'http://localhost:8000';

function fetchWithTimeout(
  url: string,
  init?: RequestInit,
  timeoutMs = 5_000,
): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

// ── Backtest ───────────────────────────────────────────────────────────────

export interface BacktestConfig {
  initial_balance: number;
  max_position_size: number;
  stop_loss_pct: number;
  slippage_pct: number;
  fee_pct: number;
}

export const DEFAULT_BACKTEST_CONFIG: BacktestConfig = {
  initial_balance: 10.0,
  max_position_size: 0.25,
  stop_loss_pct: 0.10,
  slippage_pct: 0.01,
  fee_pct: 0.0025,
};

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
  portfolio_values?: number[];
  timestamps?:       number[];
  baseline_return_pct?: number;
  baseline_portfolio_values?: number[];
}

export interface SplitBacktestResult {
  in_sample:      BacktestResult;
  out_of_sample:  BacktestResult | { error: string };
}

export async function runBacktest(
  tokens: string[],
  lookbackHours = 168,
  config?: Partial<BacktestConfig>,
): Promise<BacktestResult | null> {
  try {
    const body: Record<string, unknown> = { tokens, lookback_hours: lookbackHours };
    if (config) {
      if (config.initial_balance !== undefined) body.initial_balance = config.initial_balance;
      if (config.max_position_size !== undefined) body.max_position_size = config.max_position_size;
      if (config.stop_loss_pct !== undefined) body.stop_loss_pct = config.stop_loss_pct;
      if (config.slippage_pct !== undefined) body.slippage_pct = config.slippage_pct;
      if (config.fee_pct !== undefined) body.fee_pct = config.fee_pct;
    }
    const res = await fetchWithTimeout(
      `${BACKEND}/api/strategy-lab/backtest`,
      {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(body),
      },
      60_000, // backtest can be slow
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function runBacktestSplit(
  tokens: string[],
  lookbackHours = 168,
  splitPct = 0.7,
  config?: Partial<BacktestConfig>,
): Promise<SplitBacktestResult | null> {
  try {
    const body: Record<string, unknown> = {
      tokens,
      lookback_hours: lookbackHours,
      split_pct: splitPct,
    };
    if (config) {
      if (config.initial_balance !== undefined) body.initial_balance = config.initial_balance;
      if (config.max_position_size !== undefined) body.max_position_size = config.max_position_size;
      if (config.stop_loss_pct !== undefined) body.stop_loss_pct = config.stop_loss_pct;
      if (config.slippage_pct !== undefined) body.slippage_pct = config.slippage_pct;
      if (config.fee_pct !== undefined) body.fee_pct = config.fee_pct;
    }
    const res = await fetchWithTimeout(
      `${BACKEND}/api/strategy-lab/backtest/split`,
      {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(body),
      },
      90_000,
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

export async function saveStrategy(code: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetchWithTimeout(`${BACKEND}/api/strategy-lab/strategy`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ code }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      return { ok: false, error: data.detail ?? `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'Network error' };
  }
}

// ── Strategy versioning ───────────────────────────────────────────────────

export interface StrategyVersion {
  version:  number;
  saved_at: string;
  metrics:  Omit<BacktestResult, 'trade_log' | 'portfolio_values' | 'timestamps'> | null;
  has_code: boolean;
}

export async function getStrategyVersions(): Promise<StrategyVersion[]> {
  try {
    const res = await fetchWithTimeout(`${BACKEND}/api/strategy-lab/strategy/versions`);
    if (!res.ok) return [];
    const data = await res.json();
    return data.versions ?? [];
  } catch {
    return [];
  }
}

export async function restoreStrategyVersion(version: number): Promise<boolean> {
  try {
    const res = await fetchWithTimeout(
      `${BACKEND}/api/strategy-lab/strategy/restore/${version}`,
      { method: 'POST' },
    );
    return res.ok;
  } catch {
    return false;
  }
}

export async function getStrategyVersionCode(version: number): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(
      `${BACKEND}/api/strategy-lab/strategy/version/${version}`,
    );
    if (!res.ok) return null;
    const data = await res.json();
    return data.code ?? null;
  } catch {
    return null;
  }
}

// ── Optimizer ─────────────────────────────────────────────────────────────

export type OptimizationTarget = 'sharpe' | 'win_rate' | 'total_return' | 'min_drawdown';

export interface OptimizerStatus {
  running:            boolean;
  current_iteration:  number;
  total_iterations:   number;
  model:              string;
  target:             OptimizationTarget;
  last_metrics:       Omit<BacktestResult, 'trade_log' | 'portfolio_values' | 'timestamps'> | null;
  best_metrics:       Omit<BacktestResult, 'trade_log' | 'portfolio_values' | 'timestamps'> | null;
  best_iteration:     number;
  last_error:         string | null;
  logs:               string[];
  started_at:         string | null;
  stopped_at:         string | null;
}

export async function startOptimizer(
  iterations: number,
  tokens: string[],
  model = 'llama3.2',
  target: OptimizationTarget = 'sharpe',
): Promise<boolean> {
  try {
    const res = await fetchWithTimeout(
      `${BACKEND}/api/strategy-lab/optimizer/start`,
      {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ iterations, tokens, model, target }),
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
