/**
 * sniperApiService.ts
 * --------------------
 * API client for the sniper bot backend (/api/sniper/*).
 *
 * The sniper operates on the backend (Python/FastAPI) to ensure continuous
 * operation even when the frontend tab is backgrounded or the browser throttles
 * JavaScript execution. The frontend acts as a control panel + data feeder.
 *
 * Data flow:
 *   1. usePumpFunCoins.ts → live token feed → sniperApiService.pushCandidates()
 *   2. Backend evaluates candidates against filters every 5s
 *   3. Frontend polls /api/sniper/status every 3s for positions + stats
 */

const BACKEND_BASE = 'http://localhost:8000';

// ── Types ──────────────────────────────────────────────────────────────────

export type SniperStrategy = 'survivor' | 'pregrad' | 'both';

export interface SniperConfig {
  strategy:            SniperStrategy;
  position_sol:        number;    // SOL per trade (default 0.10)
  stop_loss_pct:       number;    // 0.15 = -15% hard stop
  take_profit_pct:     number;    // 0.50 = +50% take profit
  max_positions:       number;    // max concurrent open positions
  max_bot_ratio:       number;    // reject if bot volume > this ratio (0-1)
  min_holder_count:    number;    // reject if fewer holders than this
  max_risk_score:      number;    // AI risk score ceiling (0-100)
  min_liquidity_usd:   number;    // minimum USD liquidity
  interval_ms:         number;    // evaluation cycle interval in ms
  require_revoked_mint: boolean;  // reject tokens with active mint authority
  // Configurable windows (widen for testing)
  mc_min_usd:          number;    // minimum MC to consider ($)
  mc_max_usd:          number;    // maximum MC to consider ($)
  min_age_seconds:     number;    // minimum token age in seconds
  max_age_seconds:     number;    // maximum token age in seconds
  min_buy_pressure:    number;    // minimum buy ratio (0-1)
}

export interface SniperPosition {
  id:              string;
  mint:            string;
  symbol:          string;
  strategy:        string;
  entry_price_usd: number;
  entry_mc_usd:    number;
  entry_sol:       number;
  entry_ts:        number;
  tokens_held:     number;
  peak_price_usd:  number;
  tp_hit:          boolean;
  moonbag_tokens:  number;
}

export interface SniperTrade {
  id:              string;
  mint:            string;
  symbol:          string;
  strategy:        string;
  entry_price_usd: number;
  exit_price_usd:  number;
  entry_mc_usd:    number;
  exit_mc_usd:     number;
  entry_sol:       number;
  exit_sol:        number;
  pnl_sol:         number;
  pnl_pct:         number;
  exit_reason:     string;
  entry_ts:        number;
  exit_ts:         number;
  simulated:       boolean;
}

export interface SniperStats {
  total_trades:  number;
  wins:          number;
  losses:        number;
  win_rate:      number;
  total_pnl_sol: number;
}

export interface SniperStatus {
  is_running:         boolean;
  is_simulation:      boolean;
  cycle_count:        number;
  consecutive_errors: number;
  stopped_reason:     string | null;
  error:              string | null;
  config:             Partial<SniperConfig> | null;
  open_positions:     SniperPosition[];
  closed_trades:      SniperTrade[];
  candidate_count:    number;
  stats:              SniperStats;
}

export interface SniperLogEntry {
  ts:    number;
  level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
  msg:   string;
  data:  Record<string, unknown> | null;
}

export interface SniperCandidate {
  mint:             string;
  symbol:           string;
  name:             string;
  mc_usd:           number;
  price_usd:        number;
  volume_5m_usd:    number;
  volume_h1_usd:    number;
  volume_h6_usd:    number;
  bot_volume_ratio: number;
  holder_count:     number;
  liquidity_usd:    number;
  age_seconds:      number;
  risk_score:       number;
  mint_revoked:     boolean;
  has_socials:      boolean;
  lp_locked:        boolean;
  dev_hold_pct:     number;
  price_change_5m:  number;
  price_change_h1:  number;
  buy_pressure_h1:  number;
}

// ── Default config ─────────────────────────────────────────────────────────

export const DEFAULT_SNIPER_CONFIG: SniperConfig = {
  strategy:            'survivor',
  position_sol:        0.10,
  stop_loss_pct:       0.15,
  take_profit_pct:     0.50,
  max_positions:       5,
  max_bot_ratio:       0.70,
  min_holder_count:    30,
  max_risk_score:      55,
  min_liquidity_usd:   5_000,
  interval_ms:         5_000,
  require_revoked_mint: true,
  mc_min_usd:          15_000,
  mc_max_usd:          60_000,
  min_age_seconds:     90,
  max_age_seconds:     480,
  min_buy_pressure:    0.45,
};

/** Loose config for paper testing — passes nearly all tokens through. */
export const TEST_SNIPER_CONFIG: SniperConfig = {
  ...DEFAULT_SNIPER_CONFIG,
  require_revoked_mint: false,
  min_holder_count:     5,
  max_risk_score:       90,
  max_bot_ratio:        0.95,
  min_liquidity_usd:    500,
  mc_min_usd:           1_000,
  mc_max_usd:           500_000,
  min_age_seconds:      0,
  max_age_seconds:      86_400,   // 24h
  min_buy_pressure:     0.0,
};

// ── API helpers ────────────────────────────────────────────────────────────

async function _post<T>(path: string, body?: unknown): Promise<T | null> {
  try {
    const res = await fetch(`${BACKEND_BASE}${path}`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    body ? JSON.stringify(body) : undefined,
      signal:  AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    return res.json() as Promise<T>;
  } catch {
    return null;
  }
}

async function _patch<T>(path: string, body: unknown): Promise<T | null> {
  try {
    const res = await fetch(`${BACKEND_BASE}${path}`, {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(body),
      signal:  AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    return res.json() as Promise<T>;
  } catch {
    return null;
  }
}

async function _get<T>(path: string, params?: Record<string, string | number>): Promise<T | null> {
  try {
    const url = new URL(`${BACKEND_BASE}${path}`);
    if (params) {
      Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, String(v)));
    }
    const res = await fetch(url.toString(), { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return null;
    return res.json() as Promise<T>;
  } catch {
    return null;
  }
}

// ── Public API ─────────────────────────────────────────────────────────────

/** Fetch current sniper status, positions, and stats. */
export async function getSniperStatus(): Promise<SniperStatus | null> {
  return _get<SniperStatus>('/api/sniper/status');
}

/** Start the sniper with the given config. */
export async function startSniper(config: SniperConfig): Promise<{ ok: boolean; message?: string; error?: string } | null> {
  return _post('/api/sniper/start', config);
}

/** Stop the sniper gracefully. */
export async function stopSniper(): Promise<{ ok: boolean; total_pnl_sol?: number } | null> {
  return _post('/api/sniper/stop');
}

/** Reset the sniper (stop + clear all history). */
export async function resetSniper(): Promise<{ ok: boolean } | null> {
  return _post('/api/sniper/reset');
}

/**
 * Push current scanner tokens as candidates to the backend sniper.
 * Call this every time the token list updates (every ~5-15s from DexScreener refresh).
 */
export async function pushSniperCandidates(candidates: SniperCandidate[]): Promise<void> {
  await _patch('/api/sniper/candidates', { candidates });
}

/** Fetch closed trade history. */
export async function getSniperTrades(limit = 100, strategy?: string): Promise<SniperTrade[]> {
  const params: Record<string, string | number> = { limit };
  if (strategy) params.strategy = strategy;
  const res = await _get<{ trades: SniperTrade[] }>('/api/sniper/trades', params);
  return res?.trades ?? [];
}

/** Fetch diagnostic logs. */
export async function getSniperLogs(limit = 200): Promise<SniperLogEntry[]> {
  const res = await _get<{ logs: SniperLogEntry[] }>('/api/sniper/logs', { limit });
  return res?.logs ?? [];
}

/** Check if the sniper backend is reachable. */
export async function checkSniperHealth(): Promise<boolean> {
  try {
    const res = await fetch(`${BACKEND_BASE}/api/health`, { signal: AbortSignal.timeout(3_000) });
    return res.ok;
  } catch {
    return false;
  }
}
