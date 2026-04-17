import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Play, Square, RefreshCw, Activity, ChevronDown,
  ChevronUp, Code2, BarChart2, CheckCircle2,
  Settings, History, RotateCcw, ListFilter,
} from 'lucide-react';
import {
  LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, Legend,
} from 'recharts';
import type { ImportedTrade } from '../services/tradeImportService';
import {
  runBacktest,
  getCurrentStrategy,
  saveStrategy,
  startOptimizer,
  stopOptimizer,
  getOptimizerStatus,
  getStrategyVersions,
  restoreStrategyVersion,
  getStrategyVersionCode,
  type BacktestResult,
  type BacktestConfig,
  type OptimizerStatus,
  type OptimizationTarget,
  type StrategyVersion,
  DEFAULT_BACKTEST_CONFIG,
} from '../services/strategyLabService';

interface Props {
  selectedCoin:    { address: string } | null;
  backendOnline:   boolean | null;
  importedTrades?: ImportedTrade[];
}

// ── Helpers ────────────────────────────────────────────────────────────────

function fmt(n: number, decimals = 2): string {
  return n.toFixed(decimals);
}

function parseTokens(raw: string): string[] {
  return raw.split('\n').map(s => s.trim()).filter(Boolean);
}

function fmtDate(unix: number): string {
  return new Date(unix * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// ── Collapsible section card ───────────────────────────────────────────────

function Section({
  title, icon: Icon, defaultOpen = true, badge, children,
}: {
  title: string;
  icon: React.ElementType;
  defaultOpen?: boolean;
  badge?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
      <button
        onClick={() => setOpen(o => !o)}
        className="w-full flex items-center justify-between px-5 py-4 hover:bg-zinc-800/60 transition-colors text-left"
      >
        <div className="flex items-center gap-2 font-semibold text-sm">
          <Icon className="w-4 h-4 text-purple-400" />
          {title}
          {badge}
        </div>
        {open
          ? <ChevronUp   className="w-4 h-4 text-zinc-500 flex-none" />
          : <ChevronDown className="w-4 h-4 text-zinc-500 flex-none" />}
      </button>
      {open && <div className="px-5 pb-5 space-y-3">{children}</div>}
    </div>
  );
}

// ── Metric tile ───────────────────────────────────────────────────────────

function Metric({ label, value, accent = false }: { label: string; value: string; accent?: boolean }) {
  return (
    <div className={`rounded-xl px-3 py-2 text-center ${accent ? 'bg-purple-950 border border-purple-800' : 'bg-zinc-800'}`}>
      <div className="text-[10px] text-zinc-500 uppercase tracking-wider">{label}</div>
      <div className={`text-sm font-bold mt-0.5 ${accent ? 'text-purple-300' : 'text-white'}`}>{value}</div>
    </div>
  );
}

// ── Token list textarea ────────────────────────────────────────────────────

function TokenListInput({
  value, onChange, disabled, onFillFromTrades,
}: {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  onFillFromTrades?: () => void;
}) {
  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <label className="text-xs text-zinc-500">Token mint addresses (one per line)</label>
        {onFillFromTrades && (
          <button
            onClick={onFillFromTrades}
            className="text-[10px] text-purple-400 hover:text-purple-300 flex items-center gap-1"
          >
            <ListFilter className="w-3 h-3" /> Fill from My Trades
          </button>
        )}
      </div>
      <textarea
        className="w-full bg-zinc-800 border border-zinc-700 rounded-lg p-3 text-xs text-zinc-200 font-mono h-20 resize-none focus:outline-none focus:border-zinc-500 disabled:opacity-50"
        value={value}
        onChange={e => onChange(e.target.value)}
        disabled={disabled}
        placeholder="DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"
      />
    </div>
  );
}

// ── Main component ─────────────────────────────────────────────────────────

const DEFAULT_TOKENS = [
  'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',  // BONK
  'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm',  // WIF
].join('\n');

const TARGET_OPTIONS: { value: OptimizationTarget; label: string }[] = [
  { value: 'sharpe',       label: 'Sharpe Ratio' },
  { value: 'total_return', label: 'Total Return' },
  { value: 'win_rate',     label: 'Win Rate' },
  { value: 'min_drawdown', label: 'Min Drawdown' },
];

export function StrategyLabPage({ selectedCoin, backendOnline, importedTrades }: Props) {
  // ── Backtest ─────────────────────────────────────────────────────────
  const [backtestTokens,  setBacktestTokens]  = useState(selectedCoin?.address ?? DEFAULT_TOKENS);
  const [backtestHours,   setBacktestHours]   = useState(168);
  const [backtestRunning, setBacktestRunning] = useState(false);
  const [backtestResult,  setBacktestResult]  = useState<BacktestResult | null>(null);
  const [backtestError,   setBacktestError]   = useState<string | null>(null);
  const [backtestConfig,  setBacktestConfig]  = useState<BacktestConfig>({ ...DEFAULT_BACKTEST_CONFIG });
  const [showConfig,      setShowConfig]      = useState(false);

  // ── Strategy editor ───────────────────────────────────────────────────
  const [strategyCode,    setStrategyCode]    = useState('');
  const [strategyLoading, setStrategyLoading] = useState(false);
  const [strategySaved,   setStrategySaved]   = useState(false);
  const [saveError,       setSaveError]       = useState<string | null>(null);

  // ── Strategy versions ─────────────────────────────────────────────────
  const [versions, setVersions]             = useState<StrategyVersion[]>([]);
  const [previewVersion, setPreviewVersion] = useState<number | null>(null);
  const [previewCode, setPreviewCode]       = useState<string | null>(null);

  // ── Optimizer ─────────────────────────────────────────────────────────
  const [optimizerStatus,     setOptimizerStatus]     = useState<OptimizerStatus | null>(null);
  const [optimizerIterations, setOptimizerIterations] = useState(10);
  const [optimizerModel,      setOptimizerModel]      = useState('llama3.2');
  const [optimizerTarget,     setOptimizerTarget]     = useState<OptimizationTarget>('sharpe');
  const [optimizerTokens,     setOptimizerTokens]     = useState(DEFAULT_TOKENS);

  const logsEndRef = useRef<HTMLDivElement>(null);

  // ── Fill from imported trades helper ──────────────────────────────────
  const fillFromTrades = (setter: (v: string) => void) => () => {
    if (!importedTrades || importedTrades.length === 0) return;
    // Extract unique mint addresses from closed/sold trades (tokens we have P&L data for)
    const mints = new Set<string>();
    for (const t of importedTrades) {
      if (t.mintAddress && t.mintAddress.length > 20) {
        mints.add(t.mintAddress);
      }
    }
    const list = [...mints].slice(0, 20).join('\n');
    if (list) setter(list);
  };
  const hasImportedTrades = (importedTrades?.length ?? 0) > 0;

  // ── Initial data load ─────────────────────────────────────────────────
  useEffect(() => {
    if (!backendOnline) return;

    setStrategyLoading(true);
    getCurrentStrategy().then(code => {
      if (code) setStrategyCode(code);
      setStrategyLoading(false);
    });

    getStrategyVersions().then(setVersions);
  }, [backendOnline]);

  // ── Poll optimizer every 3 s ──────────────────────────────────────────
  useEffect(() => {
    if (!backendOnline) return;
    const poll = async () => {
      const s = await getOptimizerStatus();
      if (s) setOptimizerStatus(s);
    };
    poll();
    const id = setInterval(poll, 3_000);
    return () => clearInterval(id);
  }, [backendOnline]);

  // ── Auto-scroll optimizer logs ────────────────────────────────────────
  useEffect(() => {
    logsEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [optimizerStatus?.logs.length]);

  // ── Reload versions when optimizer finishes ───────────────────────────
  useEffect(() => {
    if (optimizerStatus && !optimizerStatus.running && optimizerStatus.stopped_at) {
      getStrategyVersions().then(setVersions);
      getCurrentStrategy().then(code => { if (code) setStrategyCode(code); });
    }
  }, [optimizerStatus?.running, optimizerStatus?.stopped_at]);

  // ── Backtest ──────────────────────────────────────────────────────────
  const handleRunBacktest = async () => {
    const tokens = parseTokens(backtestTokens);
    if (!tokens.length) return;

    setBacktestRunning(true);
    setBacktestResult(null);
    setBacktestError(null);

    const result = await runBacktest(tokens, backtestHours, backtestConfig);
    if (result) {
      setBacktestResult(result);
      const code = await getCurrentStrategy();
      if (code) setStrategyCode(code);
    } else {
      setBacktestError(
        'Backtest failed. Check that the backend can reach GeckoTerminal and that it is running.',
      );
    }
    setBacktestRunning(false);
  };

  // ── Strategy save ─────────────────────────────────────────────────────
  const handleSaveStrategy = async () => {
    setSaveError(null);
    const result = await saveStrategy(strategyCode);
    if (result.ok) {
      setStrategySaved(true);
      setTimeout(() => setStrategySaved(false), 2_000);
      getStrategyVersions().then(setVersions);
    } else {
      setSaveError(result.error ?? 'Save failed');
    }
  };

  // ── Version preview/restore ────────────────────────────────────────────
  const handlePreviewVersion = async (v: number) => {
    if (previewVersion === v) { setPreviewVersion(null); setPreviewCode(null); return; }
    setPreviewVersion(v);
    const code = await getStrategyVersionCode(v);
    setPreviewCode(code);
  };

  const handleRestoreVersion = async (v: number) => {
    const ok = await restoreStrategyVersion(v);
    if (ok) {
      const code = await getCurrentStrategy();
      if (code) setStrategyCode(code);
      setPreviewVersion(null);
      setPreviewCode(null);
    }
  };

  // ── Optimizer controls ────────────────────────────────────────────────
  const handleStartOptimizer = async () => {
    const tokens = parseTokens(optimizerTokens);
    if (!tokens.length) return;
    await startOptimizer(optimizerIterations, tokens, optimizerModel, optimizerTarget);
  };

  const handleStopOptimizer = async () => {
    await stopOptimizer();
  };

  const isOptimizing = optimizerStatus?.running ?? false;

  // ── Equity curve data ─────────────────────────────────────────────────
  const equityCurveData = useMemo(() => {
    if (!backtestResult?.portfolio_values || !backtestResult?.timestamps) return null;
    return backtestResult.timestamps.map((ts, i) => ({
      ts,
      date: fmtDate(ts),
      strategy: backtestResult.portfolio_values![i],
      baseline: backtestResult.baseline_portfolio_values?.[i] ?? undefined,
    }));
  }, [backtestResult]);

  // ── Backend offline guard ─────────────────────────────────────────────
  if (!backendOnline) {
    return (
      <div className="flex flex-col items-center justify-center h-64 text-zinc-500 text-sm gap-3">
        <Activity className="w-8 h-8 opacity-40" />
        <p>Strategy Lab requires the FastAPI backend.</p>
        <code className="text-xs bg-zinc-800 px-3 py-1.5 rounded-lg text-zinc-400">
          uvicorn backend.main:app --reload --port 8000
        </code>
      </div>
    );
  }

  return (
    <div className="space-y-4 p-4 pb-8 overflow-y-auto h-full">

      {/* ── 1. Backtest ───────────────────────────────────────────────── */}
      <Section title="Paper Backtest" icon={BarChart2}>
        <TokenListInput
          value={backtestTokens}
          onChange={setBacktestTokens}
          disabled={backtestRunning}
          onFillFromTrades={hasImportedTrades ? fillFromTrades(setBacktestTokens) : undefined}
        />

        <div className="flex items-end gap-3">
          <div>
            <label className="text-xs text-zinc-500 mb-1 block">Lookback (hours)</label>
            <input
              type="number" min={24} max={720}
              value={backtestHours}
              onChange={e => setBacktestHours(Number(e.target.value))}
              disabled={backtestRunning}
              className="w-28 bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-zinc-500 disabled:opacity-50"
            />
          </div>
          <button
            onClick={handleRunBacktest}
            disabled={backtestRunning}
            className="flex items-center gap-2 px-4 py-2 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 disabled:cursor-not-allowed rounded-xl text-sm font-medium transition-colors"
          >
            {backtestRunning
              ? <RefreshCw className="w-4 h-4 animate-spin" />
              : <Play className="w-4 h-4" />}
            {backtestRunning ? 'Running...' : 'Run Backtest'}
          </button>
          <button
            onClick={() => setShowConfig(c => !c)}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-xl text-sm font-medium transition-colors ${
              showConfig ? 'bg-zinc-700 text-white' : 'bg-zinc-800 text-zinc-400 hover:bg-zinc-700'
            }`}
          >
            <Settings className="w-3.5 h-3.5" /> Config
          </button>
        </div>

        {/* Config panel */}
        {showConfig && (
          <div className="bg-zinc-800/50 border border-zinc-700 rounded-xl p-4 space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {([
                ['initial_balance',   'Initial Balance (SOL)', 0.1, 1000, 1],
                ['max_position_size', 'Max Position Size',     0.01, 1.0, 0.01],
                ['stop_loss_pct',     'Stop Loss %',           0.01, 0.5, 0.01],
                ['slippage_pct',      'Slippage %',            0, 0.1, 0.001],
                ['fee_pct',           'Fee % (per leg)',       0, 0.05, 0.0005],
              ] as const).map(([key, label, min, max, step]) => (
                <div key={key}>
                  <label className="text-[10px] text-zinc-500 mb-0.5 block">{label}</label>
                  <input
                    type="number"
                    min={min} max={max} step={step}
                    value={backtestConfig[key]}
                    onChange={e => setBacktestConfig(c => ({ ...c, [key]: Number(e.target.value) }))}
                    className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-2 py-1.5 text-xs text-white font-mono focus:outline-none focus:border-zinc-500"
                  />
                </div>
              ))}
            </div>
            <button
              onClick={() => setBacktestConfig({ ...DEFAULT_BACKTEST_CONFIG })}
              className="text-[10px] text-zinc-500 hover:text-zinc-300"
            >
              Reset to defaults
            </button>
          </div>
        )}

        {backtestError && (
          <div className="bg-red-950/50 border border-red-800 rounded-xl px-4 py-3 text-sm text-red-300">
            {backtestError}
          </div>
        )}

        {backtestResult && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              <Metric
                label="Total Return"
                value={`${backtestResult.total_return_pct >= 0 ? '+' : ''}${fmt(backtestResult.total_return_pct)}%`}
                accent
              />
              <Metric label="Sharpe"     value={fmt(backtestResult.sharpe_ratio, 3)} />
              <Metric label="Max DD"     value={`${fmt(backtestResult.max_drawdown_pct)}%`} />
              <Metric label="Win Rate"   value={`${fmt(backtestResult.win_rate * 100, 1)}%`} />
              {backtestResult.baseline_return_pct !== undefined && (
                <Metric
                  label="Buy & Hold"
                  value={`${backtestResult.baseline_return_pct >= 0 ? '+' : ''}${fmt(backtestResult.baseline_return_pct)}%`}
                />
              )}
            </div>
            <div className="text-xs text-zinc-500">
              {backtestResult.num_trades} trades &nbsp;&middot;&nbsp; {backtestResult.num_closed_trades} closed
              &nbsp;&middot;&nbsp; final {fmt(backtestResult.final_balance_sol, 3)} SOL
              &nbsp;&middot;&nbsp; slippage {fmt(backtestConfig.slippage_pct * 100, 1)}% &middot; fee {fmt(backtestConfig.fee_pct * 100, 2)}%
            </div>

            {/* Equity curve chart */}
            {equityCurveData && equityCurveData.length > 2 && (
              <div className="bg-zinc-800/50 border border-zinc-700 rounded-xl p-3">
                <div className="text-[10px] uppercase tracking-widest text-zinc-600 mb-2">Equity Curve</div>
                <ResponsiveContainer width="100%" height={200}>
                  <LineChart data={equityCurveData}>
                    <XAxis
                      dataKey="date"
                      tick={{ fontSize: 9, fill: '#71717a' }}
                      tickLine={false}
                      interval="preserveStartEnd"
                    />
                    <YAxis
                      tick={{ fontSize: 9, fill: '#71717a' }}
                      tickLine={false}
                      axisLine={false}
                      tickFormatter={v => `${v.toFixed(1)}`}
                    />
                    <Tooltip
                      contentStyle={{ background: '#18181b', border: '1px solid #3f3f46', borderRadius: 8, fontSize: 11 }}
                      labelStyle={{ color: '#a1a1aa' }}
                    />
                    <Legend
                      wrapperStyle={{ fontSize: 10, color: '#a1a1aa' }}
                    />
                    <Line
                      type="monotone" dataKey="strategy" name="Strategy"
                      stroke="#a855f7" strokeWidth={1.5} dot={false}
                    />
                    {equityCurveData[0]?.baseline !== undefined && (
                      <Line
                        type="monotone" dataKey="baseline" name="Buy & Hold"
                        stroke="#52525b" strokeWidth={1} dot={false} strokeDasharray="4 2"
                      />
                    )}
                  </LineChart>
                </ResponsiveContainer>
              </div>
            )}

            {backtestResult.trade_log.length > 0 && (
              <div>
                <div className="text-[10px] uppercase tracking-widest text-zinc-600 mb-1.5">Recent trades</div>
                <div className="space-y-1 max-h-44 overflow-y-auto">
                  {[...backtestResult.trade_log].reverse().slice(0, 12).map((t, i) => (
                    <div key={i} className="flex items-center gap-3 text-xs px-3 py-1.5 rounded-lg bg-zinc-800">
                      <span className={`font-mono w-20 uppercase ${
                        t.type === 'buy'         ? 'text-emerald-400'
                        : t.type.includes('sell') ? 'text-red-400'
                        : 'text-zinc-500'
                      }`}>{t.type}</span>
                      <span className="text-zinc-500 font-mono flex-1">{t.token.slice(0, 8)}...</span>
                      {t.pnl_pct !== undefined && (
                        <span className={t.pnl_pct >= 0 ? 'text-emerald-400' : 'text-red-400'}>
                          {t.pnl_pct >= 0 ? '+' : ''}{fmt(t.pnl_pct)}%
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </Section>

      {/* ── 3. Strategy editor + versions ────────────────────────────── */}
      <Section title="Strategy Code" icon={Code2} defaultOpen={false}>
        {strategyLoading ? (
          <div className="flex items-center gap-2 text-zinc-500 text-sm py-4">
            <RefreshCw className="w-4 h-4 animate-spin" /> Loading...
          </div>
        ) : (
          <textarea
            value={strategyCode}
            onChange={e => { setStrategyCode(e.target.value); setSaveError(null); }}
            disabled={isOptimizing}
            className="w-full bg-zinc-800 border border-zinc-700 rounded-lg p-3 text-xs text-zinc-200 font-mono h-72 resize-y focus:outline-none focus:border-zinc-500 disabled:opacity-50"
          />
        )}

        {saveError && (
          <div className="bg-red-950/50 border border-red-800 rounded-xl px-3 py-2 text-xs text-red-300">
            {saveError}
          </div>
        )}

        <div className="flex gap-2">
          <button
            onClick={handleSaveStrategy}
            disabled={!strategyCode || isOptimizing}
            className="flex items-center gap-2 px-4 py-2 bg-zinc-700 hover:bg-zinc-600 disabled:opacity-50 rounded-xl text-sm font-medium transition-colors"
          >
            {strategySaved ? <><CheckCircle2 className="w-3 h-3 text-emerald-400" /> Saved</> : 'Save Strategy'}
          </button>
          <button
            onClick={async () => {
              const code = await getCurrentStrategy();
              if (code) setStrategyCode(code);
            }}
            className="flex items-center gap-2 px-4 py-2 bg-zinc-800 hover:bg-zinc-700 rounded-xl text-sm font-medium transition-colors"
          >
            <RefreshCw className="w-3 h-3" /> Reload
          </button>
        </div>

        {/* Version history */}
        {versions.length > 0 && (
          <div>
            <div className="flex items-center gap-2 mb-2">
              <History className="w-3.5 h-3.5 text-zinc-500" />
              <span className="text-[10px] uppercase tracking-widest text-zinc-600">Version History ({versions.length})</span>
            </div>
            <div className="space-y-1 max-h-36 overflow-y-auto">
              {[...versions].reverse().slice(0, 20).map(v => (
                <div key={v.version} className="flex items-center gap-2 text-xs px-3 py-1.5 rounded-lg bg-zinc-800">
                  <span className="text-zinc-500 font-mono w-8">v{v.version}</span>
                  <span className="text-zinc-500 flex-1">{new Date(v.saved_at).toLocaleString()}</span>
                  {v.metrics && (
                    <span className="text-zinc-400">
                      Sharpe {fmt(v.metrics.sharpe_ratio ?? 0, 3)}
                    </span>
                  )}
                  <button
                    onClick={() => handlePreviewVersion(v.version)}
                    className="text-purple-400 hover:text-purple-300 text-[10px]"
                  >
                    {previewVersion === v.version ? 'Hide' : 'View'}
                  </button>
                  <button
                    onClick={() => handleRestoreVersion(v.version)}
                    className="text-zinc-400 hover:text-white"
                    title="Restore this version"
                  >
                    <RotateCcw className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
            {previewVersion !== null && previewCode && (
              <div className="mt-2">
                <div className="text-[10px] text-zinc-500 mb-1">Preview: v{previewVersion}</div>
                <pre className="bg-zinc-950 border border-zinc-800 rounded-lg p-3 text-[10px] text-zinc-400 font-mono max-h-48 overflow-auto">
                  {previewCode}
                </pre>
              </div>
            )}
          </div>
        )}
      </Section>

      {/* ── 4. AI Optimizer ───────────────────────────────────────────── */}
      <Section title="AI Strategy Optimizer" icon={Activity}>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div>
            <label className="text-xs text-zinc-500 mb-1 block">Iterations</label>
            <input
              type="number" min={1} max={100}
              value={optimizerIterations}
              onChange={e => setOptimizerIterations(Number(e.target.value))}
              disabled={isOptimizing}
              className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-zinc-500 disabled:opacity-50"
            />
          </div>
          <div>
            <label className="text-xs text-zinc-500 mb-1 block">Ollama model</label>
            <input
              type="text"
              value={optimizerModel}
              onChange={e => setOptimizerModel(e.target.value)}
              disabled={isOptimizing}
              className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white font-mono focus:outline-none focus:border-zinc-500 disabled:opacity-50"
            />
          </div>
          <div className="col-span-2 sm:col-span-2">
            <label className="text-xs text-zinc-500 mb-1 block">Optimization Target</label>
            <select
              value={optimizerTarget}
              onChange={e => setOptimizerTarget(e.target.value as OptimizationTarget)}
              disabled={isOptimizing}
              className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-zinc-500 disabled:opacity-50"
            >
              {TARGET_OPTIONS.map(t => (
                <option key={t.value} value={t.value}>{t.label}</option>
              ))}
            </select>
          </div>
        </div>

        <TokenListInput
          value={optimizerTokens}
          onChange={setOptimizerTokens}
          disabled={isOptimizing}
          onFillFromTrades={hasImportedTrades ? fillFromTrades(setOptimizerTokens) : undefined}
        />

        <div className="flex items-center gap-3">
          {!isOptimizing ? (
            <button
              onClick={handleStartOptimizer}
              className="flex items-center gap-2 px-4 py-2 bg-purple-600 hover:bg-purple-500 rounded-xl text-sm font-medium transition-colors"
            >
              <Play className="w-4 h-4" /> Start Optimizer
            </button>
          ) : (
            <button
              onClick={handleStopOptimizer}
              className="flex items-center gap-2 px-4 py-2 bg-red-700 hover:bg-red-600 rounded-xl text-sm font-medium transition-colors"
            >
              <Square className="w-4 h-4" /> Stop
            </button>
          )}
          {isOptimizing && optimizerStatus && (
            <span className="text-sm text-zinc-400">
              Iteration {optimizerStatus.current_iteration} / {optimizerStatus.total_iterations}
            </span>
          )}
        </div>

        {/* Progress bar */}
        {optimizerStatus && optimizerStatus.total_iterations > 0 && (
          <div className="w-full bg-zinc-800 rounded-full h-1">
            <div
              className="bg-purple-500 h-1 rounded-full transition-all duration-500"
              style={{
                width: `${(optimizerStatus.current_iteration / optimizerStatus.total_iterations) * 100}%`,
              }}
            />
          </div>
        )}

        {/* Current iteration metrics */}
        {optimizerStatus?.last_metrics && (
          <div>
            <div className="text-[10px] uppercase tracking-widest text-zinc-600 mb-1.5">Current Iteration</div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <Metric
                label="Return"
                value={`${(optimizerStatus.last_metrics.total_return_pct ?? 0) >= 0 ? '+' : ''}${fmt(optimizerStatus.last_metrics.total_return_pct ?? 0)}%`}
              />
              <Metric label="Sharpe"   value={fmt(optimizerStatus.last_metrics.sharpe_ratio ?? 0, 3)} />
              <Metric label="Win Rate" value={`${fmt((optimizerStatus.last_metrics.win_rate ?? 0) * 100, 1)}%`} />
              <Metric label="Max DD"   value={`${fmt(optimizerStatus.last_metrics.max_drawdown_pct ?? 0)}%`} />
            </div>
          </div>
        )}

        {/* Best metrics */}
        {optimizerStatus?.best_metrics && (
          <div>
            <div className="text-[10px] uppercase tracking-widest text-emerald-600 mb-1.5">
              Best (Iteration {optimizerStatus.best_iteration})
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <Metric
                label="Return"
                value={`${(optimizerStatus.best_metrics.total_return_pct ?? 0) >= 0 ? '+' : ''}${fmt(optimizerStatus.best_metrics.total_return_pct ?? 0)}%`}
                accent
              />
              <Metric label="Sharpe"   value={fmt(optimizerStatus.best_metrics.sharpe_ratio ?? 0, 3)} accent />
              <Metric label="Win Rate" value={`${fmt((optimizerStatus.best_metrics.win_rate ?? 0) * 100, 1)}%`} accent />
              <Metric label="Max DD"   value={`${fmt(optimizerStatus.best_metrics.max_drawdown_pct ?? 0)}%`} accent />
            </div>
          </div>
        )}

        {/* Last error feedback */}
        {optimizerStatus?.last_error && (
          <div className="bg-amber-950/50 border border-amber-800 rounded-xl px-3 py-2 text-xs text-amber-300">
            Last validation error: {optimizerStatus.last_error}
          </div>
        )}

        {/* Logs */}
        {optimizerStatus && optimizerStatus.logs.length > 0 && (
          <div className="bg-zinc-950 border border-zinc-800 rounded-xl p-3 h-40 overflow-y-auto font-mono text-[11px] text-zinc-400 space-y-0.5">
            {optimizerStatus.logs.map((line, i) => (
              <div key={i}>{line}</div>
            ))}
            <div ref={logsEndRef} />
          </div>
        )}
      </Section>
    </div>
  );
}
