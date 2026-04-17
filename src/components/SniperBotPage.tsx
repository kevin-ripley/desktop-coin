/**
 * SniperBotPage.tsx
 * ------------------
 * Survivor-Momentum + Pre-Graduation memecoin sniper control panel.
 *
 * Strategies:
 *   survivor  — Buy coins 90s-8min old, $15k-$60k MC, AI score < 55,
 *               volume accelerating, mint revoked.
 *   pregrad   — Buy coins at 75-95% bonding curve fill ($52k-$65k MC).
 *               Exit at graduation or +50%.
 *   both      — Run both strategies simultaneously.
 *
 * Paper trading by default. Live requires VITE_TRADING_MODE=LIVE.
 *
 * Layout:
 *   Header  — mode badge, start/stop/reset, backend status
 *   Row 1   — Config | Status | Stats
 *   Row 2   — Open Positions | Closed Trades
 *   Row 3   — Diagnostic Logs
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import {
  Target, Play, Square, RefreshCw, TrendingUp, Send,
  Activity, AlertTriangle, Shield, Zap, BarChart2, Clock, Eye,
} from 'lucide-react';
import {
  DEFAULT_SNIPER_CONFIG, TEST_SNIPER_CONFIG, MATURE_SNIPER_CONFIG, DEBUG_SNIPER_CONFIG, WATCHLIST_SNIPER_CONFIG,
  startSniper, stopSniper, resetSniper, sweepSniperProfits, closeAllPositions,
  getSniperStatus, pushSniperCandidates, getSniperLogs,
  sellTokenByMint, syncWalletPositions,
  type SniperConfig, type SniperStatus, type SweepResult, type CloseAllResult,
  type SniperLogEntry, type SniperStrategy,
  type SniperCandidate,
} from '../services/sniperApiService';

// ── Coin type — matches App.tsx Coin interface exactly ─────────────────────

interface Coin {
  address:          string;
  name:             string;
  symbol:           string;
  age:              number;              // minutes since creation
  mc:               number;             // market cap USD
  volume5m:         number;
  price:            number;
  holders:          number;             // holder count (0 = unknown)
  devHold:          number;             // % — -1 = not loaded
  quickRiskScore?:  number;             // 0-100 AI score
  createdTimestamp?: number;            // unix ms
  isGraduated?:     boolean;            // true = on Raydium (LP locked proxy)
  twitter?:         string | null;
  telegram?:        string | null;
  website?:         string | null;
  // Fields populated by DexScreener enrichment (via useRiskAnalysis)
  priceChangeM5?:   number;
  priceChangeH1?:   number;
  volumeH1?:        number;
  volumeH6?:        number;
  botVolumeRatio?:  number;
  liquidityUsd?:    number;
  buyPressureH1?:   number;
  mintRevoked?:     boolean;
}

interface SniperBotPageProps {
  coins: Coin[];
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function fmtTime(ms: number) {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtMc(usd: number) {
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(2)}M`;
  if (usd >= 1_000)     return `$${(usd / 1_000).toFixed(1)}K`;
  return `$${usd.toFixed(0)}`;
}

function fmtPct(n: number, decimals = 1) {
  return `${n >= 0 ? '+' : ''}${n.toFixed(decimals)}%`;
}

function pnlColor(n: number) {
  return n > 0 ? 'text-green-400' : n < 0 ? 'text-red-400' : 'text-gray-400';
}

function exitReasonBadge(reason: string) {
  const map: Record<string, string> = {
    stop_loss:      'bg-red-900/40 text-red-300 border-red-800',
    take_profit:    'bg-green-900/40 text-green-300 border-green-800',
    moonbag_trail:  'bg-yellow-900/40 text-yellow-300 border-yellow-800',
    timeout:        'bg-gray-700/40 text-gray-400 border-gray-600',
    manual:         'bg-blue-900/40 text-blue-300 border-blue-800',
  };
  const label: Record<string, string> = {
    stop_loss: 'STOP',  take_profit: 'TP', moonbag_trail: 'TRAIL',
    timeout: 'TIMEOUT', manual: 'MANUAL',
  };
  return (
    <span className={`px-1.5 py-0.5 text-xs rounded border ${map[reason] ?? 'bg-gray-700 text-gray-300 border-gray-600'}`}>
      {label[reason] ?? reason.toUpperCase()}
    </span>
  );
}

function logLevelBadge(level: string) {
  const map: Record<string, string> = {
    DEBUG: 'text-gray-500',
    INFO:  'text-blue-400',
    WARN:  'text-yellow-400',
    ERROR: 'text-red-400',
  };
  return <span className={`font-mono text-xs ${map[level] ?? 'text-gray-400'}`}>[{level}]</span>;
}

function strategyBadge(s: string) {
  if (s === 'mature')
    return <span className="px-1.5 py-0.5 text-xs bg-amber-900/40 text-amber-300 border border-amber-800 rounded">MATURE</span>;
  return s === 'survivor'
    ? <span className="px-1.5 py-0.5 text-xs bg-blue-900/40 text-blue-300 border border-blue-800 rounded">SURVIVOR</span>
    : <span className="px-1.5 py-0.5 text-xs bg-purple-900/40 text-purple-300 border border-purple-800 rounded">PRE-GRAD</span>;
}

// Convert a Coin from the scanner into a SniperCandidate for the backend
function coinToCandidate(coin: Coin): SniperCandidate | null {
  if (!coin.address) return null;
  const ageSec = coin.createdTimestamp
    ? Math.floor((Date.now() - coin.createdTimestamp) / 1000)
    : Math.floor(coin.age * 60); // age is in minutes → convert to seconds
  return {
    mint:             coin.address,
    symbol:           coin.symbol ?? '???',
    name:             coin.name   ?? '',
    mc_usd:           coin.mc     ?? 0,
    price_usd:        coin.price  ?? 0,
    volume_5m_usd:    coin.volume5m ?? 0,
    volume_h1_usd:    coin.volumeH1 ?? 0,
    volume_h6_usd:    coin.volumeH6 ?? 0,
    bot_volume_ratio: coin.botVolumeRatio ?? 0,
    holder_count:     coin.holders        ?? 0,
    liquidity_usd:    coin.liquidityUsd   ?? 0,
    age_seconds:      ageSec,
    risk_score:       coin.quickRiskScore ?? 100,
    mint_revoked:       coin.mintRevoked    ?? false,
    // true only when Helius enrichment explicitly set the field (undefined = never checked)
    mint_revoked_known: coin.mintRevoked !== undefined && coin.mintRevoked !== null,
    has_socials:        !!(coin.twitter || coin.telegram || coin.website),
    lp_locked:        coin.isGraduated    ?? false,
    dev_hold_pct:     coin.devHold >= 0   ? coin.devHold : 0,
    price_change_5m:  coin.priceChangeM5  ?? 0,
    price_change_h1:  coin.priceChangeH1  ?? 0,
    buy_pressure_h1:  coin.buyPressureH1  ?? 0.5,
  };
}

// ── Strategy descriptions ────────────────────────────────────────────────────

const STRATEGY_INFO: Record<SniperStrategy, { label: string; description: string; color: string }> = {
  survivor: {
    label:       'Survivor Momentum',
    description: 'Buy coins 90s-8min old, $15k-$60k MC. Past the sniper dump window — organic breakout.',
    color:       'blue',
  },
  pregrad: {
    label:       'Pre-Graduation',
    description: 'Buy coins at 75-95% bonding curve fill ($52k-$65k MC). Steeper curve = asymmetric upside.',
    color:       'purple',
  },
  both: {
    label:       'Both Strategies',
    description: 'Run Survivor and Pre-Graduation simultaneously. Fills positions faster.',
    color:       'emerald',
  },
  mature: {
    label:       'Mature Momentum',
    description: 'Buy coins ≥20min old, MC $20k–$500k, h1 vol ≥$10k. Proven survivors with sustained activity.',
    color:       'amber',
  },
  watchlist: {
    label:       'Watchlist',
    description: 'Pump.fun only. Caches new mints, enriches on-chain (dev/bundler/insider hold), buys when filters pass.',
    color:       'purple',
  },
};

// ── Main Component ───────────────────────────────────────────────────────────

export default function SniperBotPage({ coins }: SniperBotPageProps) {
  const [status, setStatus]       = useState<SniperStatus | null>(null);
  const [logs, setLogs]           = useState<SniperLogEntry[]>([]);
  const [config, setConfig]       = useState<SniperConfig>(DEFAULT_SNIPER_CONFIG);
  const [backendOnline, setBackendOnline]     = useState(false);
  const failStreak                              = useRef(0);
  const [showOfflineBanner, setShowOfflineBanner] = useState(false);
  const [logFilter, setLogFilter] = useState<'ALL' | 'INFO' | 'WARN' | 'ERROR'>('ALL');
  const [activeTab, setActiveTab] = useState<'positions' | 'trades' | 'logs'>('positions');
  const [sweepResult, setSweepResult] = useState<SweepResult | null>(null);
  const [sweeping, setSweeping] = useState(false);
  const [closeAllResult, setCloseAllResult] = useState<CloseAllResult | null>(null);
  const [closingAll, setClosingAll] = useState(false);
  const [sellingMint, setSellingMint] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  // Keep a ref to latest coins so the push interval always reads fresh data
  const coinsRef = useRef<Coin[]>(coins);
  useEffect(() => { coinsRef.current = coins; }, [coins]);

  const isRunningRef = useRef(false);

  // ── Polling ────────────────────────────────────────────────────────────────

  const pollStatus = useCallback(async () => {
    const s = await getSniperStatus();
    if (s) {
      setStatus(s);
      isRunningRef.current = s.is_running;
      failStreak.current = 0;
      setBackendOnline(true);
    } else {
      failStreak.current += 1;
      if (failStreak.current >= 2) setShowOfflineBanner(true);
    }
  }, []);

  const pollLogs = useCallback(async () => {
    const l = await getSniperLogs(200);
    if (l.length > 0) setLogs(l);
  }, []);

  // ── Push candidates on a fixed 8s interval (not reactive on coins ref) ────

  const pushCandidates = useCallback(() => {
    if (!isRunningRef.current) return;
    const candidates = coinsRef.current
      .map(coinToCandidate)
      .filter((c): c is SniperCandidate => c !== null);
    if (candidates.length > 0) {
      pushSniperCandidates(candidates).catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    const statusInterval = setInterval(pollStatus, 3_000);
    const logsInterval   = setInterval(pollLogs, 5_000);
    const pushInterval   = setInterval(pushCandidates, 8_000);
    pollStatus();
    pollLogs();
    // Immediate push on mount (if already running)
    pushCandidates();
    return () => {
      clearInterval(statusInterval);
      clearInterval(logsInterval);
      clearInterval(pushInterval);
    };
  }, [pollStatus, pollLogs, pushCandidates]);

  // ── Actions ────────────────────────────────────────────────────────────────

  const handleStart = useCallback(async () => {
    const res = await startSniper(config);
    if (res?.ok) await pollStatus();
  }, [config, pollStatus]);

  const handleDebugStart = useCallback(async () => {
    const res = await startSniper(DEBUG_SNIPER_CONFIG);
    if (res?.ok) await pollStatus();
  }, [pollStatus]);

  const handleStop = useCallback(async () => {
    await stopSniper();
    await pollStatus();
  }, [pollStatus]);

  const handleReset = useCallback(async () => {
    await resetSniper();
    await pollStatus();
  }, [pollStatus]);

  const handleSweep = useCallback(async () => {
    setSweeping(true);
    setSweepResult(null);
    const res = await sweepSniperProfits();
    setSweepResult(res);
    setSweeping(false);
  }, []);

  const handleSellToken = useCallback(async (mint: string) => {
    setSellingMint(mint);
    const res = await sellTokenByMint(mint);
    if (res?.ok) {
      await pollStatus();
    } else if (res?.error) {
      // Show error briefly via console — position may still be removed
      console.warn(`[Sell] ${res.error}`);
      await pollStatus();  // refresh even on failure (position may have been cleaned up)
    }
    setSellingMint(null);
  }, [pollStatus]);

  const handleSyncWallet = useCallback(async () => {
    setSyncing(true);
    const res = await syncWalletPositions();
    if (res?.ok) {
      await pollStatus();
    }
    setSyncing(false);
  }, [pollStatus]);

  const handleCloseAll = useCallback(async () => {
    setClosingAll(true);
    setCloseAllResult(null);
    const res = await closeAllPositions();
    setCloseAllResult(res);
    setClosingAll(false);
    await pollStatus();
  }, [pollStatus]);

  // ── Derived state ──────────────────────────────────────────────────────────

  const isRunning       = status?.is_running ?? false;
  const isSimulation    = status?.is_simulation ?? true;
  const isDebugMode     = !!(status?.config as Record<string, unknown> | null | undefined)?.bypass_filters;
  const stats           = status?.stats;
  const openPositions   = status?.open_positions ?? [];
  const closedTrades    = status?.closed_trades  ?? [];
  const stratInfo       = STRATEGY_INFO[config.strategy];

  const filteredLogs = logFilter === 'ALL'
    ? logs
    : logs.filter(l => l.level === logFilter);

  // ── Render ─────────────────────────────────────────────────────────────────

  return (
    <div className="flex flex-col gap-4 p-4 min-h-0">

      {/* ── Offline Banner ────────────────────────────────────────────────── */}
      {showOfflineBanner && (
        <div className="flex items-center gap-2 px-3 py-2 bg-red-900/30 border border-red-800 rounded text-red-300 text-sm">
          <AlertTriangle className="w-4 h-4 flex-shrink-0" />
          Backend offline — start with <code className="mx-1 px-1 bg-red-900/40 rounded">uvicorn backend.main:app --reload --port 8000</code>
          <button onClick={() => setShowOfflineBanner(false)} className="ml-auto text-red-400 hover:text-red-200">✕</button>
        </div>
      )}

      {/* ── Simulation Notice ─────────────────────────────────────────────── */}
      {isSimulation && isRunning && !isDebugMode && (
        <div className="flex items-center gap-2 px-3 py-2 bg-yellow-900/20 border border-yellow-800 rounded text-yellow-300 text-sm">
          <Shield className="w-4 h-4 flex-shrink-0" />
          Paper trading mode — real price feeds, no real SOL spent. Set <code className="mx-1 px-1 bg-yellow-900/30 rounded">VITE_TRADING_MODE=LIVE</code> for real execution.
        </div>
      )}

      {/* ── Debug Mode Banner ─────────────────────────────────────────────── */}
      {isDebugMode && isRunning && (
        <div className="flex items-center gap-2 px-3 py-2 bg-purple-900/30 border border-purple-700 rounded text-purple-300 text-sm font-medium">
          <Zap className="w-4 h-4 flex-shrink-0 animate-pulse" />
          SNIPE MODE — Ultra-fast token sniping active. 12-point safety scoring, Jito bundles, dynamic priority fees. Target: &lt;500ms detection-to-submission.
        </div>
      )}

      {/* ── Header ────────────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Target className="w-5 h-5 text-emerald-400" />
          <h2 className="text-white font-semibold text-lg">Sniper Bot</h2>
          {isRunning ? (
            <span className="flex items-center gap-1.5 px-2 py-0.5 bg-emerald-900/40 text-emerald-300 border border-emerald-800 rounded text-xs">
              <span className="w-1.5 h-1.5 bg-emerald-400 rounded-full animate-pulse" />
              {isSimulation ? 'PAPER' : 'LIVE'}
            </span>
          ) : (
            <span className="px-2 py-0.5 bg-gray-800 text-gray-400 border border-gray-700 rounded text-xs">IDLE</span>
          )}
          <span className={`w-2 h-2 rounded-full ${backendOnline ? 'bg-green-500' : 'bg-red-500'}`} title={backendOnline ? 'Backend online' : 'Backend offline'} />
        </div>

        <div className="flex items-center gap-2">
          {!isRunning ? (
            <>
              <button
                onClick={handleStart}
                disabled={!backendOnline}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-emerald-700 hover:bg-emerald-600 disabled:bg-gray-700 disabled:cursor-not-allowed text-white rounded text-sm font-medium"
              >
                <Play className="w-3.5 h-3.5" /> Start
              </button>
              <button
                onClick={handleDebugStart}
                disabled={!backendOnline}
                title="Ultra-fast snipe mode — detects new tokens via pump.fun feed, runs 12-point safety check, executes via Jito bundles in <500ms."
                className="flex items-center gap-1.5 px-3 py-1.5 bg-purple-700 hover:bg-purple-600 disabled:bg-gray-700 disabled:cursor-not-allowed text-white rounded text-sm font-medium"
              >
                <Zap className="w-3.5 h-3.5 animate-pulse" /> Snipe
              </button>
            </>
          ) : (
            <button
              onClick={handleStop}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-red-700 hover:bg-red-600 text-white rounded text-sm font-medium"
            >
              <Square className="w-3.5 h-3.5" /> Stop
            </button>
          )}
          <button
            onClick={handleCloseAll}
            disabled={closingAll || !backendOnline || openPositions.length === 0}
            title="Close all open positions immediately"
            className="flex items-center gap-1.5 px-3 py-1.5 bg-orange-700 hover:bg-orange-600 disabled:bg-gray-800 disabled:cursor-not-allowed text-white rounded text-sm font-medium"
          >
            <Square className="w-3.5 h-3.5" /> {closingAll ? 'Closing…' : `Close All (${openPositions.length})`}
          </button>
          <button
            onClick={handleReset}
            disabled={isRunning}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-700 hover:bg-gray-600 disabled:bg-gray-800 disabled:cursor-not-allowed text-gray-300 rounded text-sm"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Reset
          </button>
          <button
            onClick={handleSweep}
            disabled={isRunning || sweeping || !backendOnline}
            title="Transfer bot wallet balance (above 0.1 SOL reserve) to CUMULITIVE_WALLET"
            className="flex items-center gap-1.5 px-3 py-1.5 bg-violet-700 hover:bg-violet-600 disabled:bg-gray-800 disabled:cursor-not-allowed text-white rounded text-sm font-medium"
          >
            <Send className="w-3.5 h-3.5" /> {sweeping ? 'Sweeping…' : 'Sweep'}
          </button>
        </div>
      </div>

      {/* ── Sweep Result Banner ───────────────────────────────────────────── */}
      {sweepResult && (
        <div className={`flex items-center gap-2 px-3 py-2 rounded text-sm ${
          sweepResult.ok
            ? 'bg-emerald-900/30 border border-emerald-700 text-emerald-300'
            : 'bg-red-900/30 border border-red-700 text-red-300'
        }`}>
          {sweepResult.ok ? (
            <>
              <Send className="w-4 h-4 flex-shrink-0" />
              Swept {sweepResult.swept_sol} SOL to {sweepResult.cumulative_wallet.slice(0, 8)}…
              {sweepResult.tx_sig && (
                <a href={`https://solscan.io/tx/${sweepResult.tx_sig}`} target="_blank" rel="noopener noreferrer"
                   className="ml-1 underline hover:text-emerald-200">View on Solscan</a>
              )}
            </>
          ) : (
            <>
              <AlertTriangle className="w-4 h-4 flex-shrink-0" />
              Sweep failed: {sweepResult.error}
            </>
          )}
          <button onClick={() => setSweepResult(null)} className="ml-auto hover:text-white">✕</button>
        </div>
      )}

      {/* ── Close All Result Banner ──────────────────────────────────────── */}
      {closeAllResult && (
        <div className={`flex items-center gap-2 px-3 py-2 rounded text-sm ${
          closeAllResult.ok
            ? 'bg-emerald-900/30 border border-emerald-700 text-emerald-300'
            : 'bg-orange-900/30 border border-orange-700 text-orange-300'
        }`}>
          <Square className="w-4 h-4 flex-shrink-0" />
          Closed {closeAllResult.closed} position{closeAllResult.closed !== 1 ? 's' : ''}
          {closeAllResult.failed > 0 && ` (${closeAllResult.failed} failed)`}
          {closeAllResult.trades.length > 0 && (
            <span className="ml-2 font-mono">
              {closeAllResult.trades.map(t => (
                <span key={t.symbol} className={`mr-2 ${t.pnl_sol >= 0 ? 'text-green-400' : 'text-red-400'}`}>
                  {t.symbol} {t.pnl_sol >= 0 ? '+' : ''}{t.pnl_sol.toFixed(4)} SOL ({t.pnl_pct >= 0 ? '+' : ''}{t.pnl_pct.toFixed(1)}%)
                </span>
              ))}
            </span>
          )}
          <button onClick={() => setCloseAllResult(null)} className="ml-auto hover:text-white">✕</button>
        </div>
      )}

      {/* ── Row 1: Config + Stats ──────────────────────────────────────────── */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">

        {/* Config Card */}
        <div className="bg-gray-800/60 border border-gray-700 rounded-lg p-4 xl:col-span-1">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-white text-sm font-medium flex items-center gap-2">
              <Zap className="w-4 h-4 text-yellow-400" /> Strategy Config
            </h3>
            {/* Test Mode toggle */}
            <button
              onClick={() => {
                if (isRunning) return;
                const isTestActive = config.mc_min_usd <= 1_500;
                if (isTestActive) {
                  // Restore normal defaults for the current strategy
                  const base = config.strategy === 'mature' ? MATURE_SNIPER_CONFIG : DEFAULT_SNIPER_CONFIG;
                  setConfig(c => ({ ...base, strategy: c.strategy }));
                } else {
                  // Apply loose test filters, keep current strategy
                  setConfig(c => ({ ...TEST_SNIPER_CONFIG, strategy: c.strategy }));
                }
              }}
              disabled={isRunning}
              className={`px-2 py-0.5 text-xs rounded border transition-colors disabled:opacity-40 ${
                config.mc_min_usd <= 1_500
                  ? 'bg-orange-900/50 border-orange-700 text-orange-300'
                  : 'bg-gray-700/40 border-gray-600 text-gray-400 hover:border-gray-500'
              }`}
              title="Test Mode: loosens all filters so you can verify the bot is seeing tokens"
            >
              {config.mc_min_usd <= 1_500 ? '⚠ TEST MODE' : 'Test Mode'}
            </button>
          </div>

          {/* Strategy selector */}
          <div className="mb-3">
            <label className="block text-gray-400 text-xs mb-1">Strategy</label>
            <div className="flex gap-2 flex-wrap">
              {(['survivor', 'pregrad', 'both', 'mature', 'watchlist'] as SniperStrategy[]).map(s => (
                <button
                  key={s}
                  onClick={() => {
                    if (s === 'watchlist') {
                      setConfig(c => ({
                        ...c,
                        ...WATCHLIST_SNIPER_CONFIG,
                      }));
                    } else if (s === 'mature') {
                      setConfig(c => ({
                        ...c,
                        strategy:          'mature',
                        mc_min_usd:        MATURE_SNIPER_CONFIG.mc_min_usd,
                        mc_max_usd:        MATURE_SNIPER_CONFIG.mc_max_usd,
                        min_age_seconds:   MATURE_SNIPER_CONFIG.min_age_seconds,
                        max_age_seconds:   MATURE_SNIPER_CONFIG.max_age_seconds,
                        min_volume_h1_usd: MATURE_SNIPER_CONFIG.min_volume_h1_usd,
                        min_holder_count:  MATURE_SNIPER_CONFIG.min_holder_count,
                        max_risk_score:    MATURE_SNIPER_CONFIG.max_risk_score,
                        min_buy_pressure:  MATURE_SNIPER_CONFIG.min_buy_pressure,
                      }));
                    } else if (s === 'survivor') {
                      setConfig(c => ({
                        ...c,
                        strategy:          'survivor',
                        mc_min_usd:        DEFAULT_SNIPER_CONFIG.mc_min_usd,
                        mc_max_usd:        DEFAULT_SNIPER_CONFIG.mc_max_usd,
                        min_age_seconds:   DEFAULT_SNIPER_CONFIG.min_age_seconds,
                        max_age_seconds:   DEFAULT_SNIPER_CONFIG.max_age_seconds,
                        min_volume_h1_usd: DEFAULT_SNIPER_CONFIG.min_volume_h1_usd,
                        min_holder_count:  DEFAULT_SNIPER_CONFIG.min_holder_count,
                        max_risk_score:    DEFAULT_SNIPER_CONFIG.max_risk_score,
                        min_buy_pressure:  DEFAULT_SNIPER_CONFIG.min_buy_pressure,
                      }));
                    } else {
                      setConfig(c => ({ ...c, strategy: s }));
                    }
                  }}
                  disabled={isRunning}
                  className={`flex-1 py-1 text-xs rounded border transition-colors ${
                    config.strategy === s
                      ? s === 'watchlist'
                        ? 'bg-purple-700 border-purple-600 text-white'
                        : s === 'mature'
                          ? 'bg-amber-700 border-amber-600 text-white'
                          : 'bg-emerald-700 border-emerald-600 text-white'
                      : 'bg-gray-700/40 border-gray-600 text-gray-400 hover:border-gray-500'
                  } disabled:opacity-50`}
                >
                  {s === 'survivor' ? 'Survivor' : s === 'pregrad' ? 'Pre-Grad' : s === 'both' ? 'Both' : s === 'mature' ? 'Mature' : 'Watchlist'}
                </button>
              ))}
            </div>
            <p className="text-gray-500 text-xs mt-1">{stratInfo.description}</p>
          </div>

          <div className="grid grid-cols-2 gap-2">
            {/* Position size */}
            <div>
              <label className="block text-gray-400 text-xs mb-1">Position (SOL)</label>
              <input
                type="number" min={0.01} max={1} step={0.01}
                value={config.position_sol}
                onChange={e => setConfig(c => ({ ...c, position_sol: +e.target.value }))}
                disabled={isRunning}
                className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50"
              />
            </div>

            {/* Max positions */}
            <div>
              <label className="block text-gray-400 text-xs mb-1">Max Positions</label>
              <input
                type="number" min={1} max={20} step={1}
                value={config.max_positions}
                onChange={e => setConfig(c => ({ ...c, max_positions: +e.target.value }))}
                disabled={isRunning}
                className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50"
              />
            </div>

            {/* Stop loss */}
            <div>
              <label className="block text-gray-400 text-xs mb-1">Stop Loss %</label>
              <input
                type="number" min={5} max={50} step={1}
                value={Math.round(config.stop_loss_pct * 100)}
                onChange={e => setConfig(c => ({ ...c, stop_loss_pct: +e.target.value / 100 }))}
                disabled={isRunning}
                className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50"
              />
            </div>

            {/* Take profit */}
            <div>
              <label className="block text-gray-400 text-xs mb-1">Take Profit %</label>
              <input
                type="number" min={10} max={500} step={5}
                value={Math.round(config.take_profit_pct * 100)}
                onChange={e => setConfig(c => ({ ...c, take_profit_pct: +e.target.value / 100 }))}
                disabled={isRunning}
                className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50"
              />
            </div>

            {/* Max risk score */}
            <div>
              <label className="block text-gray-400 text-xs mb-1">Max AI Risk</label>
              <input
                type="number" min={20} max={80} step={5}
                value={config.max_risk_score}
                onChange={e => setConfig(c => ({ ...c, max_risk_score: +e.target.value }))}
                disabled={isRunning}
                className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50"
              />
            </div>

            {/* Min holders */}
            <div>
              <label className="block text-gray-400 text-xs mb-1">Min Holders</label>
              <input
                type="number" min={10} max={200} step={5}
                value={config.min_holder_count}
                onChange={e => setConfig(c => ({ ...c, min_holder_count: +e.target.value }))}
                disabled={isRunning}
                className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50"
              />
            </div>
          </div>

          {/* MC range + age range */}
          <div className="grid grid-cols-2 gap-2 mt-2">
            <div>
              <label className="block text-gray-400 text-xs mb-1">MC Min ($)</label>
              <input
                type="number" min={0} step={1000}
                value={config.mc_min_usd}
                onChange={e => setConfig(c => ({ ...c, mc_min_usd: +e.target.value }))}
                disabled={isRunning}
                className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50"
              />
            </div>
            <div>
              <label className="block text-gray-400 text-xs mb-1">MC Max ($)</label>
              <input
                type="number" min={0} step={1000}
                value={config.mc_max_usd}
                onChange={e => setConfig(c => ({ ...c, mc_max_usd: +e.target.value }))}
                disabled={isRunning}
                className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50"
              />
            </div>
            <div>
              <label className="block text-gray-400 text-xs mb-1">Min Age (s)</label>
              <input
                type="number" min={0} step={10}
                value={config.min_age_seconds}
                onChange={e => setConfig(c => ({ ...c, min_age_seconds: +e.target.value }))}
                disabled={isRunning}
                className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50"
              />
            </div>
            <div>
              <label className="block text-gray-400 text-xs mb-1">Max Age (s)</label>
              <input
                type="number" min={0} step={60}
                value={config.max_age_seconds}
                onChange={e => setConfig(c => ({ ...c, max_age_seconds: +e.target.value }))}
                disabled={isRunning}
                className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50"
              />
            </div>
            {config.strategy === 'mature' && (
              <div className="col-span-2">
                <label className="block text-gray-400 text-xs mb-1">Min h1 Volume ($)</label>
                <input
                  type="number" min={0} step={1000}
                  value={config.min_volume_h1_usd}
                  onChange={e => setConfig(c => ({ ...c, min_volume_h1_usd: +e.target.value }))}
                  disabled={isRunning}
                  className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50"
                />
              </div>
            )}
          </div>

          {/* Pump.fun only + MC target */}
          <div className="grid grid-cols-2 gap-2 mt-2">
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={config.pump_fun_only ?? false}
                onChange={e => setConfig(c => ({ ...c, pump_fun_only: e.target.checked }))}
                disabled={isRunning}
                className="accent-purple-500"
              />
              <label className="text-gray-400 text-xs">Pump.fun Only</label>
            </div>
            <div>
              <label className="block text-gray-400 text-xs mb-1">Sell at MC ($)</label>
              <input
                type="number" min={0} step={1000}
                value={config.target_mc_usd ?? 0}
                onChange={e => setConfig(c => ({ ...c, target_mc_usd: +e.target.value }))}
                disabled={isRunning}
                className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50"
                placeholder="0 = use % TP"
              />
            </div>
          </div>

          {/* Watchlist filters (only show when strategy = watchlist) */}
          {config.strategy === 'watchlist' && (
            <div className="grid grid-cols-3 gap-2 mt-2 bg-purple-950/30 border border-purple-800/50 rounded-lg p-3">
              <div className="col-span-3 text-[10px] uppercase tracking-widest text-purple-400 mb-1">Watchlist Filters</div>
              <div>
                <label className="block text-gray-400 text-[10px] mb-0.5">Max Dev Hold %</label>
                <input type="number" min={0} max={100} step={1}
                  value={config.max_dev_hold_pct ?? 15}
                  onChange={e => setConfig(c => ({ ...c, max_dev_hold_pct: +e.target.value }))}
                  disabled={isRunning}
                  className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50" />
              </div>
              <div>
                <label className="block text-gray-400 text-[10px] mb-0.5">Max Bundler %</label>
                <input type="number" min={0} max={100} step={5}
                  value={config.max_bundler_hold_pct ?? 40}
                  onChange={e => setConfig(c => ({ ...c, max_bundler_hold_pct: +e.target.value }))}
                  disabled={isRunning}
                  className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50" />
              </div>
              <div>
                <label className="block text-gray-400 text-[10px] mb-0.5">Max Insider %</label>
                <input type="number" min={0} max={100} step={5}
                  value={config.max_insider_hold_pct ?? 40}
                  onChange={e => setConfig(c => ({ ...c, max_insider_hold_pct: +e.target.value }))}
                  disabled={isRunning}
                  className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50" />
              </div>
              <div>
                <label className="block text-gray-400 text-[10px] mb-0.5">Min Volume ($)</label>
                <input type="number" min={0} step={500}
                  value={config.min_watchlist_volume_usd ?? 2000}
                  onChange={e => setConfig(c => ({ ...c, min_watchlist_volume_usd: +e.target.value }))}
                  disabled={isRunning}
                  className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50" />
              </div>
              <div>
                <label className="block text-gray-400 text-[10px] mb-0.5">Min MC ($)</label>
                <input type="number" min={0} step={500}
                  value={config.min_watchlist_mc_usd ?? 5500}
                  onChange={e => setConfig(c => ({ ...c, min_watchlist_mc_usd: +e.target.value }))}
                  disabled={isRunning}
                  className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50" />
              </div>
            </div>
          )}

          {/* Require revoked mint toggle */}
          <div className="mt-3 flex items-center gap-2">
            <input
              type="checkbox"
              id="require_revoked"
              checked={config.require_revoked_mint}
              onChange={e => setConfig(c => ({ ...c, require_revoked_mint: e.target.checked }))}
              disabled={isRunning}
              className="accent-emerald-500"
            />
            <label htmlFor="require_revoked" className="text-gray-400 text-xs cursor-pointer">
              Require revoked mint authority (honeypot protection)
            </label>
          </div>

          {/* ── Snipe Mode Settings ─────────────────────────────────────── */}
          <div className="mt-3 pt-3 border-t border-gray-700">
            <div className="text-purple-400 text-xs font-medium mb-2">Snipe Mode Settings</div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-gray-400 text-xs mb-1">Priority Fee (lam)</label>
                <input
                  type="number" min={50000} max={500000} step={50000}
                  value={config.snipe_priority_fee_lam ?? 200000}
                  onChange={e => setConfig(c => ({ ...c, snipe_priority_fee_lam: +e.target.value }))}
                  disabled={isRunning}
                  className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50"
                />
              </div>
              <div>
                <label className="block text-gray-400 text-xs mb-1">Slippage (bps)</label>
                <input
                  type="number" min={500} max={5000} step={100}
                  value={config.snipe_slippage_bps ?? 1500}
                  onChange={e => setConfig(c => ({ ...c, snipe_slippage_bps: +e.target.value }))}
                  disabled={isRunning}
                  className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white text-xs disabled:opacity-50"
                />
              </div>
            </div>
            <div className="flex items-center gap-4 mt-2">
              <div className="flex items-center gap-2">
                <input
                  type="checkbox"
                  id="use_jito"
                  checked={config.use_jito ?? true}
                  onChange={e => setConfig(c => ({ ...c, use_jito: e.target.checked }))}
                  disabled={isRunning}
                  className="accent-purple-500"
                />
                <label htmlFor="use_jito" className="text-gray-400 text-xs cursor-pointer">Jito bundles</label>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="checkbox"
                  id="snipe_strict"
                  checked={config.snipe_safety_strict ?? false}
                  onChange={e => setConfig(c => ({ ...c, snipe_safety_strict: e.target.checked }))}
                  disabled={isRunning}
                  className="accent-purple-500"
                />
                <label htmlFor="snipe_strict" className="text-gray-400 text-xs cursor-pointer">Strict safety</label>
              </div>
            </div>
          </div>
        </div>

        {/* Stats Cards */}
        <div className="xl:col-span-2 grid grid-cols-2 sm:grid-cols-4 gap-3">
          {/* Cycle */}
          <div className="bg-gray-800/60 border border-gray-700 rounded-lg p-3">
            <div className="text-gray-400 text-xs mb-1 flex items-center gap-1"><Activity className="w-3 h-3" /> Cycles</div>
            <div className="text-white text-xl font-mono">{status?.cycle_count ?? 0}</div>
            <div className="text-gray-500 text-xs">{(status?.candidate_count ?? 0) + (status?.autonomous_count ?? 0)} candidates ({status?.autonomous_count ?? 0} auto)</div>
            <div className="text-gray-500 text-xs">Candidates: {status?.candidate_count ?? 0}</div>
          </div>

          {/* Win rate */}
          <div className="bg-gray-800/60 border border-gray-700 rounded-lg p-3">
            <div className="text-gray-400 text-xs mb-1 flex items-center gap-1"><BarChart2 className="w-3 h-3" /> Win Rate</div>
            <div className={`text-xl font-mono ${(stats?.win_rate ?? 0) >= 0.5 ? 'text-green-400' : 'text-red-400'}`}>
              {stats ? `${(stats.win_rate * 100).toFixed(0)}%` : '—'}
            </div>
            <div className="text-gray-500 text-xs">{stats?.wins ?? 0}W / {stats?.losses ?? 0}L</div>
          </div>

          {/* Total PnL */}
          <div className="bg-gray-800/60 border border-gray-700 rounded-lg p-3">
            <div className="text-gray-400 text-xs mb-1 flex items-center gap-1"><TrendingUp className="w-3 h-3" /> Total PnL</div>
            <div className={`text-xl font-mono ${pnlColor(stats?.total_pnl_sol ?? 0)}`}>
              {stats ? `${(stats.total_pnl_sol >= 0 ? '+' : '')}${stats.total_pnl_sol.toFixed(4)}` : '—'}
            </div>
            <div className="text-gray-500 text-xs">SOL ({stats?.total_trades ?? 0} trades)</div>
          </div>

          {/* Open positions */}
          <div className="bg-gray-800/60 border border-gray-700 rounded-lg p-3">
            <div className="text-gray-400 text-xs mb-1 flex items-center gap-1"><Eye className="w-3 h-3" /> Open Positions</div>
            <div className="text-white text-xl font-mono">{openPositions.length}</div>
            <div className="text-gray-500 text-xs">of {config.max_positions} slots</div>
          </div>
        </div>

        {/* Strategy Analytics Row */}
        {status?.analytics && Object.keys(status.analytics.by_strategy).length > 0 && (
          <div className="xl:col-span-3 bg-gray-800/40 border border-gray-700 rounded-lg p-3">
            <div className="text-gray-400 text-xs font-medium mb-2 flex items-center gap-1">
              <BarChart2 className="w-3 h-3" /> Strategy Performance
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {Object.entries(status.analytics.by_strategy).map(([strategy, s]) => (
                <div key={strategy} className="bg-gray-900/50 rounded p-2">
                  <div className="text-gray-300 text-xs font-medium capitalize mb-1">{strategy}</div>
                  <div className={`text-sm font-mono ${s.win_rate !== null && s.win_rate >= 0.5 ? 'text-green-400' : 'text-red-400'}`}>
                    {s.win_rate !== null ? `${(s.win_rate * 100).toFixed(0)}% WR` : '—'}
                  </div>
                  <div className="text-gray-500 text-xs">{s.trades} trades</div>
                  {s.avg_pnl_pct !== null && (
                    <div className={`text-xs font-mono ${s.avg_pnl_pct >= 0 ? 'text-green-500' : 'text-red-500'}`}>
                      avg {s.avg_pnl_pct >= 0 ? '+' : ''}{s.avg_pnl_pct.toFixed(1)}%
                    </div>
                  )}
                </div>
              ))}
              {/* Exit reason summary */}
              {Object.entries(status.analytics.by_exit_reason).map(([reason, s]) => (
                <div key={reason} className="bg-gray-900/50 rounded p-2">
                  <div className="text-gray-300 text-xs font-medium capitalize mb-1">{reason.replace('_', ' ')}</div>
                  <div className="text-gray-400 text-sm font-mono">{s.trades}×</div>
                  {s.avg_pnl_pct !== null && (
                    <div className={`text-xs font-mono ${s.avg_pnl_pct >= 0 ? 'text-green-500' : 'text-red-500'}`}>
                      avg {s.avg_pnl_pct >= 0 ? '+' : ''}{s.avg_pnl_pct.toFixed(1)}%
                    </div>
                  )}
                  {s.avg_hold_min !== null && (
                    <div className="text-gray-500 text-xs">{s.avg_hold_min.toFixed(0)}min avg</div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* ── Row 2: Tabs (Positions / Trades / Logs) ───────────────────────── */}
      <div className="bg-gray-800/60 border border-gray-700 rounded-lg overflow-hidden">
        {/* Tab bar */}
        <div className="flex border-b border-gray-700">
          {(['positions', 'trades', 'logs'] as const).map(tab => (
            <button
              key={tab}
              onClick={() => setActiveTab(tab)}
              className={`px-4 py-2 text-sm font-medium capitalize transition-colors ${
                activeTab === tab
                  ? 'bg-gray-700/60 text-white border-b-2 border-emerald-500'
                  : 'text-gray-400 hover:text-gray-300'
              }`}
            >
              {tab === 'positions' ? `Positions (${openPositions.length})` :
               tab === 'trades'    ? `Trades (${closedTrades.length})` :
               'Logs'}
            </button>
          ))}
        </div>

        {/* ── Open Positions ──────────────────────────────────────────── */}
        {activeTab === 'positions' && (
          <div className="p-3">
            {/* ── Sync Wallet Button ─────────────────────────────────── */}
            <div className="flex items-center justify-between mb-2">
              <span className="text-gray-400 text-xs">
                {openPositions.length} tracked position{openPositions.length !== 1 ? 's' : ''}
              </span>
              <button
                onClick={handleSyncWallet}
                disabled={syncing}
                title="Scan bot wallet on-chain and sync positions with actual token holdings"
                className="flex items-center gap-1.5 px-2.5 py-1 bg-blue-800 hover:bg-blue-700 disabled:bg-gray-700 disabled:cursor-wait text-white rounded text-xs font-medium"
              >
                <RefreshCw className={`w-3 h-3 ${syncing ? 'animate-spin' : ''}`} />
                {syncing ? 'Syncing…' : 'Sync Wallet'}
              </button>
            </div>
            {openPositions.length === 0 ? (
              <div className="text-gray-500 text-sm text-center py-6">
                No open positions. {isRunning ? 'Scanning for entries…' : 'Click "Sync Wallet" to detect tokens in the bot wallet.'}
              </div>
            ) : (
              <>
                {/* ── Unrealised P&L summary ──────────────────────────── */}
                {(() => {
                  const totalPnlSol = openPositions.reduce((s, p) => s + (p.pnl_sol ?? 0), 0);
                  return (
                    <div className={`flex items-center justify-between px-3 py-2 mb-2 rounded text-sm font-mono ${
                      totalPnlSol >= 0
                        ? 'bg-green-900/20 border border-green-800 text-green-300'
                        : 'bg-red-900/20 border border-red-800 text-red-300'
                    }`}>
                      <span>Unrealised P&L ({openPositions.length} position{openPositions.length !== 1 ? 's' : ''})</span>
                      <span className="font-bold">
                        {totalPnlSol >= 0 ? '+' : ''}{totalPnlSol.toFixed(4)} SOL
                      </span>
                    </div>
                  );
                })()}
                <div className="space-y-2">
                  {openPositions.map(pos => {
                    const holdMs   = Date.now() - pos.entry_ts;
                    const holdMin  = Math.floor(holdMs / 60000);
                    const holdSec  = Math.floor((holdMs % 60000) / 1000);
                    const pnlPct   = pos.pnl_pct ?? 0;
                    const pnlSol   = pos.pnl_sol ?? 0;
                    const pnlColor = pnlPct >= 0 ? 'text-green-400' : 'text-red-400';
                    return (
                      <div key={pos.id} className="bg-gray-900/60 border border-gray-600 rounded p-3">
                        <div className="flex items-center justify-between mb-1">
                          <div className="flex items-center gap-2">
                            <span className="text-white font-medium">{pos.symbol}</span>
                            {strategyBadge(pos.strategy)}
                            {pos.tp_hit && (
                              <span className="px-1.5 py-0.5 text-xs bg-yellow-900/40 text-yellow-300 border border-yellow-800 rounded">MOONBAG</span>
                            )}
                          </div>
                          <div className="flex items-center gap-3">
                            <span className={`font-mono font-bold text-sm ${pnlColor}`}>
                              {pnlPct >= 0 ? '+' : ''}{pnlPct.toFixed(1)}%
                            </span>
                            <span className={`font-mono text-xs ${pnlColor}`}>
                              {pnlSol >= 0 ? '+' : ''}{pnlSol.toFixed(4)} SOL
                            </span>
                            <span className="text-gray-400 text-xs flex items-center gap-1">
                              <Clock className="w-3 h-3" /> {holdMin}m {holdSec}s
                            </span>
                            <button
                              onClick={() => handleSellToken(pos.mint)}
                              disabled={sellingMint === pos.mint}
                              title={`Sell all ${pos.symbol} tokens via Jupiter`}
                              className="flex items-center gap-1 px-2 py-0.5 bg-red-800 hover:bg-red-700 disabled:bg-gray-700 disabled:cursor-wait text-white rounded text-xs font-medium"
                            >
                              {sellingMint === pos.mint ? '…' : 'Sell'}
                            </button>
                          </div>
                        </div>
                        <div className="grid grid-cols-5 gap-2 text-xs">
                          <div>
                            <span className="text-gray-500">Entry MC</span>
                            <div className="text-gray-300">{fmtMc(pos.entry_mc_usd)}</div>
                          </div>
                          <div>
                            <span className="text-gray-500">Entry Price</span>
                            <div className="text-gray-300">${pos.entry_price_usd.toFixed(8)}</div>
                          </div>
                          <div>
                            <span className="text-gray-500">Current Price</span>
                            <div className={pnlColor}>${pos.current_price_usd.toFixed(8)}</div>
                          </div>
                          <div>
                            <span className="text-gray-500">SOL In</span>
                            <div className="text-gray-300">{pos.entry_sol > 0 ? pos.entry_sol.toFixed(3) : '—'}</div>
                          </div>
                          <div>
                            <span className="text-gray-500">Tokens</span>
                            <div className="text-gray-300">{pos.tokens_held.toLocaleString(undefined, { maximumFractionDigits: 0 })}</div>
                          </div>
                          {(pos as Record<string, unknown>).price_stale && (
                            <div className="col-span-5 text-yellow-600 text-xs mt-1">Price data loading…</div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        )}

        {/* ── Closed Trades ───────────────────────────────────────────── */}
        {activeTab === 'trades' && (
          <div className="p-3">
            {closedTrades.length === 0 ? (
              <div className="text-gray-500 text-sm text-center py-6">No closed trades yet.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-gray-500 border-b border-gray-700">
                      <th className="text-left pb-2 pr-3">Token</th>
                      <th className="text-left pb-2 pr-3">Strategy</th>
                      <th className="text-right pb-2 pr-3">Entry MC</th>
                      <th className="text-right pb-2 pr-3">Exit MC</th>
                      <th className="text-right pb-2 pr-3">PnL SOL</th>
                      <th className="text-right pb-2 pr-3">PnL %</th>
                      <th className="text-left pb-2 pr-3">Exit</th>
                      <th className="text-right pb-2">Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...closedTrades].reverse().map(t => (
                      <tr key={t.id} className="border-b border-gray-700/40 hover:bg-gray-700/20">
                        <td className="py-1.5 pr-3 text-white font-medium">{t.symbol}</td>
                        <td className="py-1.5 pr-3">{strategyBadge(t.strategy)}</td>
                        <td className="py-1.5 pr-3 text-right text-gray-300">{fmtMc(t.entry_mc_usd)}</td>
                        <td className="py-1.5 pr-3 text-right text-gray-300">{fmtMc(t.exit_mc_usd)}</td>
                        <td className={`py-1.5 pr-3 text-right font-mono ${pnlColor(t.pnl_sol)}`}>
                          {t.pnl_sol >= 0 ? '+' : ''}{t.pnl_sol.toFixed(4)}
                        </td>
                        <td className={`py-1.5 pr-3 text-right font-mono ${pnlColor(t.pnl_pct)}`}>
                          {fmtPct(t.pnl_pct)}
                        </td>
                        <td className="py-1.5 pr-3">{exitReasonBadge(t.exit_reason)}</td>
                        <td className="py-1.5 text-right text-gray-500">{fmtTime(t.exit_ts)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* ── Diagnostic Logs ─────────────────────────────────────────── */}
        {activeTab === 'logs' && (
          <div className="p-3">
            {/* Level filter */}
            <div className="flex gap-2 mb-3">
              {(['ALL', 'INFO', 'WARN', 'ERROR'] as const).map(lv => (
                <button
                  key={lv}
                  onClick={() => setLogFilter(lv)}
                  className={`px-2 py-0.5 text-xs rounded border ${
                    logFilter === lv
                      ? 'bg-gray-600 border-gray-500 text-white'
                      : 'bg-gray-800 border-gray-700 text-gray-400 hover:border-gray-600'
                  }`}
                >
                  {lv}
                </button>
              ))}
              <span className="ml-auto text-gray-500 text-xs">{filteredLogs.length} entries</span>
            </div>
            <div className="space-y-1 max-h-64 overflow-y-auto font-mono">
              {filteredLogs.length === 0 ? (
                <div className="text-gray-500 text-xs text-center py-4">No logs yet.</div>
              ) : (
                filteredLogs.map((entry, i) => (
                  <div key={i} className="flex items-start gap-2 text-xs hover:bg-gray-700/20 px-1 py-0.5 rounded">
                    <span className="text-gray-600 flex-shrink-0">{fmtTime(entry.ts)}</span>
                    {logLevelBadge(entry.level)}
                    <span className="text-gray-300">{entry.msg}</span>
                    {entry.data && (
                      <span className="text-gray-600 ml-auto truncate max-w-xs">
                        {Object.entries(entry.data).map(([k, v]) => `${k}=${v}`).join(' ')}
                      </span>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>

      {/* ── Strategy reference ────────────────────────────────────────────── */}
      <div className="bg-gray-800/40 border border-gray-700/50 rounded-lg p-3">
        <h4 className="text-gray-400 text-xs font-medium mb-2 flex items-center gap-1.5">
          <Shield className="w-3.5 h-3.5" /> Entry Filter Summary
        </h4>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-gray-500">
          <div>
            <span className="text-blue-400 font-medium">SURVIVOR:</span> Age 90s-8min · MC $15k-$60k · Score &lt;{config.max_risk_score} ·
            Bot vol &lt;{Math.round(config.max_bot_ratio * 100)}% · ≥{config.min_holder_count} holders ·
            Vol accelerating · Buy pressure &gt;45%
          </div>
          <div>
            <span className="text-purple-400 font-medium">PRE-GRAD:</span> MC $52k-$65k · Score &lt;45 ·
            Dev hold &lt;20% · Liq &gt;$15k · h1 vol &gt;$5k · h1 price +5% · LP not yet locked
          </div>
          <div className="sm:col-span-2">
            <span className="text-amber-400 font-medium">MATURE:</span> Age ≥20min · MC $20k-$500k · h1 vol ≥${(config.min_volume_h1_usd / 1000).toFixed(0)}k ·
            Score &lt;{config.max_risk_score} · Bot vol &lt;{Math.round(config.max_bot_ratio * 100)}% · ≥50 holders · Liq &gt;$5k · h1 price &gt;-30%
          </div>
        </div>
        <div className="mt-1.5 text-xs text-gray-600">
          Stop: -{Math.round(config.stop_loss_pct * 100)}% | TP: +{Math.round(config.take_profit_pct * 100)}% (sell 75% → 25% moonbag with {10}% trailing stop) |
          Position: {config.position_sol} SOL · Fee drag: ~{(0.02 + 0.02 / config.position_sol).toFixed(1)}%
        </div>
      </div>
    </div>
  );
}
