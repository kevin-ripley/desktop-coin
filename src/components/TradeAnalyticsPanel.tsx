/**
 * TradeAnalyticsPanel.tsx
 * -----------------------
 * Win rate by risk score bucket, outcome breakdown, and imported trade table.
 * Uses recharts (already a project dependency) and data from localStorage.
 */

import { useMemo, useState } from 'react';
import {
  BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, Cell,
} from 'recharts';
import { loadFeedback, wasModelCorrect } from '../engine/feedback';
import { loadImportedTrades } from '../services/tradeImportService';
import type { FeedbackEntry } from '../engine/feedback';

// ── Helpers ─────────────────────────────────────────────────────────────────

export function riskBucket(score: number): string {
  if (score < 20) return '0–20';
  if (score < 40) return '20–40';
  if (score < 60) return '40–60';
  if (score < 80) return '60–80';
  return '80–100';
}

const BUCKET_ORDER = ['0–20', '20–40', '40–60', '60–80', '80–100'];

export function computeBucketStats(feedback: FeedbackEntry[]) {
  const labeled = feedback.filter(f => f.outcome !== 'unknown');
  const buckets: Record<string, { wins: number; total: number }> = {};
  for (const b of BUCKET_ORDER) buckets[b] = { wins: 0, total: 0 };

  for (const f of labeled) {
    const b = riskBucket(f.riskScore);
    buckets[b].total += 1;
    // "win" = model predicted correctly (high risk → bad outcome, low risk → good outcome)
    if (wasModelCorrect(f)) buckets[b].wins += 1;
  }

  return BUCKET_ORDER.map(b => ({
    bucket: b,
    winRate: buckets[b].total > 0 ? Math.round((buckets[b].wins / buckets[b].total) * 100) : null,
    total: buckets[b].total,
  }));
}

const OUTCOME_COLORS: Record<string, string> = {
  rugged:    '#ef4444',
  collapsed: '#f97316',
  held:      '#22c55e',
  pumped:    '#06b6d4',
};

const BUCKET_FILL = (winRate: number | null) => {
  if (winRate === null) return '#3f3f46';
  if (winRate >= 75)  return '#22c55e';
  if (winRate >= 50)  return '#f59e0b';
  return '#ef4444';
};

function fmtDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// ── Component ────────────────────────────────────────────────────────────────

type SortKey = 'timestamp' | 'pnlPct' | 'riskScore';
type SortDir = 'asc' | 'desc';

export function TradeAnalyticsPanel() {
  const [sortKey, setSortKey]   = useState<SortKey>('timestamp');
  const [sortDir, setSortDir]   = useState<SortDir>('desc');

  const feedback       = useMemo(() => loadFeedback(), []);
  const importedTrades = useMemo(() => loadImportedTrades(), []);

  const bucketData = useMemo(() => computeBucketStats(feedback), [feedback]);

  const labeled  = feedback.filter(f => f.outcome !== 'unknown');
  const correct  = labeled.filter(f => wasModelCorrect(f));
  const modelAccuracy = labeled.length > 0 ? Math.round((correct.length / labeled.length) * 100) : null;

  const outcomeCounts = labeled.reduce<Record<string, number>>((acc, f) => {
    acc[f.outcome] = (acc[f.outcome] ?? 0) + 1;
    return acc;
  }, {});

  const closedTrades = importedTrades.filter(t => t.type === 'closed' && t.pnlPct !== undefined);

  const totalPnlSol = closedTrades.reduce((s, t) => s + (t.pnlSol ?? 0), 0);
  const winCount    = closedTrades.filter(t => (t.pnlPct ?? 0) >= 0).length;
  const winRate     = closedTrades.length > 0
    ? Math.round((winCount / closedTrades.length) * 100)
    : null;

  const sortedTrades = useMemo(() => {
    const sorted = [...closedTrades].sort((a, b) => {
      let va = 0, vb = 0;
      if (sortKey === 'timestamp')  { va = a.timestamp;       vb = b.timestamp; }
      if (sortKey === 'pnlPct')     { va = a.pnlPct ?? 0;     vb = b.pnlPct ?? 0; }
      if (sortKey === 'riskScore')  { va = 0;                  vb = 0; } // feedback not linked by trade
      return sortDir === 'desc' ? vb - va : va - vb;
    });
    return sorted.slice(0, 100);
  }, [closedTrades, sortKey, sortDir]);

  function toggleSort(key: SortKey) {
    if (sortKey === key) setSortDir(d => d === 'desc' ? 'asc' : 'desc');
    else { setSortKey(key); setSortDir('desc'); }
  }

  const arrow = (key: SortKey) => sortKey === key ? (sortDir === 'desc' ? ' ↓' : ' ↑') : '';

  return (
    <div className="max-w-4xl mx-auto space-y-8">
      <div>
        <h1 className="text-4xl font-semibold tracking-tighter">Trade Analytics</h1>
        <p className="text-zinc-400 mt-1">Model accuracy and P&L breakdown from imported trades</p>
      </div>

      {/* ── Stats row ──────────────────────────────────────────────────── */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[
          { label: 'Closed Trades',  value: closedTrades.length.toString() },
          { label: 'Win Rate',       value: winRate !== null ? `${winRate}%` : '—' },
          { label: 'Total P&L',      value: closedTrades.length > 0 ? `${totalPnlSol >= 0 ? '+' : ''}${totalPnlSol.toFixed(4)} SOL` : '—',
            color: totalPnlSol >= 0 ? 'text-emerald-400' : 'text-red-400' },
          { label: 'Model Accuracy', value: modelAccuracy !== null ? `${modelAccuracy}%` : '—' },
        ].map(stat => (
          <div key={stat.label} className="bg-zinc-900 rounded-2xl px-5 py-4">
            <div className={`text-2xl font-semibold font-mono ${(stat as { color?: string }).color ?? ''}`}>
              {stat.value}
            </div>
            <div className="text-xs text-zinc-500 mt-1">{stat.label}</div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
        {/* ── Win rate by risk bucket ──────────────────────────────────── */}
        <div className="bg-zinc-900 rounded-2xl p-5">
          <h2 className="text-sm font-medium text-zinc-400 mb-4">Model accuracy by risk score</h2>
          {labeled.length === 0 ? (
            <p className="text-zinc-600 text-sm">No labeled outcomes yet. Record outcomes in Coin Analysis to see accuracy.</p>
          ) : (
            <ResponsiveContainer width="100%" height={180}>
              <BarChart data={bucketData} margin={{ top: 4, right: 4, bottom: 4, left: -20 }}>
                <XAxis dataKey="bucket" tick={{ fontSize: 11, fill: '#71717a' }} />
                <YAxis domain={[0, 100]} tick={{ fontSize: 11, fill: '#71717a' }} unit="%" />
                <Tooltip
                  formatter={(v: unknown) => typeof v === 'number' ? [`${v}%`, 'Accuracy'] : ['—', 'Accuracy']}
                  contentStyle={{ background: '#18181b', border: '1px solid #3f3f46', borderRadius: 8 }}
                />
                <Bar dataKey="winRate" radius={[4, 4, 0, 0]}>
                  {bucketData.map((entry, i) => (
                    <Cell key={i} fill={BUCKET_FILL(entry.winRate)} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          )}
          <div className="flex gap-3 mt-3 flex-wrap">
            {bucketData.map(b => b.total > 0 && (
              <span key={b.bucket} className="text-xs text-zinc-500">
                {b.bucket}: <span className="text-zinc-300">{b.total} labeled</span>
              </span>
            ))}
          </div>
        </div>

        {/* ── Outcome breakdown ────────────────────────────────────────── */}
        <div className="bg-zinc-900 rounded-2xl p-5">
          <h2 className="text-sm font-medium text-zinc-400 mb-4">Outcome breakdown</h2>
          {labeled.length === 0 ? (
            <p className="text-zinc-600 text-sm">No labeled outcomes yet.</p>
          ) : (
            <div className="space-y-3">
              {(['rugged', 'collapsed', 'held', 'pumped'] as const).map(o => {
                const count = outcomeCounts[o] ?? 0;
                const pct   = labeled.length > 0 ? Math.round((count / labeled.length) * 100) : 0;
                return (
                  <div key={o} className="flex items-center gap-3">
                    <div
                      className="text-xs font-mono uppercase tracking-widest px-3 py-0.5 rounded-full"
                      style={{ background: OUTCOME_COLORS[o] + '22', color: OUTCOME_COLORS[o] }}
                    >
                      {o}
                    </div>
                    <div className="flex-1 h-1.5 bg-zinc-800 rounded-full overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all"
                        style={{ width: `${pct}%`, background: OUTCOME_COLORS[o] }}
                      />
                    </div>
                    <span className="text-sm font-mono text-zinc-300 w-8 text-right">{count}</span>
                  </div>
                );
              })}
            </div>
          )}
          <p className="text-xs text-zinc-600 mt-4">{labeled.length} total labeled outcomes</p>
        </div>
      </div>

      {/* ── Trade table ──────────────────────────────────────────────────── */}
      <div className="bg-zinc-900 rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-zinc-800 flex items-center justify-between">
          <h2 className="text-sm font-medium text-zinc-300">Imported closed trades</h2>
          <span className="text-xs text-zinc-600">{closedTrades.length} trades</span>
        </div>

        {closedTrades.length === 0 ? (
          <div className="px-5 py-8 text-zinc-600 text-sm">
            No closed trades yet. Import trades from the Portfolio tab.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-zinc-500 border-b border-zinc-800">
                  <th className="px-5 py-2.5 text-left">Symbol</th>
                  <th
                    className="px-3 py-2.5 text-right cursor-pointer select-none hover:text-zinc-300"
                    onClick={() => toggleSort('pnlPct')}
                  >
                    P&L{arrow('pnlPct')}
                  </th>
                  <th className="px-3 py-2.5 text-right">SOL</th>
                  <th className="px-3 py-2.5 text-left">Outcome</th>
                  <th
                    className="px-5 py-2.5 text-right cursor-pointer select-none hover:text-zinc-300"
                    onClick={() => toggleSort('timestamp')}
                  >
                    Date{arrow('timestamp')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {sortedTrades.map((t, i) => {
                  const pnl     = t.pnlPct ?? 0;
                  const outcome = t.outcomeLabel;
                  return (
                    <tr key={t.id} className={`border-b border-zinc-800/50 ${i % 2 === 0 ? '' : 'bg-zinc-800/20'}`}>
                      <td className="px-5 py-2.5 font-medium">
                        {t.tokenSymbol || t.tokenName || t.mintAddress.slice(0, 8)}
                        {t.learningSynced && (
                          <span className="ml-2 text-xs text-emerald-500">AI ✓</span>
                        )}
                      </td>
                      <td className={`px-3 py-2.5 text-right font-mono font-medium ${pnl >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                        {pnl >= 0 ? '+' : ''}{pnl.toFixed(1)}%
                      </td>
                      <td className="px-3 py-2.5 text-right text-zinc-400 font-mono text-xs">
                        {t.pnlSol !== undefined ? `${t.pnlSol >= 0 ? '+' : ''}${t.pnlSol.toFixed(4)}` : '—'}
                      </td>
                      <td className="px-3 py-2.5">
                        {outcome ? (
                          <span
                            className="text-xs font-mono uppercase tracking-widest px-2 py-0.5 rounded-full"
                            style={{ background: (OUTCOME_COLORS[outcome] ?? '#52525b') + '22', color: OUTCOME_COLORS[outcome] ?? '#a1a1aa' }}
                          >
                            {outcome}
                          </span>
                        ) : (
                          <span className="text-zinc-600 text-xs">—</span>
                        )}
                      </td>
                      <td className="px-5 py-2.5 text-right text-zinc-500 text-xs">
                        {fmtDate(t.timestamp)}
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
