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
}

export interface BotRoundTripCheck {
  forward_in_lamports:   number;
  reverse_out_lamports:  number;
  fee_estimate_lamports: number;
  net_profit_lamports:   number;
  is_profitable:         boolean;
  forward_price_impact:  string;
}

export interface BotStatus {
  phase:                  string;
  is_simulation:          boolean;
  is_running:             boolean;
  round_trips:            BotRoundTrip[];
  current_round_trip_id:  number | null;
  last_checked_at:        number | null;
  last_round_trip_check:  BotRoundTripCheck | null;
  consecutive_errors:     number;
  skipped_count:          number;
  sol_balance_lamports:   number | null;
  total_profit_lamports:  number;
  cycle_count:            number;
  error:                  string | null;
  stopped_reason:         string | null;
  public_key:             string;
  config:                 Record<string, unknown> | null;
}

// ── Config converter (camelCase frontend → snake_case backend) ─────────────

function configToRequest(cfg: BotConfig): Record<string, unknown> {
  return {
    input_mint:               cfg.inputMint,
    output_mint:              cfg.outputMint,
    input_amount_sol:         cfg.inputAmountSol,
    slippage_bps:             cfg.slippageBps,
    dynamic_slippage_max_bps: cfg.dynamicSlippageMaxBps,
    priority_fee_level:       cfg.priorityFeeLevel,
    min_profit_lamports:      cfg.minProfitLamports,
    max_price_impact_pct:     cfg.maxPriceImpactPct,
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

export async function stopBot(): Promise<void> {
  try {
    await fetch(`${BACKEND}/api/bot/stop`, {
      method: 'POST',
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // ignore — backend may already be stopped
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
