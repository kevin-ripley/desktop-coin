/**
 * botApiService.ts
 * ----------------
 * Frontend API client for the backend Jupiter bot service.
 *
 * The bot runs entirely on the FastAPI backend using a dedicated keypair —
 * no Phantom approval required. The frontend is just a control panel that
 * sends commands and polls status.
 *
 * All functions return null / void silently when the backend is offline.
 */

import type { BotConfig } from './jupiterBotService';

const BACKEND = 'http://localhost:8000';

// ── Response types (snake_case — matches Python backend) ──────────────────

export interface BotRoundTrip {
  id:                   number;
  start_ms:             number;
  input_sol_lamports:   number;
  simulated:            boolean;
  status:               'executing' | 'complete' | 'failed' | 'skipped';
  end_ms?:              number;
  output_sol_lamports?: number;
  profit_lamports?:     number;
  forward_tx_sig?:      string;
  reverse_tx_sig?:      string;
  skip_reason?:         string;
  // Cross-DEX fields (present when strategy != 'roundtrip')
  token_mint?:          string;
  cheaper_dex?:         'raydium' | 'orca';
  spread_pct?:          number;
}

export interface BotRoundTripCheck {
  // Roundtrip fields
  forward_in_lamports?:   number;
  reverse_out_lamports?:  number;
  fee_estimate_lamports?: number;
  net_profit_lamports?:   number;
  is_profitable:          boolean;
  forward_price_impact?:  string;
  // Cross-DEX fields
  token_mint?:            string;
  raydium_out?:           number;
  orca_out?:              number;
  spread_pct?:            number;
  net_profit_pct?:        number;
}

export interface BotStatus {
  phase:                          string;
  is_simulation:                  boolean;
  is_running:                     boolean;
  round_trips:                    BotRoundTrip[];
  current_round_trip_id:          number | null;
  last_checked_at:                number | null;
  last_round_trip_check:          BotRoundTripCheck | null;
  consecutive_errors:             number;
  skipped_count:                  number;
  sol_balance_lamports:           number | null;
  starting_sol_balance_lamports:  number | null;
  total_profit_lamports:          number;
  cycle_count:                    number;
  error:                          string | null;
  stopped_reason:                 string | null;
  public_key:                     string;
  config:                         Record<string, unknown> | null;
  // Profit sweep (populated after stop)
  swept_lamports:                 number;
  sweep_tx_sig:                   string | null;
  cumulative_wallet:              string;
}

// ── Config converter (camelCase frontend → snake_case backend) ─────────────

function configToRequest(cfg: BotConfig): Record<string, unknown> {
  return {
    strategy:                 cfg.strategy,
    input_mint:               cfg.inputMint,
    output_mint:              cfg.outputMint,
    input_amount_sol:         cfg.inputAmountSol,
    target_mints:             cfg.targetMints,
    max_targets_per_cycle:    cfg.maxTargetsPerCycle,
    min_spread_pct:           cfg.minSpreadPct,
    max_spread_pct:           cfg.maxSpreadPct,
    slippage_bps:             cfg.slippageBps,
    dynamic_slippage_max_bps: cfg.dynamicSlippageMaxBps,
    priority_fee_level:       cfg.priorityFeeLevel,
    min_profit_lamports:      cfg.minProfitLamports,
    max_price_impact_pct:     cfg.maxPriceImpactPct,
    min_pool_depth_sol:       cfg.minPoolDepthSol,
    min_sol_reserve_lamports: cfg.minSolReserveLamports,
    max_consecutive_errors:   cfg.maxConsecutiveErrors,
    tp_lamports:              cfg.tpLamports,
    sl_lamports:              cfg.slLamports,
    use_jito:                 cfg.useJito,
    interval_ms:              cfg.intervalMs,
  };
}

// ── API calls ──────────────────────────────────────────────────────────────

export async function getBotStatus(): Promise<BotStatus | null> {
  try {
    const res = await fetch(`${BACKEND}/api/bot/status`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return null;
    return res.json() as Promise<BotStatus>;
  } catch {
    return null;
  }
}

export async function getBotPublicKey(): Promise<string | null> {
  try {
    const res = await fetch(`${BACKEND}/api/bot/pubkey`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return null;
    const data = await res.json() as { public_key: string };
    return data.public_key;
  } catch {
    return null;
  }
}

export async function startBot(config: BotConfig): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`${BACKEND}/api/bot/start`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(configToRequest(config)),
      signal:  AbortSignal.timeout(5_000),
    });
    if (!res.ok) return { ok: false, error: `Backend error ${res.status}` };
    return res.json() as Promise<{ ok: boolean; error?: string }>;
  } catch {
    return { ok: false, error: 'Backend offline — start the FastAPI server first.' };
  }
}

export interface SweepResult {
  swept_lamports:   number;
  sweep_tx_sig:     string | null;
  cumulative_wallet: string;
}

export async function stopBot(): Promise<SweepResult> {
  const empty: SweepResult = { swept_lamports: 0, sweep_tx_sig: null, cumulative_wallet: '' };
  try {
    const res = await fetch(`${BACKEND}/api/bot/stop`, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),  // sweep can take a few seconds
    });
    if (!res.ok) return empty;
    return (await res.json()) as SweepResult;
  } catch {
    return empty;
  }
}

export async function resetBot(): Promise<void> {
  try {
    await fetch(`${BACKEND}/api/bot/reset`, {
      method: 'POST',
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // ignore
  }
}

// ── Diagnostic logs ────────────────────────────────────────────────────────

export interface BotLogEntry {
  ts:    number;
  level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
  msg:   string;
  data:  Record<string, unknown> | null;
}

export async function getBotLogs(limit = 200): Promise<BotLogEntry[]> {
  try {
    const res = await fetch(`${BACKEND}/api/bot/logs?limit=${limit}`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return [];
    const json = await res.json() as { logs: BotLogEntry[] };
    return json.logs;
  } catch {
    return [];
  }
}

/**
 * Live-update the target mint list while the bot is running.
 * Called by JupiterBotPage to push top-volume pump.fun tokens every scan cycle.
 */
export async function updateBotTargets(mints: string[]): Promise<void> {
  try {
    await fetch(`${BACKEND}/api/bot/targets`, {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ mints }),
      signal:  AbortSignal.timeout(3_000),
    });
  } catch {
    // ignore — non-critical, targets will be pushed again next cycle
  }
}
