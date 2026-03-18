/**
 * JupiterBotPage.tsx
 * ------------------
 * Full-page Jupiter arbitrage bot control panel.
 *
 * The bot runs on the FastAPI backend with a dedicated signing keypair —
 * no Phantom approval needed. This page just sends commands and polls status.
 *
 * Layout:
 *   Header  — mode badge, title, start/stop/reset, backend status dot
 *   Notices — offline warning, simulation info, balance alert, errors
 *   Row 1   — Config card | Status card | Stats cards
 *   Row 2   — Round-trip history table
 */

import { useState, useEffect, useCallback } from 'react';
import {
  Bot, Play, Square, RefreshCw, ArrowLeftRight, Zap,
  TrendingUp, TrendingDown, Clock, Activity, AlertTriangle,
  CheckCircle, XCircle, Loader, Copy, ExternalLink,
} from 'lucide-react';
import {
  DEFAULT_CONFIG, PRIORITY_FEE_LEVELS, TOKEN_LABELS,
  SOL_MINT, USDC_MINT, USDT_MINT,
  type BotConfig, type PriorityFeeLevel,
} from '../services/jupiterBotService';
import {
  getBotStatus, getBotPublicKey, startBot, stopBot, resetBot,
  type BotStatus, type BotRoundTrip,
} from '../services/botApiService';

// ── Helpers ────────────────────────────────────────────────────────────────

function fmtTime(ms: number) {
  return new Date(ms).toLocaleTimeString([], {
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

function fmtSol(lamports: number) {
  return `${(lamports / 1e9).toFixed(6)} SOL`;
}

function fmtRate(rate: number, inMint: string, outMint: string) {
  if (!rate) return '—';
  const inL = TOKEN_LABELS[inMint] ?? '?';
  const outL = TOKEN_LABELS[outMint] ?? '?';
  const isUsd = outL === 'USDC' || outL === 'USDT';
  return isUsd
    ? `1 ${inL} = $${rate.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`
    : `1 ${inL} = ${rate.toFixed(6)} ${outL}`;
}

function phaseLabel(phase: string): string {
  const MAP: Record<string, string> = {
    idle:            'IDLE',
    checking:        'CHECKING QUOTES…',
    fwd_executing:   'EXECUTING FORWARD SWAP',
    fwd_confirming:  'CONFIRMING FORWARD SWAP',
    rev_executing:   'EXECUTING REVERSE SWAP',
    rev_confirming:  'CONFIRMING REVERSE SWAP',
    jito_submitting: 'SUBMITTING JITO BUNDLE',
  };
  return MAP[phase] ?? phase.toUpperCase();
}

function phaseColor(phase: string): string {
  if (phase === 'idle')                                              return 'text-zinc-400';
  if (phase === 'checking')                                          return 'text-blue-400';
  if (phase === 'fwd_executing' || phase === 'rev_executing')        return 'text-amber-400';
  if (phase === 'fwd_confirming' || phase === 'rev_confirming')      return 'text-yellow-400';
  if (phase === 'jito_submitting')                                   return 'text-purple-400';
  return 'text-zinc-400';
}

const PAIR_OPTIONS = [
  { inputMint: SOL_MINT, outputMint: USDC_MINT, label: 'SOL / USDC' },
  { inputMint: SOL_MINT, outputMint: USDT_MINT, label: 'SOL / USDT' },
];

// ── Sub-components ─────────────────────────────────────────────────────────

function StatCard({ label, value, sub, positive }: {
  label: string; value: string; sub?: string; positive?: boolean | null;
}) {
  const c = positive === true ? 'text-emerald-400'
    : positive === false ? 'text-red-400'
    : 'text-white';
  return (
    <div className="bg-zinc-900 rounded-2xl p-4 border border-zinc-800">
      <div className="text-[10px] uppercase tracking-widest text-zinc-500 mb-1">{label}</div>
      <div className={`text-xl font-bold ${c}`}>{value}</div>
      {sub && <div className="text-[11px] text-zinc-500 mt-0.5">{sub}</div>}
    </div>
  );
}

function PhaseDot({ phase }: { phase: string }) {
  if (phase === 'idle') return <div className="w-2 h-2 rounded-full bg-zinc-600" />;
  return <div className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />;
}

// ── Main Page ──────────────────────────────────────────────────────────────

export function JupiterBotPage() {
  // ── Local config state (for the edit form) ────────────────────────────
  const [config, setConfig]         = useState<BotConfig>(DEFAULT_CONFIG);
  const [editingConfig, setEditing] = useState(false);
  const [draft, setDraft]           = useState<BotConfig>(DEFAULT_CONFIG);

  // ── Backend state (polled) ────────────────────────────────────────────
  const [botStatus, setBotStatus]     = useState<BotStatus | null>(null);
  const [backendOnline, setOnline]    = useState(false);
  const [botPublicKey, setBotPubKey]  = useState<string | null>(null);
  const [startError, setStartError]   = useState<string | null>(null);
  const [copied, setCopied]           = useState(false);

  // ── Fetch public key once on mount ────────────────────────────────────
  useEffect(() => {
    getBotPublicKey().then(k => { if (k) setBotPubKey(k); });
  }, []);

  // ── Poll /api/bot/status every 2 seconds ──────────────────────────────
  useEffect(() => {
    let cancelled = false;

    const poll = async () => {
      const status = await getBotStatus();
      if (cancelled) return;
      if (status) {
        setOnline(true);
        setBotStatus(status);
        // Keep public key in sync if backend has it
        if (status.public_key && !botPublicKey) setBotPubKey(status.public_key);
      } else {
        setOnline(false);
      }
    };

    poll();
    const id = setInterval(poll, 2_000);
    return () => { cancelled = true; clearInterval(id); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Derived values ────────────────────────────────────────────────────
  const phase         = botStatus?.phase         ?? 'idle';
  const isRunning     = botStatus?.is_running     ?? false;
  const isSimulation  = botStatus?.is_simulation  ?? true;
  const roundTrips    = botStatus?.round_trips     ?? [];
  const rtCheck       = botStatus?.last_round_trip_check ?? null;
  const lastCheckedAt = botStatus?.last_checked_at       ?? null;

  const fwdRate = (() => {
    // Reconstruct approximate spot rate from last check
    if (!rtCheck) return 0;
    const inAmt  = rtCheck.forward_in_lamports;
    const outRaw = rtCheck.reverse_out_lamports;
    if (!inAmt) return 0;
    // forward: SOL in → token out; reverse: token → SOL out
    // Simple approximation: solOut / solIn
    return outRaw / inAmt;
  })();

  const completedTrips = roundTrips.filter((r: BotRoundTrip) => r.status === 'complete');
  const profitTrips    = completedTrips.filter((r: BotRoundTrip) => (r.profit_lamports ?? 0) > 0);
  const winRate        = completedTrips.length > 0
    ? Math.round((profitTrips.length / completedTrips.length) * 100)
    : null;

  // ── Actions ───────────────────────────────────────────────────────────

  const handleStart = useCallback(async () => {
    setStartError(null);
    const result = await startBot(config);
    if (!result.ok) {
      setStartError(result.error ?? 'Failed to start bot');
    }
  }, [config]);

  const handleStop = useCallback(async () => {
    await stopBot();
  }, []);

  const handleReset = useCallback(async () => {
    await resetBot();
    setBotStatus(null);
    setStartError(null);
  }, []);

  function saveConfig() {
    setConfig(draft);
    setEditing(false);
    if (isRunning) handleReset();
  }

  function copyPubKey() {
    if (!botPublicKey) return;
    navigator.clipboard.writeText(botPublicKey);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  // ── Render ────────────────────────────────────────────────────────────

  return (
    <div className="space-y-6">

      {/* ── Header ────────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Bot className="w-6 h-6 text-purple-400" />
          <div>
            <h1 className="text-2xl font-bold tracking-tight">Trading Bot</h1>
            <p className="text-sm text-zinc-500">Jupiter v6 round-trip · backend keypair · no wallet needed</p>
          </div>
          <span className={`text-xs font-bold px-2.5 py-1 rounded-full border ${
            isSimulation
              ? 'bg-amber-500/10 border-amber-500/30 text-amber-400'
              : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
          }`}>
            {isSimulation ? 'SIMULATION — DEVNET' : 'LIVE — MAINNET'}
          </span>
          {/* Backend online dot */}
          <div className="flex items-center gap-1.5">
            <div className={`w-2 h-2 rounded-full ${backendOnline ? 'bg-emerald-400' : 'bg-red-500'}`} />
            <span className="text-[11px] text-zinc-500">{backendOnline ? 'Backend online' : 'Backend offline'}</span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {(isRunning || roundTrips.length > 0) && (
            <button
              onClick={handleReset}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Reset
            </button>
          )}
          <button
            onClick={isRunning ? handleStop : handleStart}
            disabled={!backendOnline}
            className={`flex items-center gap-2 px-5 py-2.5 rounded-2xl text-sm font-semibold transition-all shadow-lg ${
              isRunning
                ? 'bg-red-500/20 text-red-400 border border-red-500/30 hover:bg-red-500/30'
                : 'bg-purple-500 text-white hover:bg-purple-400'
            } disabled:opacity-40 disabled:cursor-not-allowed`}
          >
            {isRunning
              ? <><Square className="w-4 h-4" /> Stop Bot</>
              : <><Play  className="w-4 h-4" /> Start Bot</>
            }
          </button>
        </div>
      </div>

      {/* ── Notices ───────────────────────────────────────────────────── */}

      {!backendOnline && (
        <div className="flex items-start gap-3 bg-red-500/10 border border-red-500/30 rounded-2xl px-4 py-3 text-sm text-red-400">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            <span className="font-semibold">Backend offline.</span>{' '}
            Start the FastAPI server:{' '}
            <code className="text-xs bg-red-900/30 px-1.5 py-0.5 rounded">
              uvicorn backend.main:app --reload --port 8000
            </code>
          </span>
        </div>
      )}

      {backendOnline && botPublicKey && (
        <div className="flex items-center gap-3 bg-zinc-800/60 border border-zinc-700 rounded-2xl px-4 py-3">
          <Bot className="w-4 h-4 shrink-0 text-purple-400" />
          <div className="flex-1 min-w-0">
            <div className="text-[11px] text-zinc-500 mb-0.5">Bot wallet (keypair stored on backend)</div>
            <div className="text-xs font-mono text-zinc-200 truncate">{botPublicKey}</div>
          </div>
          <button
            onClick={copyPubKey}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs text-zinc-400 hover:text-white hover:bg-zinc-700 transition-colors shrink-0"
          >
            <Copy className="w-3.5 h-3.5" />
            {copied ? 'Copied!' : 'Copy'}
          </button>
          <a
            href={`https://solscan.io/account/${botPublicKey}${isSimulation ? '?cluster=devnet' : ''}`}
            target="_blank" rel="noopener noreferrer"
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs text-zinc-400 hover:text-white hover:bg-zinc-700 transition-colors shrink-0"
          >
            <ExternalLink className="w-3.5 h-3.5" /> View
          </a>
        </div>
      )}

      {isSimulation && backendOnline && (
        <div className="flex items-center gap-3 bg-zinc-800/60 border border-zinc-700 rounded-2xl px-4 py-3 text-sm text-zinc-400">
          <Activity className="w-4 h-4 shrink-0 text-amber-400" />
          <span>
            <span className="text-amber-400 font-medium">Simulation mode</span> — real Jupiter quotes,
            no transactions submitted. Set{' '}
            <code className="text-xs bg-zinc-700 px-1 rounded">VITE_SOLANA_CLUSTER=mainnet-beta</code>{' '}
            and{' '}
            <code className="text-xs bg-zinc-700 px-1 rounded">VITE_TRADING_MODE=LIVE</code>{' '}
            in <code className="text-xs bg-zinc-700 px-1 rounded">.env.local</code> to go live.
          </span>
        </div>
      )}

      {botStatus?.sol_balance_lamports !== null
        && botStatus?.sol_balance_lamports !== undefined
        && !isSimulation
        && botStatus.sol_balance_lamports < 50_000_000 && (
        <div className="flex items-center gap-3 bg-red-500/10 border border-red-500/30 rounded-2xl px-4 py-3 text-sm text-red-400">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          Low bot wallet balance: {fmtSol(botStatus.sol_balance_lamports)} — fund the bot address above.
        </div>
      )}

      {botStatus?.stopped_reason && (
        <div className={`flex items-center gap-3 rounded-2xl px-4 py-3 text-sm border ${
          botStatus.stopped_reason.startsWith('Take-profit')
            ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
            : 'bg-amber-500/10 border-amber-500/30 text-amber-400'
        }`}>
          {botStatus.stopped_reason.startsWith('Take-profit')
            ? <CheckCircle className="w-4 h-4 shrink-0" />
            : <XCircle    className="w-4 h-4 shrink-0" />
          }
          {botStatus.stopped_reason}
        </div>
      )}

      {(botStatus?.error || startError) && !botStatus?.stopped_reason && (
        <div className="flex items-center gap-3 bg-red-500/10 border border-red-500/30 rounded-2xl px-4 py-3 text-sm text-red-400">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          {startError ?? botStatus?.error}
          {(botStatus?.consecutive_errors ?? 0) > 0 && (
            <span className="ml-auto text-xs text-red-500/70">
              {botStatus!.consecutive_errors}/{config.maxConsecutiveErrors} errors
            </span>
          )}
        </div>
      )}

      {/* ── Mid row: Config | Status | Stats ──────────────────────────── */}
      <div className="grid grid-cols-12 gap-5">

        {/* ── Config card ───────────────────────────────────────────── */}
        <div className="col-span-4 bg-zinc-900 rounded-3xl p-5 border border-zinc-800">
          <div className="flex items-center justify-between mb-4">
            <div className="text-xs uppercase tracking-widest text-zinc-500">Configuration</div>
            {!isRunning && (
              <button
                onClick={() => { setDraft(config); setEditing(v => !v); }}
                className="text-[11px] text-purple-400 hover:text-purple-300"
              >
                {editingConfig ? 'Cancel' : 'Edit'}
              </button>
            )}
          </div>

          {editingConfig ? (
            <div className="space-y-4">

              {/* Token pair */}
              <div>
                <label className="text-[11px] text-zinc-500 block mb-1.5">Token Pair</label>
                <div className="flex gap-2">
                  {PAIR_OPTIONS.map(opt => (
                    <button
                      key={opt.label}
                      onClick={() => setDraft(d => ({ ...d, inputMint: opt.inputMint, outputMint: opt.outputMint }))}
                      className={`flex-1 py-1.5 rounded-xl text-xs font-medium border transition-colors ${
                        draft.inputMint === opt.inputMint && draft.outputMint === opt.outputMint
                          ? 'bg-purple-500/20 border-purple-500/50 text-purple-300'
                          : 'bg-zinc-800 border-zinc-700 text-zinc-400 hover:text-white'
                      }`}
                    >{opt.label}</button>
                  ))}
                </div>
              </div>

              {/* Amount */}
              <div>
                <label className="text-[11px] text-zinc-500 block mb-1.5">Amount per cycle (SOL)</label>
                <input
                  type="number" min="0.001" step="0.001"
                  value={draft.inputAmountSol}
                  onChange={e => setDraft(d => ({ ...d, inputAmountSol: parseFloat(e.target.value) || 0.01 }))}
                  className="w-full bg-zinc-800 border border-zinc-700 rounded-xl px-3 py-2 text-sm text-white focus:outline-none focus:border-purple-500"
                />
              </div>

              {/* Min profit */}
              <div>
                <label className="text-[11px] text-zinc-500 block mb-1.5">
                  Min profit per cycle — {(draft.minProfitLamports / 1e9).toFixed(6)} SOL
                </label>
                <input
                  type="range" min="100" max="100000" step="100"
                  value={draft.minProfitLamports}
                  onChange={e => setDraft(d => ({ ...d, minProfitLamports: parseInt(e.target.value) }))}
                  className="w-full accent-purple-500"
                />
                <div className="flex justify-between text-[10px] text-zinc-600 mt-1">
                  <span>0.0000001</span><span>0.0001 SOL</span>
                </div>
              </div>

              {/* Priority fee */}
              <div>
                <label className="text-[11px] text-zinc-500 block mb-1.5">Priority Fee</label>
                <div className="flex gap-2">
                  {(Object.keys(PRIORITY_FEE_LEVELS) as PriorityFeeLevel[]).map(level => (
                    <button
                      key={level}
                      onClick={() => setDraft(d => ({ ...d, priorityFeeLevel: level }))}
                      className={`flex-1 py-1.5 rounded-xl text-xs font-medium border capitalize transition-colors ${
                        draft.priorityFeeLevel === level
                          ? 'bg-purple-500/20 border-purple-500/50 text-purple-300'
                          : 'bg-zinc-800 border-zinc-700 text-zinc-400 hover:text-white'
                      }`}
                    >{level}</button>
                  ))}
                </div>
                <div className="text-[10px] text-zinc-600 mt-1">
                  {PRIORITY_FEE_LEVELS[draft.priorityFeeLevel].toLocaleString()} µLamports/CU
                </div>
              </div>

              {/* Slippage ceiling */}
              <div>
                <label className="text-[11px] text-zinc-500 block mb-1.5">
                  Dynamic slippage ceiling — {draft.dynamicSlippageMaxBps / 100}%
                </label>
                <input
                  type="range" min="50" max="500" step="25"
                  value={draft.dynamicSlippageMaxBps}
                  onChange={e => setDraft(d => ({ ...d, dynamicSlippageMaxBps: parseInt(e.target.value) }))}
                  className="w-full accent-purple-500"
                />
              </div>

              {/* Max price impact */}
              <div>
                <label className="text-[11px] text-zinc-500 block mb-1.5">
                  Max price impact — {draft.maxPriceImpactPct}%
                </label>
                <input
                  type="range" min="0.1" max="5" step="0.1"
                  value={draft.maxPriceImpactPct}
                  onChange={e => setDraft(d => ({ ...d, maxPriceImpactPct: parseFloat(e.target.value) }))}
                  className="w-full accent-purple-500"
                />
              </div>

              {/* Min SOL reserve */}
              <div>
                <label className="text-[11px] text-zinc-500 block mb-1.5">
                  Min SOL reserve — {(draft.minSolReserveLamports / 1e9).toFixed(4)} SOL
                </label>
                <input
                  type="range" min="10000" max="100000000" step="10000"
                  value={draft.minSolReserveLamports}
                  onChange={e => setDraft(d => ({ ...d, minSolReserveLamports: parseInt(e.target.value) }))}
                  className="w-full accent-purple-500"
                />
              </div>

              {/* Interval */}
              <div>
                <label className="text-[11px] text-zinc-500 block mb-1.5">
                  Check interval — {draft.intervalMs / 1000}s
                </label>
                <input
                  type="range" min="5000" max="60000" step="5000"
                  value={draft.intervalMs}
                  onChange={e => setDraft(d => ({ ...d, intervalMs: parseInt(e.target.value) }))}
                  className="w-full accent-purple-500"
                />
                <div className="flex justify-between text-[10px] text-zinc-600 mt-1">
                  <span>5s</span><span>60s</span>
                </div>
              </div>

              {/* TP / SL */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-[11px] text-zinc-500 block mb-1.5">Take-profit (SOL)</label>
                  <input
                    type="number" min="0" step="0.001"
                    value={draft.tpLamports / 1e9}
                    onChange={e => setDraft(d => ({ ...d, tpLamports: Math.round(parseFloat(e.target.value || '0') * 1e9) }))}
                    placeholder="0 = off"
                    className="w-full bg-zinc-800 border border-zinc-700 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-emerald-500"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-zinc-500 block mb-1.5">Stop-loss (SOL)</label>
                  <input
                    type="number" max="0" step="0.001"
                    value={draft.slLamports / 1e9}
                    onChange={e => setDraft(d => ({ ...d, slLamports: Math.round(parseFloat(e.target.value || '0') * 1e9) }))}
                    placeholder="0 = off"
                    className="w-full bg-zinc-800 border border-zinc-700 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-red-500"
                  />
                </div>
              </div>

              {/* Max errors */}
              <div>
                <label className="text-[11px] text-zinc-500 block mb-1.5">
                  Auto-stop after — {draft.maxConsecutiveErrors} consecutive errors
                </label>
                <input
                  type="range" min="3" max="20"
                  value={draft.maxConsecutiveErrors}
                  onChange={e => setDraft(d => ({ ...d, maxConsecutiveErrors: parseInt(e.target.value) }))}
                  className="w-full accent-purple-500"
                />
              </div>

              <button
                onClick={saveConfig}
                className="w-full py-2 bg-purple-500 hover:bg-purple-400 text-white text-sm font-semibold rounded-xl transition-colors"
              >
                Save Configuration
              </button>
            </div>

          ) : (
            <div className="space-y-2.5">
              {[
                {
                  label: 'Pair',
                  value: (
                    <span className="flex items-center gap-1.5">
                      {TOKEN_LABELS[config.inputMint]}
                      <ArrowLeftRight className="w-3 h-3 text-zinc-500" />
                      {TOKEN_LABELS[config.outputMint]}
                    </span>
                  ),
                },
                { label: 'Amount',        value: `${config.inputAmountSol} SOL` },
                { label: 'Min profit',    value: fmtSol(config.minProfitLamports) },
                { label: 'Priority fee',  value: `${config.priorityFeeLevel} (${PRIORITY_FEE_LEVELS[config.priorityFeeLevel].toLocaleString()} µL/CU)` },
                { label: 'Dyn. slippage', value: `≤ ${config.dynamicSlippageMaxBps / 100}%` },
                { label: 'Max impact',    value: `${config.maxPriceImpactPct}%` },
                { label: 'Min reserve',   value: fmtSol(config.minSolReserveLamports) },
                { label: 'Interval',      value: `${config.intervalMs / 1000}s` },
                { label: 'Take-profit',   value: config.tpLamports > 0 ? `+${fmtSol(config.tpLamports)}` : 'Off' },
                { label: 'Stop-loss',     value: config.slLamports < 0 ? fmtSol(config.slLamports)        : 'Off' },
                { label: 'Max errors',    value: config.maxConsecutiveErrors.toString() },
              ].map(({ label, value }) => (
                <div key={label} className="flex items-center justify-between">
                  <span className="text-xs text-zinc-500">{label}</span>
                  <span className="text-xs font-medium text-white">{value}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* ── Status card ───────────────────────────────────────────── */}
        <div className="col-span-4 bg-zinc-900 rounded-3xl p-5 border border-zinc-800">
          <div className="text-xs uppercase tracking-widest text-zinc-500 mb-4">Live Status</div>

          <div className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-bold mb-4 border ${
            phase !== 'idle'
              ? 'bg-emerald-500/10 border-emerald-500/20'
              : 'bg-zinc-800 border-zinc-700'
          }`}>
            <PhaseDot phase={phase} />
            <span className={phaseColor(phase)}>{phaseLabel(phase)}</span>
          </div>

          {phase !== 'idle' || (botStatus?.cycle_count ?? 0) > 0 ? (
            <div className="space-y-3">
              {fwdRate > 0 && (
                <div className="flex justify-between">
                  <span className="text-xs text-zinc-500">Approx. rate</span>
                  <span className="text-xs font-semibold text-purple-300">
                    {fmtRate(fwdRate, config.inputMint, config.outputMint)}
                  </span>
                </div>
              )}

              {rtCheck && (
                <>
                  <div className="flex justify-between">
                    <span className="text-xs text-zinc-500">Round-trip in</span>
                    <span className="text-xs text-white font-medium">{fmtSol(rtCheck.forward_in_lamports)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-xs text-zinc-500">Round-trip out</span>
                    <span className="text-xs text-white font-medium">{fmtSol(rtCheck.reverse_out_lamports)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-xs text-zinc-500">Est. fees</span>
                    <span className="text-xs text-zinc-400">~{fmtSol(rtCheck.fee_estimate_lamports)}</span>
                  </div>
                  <div className="flex justify-between border-t border-zinc-800 pt-2">
                    <span className="text-xs text-zinc-500">Net profit</span>
                    <span className={`text-xs font-bold ${rtCheck.net_profit_lamports > 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                      {rtCheck.net_profit_lamports > 0 ? '+' : ''}{fmtSol(rtCheck.net_profit_lamports)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-xs text-zinc-500">Price impact</span>
                    <span className={`text-xs ${parseFloat(rtCheck.forward_price_impact) > 0.5 ? 'text-amber-400' : 'text-zinc-400'}`}>
                      {parseFloat(rtCheck.forward_price_impact).toFixed(4)}%
                    </span>
                  </div>
                </>
              )}

              <div className="flex justify-between">
                <span className="text-xs text-zinc-500">Last check</span>
                <span className="text-xs text-zinc-400 flex items-center gap-1">
                  <Clock className="w-3 h-3" />
                  {lastCheckedAt ? fmtTime(lastCheckedAt) : '—'}
                </span>
              </div>

              {botStatus?.sol_balance_lamports !== null && botStatus?.sol_balance_lamports !== undefined && (
                <div className="flex justify-between">
                  <span className="text-xs text-zinc-500">Bot balance</span>
                  <span className="text-xs text-white">{fmtSol(botStatus.sol_balance_lamports)}</span>
                </div>
              )}

              <div className="flex justify-between">
                <span className="text-xs text-zinc-500">Cycles / Skipped</span>
                <span className="text-xs text-zinc-400">
                  {botStatus?.cycle_count ?? 0} / {botStatus?.skipped_count ?? 0}
                </span>
              </div>

              {(botStatus?.consecutive_errors ?? 0) > 0 && (
                <div className="flex justify-between">
                  <span className="text-xs text-zinc-500">Consecutive errors</span>
                  <span className="text-xs text-red-400">
                    {botStatus!.consecutive_errors}/{config.maxConsecutiveErrors}
                  </span>
                </div>
              )}

              {botStatus?.current_round_trip_id && (
                <div className="bg-zinc-800 rounded-xl p-2 text-[10px] text-zinc-400 flex items-center gap-2">
                  <Loader className="w-3 h-3 animate-spin text-purple-400" />
                  Round trip #{botStatus.current_round_trip_id} in progress…
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center h-36 text-zinc-600">
              <Bot className="w-8 h-8 mb-2 opacity-30" />
              <p className="text-xs">{backendOnline ? 'Bot is not running' : 'Backend offline'}</p>
            </div>
          )}
        </div>

        {/* ── Stats ───────────────────────────────────────────────────── */}
        <div className="col-span-4 space-y-3">
          <StatCard
            label="Cumulative P&L"
            value={
              !botStatus || botStatus.total_profit_lamports === 0
                ? '—'
                : `${botStatus.total_profit_lamports >= 0 ? '+' : ''}${fmtSol(botStatus.total_profit_lamports)}`
            }
            sub={isSimulation ? 'Simulated' : 'Real on-chain'}
            positive={
              botStatus && botStatus.total_profit_lamports > 0 ? true
              : botStatus && botStatus.total_profit_lamports < 0 ? false
              : null
            }
          />
          <StatCard
            label="Round Trips"
            value={completedTrips.length.toString()}
            sub={`${botStatus?.skipped_count ?? 0} skipped (unprofitable)`}
          />
          <StatCard
            label="Win Rate"
            value={winRate !== null ? `${winRate}%` : '—'}
            sub={winRate !== null ? `${profitTrips.length} profitable` : undefined}
            positive={winRate !== null ? winRate >= 50 : null}
          />
          <StatCard
            label="Cycles Checked"
            value={(botStatus?.cycle_count ?? 0).toString()}
            sub={`${config.intervalMs / 1000}s interval`}
          />
        </div>
      </div>

      {/* ── Round-trip history ─────────────────────────────────────────── */}
      <div className="bg-zinc-900 rounded-3xl border border-zinc-800 overflow-hidden">
        <div className="px-6 py-4 border-b border-zinc-800 flex items-center justify-between">
          <div className="text-xs uppercase tracking-widest text-zinc-500 flex items-center gap-2">
            <Activity className="w-3.5 h-3.5" /> Round-trip History
          </div>
          {roundTrips.length > 0 && (
            <div className="text-[11px] text-zinc-600">{roundTrips.length} total</div>
          )}
        </div>

        {roundTrips.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 text-zinc-600">
            <Zap className="w-8 h-8 mb-3 opacity-20" />
            <p className="text-sm">No round trips yet</p>
            <p className="text-xs mt-1">Bot executes when a profitable opportunity is detected</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-zinc-800">
                  {['#', 'Time', 'In (SOL)', 'Out (SOL)', 'Profit', 'Status', 'Mode', 'Fwd TX', 'Rev TX'].map(h => (
                    <th key={h} className="px-4 py-3 text-left text-[10px] uppercase tracking-wider text-zinc-600 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {roundTrips.map((rt: BotRoundTrip) => {
                  const profit   = rt.profit_lamports ?? 0;
                  const isProfit = profit > 0;
                  return (
                    <tr key={rt.id} className="border-b border-zinc-800/50 hover:bg-zinc-800/20 transition-colors">
                      <td className="px-4 py-3 text-zinc-500 font-mono">{rt.id}</td>
                      <td className="px-4 py-3 text-zinc-400">{fmtTime(rt.start_ms)}</td>
                      <td className="px-4 py-3 text-white font-medium">{fmtSol(rt.input_sol_lamports)}</td>
                      <td className="px-4 py-3 text-white font-medium">
                        {rt.output_sol_lamports != null ? fmtSol(rt.output_sol_lamports) : '—'}
                      </td>
                      <td className="px-4 py-3">
                        {rt.profit_lamports != null ? (
                          <span className={`font-semibold flex items-center gap-1 ${isProfit ? 'text-emerald-400' : 'text-red-400'}`}>
                            {isProfit
                              ? <TrendingUp   className="w-3 h-3" />
                              : <TrendingDown className="w-3 h-3" />}
                            {isProfit ? '+' : ''}{fmtSol(profit)}
                          </span>
                        ) : '—'}
                      </td>
                      <td className="px-4 py-3">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
                          rt.status === 'complete' ? 'bg-emerald-500/10 text-emerald-400'
                          : rt.status === 'failed'  ? 'bg-red-500/10 text-red-400'
                          : rt.status === 'skipped' ? 'bg-zinc-700 text-zinc-400'
                          : 'bg-amber-500/10 text-amber-400'
                        }`}>
                          {rt.status.toUpperCase()}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
                          rt.simulated ? 'bg-amber-500/10 text-amber-400' : 'bg-emerald-500/10 text-emerald-400'
                        }`}>
                          {rt.simulated ? 'SIM' : 'LIVE'}
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono text-zinc-500 text-[10px]">
                        {rt.forward_tx_sig ? `${rt.forward_tx_sig.slice(0, 8)}…` : '—'}
                      </td>
                      <td className="px-4 py-3 font-mono text-zinc-500 text-[10px]">
                        {rt.reverse_tx_sig ? `${rt.reverse_tx_sig.slice(0, 8)}…` : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
