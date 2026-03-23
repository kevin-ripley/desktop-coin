/**
 * JupiterBotPage.tsx
 * ------------------
 * Full-page Jupiter arbitrage bot control panel.
 *
 * The bot runs on the FastAPI backend with a dedicated signing keypair —
 * no Phantom approval needed. This page just sends commands and polls status.
 *
 * Strategies:
 *   roundtrip — SOL → token → SOL on Jupiter best route (classic, rarely profitable)
 *   crossdex  — detect Raydium↔Orca spread on pump.fun tracked tokens (live feed)
 *   lst       — same cross-DEX logic on jitoSOL / mSOL / bSOL / jupSOL / INF
 *
 * Layout:
 *   Header  — mode badge, title, start/stop/reset, backend status dot
 *   Notices — offline warning, simulation info, balance alert, errors
 *   Row 1   — Config card | Status card | Stats cards
 *   Row 2   — Scan log / Round-trip history
 */

import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Bot, Play, Square, RefreshCw, ArrowLeftRight, Zap,
  TrendingUp, TrendingDown, Clock, Activity, AlertTriangle,
  CheckCircle, XCircle, Loader, Copy, ExternalLink, Layers,
} from 'lucide-react';
import {
  DEFAULT_CONFIG, PRIORITY_FEE_LEVELS, TOKEN_LABELS,
  SOL_MINT, USDC_MINT, USDT_MINT,
  type BotConfig, type BotStrategy, type PriorityFeeLevel,
} from '../services/jupiterBotService';
import {
  getBotStatus, getBotPublicKey, startBot, stopBot, resetBot, updateBotTargets, getBotLogs,
  type BotStatus, type BotRoundTrip, type SweepResult, type BotLogEntry,
} from '../services/botApiService';
import { LST_TARGETS } from '../services/lstArbitrageService';

// ── Coin type (passed in from App.tsx) ─────────────────────────────────────

interface Coin {
  address: string;
  name:    string;
  symbol:  string;
  volume5m: number;
  mc?:     number;
}

// ── Helpers ────────────────────────────────────────────────────────────────

function fmtTime(ms: number) {
  return new Date(ms).toLocaleTimeString([], {
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

function fmtSol(lamports: number) {
  return `${(lamports / 1e9).toFixed(6)} SOL`;
}

function fmtPct(n: number) {
  return `${n >= 0 ? '+' : ''}${n.toFixed(3)}%`;
}

function phaseLabel(phase: string): string {
  const MAP: Record<string, string> = {
    idle:            'IDLE',
    checking:        'SCANNING…',
    fwd_executing:   'EXECUTING BUY',
    fwd_confirming:  'CONFIRMING BUY',
    rev_executing:   'EXECUTING SELL',
    rev_confirming:  'CONFIRMING SELL',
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

const STRATEGY_OPTIONS: { value: BotStrategy; label: string; description: string }[] = [
  {
    value:       'crossdex',
    label:       'Cross-DEX',
    description: 'Raydium↔Orca spread on pump.fun tokens',
  },
  {
    value:       'lst',
    label:       'LST Arb',
    description: 'jitoSOL / mSOL / bSOL / jupSOL spread',
  },
  {
    value:       'roundtrip',
    label:       'Round-trip',
    description: 'SOL → token → SOL (classic)',
  },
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

interface Props {
  coins?: Coin[];
}

export function JupiterBotPage({ coins = [] }: Props) {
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
  const [sweeping, setSweeping]       = useState(false);
  const [sweepResult, setSweepResult] = useState<SweepResult | null>(null);

  // ── Diagnostic logs ───────────────────────────────────────────────────
  const [botLogs, setBotLogs]         = useState<BotLogEntry[]>([]);
  const [logFilter, setLogFilter]     = useState<'ALL' | 'INFO' | 'WARN' | 'ERROR'>('ALL');
  const [showDebug, setShowDebug]     = useState(false);

  // ── Fee drag preview (computed from draft config) ─────────────────────
  // Formula: (priority_fee_lamports × 2 + 10_000 base fee) / position_lamports × 100
  // PRIORITY_FEE_LEVELS values are total lamports per tx (not µLam/CU).
  const feeDragPct = useMemo(() => {
    const lams = PRIORITY_FEE_LEVELS[draft.priorityFeeLevel] ?? 50_000;
    const posLam = (draft.inputAmountSol ?? 0.01) * 1e9;
    return ((lams * 2 + 10_000) / posLam) * 100;
  }, [draft.priorityFeeLevel, draft.inputAmountSol]);

  // ── Fetch public key once on mount ────────────────────────────────────
  useEffect(() => {
    getBotPublicKey().then(k => { if (k) setBotPubKey(k); });
  }, []);

  // ── Poll /api/bot/status every 2 seconds ──────────────────────────────
  useEffect(() => {
    let cancelled = false;
    let failStreak = 0;

    const poll = async () => {
      const status = await getBotStatus();
      if (cancelled) return;
      if (status) {
        failStreak = 0;
        setOnline(true);
        setBotStatus(status);
        if (status.public_key && !botPublicKey) setBotPubKey(status.public_key);
      } else {
        failStreak++;
        // Only show offline after 2 consecutive failures — prevents flashing
        // on transient network hiccups or slow responses
        if (failStreak >= 2) setOnline(false);
      }
    };

    poll();
    const id = setInterval(poll, 2_000);
    return () => { cancelled = true; clearInterval(id); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Poll /api/bot/logs every 3 seconds ───────────────────────────────
  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      const logs = await getBotLogs(200);
      if (!cancelled && logs.length > 0) setBotLogs(logs);
    };
    poll();
    const id = setInterval(poll, 3_000);
    return () => { cancelled = true; clearInterval(id); };
  }, []);

  // ── Push top-volume pump.fun mints to backend (crossdex mode) ─────────
  useEffect(() => {
    if (!botStatus?.is_running) return;
    if (config.strategy !== 'crossdex') return;
    if (coins.length === 0) return;

    // Top-10 coins by 5m volume → send mints to backend for next scan
    const topMints = [...coins]
      .sort((a, b) => b.volume5m - a.volume5m)
      .slice(0, 10)
      .map(c => c.address);

    updateBotTargets(topMints);
  }, [coins, botStatus?.is_running, config.strategy]);

  // ── Derived values ────────────────────────────────────────────────────
  const phase         = botStatus?.phase         ?? 'idle';
  const isRunning     = botStatus?.is_running     ?? false;
  const isSimulation  = botStatus?.is_simulation  ?? true;
  const roundTrips    = botStatus?.round_trips     ?? [];
  const rtCheck       = botStatus?.last_round_trip_check ?? null;
  const lastCheckedAt = botStatus?.last_checked_at       ?? null;

  const strategy = config.strategy;

  const completedTrips = roundTrips.filter((r: BotRoundTrip) => r.status === 'complete');
  const profitTrips    = completedTrips.filter((r: BotRoundTrip) => (r.profit_lamports ?? 0) > 0);
  const winRate        = completedTrips.length > 0
    ? Math.round((profitTrips.length / completedTrips.length) * 100)
    : null;

  // Active target mints for display
  const displayMints = strategy === 'lst'
    ? LST_TARGETS.map(t => t.mint)
    : strategy === 'crossdex'
    ? [...coins].sort((a, b) => b.volume5m - a.volume5m).slice(0, config.maxTargetsPerCycle).map(c => c.address)
    : [];

  // ── Actions ───────────────────────────────────────────────────────────

  const handleStart = useCallback(async () => {
    setStartError(null);
    const cfg = { ...config };
    // Seed target mints at start time
    if (cfg.strategy === 'crossdex') {
      cfg.targetMints = [...coins]
        .sort((a, b) => b.volume5m - a.volume5m)
        .slice(0, 10)
        .map(c => c.address);
    } else if (cfg.strategy === 'lst') {
      cfg.targetMints = LST_TARGETS.map(t => t.mint);
    }
    const result = await startBot(cfg);
    if (!result.ok) {
      setStartError(result.error ?? 'Failed to start bot');
    }
  }, [config, coins]);

  const handleStop = useCallback(async () => {
    setSweeping(true);
    setSweepResult(null);
    const result = await stopBot();
    setSweeping(false);
    // Only surface sweep result when actually live (swept_lamports > 0 or there's a tx sig)
    if (result.swept_lamports > 0 || result.sweep_tx_sig) {
      setSweepResult(result);
    }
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
            <p className="text-sm text-zinc-500">
              {strategy === 'crossdex' && 'Cross-DEX spread · Raydium↔Orca · backend keypair'}
              {strategy === 'lst'      && 'LST arbitrage · jitoSOL/mSOL/bSOL · backend keypair'}
              {strategy === 'roundtrip' && 'Jupiter round-trip · SOL→token→SOL · backend keypair'}
            </p>
          </div>
          <span className={`text-xs font-bold px-2.5 py-1 rounded-full border ${
            isSimulation
              ? 'bg-amber-500/10 border-amber-500/30 text-amber-400'
              : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
          }`}>
            {isSimulation ? 'SIMULATION' : 'LIVE'}
          </span>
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
            disabled={!backendOnline || sweeping}
            className={`flex items-center gap-2 px-5 py-2.5 rounded-2xl text-sm font-semibold transition-all shadow-lg ${
              isRunning
                ? 'bg-red-500/20 text-red-400 border border-red-500/30 hover:bg-red-500/30'
                : 'bg-purple-500 text-white hover:bg-purple-400'
            } disabled:opacity-40 disabled:cursor-not-allowed`}
          >
            {sweeping
              ? <><Loader className="w-4 h-4 animate-spin" /> Sweeping…</>
              : isRunning
                ? <><Square className="w-4 h-4" /> Stop Bot</>
                : <><Play  className="w-4 h-4" /> Start Bot</>
            }
          </button>
        </div>
      </div>

      {/* ── Sweep result banner ─────────────────────────────────────────── */}
      {sweepResult && sweepResult.swept_lamports > 0 && (
        <div className="flex items-start gap-3 bg-emerald-500/10 border border-emerald-500/30 rounded-2xl px-4 py-3 text-sm">
          <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            <div className="font-semibold text-emerald-300">
              Profit swept — {(sweepResult.swept_lamports / 1e9).toFixed(6)} SOL
            </div>
            <div className="text-[11px] text-emerald-400/70 mt-0.5 truncate">
              → {sweepResult.cumulative_wallet}
            </div>
            {sweepResult.sweep_tx_sig && (
              <a
                href={`https://solscan.io/tx/${sweepResult.sweep_tx_sig}`}
                target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[11px] text-emerald-400 hover:text-emerald-300 mt-1"
              >
                View tx <ExternalLink className="w-3 h-3" />
              </a>
            )}
          </div>
          <button onClick={() => setSweepResult(null)} className="text-zinc-600 hover:text-zinc-400 text-xs">✕</button>
        </div>
      )}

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

              {/* Strategy selector */}
              <div>
                <label className="text-[11px] text-zinc-500 block mb-1.5">Strategy</label>
                <div className="space-y-1.5">
                  {STRATEGY_OPTIONS.map(opt => (
                    <button
                      key={opt.value}
                      onClick={() => setDraft(d => ({ ...d, strategy: opt.value }))}
                      className={`w-full text-left px-3 py-2 rounded-xl text-xs border transition-colors ${
                        draft.strategy === opt.value
                          ? 'bg-purple-500/20 border-purple-500/50 text-purple-300'
                          : 'bg-zinc-800 border-zinc-700 text-zinc-400 hover:text-white'
                      }`}
                    >
                      <div className="font-semibold">{opt.label}</div>
                      <div className="text-[10px] text-zinc-500 mt-0.5">{opt.description}</div>
                    </button>
                  ))}
                </div>
              </div>

              {/* Amount */}
              <div>
                <label className="text-[11px] text-zinc-500 block mb-1.5">Amount per trade (SOL)</label>
                <input
                  type="number" min="0.001" step="0.001"
                  value={draft.inputAmountSol}
                  onChange={e => setDraft(d => ({ ...d, inputAmountSol: parseFloat(e.target.value) || 0.01 }))}
                  className="w-full bg-zinc-800 border border-zinc-700 rounded-xl px-3 py-2 text-sm text-white focus:outline-none focus:border-purple-500"
                />
                {/* Quick presets */}
                <div className="flex gap-1.5 mt-1.5">
                  {[0.01, 0.05, 0.1].map(amt => (
                    <button
                      key={amt}
                      onClick={() => setDraft(d => ({ ...d, inputAmountSol: amt }))}
                      className={`flex-1 py-1 rounded-lg text-[10px] border transition-colors ${
                        draft.inputAmountSol === amt
                          ? 'bg-purple-500/20 border-purple-500/50 text-purple-300'
                          : 'bg-zinc-800 border-zinc-700 text-zinc-500 hover:text-white'
                      }`}
                    >{amt} SOL</button>
                  ))}
                </div>
                {/* Fee drag indicator */}
                <div className="flex items-center gap-2 mt-1.5">
                  <span className="text-[10px] text-zinc-500">Fee drag:</span>
                  <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${
                    feeDragPct < 0.5  ? 'bg-emerald-500/20 text-emerald-400' :
                    feeDragPct < 2.0  ? 'bg-amber-500/20  text-amber-400'   :
                                        'bg-red-500/20    text-red-400'
                  }`}>
                    {feeDragPct.toFixed(2)}%
                  </span>
                </div>
                {/* Warning if fee drag exceeds min spread */}
                {feeDragPct > draft.minSpreadPct && draft.strategy !== 'roundtrip' && (
                  <div className="mt-1.5 text-[10px] text-red-400 flex items-start gap-1">
                    <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
                    Fee drag ({feeDragPct.toFixed(2)}%) exceeds min spread ({draft.minSpreadPct.toFixed(1)}%) — no trades will be profitable at this size.
                  </div>
                )}
              </div>

              {/* Strategy-specific controls */}
              {draft.strategy !== 'roundtrip' ? (
                <>
                  {/* Min spread */}
                  <div>
                    <label className="text-[11px] text-zinc-500 block mb-1.5">
                      Min spread to execute — {draft.minSpreadPct.toFixed(1)}%
                    </label>
                    <input
                      type="range" min="0.3" max="3.0" step="0.1"
                      value={draft.minSpreadPct}
                      onChange={e => setDraft(d => ({ ...d, minSpreadPct: parseFloat(e.target.value) }))}
                      className="w-full accent-purple-500"
                    />
                    <div className="flex justify-between text-[10px] text-zinc-600 mt-1">
                      <span>0.3%</span><span>3.0%</span>
                    </div>
                  </div>

                  {/* Max targets per cycle */}
                  {draft.strategy === 'crossdex' && (
                    <div>
                      <label className="text-[11px] text-zinc-500 block mb-1.5">
                        Tokens scanned per cycle — {draft.maxTargetsPerCycle}
                      </label>
                      <input
                        type="range" min="1" max="15" step="1"
                        value={draft.maxTargetsPerCycle}
                        onChange={e => setDraft(d => ({ ...d, maxTargetsPerCycle: parseInt(e.target.value) }))}
                        className="w-full accent-purple-500"
                      />
                    </div>
                  )}
                </>
              ) : (
                /* Roundtrip: token pair selector */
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
              )}

              {/* Min profit */}
              <div>
                <label className="text-[11px] text-zinc-500 block mb-1.5">
                  Min profit — {(draft.minProfitLamports / 1e9).toFixed(6)} SOL
                </label>
                <input
                  type="range" min="100" max="100000" step="100"
                  value={draft.minProfitLamports}
                  onChange={e => setDraft(d => ({ ...d, minProfitLamports: parseInt(e.target.value) }))}
                  className="w-full accent-purple-500"
                />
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

              {/* Interval */}
              <div>
                <label className="text-[11px] text-zinc-500 block mb-1.5">
                  Scan interval — {draft.intervalMs / 1000}s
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
            /* View mode */
            <div className="space-y-2.5">
              {/* Strategy badge */}
              <div className="flex items-center justify-between">
                <span className="text-xs text-zinc-500">Strategy</span>
                <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                  strategy === 'crossdex' ? 'bg-blue-500/10 border-blue-500/30 text-blue-400'
                  : strategy === 'lst'    ? 'bg-purple-500/10 border-purple-500/30 text-purple-400'
                  : 'bg-zinc-700 border-zinc-600 text-zinc-300'
                }`}>
                  {strategy.toUpperCase()}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-xs text-zinc-500">Amount</span>
                <span className="text-xs font-medium text-white">{config.inputAmountSol} SOL</span>
              </div>
              {strategy !== 'roundtrip' ? (
                <>
                  <div className="flex items-center justify-between">
                    <span className="text-xs text-zinc-500">Min spread</span>
                    <span className="text-xs font-medium text-white">{config.minSpreadPct}%</span>
                  </div>
                  {strategy === 'crossdex' && (
                    <div className="flex items-center justify-between">
                      <span className="text-xs text-zinc-500">Tokens/cycle</span>
                      <span className="text-xs font-medium text-white">{config.maxTargetsPerCycle}</span>
                    </div>
                  )}
                </>
              ) : (
                <div className="flex items-center justify-between">
                  <span className="text-xs text-zinc-500">Pair</span>
                  <span className="text-xs font-medium text-white flex items-center gap-1">
                    {TOKEN_LABELS[config.inputMint]}
                    <ArrowLeftRight className="w-3 h-3 text-zinc-500" />
                    {TOKEN_LABELS[config.outputMint]}
                  </span>
                </div>
              )}
              {[
                { label: 'Min profit',    value: fmtSol(config.minProfitLamports) },
                { label: 'Priority fee',  value: `${config.priorityFeeLevel} (${PRIORITY_FEE_LEVELS[config.priorityFeeLevel].toLocaleString()} µL/CU)` },
                { label: 'Max impact',    value: `${config.maxPriceImpactPct}%` },
                { label: 'Interval',      value: `${config.intervalMs / 1000}s` },
                { label: 'Take-profit',   value: config.tpLamports > 0 ? `+${fmtSol(config.tpLamports)}` : 'Off' },
                { label: 'Stop-loss',     value: config.slLamports < 0 ? fmtSol(config.slLamports) : 'Off' },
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

              {/* Cross-DEX last check display */}
              {rtCheck && strategy !== 'roundtrip' && (
                <>
                  {rtCheck.token_mint && (
                    <div className="flex justify-between">
                      <span className="text-xs text-zinc-500">Last token</span>
                      <span className="text-xs font-mono text-zinc-300">
                        {rtCheck.token_mint.slice(0, 8)}…
                      </span>
                    </div>
                  )}
                  {rtCheck.raydium_out !== undefined && rtCheck.orca_out !== undefined && (
                    <div className="flex justify-between">
                      <span className="text-xs text-zinc-500">Raydium / Orca out</span>
                      <span className="text-xs text-zinc-300">
                        {rtCheck.raydium_out.toLocaleString()} / {rtCheck.orca_out.toLocaleString()}
                      </span>
                    </div>
                  )}
                  {rtCheck.spread_pct !== undefined && (
                    <div className="flex justify-between">
                      <span className="text-xs text-zinc-500">Spread</span>
                      <span className={`text-xs font-bold ${rtCheck.is_profitable ? 'text-emerald-400' : 'text-zinc-400'}`}>
                        {rtCheck.spread_pct.toFixed(3)}%
                        {rtCheck.net_profit_pct !== undefined && (
                          <span className="ml-1 text-zinc-500 font-normal">
                            (net {rtCheck.net_profit_pct.toFixed(3)}%)
                          </span>
                        )}
                      </span>
                    </div>
                  )}
                  <div className="flex justify-between border-t border-zinc-800 pt-2">
                    <span className="text-xs text-zinc-500">Opportunity</span>
                    <span className={`text-xs font-bold ${rtCheck.is_profitable ? 'text-emerald-400' : 'text-red-400'}`}>
                      {rtCheck.is_profitable ? 'PROFITABLE ✓' : 'NOT PROFITABLE'}
                    </span>
                  </div>
                </>
              )}

              {/* Roundtrip last check display */}
              {rtCheck && strategy === 'roundtrip' && rtCheck.forward_in_lamports !== undefined && (
                <>
                  <div className="flex justify-between">
                    <span className="text-xs text-zinc-500">Round-trip in</span>
                    <span className="text-xs text-white font-medium">{fmtSol(rtCheck.forward_in_lamports)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-xs text-zinc-500">Round-trip out</span>
                    <span className="text-xs text-white font-medium">
                      {rtCheck.reverse_out_lamports !== undefined ? fmtSol(rtCheck.reverse_out_lamports) : '—'}
                    </span>
                  </div>
                  {rtCheck.net_profit_lamports !== undefined && (
                    <div className="flex justify-between border-t border-zinc-800 pt-2">
                      <span className="text-xs text-zinc-500">Net profit</span>
                      <span className={`text-xs font-bold ${rtCheck.net_profit_lamports > 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                        {rtCheck.net_profit_lamports > 0 ? '+' : ''}{fmtSol(rtCheck.net_profit_lamports)}
                      </span>
                    </div>
                  )}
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
                  Trade #{botStatus.current_round_trip_id} in progress…
                </div>
              )}

              {/* Scan targets (crossdex / lst) */}
              {strategy !== 'roundtrip' && displayMints.length > 0 && (
                <div className="mt-3 pt-3 border-t border-zinc-800">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-600 mb-2 flex items-center gap-1.5">
                    <Layers className="w-3 h-3" />
                    {strategy === 'lst' ? 'LST Targets' : `Scanning ${displayMints.length} tokens`}
                  </div>
                  <div className="space-y-1">
                    {strategy === 'lst'
                      ? LST_TARGETS.map(t => (
                          <div key={t.mint} className="flex items-center justify-between">
                            <span className="text-[10px] font-medium text-purple-300">{t.symbol}</span>
                            <span className="text-[10px] text-zinc-500">{t.typicalSpreadPct} typical</span>
                          </div>
                        ))
                      : coins
                          .sort((a, b) => b.volume5m - a.volume5m)
                          .slice(0, config.maxTargetsPerCycle)
                          .map(c => (
                            <div key={c.address} className="flex items-center justify-between">
                              <span className="text-[10px] font-medium text-zinc-300 truncate max-w-[80px]">{c.symbol || c.name.slice(0, 8)}</span>
                              <span className="text-[10px] text-zinc-500">${c.volume5m.toFixed(0)} vol5m</span>
                            </div>
                          ))
                    }
                  </div>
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
            label="Trades Executed"
            value={completedTrips.length.toString()}
            sub={`${botStatus?.skipped_count ?? 0} skipped (no spread)`}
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

      {/* ── Trade history ──────────────────────────────────────────────── */}
      <div className="bg-zinc-900 rounded-3xl border border-zinc-800 overflow-hidden">
        <div className="px-6 py-4 border-b border-zinc-800 flex items-center justify-between">
          <div className="text-xs uppercase tracking-widest text-zinc-500 flex items-center gap-2">
            <Activity className="w-3.5 h-3.5" /> Trade History
          </div>
          {roundTrips.length > 0 && (
            <div className="text-[11px] text-zinc-600">{roundTrips.length} recorded</div>
          )}
        </div>

        {roundTrips.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 text-zinc-600">
            <Zap className="w-8 h-8 mb-3 opacity-20" />
            <p className="text-sm">No trades yet</p>
            <p className="text-xs mt-1">
              {strategy === 'roundtrip'
                ? 'Bot executes when a profitable round-trip is detected'
                : `Bot executes when a cross-DEX spread > ${config.minSpreadPct}% is found`}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-zinc-800">
                  {strategy !== 'roundtrip'
                    ? ['#', 'Time', 'Token', 'Buy DEX', 'Spread', 'Profit', 'Status', 'Mode'].map(h => (
                        <th key={h} className="px-4 py-3 text-left text-[10px] uppercase tracking-wider text-zinc-600 font-medium">
                          {h}
                        </th>
                      ))
                    : ['#', 'Time', 'In (SOL)', 'Out (SOL)', 'Profit', 'Status', 'Mode', 'Fwd TX', 'Rev TX'].map(h => (
                        <th key={h} className="px-4 py-3 text-left text-[10px] uppercase tracking-wider text-zinc-600 font-medium">
                          {h}
                        </th>
                      ))
                  }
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

                      {strategy !== 'roundtrip' ? (
                        <>
                          <td className="px-4 py-3 font-mono text-zinc-300 text-[10px]">
                            {rt.token_mint ? `${rt.token_mint.slice(0, 8)}…` : '—'}
                          </td>
                          <td className="px-4 py-3">
                            {rt.cheaper_dex ? (
                              <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase ${
                                rt.cheaper_dex === 'raydium'
                                  ? 'bg-blue-500/10 text-blue-400'
                                  : 'bg-teal-500/10 text-teal-400'
                              }`}>
                                {rt.cheaper_dex}
                              </span>
                            ) : '—'}
                          </td>
                          <td className="px-4 py-3 text-zinc-300 font-medium">
                            {rt.spread_pct != null ? fmtPct(rt.spread_pct) : '—'}
                          </td>
                        </>
                      ) : (
                        <>
                          <td className="px-4 py-3 text-white font-medium">{fmtSol(rt.input_sol_lamports)}</td>
                          <td className="px-4 py-3 text-white font-medium">
                            {rt.output_sol_lamports != null ? fmtSol(rt.output_sol_lamports) : '—'}
                          </td>
                        </>
                      )}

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
                      {strategy === 'roundtrip' && (
                        <>
                          <td className="px-4 py-3 font-mono text-zinc-500 text-[10px]">
                            {rt.forward_tx_sig ? `${rt.forward_tx_sig.slice(0, 8)}…` : '—'}
                          </td>
                          <td className="px-4 py-3 font-mono text-zinc-500 text-[10px]">
                            {rt.reverse_tx_sig ? `${rt.reverse_tx_sig.slice(0, 8)}…` : '—'}
                          </td>
                        </>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ── Diagnostic Log ─────────────────────────────────────────────── */}
      <div className="bg-zinc-900 rounded-3xl border border-zinc-800 overflow-hidden">
        <div className="px-6 py-4 border-b border-zinc-800 flex items-center justify-between flex-wrap gap-2">
          <div className="text-xs uppercase tracking-widest text-zinc-500 flex items-center gap-2">
            <AlertTriangle className="w-3.5 h-3.5" /> Diagnostic Log
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {/* Level filter buttons */}
            {(['ALL', 'INFO', 'WARN', 'ERROR'] as const).map(lv => (
              <button
                key={lv}
                onClick={() => setLogFilter(lv)}
                className={`px-2.5 py-1 rounded-lg text-[10px] font-semibold uppercase tracking-wider transition-colors ${
                  logFilter === lv
                    ? lv === 'ERROR' ? 'bg-red-500/20 text-red-400 border border-red-500/30'
                    : lv === 'WARN'  ? 'bg-amber-500/20 text-amber-400 border border-amber-500/30'
                    : lv === 'INFO'  ? 'bg-blue-500/20 text-blue-400 border border-blue-500/30'
                    : 'bg-zinc-700 text-zinc-200 border border-zinc-600'
                    : 'bg-zinc-800 text-zinc-500 border border-zinc-700 hover:text-zinc-300'
                }`}
              >
                {lv}
              </button>
            ))}
            <button
              onClick={() => setShowDebug(v => !v)}
              className={`px-2.5 py-1 rounded-lg text-[10px] font-semibold uppercase tracking-wider transition-colors border ${
                showDebug
                  ? 'bg-zinc-700 text-zinc-200 border-zinc-600'
                  : 'bg-zinc-800 text-zinc-500 border-zinc-700 hover:text-zinc-300'
              }`}
            >
              DEBUG
            </button>
            <span className="text-[10px] text-zinc-600">{botLogs.length} entries</span>
          </div>
        </div>

        {botLogs.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 text-zinc-600">
            <Loader className="w-6 h-6 mb-2 opacity-30" />
            <p className="text-sm">No log entries yet — start the bot to begin capturing</p>
          </div>
        ) : (
          <div className="font-mono text-[11px] overflow-y-auto max-h-[480px]">
            {botLogs
              .filter(e => {
                if (!showDebug && e.level === 'DEBUG') return false;
                if (logFilter === 'ALL') return true;
                return e.level === logFilter;
              })
              .map((entry, i) => {
                const levelColor =
                  entry.level === 'ERROR' ? 'text-red-400' :
                  entry.level === 'WARN'  ? 'text-amber-400' :
                  entry.level === 'INFO'  ? 'text-blue-300' :
                  'text-zinc-600';
                const rowBg =
                  entry.level === 'ERROR' ? 'bg-red-950/20 border-l-2 border-red-700' :
                  entry.level === 'WARN'  ? 'bg-amber-950/10 border-l-2 border-amber-700' :
                  '';
                const time = new Date(entry.ts).toLocaleTimeString([], {
                  hour: '2-digit', minute: '2-digit', second: '2-digit',
                });
                return (
                  <div key={i} className={`px-4 py-1.5 border-b border-zinc-800/40 hover:bg-zinc-800/20 ${rowBg}`}>
                    <div className="flex items-start gap-3">
                      <span className="text-zinc-600 shrink-0 tabular-nums">{time}</span>
                      <span className={`shrink-0 w-10 font-bold ${levelColor}`}>{entry.level}</span>
                      <span className="text-zinc-300 break-all">{entry.msg}</span>
                    </div>
                    {entry.data && (
                      <div className="ml-[calc(2.5rem+3rem+0.75rem)] mt-0.5 text-zinc-500 break-all whitespace-pre-wrap">
                        {Object.entries(entry.data).map(([k, v]) => (
                          <span key={k} className="mr-3">
                            <span className="text-zinc-600">{k}=</span>
                            <span className={
                              typeof v === 'string' && v.startsWith('https')
                                ? 'text-sky-400 underline cursor-pointer'
                                : 'text-zinc-400'
                            }>
                              {typeof v === 'object' ? JSON.stringify(v) : String(v)}
                            </span>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
          </div>
        )}
      </div>
    </div>
  );
}
