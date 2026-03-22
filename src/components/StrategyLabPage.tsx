import React, { useState, useEffect, useRef } from 'react';
import {
  Play, Square, RefreshCw, Activity, Shield, ChevronDown,
  ChevronUp, Code2, BarChart2, CheckCircle2, AlertTriangle,
} from 'lucide-react';
import type { Coin } from '../App';
import {
  getRugGateStatus,
  runBacktest,
  getCurrentStrategy,
  saveStrategy,
  startOptimizer,
  stopOptimizer,
  getOptimizerStatus,
  type BacktestResult,
  type OptimizerStatus,
} from '../services/strategyLabService';

interface Props {
  selectedCoin:  Coin | null;
  backendOnline: boolean | null;
}

// ── Helpers ────────────────────────────────────────────────────────────────

function fmt(n: number, decimals = 2): string {
  return n.toFixed(decimals);
}

function parseTokens(raw: string): string[] {
  return raw.split('\n').map(s => s.trim()).filter(Boolean);
}

// ── Collapsible section card ───────────────────────────────────────────────

function Section({
  title, icon: Icon, defaultOpen = true, children,
}: {
  title: string;
  icon: React.ElementType;
  defaultOpen?: boolean;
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

function TokenListInput({ value, onChange, disabled }: { value: string; onChange: (v: string) => void; disabled?: boolean }) {
  return (
    <div>
      <label className="text-xs text-zinc-500 mb-1 block">Token mint addresses (one per line)</label>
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

export function StrategyLabPage({ selectedCoin, backendOnline }: Props) {
  // ── Rug gate ─────────────────────────────────────────────────────────
  const [rugGateAvailable, setRugGateAvailable] = useState(false);

  // ── Backtest ─────────────────────────────────────────────────────────
  const [backtestTokens,  setBacktestTokens]  = useState(selectedCoin?.address ?? DEFAULT_TOKENS);
  const [backtestHours,   setBacktestHours]   = useState(168);
  const [backtestRunning, setBacktestRunning] = useState(false);
  const [backtestResult,  setBacktestResult]  = useState<BacktestResult | null>(null);
  const [backtestError,   setBacktestError]   = useState<string | null>(null);

  // ── Strategy editor ───────────────────────────────────────────────────
  const [strategyCode,    setStrategyCode]    = useState('');
  const [strategyLoading, setStrategyLoading] = useState(false);
  const [strategySaved,   setStrategySaved]   = useState(false);

  // ── Optimizer ─────────────────────────────────────────────────────────
  const [optimizerStatus,     setOptimizerStatus]     = useState<OptimizerStatus | null>(null);
  const [optimizerIterations, setOptimizerIterations] = useState(10);
  const [optimizerModel,      setOptimizerModel]      = useState('qwen2.5-coder:latest');
  const [optimizerTokens,     setOptimizerTokens]     = useState(DEFAULT_TOKENS);

  const logsEndRef = useRef<HTMLDivElement>(null);

  // ── Initial data load ─────────────────────────────────────────────────
  useEffect(() => {
    if (!backendOnline) return;

    getRugGateStatus().then(s => setRugGateAvailable(s?.model_available ?? false));

    setStrategyLoading(true);
    getCurrentStrategy().then(code => {
      if (code) setStrategyCode(code);
      setStrategyLoading(false);
    });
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

  // ── Backtest ──────────────────────────────────────────────────────────
  const handleRunBacktest = async () => {
    const tokens = parseTokens(backtestTokens);
    if (!tokens.length) return;

    setBacktestRunning(true);
    setBacktestResult(null);
    setBacktestError(null);

    const result = await runBacktest(tokens, backtestHours);
    if (result) {
      setBacktestResult(result);
      // Reload strategy in case the optimizer ran during backtest
      const code = await getCurrentStrategy();
      if (code) setStrategyCode(code);
    } else {
      setBacktestError(
        'Backtest failed. Check BIRDEYE_API_KEY in backend .env and that the backend is running.',
      );
    }
    setBacktestRunning(false);
  };

  // ── Strategy save ─────────────────────────────────────────────────────
  const handleSaveStrategy = async () => {
    const ok = await saveStrategy(strategyCode);
    if (ok) {
      setStrategySaved(true);
      setTimeout(() => setStrategySaved(false), 2_000);
    }
  };

  // ── Optimizer controls ────────────────────────────────────────────────
  const handleStartOptimizer = async () => {
    const tokens = parseTokens(optimizerTokens);
    if (!tokens.length) return;
    await startOptimizer(optimizerIterations, tokens, optimizerModel);
  };

  const handleStopOptimizer = async () => {
    await stopOptimizer();
  };

  const isOptimizing = optimizerStatus?.running ?? false;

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

      {/* ── 1. Rug Gate ──────────────────────────────────────────────── */}
      <Section title="Rug Gate — Second-Layer Classifier" icon={Shield}>
        <div className={`flex items-start gap-3 rounded-xl px-4 py-3 border ${
          rugGateAvailable
            ? 'bg-green-950/50 border-green-800'
            : 'bg-zinc-800 border-zinc-700'
        }`}>
          {rugGateAvailable
            ? <CheckCircle2 className="w-4 h-4 text-green-400 mt-0.5 flex-none" />
            : <AlertTriangle className="w-4 h-4 text-zinc-500 mt-0.5 flex-none" />}
          <div>
            <div className={`text-sm font-medium ${rugGateAvailable ? 'text-green-400' : 'text-zinc-400'}`}>
              {rugGateAvailable
                ? 'GradientBoosting Rug Gate Active'
                : 'Rug Gate Model Not Loaded'}
            </div>
            <div className="text-xs text-zinc-500 mt-0.5 leading-relaxed">
              {rugGateAvailable
                ? 'Running as a second layer alongside the XGBoost scorer during Coin Analysis. Flagged tokens return "rug_detector:blocked".'
                : (
                  <>
                    Train the model: run <code className="bg-zinc-700 px-1 rounded">templates/experiment.py</code> in
                    TradingAgent, then copy <code className="bg-zinc-700 px-1 rounded">models/rug_detector.joblib</code> to{' '}
                    <code className="bg-zinc-700 px-1 rounded">desktop-coin/backend/models/</code>
                    {' '}(or set <code className="bg-zinc-700 px-1 rounded">RUG_GATE_MODEL_PATH</code> in .env).
                  </>
                )}
            </div>
          </div>
        </div>
      </Section>

      {/* ── 2. Backtest ───────────────────────────────────────────────── */}
      <Section title="Paper Backtest" icon={BarChart2}>
        <TokenListInput value={backtestTokens} onChange={setBacktestTokens} disabled={backtestRunning} />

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
            {backtestRunning ? 'Running…' : 'Run Backtest'}
          </button>
        </div>

        {backtestError && (
          <div className="bg-red-950/50 border border-red-800 rounded-xl px-4 py-3 text-sm text-red-300">
            {backtestError}
          </div>
        )}

        {backtestResult && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <Metric
                label="Total Return"
                value={`${backtestResult.total_return_pct >= 0 ? '+' : ''}${fmt(backtestResult.total_return_pct)}%`}
                accent
              />
              <Metric label="Sharpe"     value={fmt(backtestResult.sharpe_ratio, 3)} />
              <Metric label="Max DD"     value={`${fmt(backtestResult.max_drawdown_pct)}%`} />
              <Metric label="Win Rate"   value={`${fmt(backtestResult.win_rate * 100, 1)}%`} />
            </div>
            <div className="text-xs text-zinc-500">
              {backtestResult.num_trades} trades &nbsp;·&nbsp; {backtestResult.num_closed_trades} closed
              &nbsp;·&nbsp; final {fmt(backtestResult.final_balance_sol, 3)} SOL
            </div>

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
                      <span className="text-zinc-500 font-mono flex-1">{t.token.slice(0, 8)}…</span>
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

      {/* ── 3. Strategy editor ────────────────────────────────────────── */}
      <Section title="Strategy Code" icon={Code2} defaultOpen={false}>
        {strategyLoading ? (
          <div className="flex items-center gap-2 text-zinc-500 text-sm py-4">
            <RefreshCw className="w-4 h-4 animate-spin" /> Loading…
          </div>
        ) : (
          <textarea
            value={strategyCode}
            onChange={e => setStrategyCode(e.target.value)}
            disabled={isOptimizing}
            className="w-full bg-zinc-800 border border-zinc-700 rounded-lg p-3 text-xs text-zinc-200 font-mono h-72 resize-y focus:outline-none focus:border-zinc-500 disabled:opacity-50"
          />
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
      </Section>

      {/* ── 4. AI Optimizer ───────────────────────────────────────────── */}
      <Section title="AI Strategy Optimizer" icon={Activity}>
        <div className="grid grid-cols-2 gap-3">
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
        </div>

        <TokenListInput value={optimizerTokens} onChange={setOptimizerTokens} disabled={isOptimizing} />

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

        {/* Last metrics from optimizer */}
        {optimizerStatus?.last_metrics && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <Metric
              label="Return"
              value={`${(optimizerStatus.last_metrics.total_return_pct ?? 0) >= 0 ? '+' : ''}${fmt(optimizerStatus.last_metrics.total_return_pct ?? 0)}%`}
              accent
            />
            <Metric label="Sharpe"   value={fmt(optimizerStatus.last_metrics.sharpe_ratio ?? 0, 3)} />
            <Metric label="Win Rate" value={`${fmt((optimizerStatus.last_metrics.win_rate ?? 0) * 100, 1)}%`} />
            <Metric label="Max DD"   value={`${fmt(optimizerStatus.last_metrics.max_drawdown_pct ?? 0)}%`} />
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
