import React, { useState, useEffect } from 'react';
import { AlertTriangle, Shield, Info, Loader2, CheckCircle2, XCircle } from 'lucide-react';
import type { RiskResult } from '../engine/types';
import { recordOutcome, loadFeedback, wasModelCorrect } from '../engine/feedback';
import type { OutcomeLabel, FeedbackEntry } from '../engine/feedback';
import type { RugGateResult } from '../services/strategyLabService';

interface Props {
  result: RiskResult | null;
  loading: boolean;
  error: string | null;
  mintAddress?: string;
  coinName?: string;
  rugGate?: RugGateResult | null;
}

const categoryLabel: Record<string, string> = {
  potentially_sustainable:   'Potentially sustainable pattern',
  high_collapse_risk:        'High collapse / bubble risk',
  likely_rug_or_severe_risk: 'Likely rug / severe structural risk',
  insufficient_data:         'Insufficient data',
};

const categoryColor: Record<string, string> = {
  potentially_sustainable:   'text-emerald-400',
  high_collapse_risk:        'text-amber-300',
  likely_rug_or_severe_risk: 'text-red-400',
  insufficient_data:         'text-zinc-400',
};

const outcomeConfig: Record<OutcomeLabel, { label: string; color: string; bg: string }> = {
  rugged:    { label: 'RUGGED',    color: 'text-red-400',    bg: 'bg-red-950 border-red-800' },
  collapsed: { label: 'COLLAPSED', color: 'text-orange-400', bg: 'bg-orange-950 border-orange-800' },
  held:      { label: 'HELD',      color: 'text-blue-400',   bg: 'bg-blue-950 border-blue-800' },
  pumped:    { label: 'PUMPED',    color: 'text-emerald-400',bg: 'bg-emerald-950 border-emerald-800' },
  unknown:   { label: 'UNKNOWN',   color: 'text-zinc-400',   bg: 'bg-zinc-900 border-zinc-700' },
};

export const RiskAnalysisPanel: React.FC<Props> = ({
  result, loading, error, mintAddress, coinName, rugGate,
}) => {
  const [existingEntry, setExistingEntry] = useState<FeedbackEntry | null>(null);
  const [justRecorded, setJustRecorded]   = useState<OutcomeLabel | null>(null);
  const [isRecording,  setIsRecording]    = useState(false);

  // Load existing outcome from localStorage whenever the selected coin changes
  useEffect(() => {
    if (!mintAddress) { setExistingEntry(null); setJustRecorded(null); return; }
    const entries = loadFeedback();
    setExistingEntry(entries.find(e => e.mintAddress === mintAddress) ?? null);
    setJustRecorded(null);
  }, [mintAddress]);

  const handleOutcome = (outcome: OutcomeLabel) => {
    if (!mintAddress || isRecording) return;
    setIsRecording(true);
    try {
      recordOutcome(
        mintAddress,
        outcome,
        '',
        coinName ?? mintAddress,
        result?.scores.overallRiskScore ?? -1,
      );
      setJustRecorded(outcome);
      const entries = loadFeedback();
      setExistingEntry(entries.find(e => e.mintAddress === mintAddress) ?? null);
    } finally {
      setIsRecording(false);
    }
  };

  if (loading && !result) {
    return (
      <div className="flex items-center gap-2 text-zinc-500 text-xs py-2">
        <Loader2 className="w-3 h-3 animate-spin" />
        Analyzing on-chain data…
      </div>
    );
  }

  if (error) {
    return <div className="text-xs text-red-400">Analysis error: {error}</div>;
  }

  if (!result) return null;

  const { scores, category, flags, explanation } = result;

  const recordedOutcome = justRecorded ?? existingEntry?.outcome;
  const modelCorrect    = existingEntry ? wasModelCorrect(existingEntry) : null;

  // Show a correction banner if model was wrong
  const showModelMiss =
    modelCorrect === false &&
    recordedOutcome !== undefined &&
    recordedOutcome !== 'unknown';

  return (
    <div className="space-y-3 text-sm">

      {/* Model correction banner */}
      {showModelMiss && (
        <div className="flex items-start gap-2 bg-amber-950/60 border border-amber-800 rounded-xl p-3 text-xs">
          <XCircle className="w-3.5 h-3.5 text-amber-400 flex-none mt-0.5" />
          <div>
            <div className="font-semibold text-amber-300 mb-0.5">Model prediction was incorrect</div>
            <div className="text-amber-600">
              Predicted risk {scores.overallRiskScore}/100 but outcome was{' '}
              <span className={outcomeConfig[recordedOutcome!].color}>{recordedOutcome?.toUpperCase()}</span>.
              This has been added to the training dataset.
            </div>
          </div>
        </div>
      )}

      {/* Score header */}
      <div className="flex items-center justify-between">
        <div>
          <div className="text-xs text-zinc-400 uppercase tracking-widest">RISK SCORE</div>
          <div className="flex items-baseline gap-1">
            <span className="text-3xl font-semibold text-white">{scores.overallRiskScore}</span>
            <span className="text-xs text-zinc-500">/100</span>
          </div>
        </div>
        <div className="text-right">
          <div className={`text-xs font-semibold uppercase ${categoryColor[category]}`}>
            {categoryLabel[category]}
          </div>
          <div className="text-[10px] text-zinc-500 mt-0.5">
            {scores.confidenceScore.toFixed(0)}% data loaded • v{result.modelVersion}
          </div>
        </div>
      </div>

      {/* Rug gate second-layer badge */}
      {rugGate?.model_available && (
        <div className={`flex items-center gap-2 px-3 py-2 rounded-xl text-xs border ${
          rugGate.is_rug
            ? 'bg-red-950/60 border-red-700 text-red-300'
            : 'bg-zinc-800 border-zinc-700 text-zinc-400'
        }`}>
          <Shield className={`w-3.5 h-3.5 flex-none ${rugGate.is_rug ? 'text-red-400' : 'text-zinc-500'}`} />
          <span>
            <span className="font-semibold">Rug Gate:</span>{' '}
            {rugGate.is_rug
              ? `BLOCKED — ${(rugGate.probability * 100).toFixed(0)}% rug probability`
              : `CLEAR — ${(rugGate.probability * 100).toFixed(0)}% rug probability`}
          </span>
        </div>
      )}

      {/* 3 sub-scores */}
      <div className="grid grid-cols-3 gap-2 text-center text-xs">
        <div className="bg-zinc-950 rounded-xl py-3">
          <div className="text-zinc-500">RUG PROB</div>
          <div className="text-base font-semibold text-red-400">
            {(scores.rugPullProbability * 100).toFixed(0)}%
          </div>
        </div>
        <div className="bg-zinc-950 rounded-xl py-3">
          <div className="text-zinc-500">COLLAPSE</div>
          <div className="text-base font-semibold text-amber-300">
            {(scores.collapseRiskProbability * 100).toFixed(0)}%
          </div>
        </div>
        <div className="bg-zinc-950 rounded-xl py-3">
          <div className="text-zinc-500">SUSTAIN</div>
          <div className="text-base font-semibold text-emerald-400">
            {(scores.sustainabilityScore * 100).toFixed(0)}%
          </div>
        </div>
      </div>

      {/* Summary */}
      <div className="bg-zinc-950 rounded-xl p-3">
        <div className="flex items-center gap-1.5 mb-1 text-xs font-semibold text-zinc-300">
          <Shield className="w-3 h-3 text-purple-400" /> Summary
          {loading && <Loader2 className="w-2.5 h-2.5 animate-spin text-zinc-500 ml-1" />}
        </div>
        <div className="text-xs text-zinc-400 leading-relaxed">{explanation.summary}</div>
      </div>

      {/* Risk flags */}
      {flags.length > 0 && (
        <div className="bg-zinc-950 rounded-xl p-3">
          <div className="flex items-center gap-1.5 mb-2 text-xs font-semibold text-zinc-300">
            <AlertTriangle className="w-3 h-3 text-amber-400" /> Risk Flags
          </div>
          <ul className="space-y-1.5 text-xs">
            {flags.slice(0, 5).map(f => (
              <li key={f.code} className="flex gap-2">
                <span className={`mt-1 h-1.5 w-1.5 flex-none rounded-full ${
                  f.severity === 'critical' ? 'bg-red-500' :
                  f.severity === 'high'     ? 'bg-amber-400' : 'bg-zinc-500'
                }`} />
                <span>
                  <span className="font-medium text-zinc-200">{f.label}</span>
                  <span className="text-zinc-500"> — {f.details}</span>
                </span>
              </li>
            ))}
          </ul>
          {flags.length > 5 && (
            <div className="text-[10px] text-zinc-600 mt-1">+{flags.length - 5} more flags</div>
          )}
        </div>
      )}

      {/* Positive signals */}
      {explanation.positiveSignals.length > 0 && (
        <div className="text-xs text-zinc-500 space-y-0.5">
          {explanation.positiveSignals.map((s, i) => (
            <div key={i} className="flex gap-1.5">
              <span className="text-emerald-500">✓</span> {s}
            </div>
          ))}
        </div>
      )}

      {/* ── Outcome recorder ─────────────────────────────────────────── */}
      <div className="bg-zinc-950 rounded-xl p-3">
        <div className="text-[10px] uppercase tracking-widest text-zinc-500 mb-2">
          What actually happened?
        </div>

        {recordedOutcome && recordedOutcome !== 'unknown' ? (
          /* Already recorded */
          <div className={`flex items-center gap-2 rounded-lg px-3 py-2 border text-xs font-semibold ${outcomeConfig[recordedOutcome].bg} ${outcomeConfig[recordedOutcome].color}`}>
            <CheckCircle2 className="w-3.5 h-3.5" />
            Outcome recorded: {outcomeConfig[recordedOutcome].label}
            {modelCorrect === true && (
              <span className="ml-auto text-[10px] text-emerald-500 font-normal">✓ model was correct</span>
            )}
            {modelCorrect === false && (
              <span className="ml-auto text-[10px] text-amber-500 font-normal">✗ added to training data</span>
            )}
          </div>
        ) : (
          /* Record outcome buttons */
          <div className="grid grid-cols-4 gap-1.5">
            {(['rugged', 'collapsed', 'held', 'pumped'] as OutcomeLabel[]).map(o => (
              <button
                key={o}
                onClick={() => handleOutcome(o)}
                disabled={isRecording}
                title={
                  o === 'rugged'    ? 'Intentional exit — LP pulled, dev dumped, near-total loss' :
                  o === 'collapsed' ? 'Organic death — faded or abandoned, significant loss' :
                  o === 'held'      ? 'Coin survived — maintaining a solid MC, stable to moderate gains' :
                  'Rare — consistently and constantly exploding higher in MC'
                }
                className={`py-2 rounded-lg text-[10px] font-semibold uppercase tracking-wide border transition hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed
                  ${o === 'rugged'    ? 'border-red-800    text-red-400    hover:bg-red-950' : ''}
                  ${o === 'collapsed' ? 'border-orange-800 text-orange-400 hover:bg-orange-950' : ''}
                  ${o === 'held'      ? 'border-blue-800   text-blue-400   hover:bg-blue-950' : ''}
                  ${o === 'pumped'    ? 'border-emerald-800 text-emerald-400 hover:bg-emerald-950' : ''}
                `}
              >
                {outcomeConfig[o].label}
              </button>
            ))}
          </div>
        )}

        <div className="text-[10px] text-zinc-600 mt-2 leading-relaxed">
          <span className="text-red-500">Rugged</span> = intentional exit · <span className="text-orange-500">Collapsed</span> = organic death · <span className="text-blue-400">Held</span> = stable MC · <span className="text-emerald-400">Pumped</span> = rare, sustained explosion
        </div>
      </div>

      {/* Disclaimer */}
      <div className="bg-zinc-950 rounded-xl p-3">
        <div className="flex items-center gap-1.5 mb-1 text-[10px] font-semibold text-zinc-400 uppercase">
          <Info className="w-2.5 h-2.5" /> Disclaimer
        </div>
        <div className="text-[10px] text-zinc-600 leading-relaxed">{explanation.disclaimer}</div>
      </div>
    </div>
  );
};
