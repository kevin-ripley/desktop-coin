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

export type SniperStrategy = 'survivor' | 'pregrad' | 'both' | 'mature' | 'watchlist';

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
  min_buy_pressure:      number;   // minimum buy ratio (0-1)
  min_volume_h1_usd:     number;   // minimum h1 volume in USD (mature strategy)
  daily_loss_limit_sol?:   number;  // stop bot if session loses this much SOL (negative)
  price_check_interval_ms?: number; // ms between TP/SL checks (0 = disable TP/SL)
  price_check_duration_ms?: number; // auto-sell after this many ms regardless of P&L (0 = use strategy timeout)
  sell_slippage_pct?:      number;  // sell slippage as decimal (0.25 = 25%)
  bypass_filters:          boolean; // skip all entry filters — debug/testing only
  enable_moonbag?:         boolean; // default true; false = TP sells 100% (no moonbag)
  // Pump.fun MC-based strategy
  pump_fun_only?:          boolean; // true = only trade pump_feed tokens (pump.fun)
  target_mc_usd?:          number;  // MC-based sell target ($). 0 = use % TP instead.
  // Watchlist strategy filters
  max_dev_hold_pct?:       number;  // max dev wallet holding % (default 15)
  max_bundler_hold_pct?:   number;  // max bundled wallets holding % (default 40)
  max_insider_hold_pct?:   number;  // max insider wallets holding % (default 40)
  min_watchlist_volume_usd?: number; // min volume USD for watchlist buy (default 2000)
  min_watchlist_mc_usd?:     number; // min market cap for watchlist buy (default 5500)
  // Snipe mode settings (active when bypass_filters=true)
  snipe_priority_fee_lam?: number;  // priority fee in lamports (default 200k)
  snipe_slippage_bps?:     number;  // max slippage in basis points (default 1500 = 15%)
  use_jito?:               boolean; // dual submit via Jito + RPC (default true)
  snipe_safety_strict?:    boolean; // reject on warning flags too (default false)
}

export interface SniperPosition {
  id:                string;
  mint:              string;
  symbol:            string;
  strategy:          string;
  entry_price_usd:   number;
  entry_mc_usd:      number;
  entry_sol:         number;
  entry_ts:          number;
  tokens_held:       number;
  peak_price_usd:    number;
  tp_hit:            boolean;
  moonbag_tokens:    number;
  current_price_usd: number;
  pnl_pct:           number;
  pnl_sol:           number;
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
  total_trades:    number;
  wins:            number;
  losses:          number;
  win_rate:        number;
  total_pnl_sol:   number;
  session_pnl_sol: number;
}

export interface StrategyBreakdown {
  trades:       number;
  wins:         number;
  losses:       number;
  win_rate:     number | null;
  avg_pnl_pct:  number | null;
  avg_hold_min: number | null;
}

export interface SniperAnalytics {
  by_strategy:    Record<string, StrategyBreakdown>;
  by_exit_reason: Record<string, StrategyBreakdown>;
  best_trades:    SniperTrade[];
  worst_trades:   SniperTrade[];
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
  autonomous_count:   number;
  stats:              SniperStats;
  analytics:          SniperAnalytics;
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
  mint_revoked:       boolean;
  mint_revoked_known: boolean;   // true only when Helius confirmed the status
  has_socials:        boolean;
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
  take_profit_pct:     0.35,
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
  min_volume_h1_usd:   10_000,
  bypass_filters:      false,
};

/** Pump.fun Snipe config — buy new pump.fun mints at $3k-$5k MC, sell at $7k MC.
 *  Uses bypass_filters for pump.fun-only sourcing + lightweight sanity gates.
 *  12-point safety scoring. Jito bundles + dynamic priority fees.
 *  Hard SL at -15% as safety net. Auto-sell after 10 min if no target hit. */
export const DEBUG_SNIPER_CONFIG: SniperConfig = {
  ...DEFAULT_SNIPER_CONFIG,
  bypass_filters:          true,     // pump.fun only + lightweight gates
  pump_fun_only:           true,     // only trade pump_feed tokens
  position_sol:            0.005,    // 0.005 SOL per trade
  max_positions:           5,
  // MC-based entry window
  mc_min_usd:              3_000,    // buy above $3k MC
  mc_max_usd:              5_000,    // buy below $5k MC
  // MC-based exit
  target_mc_usd:           7_000,    // sell when MC reaches $7k
  // Safety net exits
  stop_loss_pct:           0.15,     // -15% hard stop
  take_profit_pct:         1.50,     // 150% fallback TP (MC target should hit first)
  daily_loss_limit_sol:    -0.10,
  enable_moonbag:          false,    // full exit on target
  price_check_interval_ms: 3_000,    // check every 3s
  price_check_duration_ms: 600_000,  // auto-sell after 10 min if no target hit
  sell_slippage_pct:       0.25,     // 25% sell slippage
  // Snipe mode
  snipe_priority_fee_lam:  200_000,
  snipe_slippage_bps:      1500,     // 15% for fresh pump.fun tokens
  use_jito:                true,
  snipe_safety_strict:     false,
};

/** Mature momentum config — coins ≥20min old, MC ≥$20k, h1 vol ≥$10k. */
export const MATURE_SNIPER_CONFIG: SniperConfig = {
  ...DEFAULT_SNIPER_CONFIG,
  strategy:            'mature',
  mc_min_usd:          20_000,
  mc_max_usd:          500_000,
  min_age_seconds:     1_200,    // 20 minutes
  max_age_seconds:     86_400,   // 24h — no real upper cap
  min_volume_h1_usd:   10_000,
  min_holder_count:    50,
  min_liquidity_usd:   5_000,
  max_risk_score:      60,       // slightly looser — proven survivor
  min_buy_pressure:    0.40,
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
  min_volume_h1_usd:    0,
  bypass_filters:       false,
};

/** Watchlist config — pump.fun only, on-chain enrichment, dev/bundler/insider filters.
 *  Detects new mints, caches them, enriches with RPC data, buys when filters pass.
 *  SL/TP fully configurable. */
export const WATCHLIST_SNIPER_CONFIG: SniperConfig = {
  ...DEFAULT_SNIPER_CONFIG,
  strategy:                'watchlist',
  pump_fun_only:           true,
  max_age_seconds:         900,          // 15 min watchlist window
  min_age_seconds:         0,
  // On-chain filters
  max_dev_hold_pct:        15,           // max dev holding %
  max_bundler_hold_pct:    40,           // max bundler holding %
  max_insider_hold_pct:    40,           // max insider holding %
  min_watchlist_volume_usd: 2_000,       // min volume $2k
  min_watchlist_mc_usd:     5_500,       // min MC $5.5k
  // Position management
  position_sol:            0.05,
  stop_loss_pct:           0.15,         // -15% hard stop
  take_profit_pct:         0.35,         // +35% TP
  max_positions:           5,
  enable_moonbag:          false,
  price_check_interval_ms: 3_000,
  price_check_duration_ms: 600_000,      // auto-sell after 10 min
  sell_slippage_pct:       0.25,
  bypass_filters:          false,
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

/** Fetch per-strategy and per-exit-reason performance analytics. */
export async function getSniperAnalytics(): Promise<SniperAnalytics | null> {
  return _get<SniperAnalytics>('/api/sniper/analytics');
}

export interface SweepResult {
  ok:                boolean;
  swept_sol:         number;
  tx_sig:            string | null;
  cumulative_wallet: string;
  error:             string | null;
}

export interface CloseAllResult {
  ok:      boolean;
  closed:  number;
  failed:  number;
  trades:  { symbol: string; pnl_sol: number; pnl_pct: number }[];
}

/** Close all open positions immediately (live sell or paper sell). */
export async function closeAllPositions(): Promise<CloseAllResult | null> {
  return _post<CloseAllResult>('/api/sniper/close-all');
}

export interface SellTokenResult {
  ok:            boolean;
  mint:          string;
  tokens_sold?:  number;
  sol_received?: number;
  tx_sig?:       string;
  error?:        string;
}

/** Sell all of a specific token from the bot wallet by mint address. */
export async function sellTokenByMint(mint: string): Promise<SellTokenResult | null> {
  return _post<SellTokenResult>('/api/sniper/sell-token', { mint });
}

/** Scan bot wallet on-chain holdings and reconcile with tracked positions. */
export interface SyncWalletResult {
  ok:       boolean;
  error?:   string;
  added:    { mint: string; symbol: string; balance: number; ui_amount: number; price_usd: number }[];
  removed:  { mint: string; symbol: string; was_tokens: number }[];
  updated:  { mint: string; symbol: string; old_balance: number; new_balance: number }[];
  holdings: { mint: string; balance: number; decimals: number; ui_amount: number; tracked: boolean }[];
}

export async function syncWalletPositions(): Promise<SyncWalletResult | null> {
  return _post<SyncWalletResult>('/api/sniper/sync-wallet');
}

/** Transfer withdrawable balance (above 0.1 SOL reserve) from bot wallet to CUMULITIVE_WALLET. */
export async function sweepSniperProfits(): Promise<SweepResult | null> {
  return _post<SweepResult>('/api/sniper/sweep');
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
