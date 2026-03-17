/**
 * TradeSuggestionPanel.tsx
 * -------------------------
 * Trade setup panel driven by the AI Trading Mindset hierarchy.
 *
 * Primary signal — 3-step mindset:
 *   GREEN        — all 3 steps pass; SL/TP at 1:2 RR shown
 *   RED          — step 3 failed (price below EMA 25)
 *   STANDBY      — step 1 or 2 not yet met
 *   LIQUIDITY_GAP — volume draining or spread too wide
 *
 * Secondary display — technical indicators (RSI-5, EMA 25/75, momentum, volume)
 * Reference targets — MC-based TP1/TP2/TP3 levels (extended targets beyond the 1:2 TP)
 *
 * FOR RESEARCH ONLY — NOT FINANCIAL ADVICE.
 */

import { analyzeTechnicals, applyTradingMindset } from '../engine/technicals';
import type { TechnicalIndicators, MindsetAnalysis } from '../engine/technicals';
import type { RiskResult, EngineFeatures } from '../engine/types';

interface Props {
  result:       RiskResult;
  features:     EngineFeatures;
  currentPrice: number;
  currentMcap:  number;
  priceHistory: { time: string; price: number }[];
}

// ── Market cap formatter ───────────────────────────────────────────────────────
function fmtMC(mcap: number): string {
  if (mcap >= 1_000_000) return `$${(mcap / 1_000_000).toFixed(2)}M`;
  if (mcap >= 1_000)     return `$${(mcap / 1_000).toFixed(1)}K`;
  return `$${mcap.toFixed(0)}`;
}

// ── Mindset badge ──────────────────────────────────────────────────────────────
function MindsetBadge({ mindset }: { mindset: MindsetAnalysis }) {
  const cfg =
    mindset.signal === 'GREEN'
      ? { bg: 'bg-emerald-950 border-emerald-700', text: 'text-emerald-400', dot: 'bg-emerald-500', pulse: true  }
    : mindset.signal === 'RED'
      ? { bg: 'bg-red-950 border-red-800',         text: 'text-red-400',     dot: 'bg-red-500',     pulse: false }
    : mindset.signal === 'LIQUIDITY_GAP'
      ? { bg: 'bg-orange-950 border-orange-800',   text: 'text-orange-400',  dot: 'bg-orange-500',  pulse: true  }
    : /* STANDBY */
      { bg: 'bg-amber-950 border-amber-800',       text: 'text-amber-400',   dot: 'bg-amber-400',   pulse: false };

  return (
    <div className={`rounded-2xl border px-4 py-3 mb-4 ${cfg.bg}`}>
      <div className="flex items-center gap-2 mb-2">
        <span className={`w-2 h-2 rounded-full flex-none ${cfg.dot}${cfg.pulse ? ' animate-pulse' : ''}`} />
        <span className={`text-xs font-bold tracking-wider ${cfg.text}`}>{mindset.statusLine}</span>
      </div>
      {/* 3-step checklist */}
      <div className="space-y-0.5">
        {mindset.reasons.map((r, i) => (
          <div key={i} className="text-[11px] text-zinc-400 leading-relaxed">{r}</div>
        ))}
      </div>
    </div>
  );
}

// ── TechRow sub-component ──────────────────────────────────────────────────────
function TechRow({ label, value, signal, note }: {
  label:   string;
  value:   string;
  signal?: 'good' | 'bad' | 'neutral' | null;
  note?:   string;
}) {
  const valueColor =
    signal === 'good'  ? 'text-emerald-400' :
    signal === 'bad'   ? 'text-red-400'     : 'text-zinc-300';

  return (
    <div className="bg-zinc-950 rounded-xl p-2.5">
      <div className="text-[9px] text-zinc-600 uppercase tracking-wider mb-0.5">{label}</div>
      <div className={`text-xs font-medium ${valueColor}`}>
        {value}
        {note && <span className="text-zinc-700 text-[9px] ml-1">{note}</span>}
      </div>
    </div>
  );
}

// ── Technical indicator grid ───────────────────────────────────────────────────
function TechGrid({ ind }: { ind: TechnicalIndicators }) {
  const rsiSignalType  = ind.rsiSignal === 'oversold' ? 'good' : ind.rsiSignal === 'overbought' ? 'bad' : 'neutral';
  const emaSignal      = ind.emaCrossover === 'bullish' ? 'good' : ind.emaCrossover === 'bearish' ? 'bad' : 'neutral';
  const momentumSignal = ind.momentumTrend === 'accelerating' || ind.momentumTrend === 'reversing' ? 'good'
    : ind.momentumTrend === 'decelerating' ? 'bad' : 'neutral';
  const volumeSignal   = ind.volumeTrend === 'expanding' ? 'good' : ind.volumeTrend === 'contracting' ? 'bad' : 'neutral';

  const rsiNote      = ind.pricePointCount < 5 && ind.pricePointCount > 0 ? `(${ind.pricePointCount}pts)` : undefined;
  const momentumNote = ind.momentumH6 !== null && ind.momentumH6 > 100 ? '⚠ extended' : undefined;

  return (
    <div className="space-y-2 mb-4">
      <div className="text-[10px] uppercase tracking-widest text-zinc-500 flex items-center gap-2">
        Technical Signals
        {ind.dataQuality === 'empty'  && <span className="text-amber-700 normal-case tracking-normal">· No price data yet</span>}
        {ind.dataQuality === 'sparse' && <span className="text-zinc-700 normal-case tracking-normal">· Sparse data</span>}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <TechRow
          label="RSI-5"
          value={ind.rsi14 !== null ? `${ind.rsi14}` : '—'}
          signal={rsiSignalType}
          note={rsiNote}
        />
        <TechRow
          label="EMA 25/75"
          value={ind.emaCrossover !== null ? ind.emaCrossover : '—'}
          signal={emaSignal}
          note={ind.ema8 !== null && ind.priceVsEma8 !== null ? `price ${ind.priceVsEma8}` : undefined}
        />
      </div>

      <div className="grid grid-cols-2 gap-2">
        <TechRow
          label="Momentum"
          value={ind.momentumTrend ?? (ind.momentumH1 !== null ? `h1: ${ind.momentumH1 > 0 ? '+' : ''}${ind.momentumH1?.toFixed(1)}%` : '—')}
          signal={momentumSignal}
          note={momentumNote}
        />
        <TechRow
          label="Volume Trend"
          value={ind.volumeTrend ?? '—'}
          signal={volumeSignal}
        />
      </div>

      {(ind.buyPressure !== null || ind.momentumM5 !== null) && (
        <div className="grid grid-cols-2 gap-2">
          {ind.buyPressure !== null && (
            <TechRow
              label="Buy Pressure h1"
              value={`${Math.round(ind.buyPressure * 100)}%`}
              signal={ind.buyPressureSignal === 'strong' ? 'good' : ind.buyPressureSignal === 'weak' ? 'bad' : 'neutral'}
            />
          )}
          {ind.momentumM5 !== null && (
            <TechRow
              label="5m / 1h / 6h"
              value={[ind.momentumM5, ind.momentumH1, ind.momentumH6]
                .map(v => v !== null ? `${v > 0 ? '+' : ''}${v.toFixed(0)}%` : '—')
                .join(' · ')}
              signal={ind.momentumM5 > 0 ? 'good' : ind.momentumM5 < -5 ? 'bad' : 'neutral'}
            />
          )}
        </div>
      )}
    </div>
  );
}

// ── Main component ─────────────────────────────────────────────────────────────
export function TradeSuggestionPanel({
  result, features, currentPrice, currentMcap, priceHistory,
}: Props) {
  if (result.scores.overallRiskScore >= 55) return null;
  if (result.scores.confidenceScore < 30) return null;

  const mcap = currentMcap > 0 ? currentMcap : 0;
  if (mcap <= 0) return null;

  const tech    = analyzeTechnicals(priceHistory, features);
  const mindset = applyTradingMindset(priceHistory, features, mcap);

  // ── Hard on-chain AVOID gate (mint active + LP dev-controlled) ────────────
  if (tech.signal === 'AVOID') {
    return (
      <div className="bg-red-950 rounded-3xl p-5 border border-red-900 mt-4">
        <div className="flex items-center gap-2 mb-3">
          <span className="w-2 h-2 rounded-full bg-red-500" />
          <span className="text-xs font-semibold tracking-widest text-red-400">DO NOT ENTER — ON-CHAIN RISK</span>
        </div>
        <TechGrid ind={tech.indicators} />
        <div className="space-y-1.5 mb-2">
          {tech.signalReason.map((r, i) => (
            <div key={i} className="text-xs text-red-300">• {r}</div>
          ))}
        </div>
        <MindsetBadge mindset={mindset} />
        <div className="mt-2 text-[9px] text-zinc-700 border-t border-red-900 pt-2">
          FOR RESEARCH ONLY — NOT FINANCIAL ADVICE.
        </div>
      </div>
    );
  }

  // ── Compute extended reference targets (MC-based multipliers) ───────────────
  let mcMultiplier: number;
  if      (mcap < 20_000)  mcMultiplier = 5;
  else if (mcap < 100_000) mcMultiplier = 3;
  else if (mcap < 500_000) mcMultiplier = 1.5;
  else                     mcMultiplier = 1;

  const tp1 = mcap * (1 + 0.5 * mcMultiplier);
  const tp2 = mcap * (1 + 1.5 * mcMultiplier);
  const tp3 = mcap * (1 + 4   * mcMultiplier);

  const risk         = result.scores.overallRiskScore;
  const slPct        = 0.25 + (risk / 100) * 0.25;
  const refStopLoss  = mcap * (1 - slPct);

  // Conviction
  let conviction = 50;
  if (features.mintAuthorityActive === false)                          conviction += 10;
  if (features.lpLocked === true)                                      conviction += 15;
  if (features.isGraduated)                                            conviction += 8;
  if (features.devHoldPct !== null && features.devHoldPct < 5)        conviction += 8;
  if (features.top10HolderPct !== null && features.top10HolderPct < 35) conviction += 8;
  if (features.hasTwitter && features.hasTelegram)                     conviction += 5;
  if (features.botVolumeRatio !== null && features.botVolumeRatio < 0.3) conviction += 5;
  if (features.priorLaunchMaxMcap !== null && features.priorLaunchMaxMcap > 100_000) conviction -= 20;
  conviction += Math.round((tech.signalScore - 50) * 0.4);
  conviction = Math.min(100, Math.max(0, conviction - (risk - 30)));

  const convictionBar = conviction >= 70 ? 'bg-emerald-500' : conviction >= 50 ? 'bg-amber-400' : 'bg-zinc-500';

  return (
    <div className="bg-zinc-900 rounded-3xl p-5 border border-zinc-800 mt-4">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <div className="text-xs uppercase tracking-widest text-zinc-500">
          Trade Mindset <span className="text-zinc-700 normal-case tracking-normal">· MC targets</span>
        </div>
        <div className="text-[10px] text-zinc-600 font-mono">chart {tech.signalScore}/100</div>
      </div>

      {/* Primary mindset signal */}
      <MindsetBadge mindset={mindset} />

      {/* GREEN: SL / TP from mindset 1:2 RR */}
      {mindset.signal === 'GREEN' && mindset.slMcap !== undefined && mindset.tpMcap !== undefined && (
        <div className="mb-4">
          <div className="text-[10px] uppercase tracking-widest text-zinc-500 mb-2">Active Levels — 1:2 R/R</div>
          <div className="grid grid-cols-2 gap-2">
            <div className="bg-red-950 rounded-2xl p-3 border border-red-900 text-center">
              <div className="text-[10px] text-red-500 uppercase tracking-wider mb-1">Stop Loss MC</div>
              <div className="text-sm font-semibold text-red-400">{fmtMC(mindset.slMcap)}</div>
              <div className="text-[10px] text-red-700">
                {currentPrice > 0 && mindset.slPrice !== undefined
                  ? `−${((currentPrice - mindset.slPrice) / currentPrice * 100).toFixed(1)}%`
                  : ''}
              </div>
            </div>
            <div className="bg-emerald-950 rounded-2xl p-3 border border-emerald-900 text-center">
              <div className="text-[10px] text-emerald-500 uppercase tracking-wider mb-1">Take Profit MC</div>
              <div className="text-sm font-semibold text-emerald-400">{fmtMC(mindset.tpMcap)}</div>
              <div className="text-[10px] text-emerald-700">
                {currentPrice > 0 && mindset.tpPrice !== undefined
                  ? `+${((mindset.tpPrice - currentPrice) / currentPrice * 100).toFixed(1)}%`
                  : 'RR 1:2'}
              </div>
            </div>
          </div>
          {mindset.trailingNote && (
            <div className="mt-2 text-[10px] text-zinc-600 italic leading-relaxed">
              {mindset.trailingNote}
            </div>
          )}
        </div>
      )}

      {/* Technical signals */}
      <TechGrid ind={tech.indicators} />

      {/* Conviction bar */}
      <div className="mb-4">
        <div className="flex justify-between text-[10px] text-zinc-500 mb-1">
          <span>CONVICTION</span>
          <span>{conviction}/100</span>
        </div>
        <div className="h-1.5 bg-zinc-800 rounded-full overflow-hidden">
          <div className={`h-full ${convictionBar} rounded-full transition-all`} style={{ width: `${conviction}%` }} />
        </div>
      </div>

      {/* Extended reference targets (always shown) */}
      <div className="mb-4">
        <div className="text-[10px] uppercase tracking-widest text-zinc-500 mb-2">
          {mindset.signal === 'GREEN' ? 'Extended Targets' : 'Reference Targets (activates on GREEN)'}
        </div>
        <div className="space-y-1.5">
          {[
            { label: 'TP1 — Conservative', mc: tp1, color: mindset.signal === 'GREEN' ? 'text-emerald-400' : 'text-zinc-500', bg: mindset.signal === 'GREEN' ? 'bg-emerald-950 border-emerald-900' : 'bg-zinc-950 border-zinc-800' },
            { label: 'TP2 — Target',       mc: tp2, color: mindset.signal === 'GREEN' ? 'text-cyan-400'    : 'text-zinc-500', bg: mindset.signal === 'GREEN' ? 'bg-cyan-950 border-cyan-900'       : 'bg-zinc-950 border-zinc-800' },
            { label: 'TP3 — Moonshot',     mc: tp3, color: mindset.signal === 'GREEN' ? 'text-purple-400'  : 'text-zinc-500', bg: mindset.signal === 'GREEN' ? 'bg-purple-950 border-purple-900'   : 'bg-zinc-950 border-zinc-800' },
          ].map(tp => (
            <div key={tp.label} className={`flex items-center justify-between rounded-2xl px-4 py-2 border ${tp.bg} ${mindset.signal !== 'GREEN' ? 'opacity-40' : ''}`}>
              <span className="text-xs text-zinc-400">{tp.label}</span>
              <div className="text-right">
                <span className={`text-sm font-semibold ${tp.color}`}>{fmtMC(tp.mc)}</span>
                <div className="text-[10px] text-zinc-600">
                  {tp.mc > mcap ? `+${Math.round((tp.mc / mcap - 1) * 100)}%` : ''}
                </div>
              </div>
            </div>
          ))}
        </div>
        {/* Reference SL when not GREEN */}
        {mindset.signal !== 'GREEN' && (
          <div className="flex items-center justify-between rounded-2xl px-4 py-2 border bg-zinc-950 border-zinc-800 opacity-40 mt-1.5">
            <span className="text-xs text-zinc-500">Stop Loss (ref)</span>
            <span className="text-xs text-zinc-500">{fmtMC(refStopLoss)}</span>
          </div>
        )}
      </div>

      {/* Technical signal reasons */}
      {tech.signalReason.length > 0 && (
        <div className="text-[10px] text-zinc-700 space-y-0.5 mb-3">
          {tech.signalReason.slice(0, 3).map((r, i) => (
            <div key={i}>• {r}</div>
          ))}
        </div>
      )}

      <div className="mt-1 text-[9px] text-zinc-700 border-t border-zinc-800 pt-2">
        FOR RESEARCH ONLY — NOT FINANCIAL ADVICE. Memecoins are extremely high risk. Never invest more than you can afford to lose completely.
      </div>
    </div>
  );
}
