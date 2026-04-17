/**
 * TradeCoachPanel.tsx
 * -------------------
 * Trade Coach dashboard — analyzes trades and shows coaching insights.
 * Integrated into the My Trades tab as a sub-tab alongside TradeAnalyticsPanel.
 */

import { useState, useMemo } from 'react';
import {
  BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, Cell,
} from 'recharts';
import { Brain, AlertTriangle, Clock, TrendingUp, Target, Zap } from 'lucide-react';
import type { ImportedTrade } from '../services/tradeImportService';
import {
  analyzeTradesForCoaching,
  cacheCoachingResult,
  loadCachedCoachingResult,
  type CoachingResult,
  type TradeVerdict,
} from '../services/tradeCoachService';

// ── Mistake colors + labels ──────────────────────────────────────────────────

const MISTAKE_COLORS: Record<string, string> = {
  early_exit:    '#f59e0b',  // amber
  late_exit:     '#ef4444',  // red
  panic_sell:    '#f97316',  // orange
  baghold:       '#991b1b',  // dark red
  fomo_entry:    '#a855f7',  // purple
  good_exit:     '#22c55e',  // green
  unclassified:  '#71717a',  // zinc
};

const MISTAKE_LABELS: Record<string, string> = {
  early_exit:   'Early Exit',
  late_exit:    'Late Exit',
  panic_sell:   'Panic Sell',
  baghold:      'Baghold',
  fomo_entry:   'FOMO Entry',
  good_exit:    'Good Exit',
  unclassified: 'Other',
};

const HOLD_BUCKET_ORDER = ['<5m', '5-30m', '30m-2h', '2h-6h', '6h+'];

// ── Helpers ──────────────────────────────────────────────────────────────────

function fmtDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function fmtHold(min: number): string {
  if (min < 1) return '<1m';
  if (min < 60) return `${Math.round(min)}m`;
  if (min < 1440) return `${(min / 60).toFixed(1)}h`;
  return `${(min / 1440).toFixed(1)}d`;
}

// ── Sort types ───────────────────────────────────────────────────────────────

type SortKey = 'pnl_pct' | 'hold_time_min' | 'missed_upside_pct' | 'entry_ts' | 'amount_sol';
type SortDir = 'asc' | 'desc';

// ── Component ────────────────────────────────────────────────────────────────

interface Props {
  trades: ImportedTrade[];
  backendOnline: boolean;
}

export function TradeCoachPanel({ trades, backendOnline }: Props) {
  const [result, setResult] = useState<CoachingResult | null>(() => {
    const cached = loadCachedCoachingResult();
    return cached || null;
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sortKey, setSortKey] = useState<SortKey>('pnl_pct');
  const [sortDir, setSortDir] = useState<SortDir>('desc');
  const [expandedIdx, setExpandedIdx] = useState<number | null>(null);

  const closedCount = useMemo(
    () => trades.filter(t => t.type === 'closed' && t.pnlPct !== undefined).length,
    [trades],
  );

  const cachedAt = useMemo(() => {
    const cached = loadCachedCoachingResult();
    return cached?.cached_at || null;
  }, [result]);

  async function handleAnalyze() {
    setLoading(true);
    setError(null);
    try {
      const res = await analyzeTradesForCoaching(trades, true);
      setResult(res);
      cacheCoachingResult(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Analysis failed');
    } finally {
      setLoading(false);
    }
  }

  function toggleSort(key: SortKey) {
    if (sortKey === key) setSortDir(d => d === 'desc' ? 'asc' : 'desc');
    else { setSortKey(key); setSortDir('desc'); }
  }
  const arrow = (key: SortKey) => sortKey === key ? (sortDir === 'desc' ? ' ↓' : ' ↑') : '';

  const sortedVerdicts = useMemo(() => {
    if (!result) return [];
    return [...result.verdicts].sort((a, b) => {
      const av = a[sortKey] ?? 0;
      const bv = b[sortKey] ?? 0;
      return sortDir === 'desc' ? (bv as number) - (av as number) : (av as number) - (bv as number);
    });
  }, [result, sortKey, sortDir]);

  // ── Mistake distribution chart data ────────────────────────────────────────
  const mistakeChartData = useMemo(() => {
    if (!result) return [];
    return Object.entries(result.summary.mistake_counts)
      .map(([type, count]) => ({
        type,
        label: MISTAKE_LABELS[type] || type,
        count,
        color: MISTAKE_COLORS[type] || '#71717a',
      }))
      .sort((a, b) => b.count - a.count);
  }, [result]);

  // ── Win rate by hold duration chart data ───────────────────────────────────
  const holdChartData = useMemo(() => {
    if (!result) return [];
    return HOLD_BUCKET_ORDER
      .filter(b => result.summary.win_rate_by_hold_bucket[b] !== undefined)
      .map(b => ({
        bucket: b,
        winRate: result.summary.win_rate_by_hold_bucket[b],
      }));
  }, [result]);

  // ── No backend ─────────────────────────────────────────────────────────────

  if (!backendOnline) {
    return (
      <div className="max-w-4xl mx-auto">
        <div className="bg-zinc-900 rounded-2xl p-8 text-center">
          <AlertTriangle className="mx-auto text-amber-400 mb-3" size={32} />
          <h2 className="text-lg font-semibold text-zinc-200">Backend Required</h2>
          <p className="text-zinc-400 mt-2 text-sm">
            Trade Coach requires the backend for OHLCV price data and Ollama coaching.
            <br />Start it with: <code className="text-zinc-300">uvicorn backend.main:app --reload --port 8000</code>
          </p>
        </div>
      </div>
    );
  }

  // ── Pre-analysis state ─────────────────────────────────────────────────────

  if (!result && !loading) {
    return (
      <div className="max-w-4xl mx-auto space-y-6">
        <div>
          <h1 className="text-4xl font-semibold tracking-tighter">Trade Coach</h1>
          <p className="text-zinc-400 mt-1">AI-powered analysis of your trading patterns and mistakes</p>
        </div>

        <div className="bg-zinc-900 rounded-2xl p-8 text-center">
          <Brain className="mx-auto text-purple-400 mb-4" size={40} />
          <h2 className="text-lg font-semibold text-zinc-200">Analyze Your Trades</h2>
          <p className="text-zinc-400 mt-2 text-sm max-w-md mx-auto">
            The Trade Coach will fetch post-exit price data for each trade, classify your mistakes,
            and generate personalized coaching insights.
          </p>
          <p className="text-zinc-500 text-xs mt-3">
            {closedCount} closed trades available
            {closedCount > 20 && ' — analysis may take 1-3 minutes due to price data fetching'}
          </p>

          {closedCount === 0 ? (
            <p className="text-amber-400 text-sm mt-4">
              No closed trades to analyze. Import trades from the Portfolio tab first.
            </p>
          ) : (
            <button
              onClick={handleAnalyze}
              className="mt-6 px-6 py-2.5 bg-purple-600 hover:bg-purple-500 text-white rounded-xl font-medium transition-colors"
            >
              Analyze {closedCount} Trades
            </button>
          )}
        </div>
      </div>
    );
  }

  // ── Loading state ──────────────────────────────────────────────────────────

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto space-y-6">
        <div>
          <h1 className="text-4xl font-semibold tracking-tighter">Trade Coach</h1>
          <p className="text-zinc-400 mt-1">Analyzing your trades...</p>
        </div>
        <div className="bg-zinc-900 rounded-2xl p-12 text-center">
          <div className="animate-spin w-10 h-10 border-2 border-purple-400 border-t-transparent rounded-full mx-auto mb-4" />
          <p className="text-zinc-300 font-medium">Fetching price data and analyzing patterns</p>
          <p className="text-zinc-500 text-sm mt-2">
            This takes 1-3 minutes for {closedCount} trades (rate-limited OHLCV fetches)
          </p>
        </div>
      </div>
    );
  }

  // ── Error state ────────────────────────────────────────────────────────────

  if (error) {
    return (
      <div className="max-w-4xl mx-auto space-y-6">
        <div>
          <h1 className="text-4xl font-semibold tracking-tighter">Trade Coach</h1>
        </div>
        <div className="bg-red-950/30 border border-red-800 rounded-2xl p-6">
          <p className="text-red-400">{error}</p>
          <button
            onClick={handleAnalyze}
            className="mt-4 px-4 py-2 bg-zinc-800 hover:bg-zinc-700 rounded-xl text-sm"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  // ── Results ────────────────────────────────────────────────────────────────

  const s = result!.summary;
  const winners = result!.verdicts.filter(v => v.pnl_pct >= 0);
  const winRate = s.total_analyzed > 0 ? Math.round(winners.length / s.total_analyzed * 100) : 0;

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-4xl font-semibold tracking-tighter">Trade Coach</h1>
          <p className="text-zinc-400 mt-1">
            {s.total_analyzed} trades analyzed
            {s.enriched_count > 0 && ` (${s.enriched_count} with post-exit data)`}
            {result!.symbols_resolved > 0 && ` — ${result!.symbols_resolved} symbols resolved`}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {cachedAt && (
            <span className="text-xs text-zinc-600">
              Last run: {new Date(cachedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
            </span>
          )}
          <button
            onClick={handleAnalyze}
            disabled={loading}
            className="px-4 py-2 bg-purple-600/20 hover:bg-purple-600/30 text-purple-300 rounded-xl text-sm font-medium transition-colors"
          >
            Re-analyze
          </button>
        </div>
      </div>

      {/* ── Summary cards ──────────────────────────────────────────────── */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <SummaryCard
          icon={<Target size={16} className="text-red-400" />}
          label="Top Issue"
          value={MISTAKE_LABELS[s.most_common_mistake] || s.most_common_mistake}
          sub={`${s.mistake_counts[s.most_common_mistake] || 0} trades`}
          highlight="text-red-400"
        />
        <SummaryCard
          icon={<Clock size={16} className="text-blue-400" />}
          label="Avg Hold (Win)"
          value={fmtHold(s.avg_hold_winners_min)}
          sub={`vs ${fmtHold(s.avg_hold_losers_min)} losers`}
        />
        <SummaryCard
          icon={<TrendingUp size={16} className="text-amber-400" />}
          label="Missed Upside"
          value={s.avg_missed_upside_pct > 0 ? `${s.avg_missed_upside_pct.toFixed(0)}%` : '—'}
          sub="avg on early exits"
        />
        <SummaryCard
          icon={<Zap size={16} className="text-emerald-400" />}
          label="Best Streak"
          value={`${s.streak_max_wins}W`}
          sub={`/ ${s.streak_max_losses}L worst`}
        />
        <SummaryCard
          icon={<TrendingUp size={16} className="text-emerald-400" />}
          label="Win Rate"
          value={`${winRate}%`}
          sub={`${winners.length}/${s.total_analyzed}`}
        />
        <SummaryCard
          icon={<AlertTriangle size={16} className="text-amber-400" />}
          label="SOL Left on Table"
          value={s.total_sol_left_on_table > 0 ? `${s.total_sol_left_on_table.toFixed(3)}` : '—'}
          sub="from early exits"
          highlight="text-amber-400"
        />
      </div>

      {/* ── Charts row ─────────────────────────────────────────────────── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
        {/* Mistake distribution */}
        <div className="bg-zinc-900 rounded-2xl p-5">
          <h2 className="text-sm font-medium text-zinc-400 mb-4">Mistake Distribution</h2>
          {mistakeChartData.length > 0 ? (
            <ResponsiveContainer width="100%" height={200}>
              <BarChart data={mistakeChartData} layout="vertical" margin={{ left: 70, right: 8 }}>
                <XAxis type="number" tick={{ fontSize: 11, fill: '#71717a' }} />
                <YAxis type="category" dataKey="label" tick={{ fontSize: 11, fill: '#a1a1aa' }} width={65} />
                <Tooltip
                  contentStyle={{ background: '#18181b', border: '1px solid #3f3f46', borderRadius: 8 }}
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any
                  formatter={(v: any) => [String(v), 'Trades']}
                />
                <Bar dataKey="count" radius={[0, 4, 4, 0]}>
                  {mistakeChartData.map((entry, i) => (
                    <Cell key={i} fill={entry.color} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          ) : (
            <p className="text-zinc-600 text-sm">No data</p>
          )}
        </div>

        {/* Win rate by hold duration */}
        <div className="bg-zinc-900 rounded-2xl p-5">
          <h2 className="text-sm font-medium text-zinc-400 mb-4">Win Rate by Hold Duration</h2>
          {holdChartData.length > 0 ? (
            <ResponsiveContainer width="100%" height={200}>
              <BarChart data={holdChartData} margin={{ top: 4, right: 4, bottom: 4, left: -20 }}>
                <XAxis dataKey="bucket" tick={{ fontSize: 11, fill: '#71717a' }} />
                <YAxis domain={[0, 100]} tick={{ fontSize: 11, fill: '#71717a' }} unit="%" />
                <Tooltip
                  contentStyle={{ background: '#18181b', border: '1px solid #3f3f46', borderRadius: 8 }}
                  formatter={(v: unknown) => typeof v === 'number' ? [`${v}%`, 'Win Rate'] : ['—', 'Win Rate']}
                />
                <Bar dataKey="winRate" radius={[4, 4, 0, 0]}>
                  {holdChartData.map((entry, i) => (
                    <Cell key={i} fill={entry.winRate >= 50 ? '#22c55e' : entry.winRate >= 30 ? '#f59e0b' : '#ef4444'} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          ) : (
            <p className="text-zinc-600 text-sm">No data</p>
          )}
        </div>
      </div>

      {/* ── Coaching narrative ─────────────────────────────────────────── */}
      {result!.narrative && (
        <div className="bg-purple-950/20 border border-purple-800/40 rounded-2xl p-6">
          <div className="flex items-center gap-2 mb-3">
            <Brain size={18} className="text-purple-400" />
            <h2 className="text-sm font-medium text-purple-300">AI Coaching</h2>
          </div>
          <div className="text-sm text-zinc-300 leading-relaxed whitespace-pre-wrap prose prose-invert prose-sm max-w-none">
            {result!.narrative}
          </div>
        </div>
      )}

      {/* ── Highlight trades ───────────────────────────────────────────── */}
      {(s.best_trade || s.worst_trade || s.biggest_missed) && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {s.best_trade && (
            <HighlightCard
              label="Best Trade"
              trade={s.best_trade as TradeVerdict}
              color="emerald"
            />
          )}
          {s.worst_trade && (
            <HighlightCard
              label="Worst Trade"
              trade={s.worst_trade as TradeVerdict}
              color="red"
            />
          )}
          {s.biggest_missed && (
            <HighlightCard
              label="Biggest Missed"
              trade={s.biggest_missed as TradeVerdict}
              color="amber"
              showMissed
            />
          )}
        </div>
      )}

      {/* ── Verdicts table ─────────────────────────────────────────────── */}
      <div className="bg-zinc-900 rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-zinc-800 flex items-center justify-between">
          <h2 className="text-sm font-medium text-zinc-300">Trade Verdicts</h2>
          <span className="text-xs text-zinc-600">{sortedVerdicts.length} trades</span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-xs text-zinc-500 border-b border-zinc-800">
                <th className="px-4 py-2.5 text-left">Symbol</th>
                <th className="px-3 py-2.5 text-right cursor-pointer select-none hover:text-zinc-300" onClick={() => toggleSort('pnl_pct')}>
                  P&L{arrow('pnl_pct')}
                </th>
                <th className="px-3 py-2.5 text-right cursor-pointer select-none hover:text-zinc-300" onClick={() => toggleSort('hold_time_min')}>
                  Hold{arrow('hold_time_min')}
                </th>
                <th className="px-3 py-2.5 text-right cursor-pointer select-none hover:text-zinc-300" onClick={() => toggleSort('amount_sol')}>
                  Size{arrow('amount_sol')}
                </th>
                <th className="px-3 py-2.5 text-left">Mistake</th>
                <th className="px-3 py-2.5 text-right cursor-pointer select-none hover:text-zinc-300" onClick={() => toggleSort('missed_upside_pct')}>
                  Missed{arrow('missed_upside_pct')}
                </th>
                <th className="px-4 py-2.5 text-right cursor-pointer select-none hover:text-zinc-300" onClick={() => toggleSort('entry_ts')}>
                  Date{arrow('entry_ts')}
                </th>
              </tr>
            </thead>
            <tbody>
              {sortedVerdicts.map((v, i) => (
                <VerdictRow
                  key={`${v.mint}-${v.entry_ts}`}
                  verdict={v}
                  idx={i}
                  expanded={expandedIdx === i}
                  onToggle={() => setExpandedIdx(expandedIdx === i ? null : i)}
                />
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

// ── Sub-components ───────────────────────────────────────────────────────────

function SummaryCard({ icon, label, value, sub, highlight }: {
  icon: React.ReactNode;
  label: string;
  value: string;
  sub: string;
  highlight?: string;
}) {
  return (
    <div className="bg-zinc-900 rounded-2xl px-4 py-3.5">
      <div className="flex items-center gap-1.5 mb-1">{icon}<span className="text-xs text-zinc-500">{label}</span></div>
      <div className={`text-lg font-semibold font-mono ${highlight ?? ''}`}>{value}</div>
      <div className="text-xs text-zinc-600 mt-0.5">{sub}</div>
    </div>
  );
}

function HighlightCard({ label, trade, color, showMissed }: {
  label: string;
  trade: TradeVerdict;
  color: 'emerald' | 'red' | 'amber';
  showMissed?: boolean;
}) {
  const colors = {
    emerald: 'border-emerald-800/40 bg-emerald-950/20',
    red: 'border-red-800/40 bg-red-950/20',
    amber: 'border-amber-800/40 bg-amber-950/20',
  };
  const textColors = {
    emerald: 'text-emerald-400',
    red: 'text-red-400',
    amber: 'text-amber-400',
  };

  return (
    <div className={`rounded-2xl border p-4 ${colors[color]}`}>
      <div className="text-xs text-zinc-500 mb-1">{label}</div>
      <div className="flex items-baseline gap-2">
        <span className="font-medium text-zinc-200">{trade.symbol}</span>
        <span className={`font-mono font-semibold ${textColors[color]}`}>
          {trade.pnl_pct >= 0 ? '+' : ''}{trade.pnl_pct.toFixed(1)}%
        </span>
      </div>
      <div className="text-xs text-zinc-500 mt-1">
        {fmtHold(trade.hold_time_min)} hold — {trade.amount_sol.toFixed(3)} SOL
      </div>
      {showMissed && trade.missed_upside_pct != null && (
        <div className="text-xs text-amber-400 mt-1">
          +{trade.missed_upside_pct.toFixed(0)}% upside missed after exit
        </div>
      )}
    </div>
  );
}

function VerdictRow({ verdict: v, idx, expanded, onToggle }: {
  verdict: TradeVerdict;
  idx: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  const mistakeColor = v.mistake_type ? (MISTAKE_COLORS[v.mistake_type] || '#71717a') : '#71717a';
  const mistakeLabel = v.mistake_type ? (MISTAKE_LABELS[v.mistake_type] || v.mistake_type) : '—';

  return (
    <>
      <tr
        className={`border-b border-zinc-800/50 cursor-pointer hover:bg-zinc-800/30 ${idx % 2 === 0 ? '' : 'bg-zinc-800/10'}`}
        onClick={onToggle}
      >
        <td className="px-4 py-2.5 font-medium text-zinc-200">
          {v.symbol || v.mint.slice(0, 8)}
        </td>
        <td className={`px-3 py-2.5 text-right font-mono font-medium ${v.pnl_pct >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
          {v.pnl_pct >= 0 ? '+' : ''}{v.pnl_pct.toFixed(1)}%
        </td>
        <td className="px-3 py-2.5 text-right text-zinc-400 text-xs font-mono">
          {fmtHold(v.hold_time_min)}
        </td>
        <td className="px-3 py-2.5 text-right text-zinc-400 text-xs font-mono">
          {v.amount_sol.toFixed(3)}
        </td>
        <td className="px-3 py-2.5">
          <span
            className="text-xs font-mono px-2 py-0.5 rounded-full"
            style={{ background: mistakeColor + '22', color: mistakeColor }}
          >
            {mistakeLabel}
          </span>
        </td>
        <td className="px-3 py-2.5 text-right text-xs font-mono">
          {v.missed_upside_pct != null && v.missed_upside_pct > 0 ? (
            <span className="text-amber-400">+{v.missed_upside_pct.toFixed(0)}%</span>
          ) : (
            <span className="text-zinc-600">—</span>
          )}
        </td>
        <td className="px-4 py-2.5 text-right text-zinc-500 text-xs">
          {fmtDate(v.entry_ts)}
        </td>
      </tr>
      {expanded && (
        <tr className="bg-zinc-800/20">
          <td colSpan={7} className="px-5 py-4">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs mb-3">
              <div>
                <span className="text-zinc-500">Entry</span>
                <div className="text-zinc-300 font-mono">{fmtDate(v.entry_ts)}</div>
              </div>
              <div>
                <span className="text-zinc-500">Exit</span>
                <div className="text-zinc-300 font-mono">{fmtDate(v.exit_ts)}</div>
              </div>
              <div>
                <span className="text-zinc-500">P&L SOL</span>
                <div className={`font-mono ${v.pnl_sol >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                  {v.pnl_sol >= 0 ? '+' : ''}{v.pnl_sol.toFixed(4)}
                </div>
              </div>
              {v.unrealized_peak_pct != null && (
                <div>
                  <span className="text-zinc-500">Peak Unrealized</span>
                  <div className="text-zinc-300 font-mono">+{v.unrealized_peak_pct.toFixed(0)}%</div>
                </div>
              )}
            </div>

            {/* Post-exit price trajectory */}
            {(v.price_1h_after || v.price_6h_after || v.price_24h_after) && (
              <div className="grid grid-cols-4 gap-4 text-xs mb-3">
                <div>
                  <span className="text-zinc-500">At Exit</span>
                  <div className="text-zinc-300 font-mono">{v.price_at_exit > 0 ? v.price_at_exit.toExponential(2) : '—'}</div>
                </div>
                <div>
                  <span className="text-zinc-500">1h After</span>
                  <PriceChangeCell exit={v.price_at_exit} after={v.price_1h_after} />
                </div>
                <div>
                  <span className="text-zinc-500">6h After</span>
                  <PriceChangeCell exit={v.price_at_exit} after={v.price_6h_after} />
                </div>
                <div>
                  <span className="text-zinc-500">24h After</span>
                  <PriceChangeCell exit={v.price_at_exit} after={v.price_24h_after} />
                </div>
              </div>
            )}

            <div className="text-sm text-zinc-400 italic">
              {v.coaching_note}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function PriceChangeCell({ exit, after }: { exit: number; after: number | null }) {
  if (!after || exit <= 0) return <div className="text-zinc-600 font-mono">—</div>;
  const pct = ((after - exit) / exit) * 100;
  return (
    <div className={`font-mono ${pct >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
      {pct >= 0 ? '+' : ''}{pct.toFixed(0)}%
    </div>
  );
}
