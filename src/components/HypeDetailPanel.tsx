/**
 * HypeDetailPanel.tsx
 * -------------------
 * 4-dimension breakdown panel shown below TradeSuggestionPanel on coin selection.
 *
 * Displays:
 *   - HypeGrade badge + overall score bar
 *   - 4 horizontal progress bars (Metadata / Dev / Community / Velocity), each 0-10
 *   - Fired flags as colored pills
 *   - Ollama verdict (if available)
 *   - Key detail values (member count, dev launches, etc.)
 *
 * Only renders when hypeScore is defined. Graceful no-op if backend offline.
 */

import type { HypeResult } from '../services/hypcApiService';

interface HypeDetailPanelProps {
  result: HypeResult | null | undefined;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const GRADE_COLOR: Record<string, string> = {
  S: 'text-emerald-300',
  A: 'text-green-300',
  B: 'text-amber-300',
  C: 'text-gray-400',
  D: 'text-red-400',
};

const GRADE_BAR: Record<string, string> = {
  S: 'bg-emerald-500',
  A: 'bg-green-500',
  B: 'bg-amber-500',
  C: 'bg-gray-500',
  D: 'bg-red-500',
};

const FLAG_STYLES: Record<string, string> = {
  TEMPLATE_MATCH:       'bg-red-900/40 text-red-300 border-red-700',
  DUPLICATE_IMAGE:      'bg-red-900/40 text-red-300 border-red-700',
  IMPERSONATION:        'bg-red-900/60 text-red-200 border-red-600',
  NUMBERED_COPY:        'bg-orange-900/40 text-orange-300 border-orange-700',
  TRIPLE_RUG_TEMPLATE:  'bg-red-900/60 text-red-200 border-red-600',
  LLM_SCAM:            'bg-purple-900/40 text-purple-300 border-purple-700',
};

function DimBar({ label, value, max = 10 }: { label: string; value: number; max?: number }) {
  const pct = Math.max(0, Math.min(100, (value / max) * 100));
  const color =
    pct >= 70 ? 'bg-green-500' :
    pct >= 40 ? 'bg-amber-500' :
    'bg-red-500';

  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="w-24 text-gray-400 flex-shrink-0">{label}</span>
      <div className="flex-1 h-1.5 bg-gray-700 rounded-full overflow-hidden">
        <div className={`h-full rounded-full ${color}`} style={{ width: `${pct}%` }} />
      </div>
      <span className="w-7 text-right text-gray-400 font-mono">{value.toFixed(1)}</span>
    </div>
  );
}

// ── Component ─────────────────────────────────────────────────────────────────

export default function HypeDetailPanel({ result }: HypeDetailPanelProps) {
  if (!result) return null;

  const grade       = result.hype_grade ?? 'C';
  const score       = result.hype_score ?? 0;
  const gradeColor  = GRADE_COLOR[grade] ?? 'text-gray-400';
  const gradeBar    = GRADE_BAR[grade]   ?? 'bg-gray-500';
  const scorePct    = Math.max(0, Math.min(100, score));
  const detail      = result.detail;
  const tg          = detail?.telegram;
  const dev         = detail?.dev;
  const vel         = detail?.velocity;

  return (
    <div className="flex flex-col gap-3 p-3 bg-gray-800/40 border border-gray-700/50 rounded-lg">

      {/* ── Header ─────────────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-xs text-gray-400 font-medium uppercase tracking-wider">Hype Score</span>
          <span className={`text-lg font-bold font-mono ${gradeColor}`}>
            {grade}
          </span>
          <span className="text-xs text-gray-500 font-mono">{score.toFixed(0)}/100</span>
        </div>
        {result.ollama_type && (
          <span className={`text-[10px] px-2 py-0.5 rounded border font-mono ${
            result.ollama_type === 'organic'     ? 'bg-green-900/30 text-green-300 border-green-700' :
            result.ollama_type === 'scam'        ? 'bg-red-900/30 text-red-300 border-red-700' :
            'bg-gray-700/30 text-gray-400 border-gray-600'
          }`}>
            AI: {result.ollama_type}
          </span>
        )}
      </div>

      {/* Overall score bar */}
      <div className="h-1.5 bg-gray-700 rounded-full overflow-hidden">
        <div className={`h-full rounded-full ${gradeBar} transition-all`} style={{ width: `${scorePct}%` }} />
      </div>

      {/* ── 4-dimension bars ────────────────────────────────────────────────── */}
      <div className="flex flex-col gap-1.5">
        <DimBar label="Metadata"  value={result.meta_score       ?? 5} />
        <DimBar label="Dev Rep"   value={result.dev_score        ?? 5} />
        <DimBar label="Community" value={result.community_score  ?? 5} />
        <DimBar label="Velocity"  value={result.velocity_score   ?? 5} />
      </div>

      {/* ── Key details ─────────────────────────────────────────────────────── */}
      <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11px]">
        {tg?.member_count !== undefined && (
          <>
            <span className="text-gray-500">TG Members</span>
            <span className="text-gray-300 font-mono">{tg.member_count.toLocaleString()}</span>
          </>
        )}
        {tg?.pre_launch_hours !== undefined && (
          <>
            <span className="text-gray-500">Pre-launch gap</span>
            <span className={`font-mono ${tg.pre_launch_hours > 1 ? 'text-green-400' : 'text-red-400'}`}>
              {tg.pre_launch_hours > 0 ? `${tg.pre_launch_hours.toFixed(1)}h before` : 'Same hour'}
            </span>
          </>
        )}
        {dev?.total_launches !== undefined && (
          <>
            <span className="text-gray-500">Dev launches</span>
            <span className="text-gray-300 font-mono">
              {dev.total_launches} ({dev.graduated_count ?? 0} graduated)
            </span>
          </>
        )}
        {dev?.wallet_age_days !== undefined && dev.wallet_age_days >= 0 && (
          <>
            <span className="text-gray-500">Wallet age</span>
            <span className={`font-mono ${dev.wallet_age_days < 1 ? 'text-red-400' : dev.wallet_age_days < 7 ? 'text-amber-400' : 'text-gray-300'}`}>
              {dev.wallet_age_days < 1
                ? `${(dev.wallet_age_days * 24).toFixed(0)}h`
                : `${dev.wallet_age_days.toFixed(0)}d`}
            </span>
          </>
        )}
        {vel?.diversity_ratio !== undefined && (
          <>
            <span className="text-gray-500">Buyer diversity</span>
            <span className={`font-mono ${vel.diversity_ratio > 0.7 ? 'text-green-400' : vel.diversity_ratio < 0.3 ? 'text-red-400' : 'text-amber-400'}`}>
              {(vel.diversity_ratio * 100).toFixed(0)}%
            </span>
          </>
        )}
        {vel?.sol_per_min !== undefined && (
          <>
            <span className="text-gray-500">Fill rate</span>
            <span className="text-gray-300 font-mono">{vel.sol_per_min.toFixed(2)} SOL/min</span>
          </>
        )}
      </div>

      {/* ── Flags ──────────────────────────────────────────────────────────── */}
      {result.flags && result.flags.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {result.flags.map(flag => (
            <span
              key={flag}
              className={`text-[9px] px-1.5 py-0.5 rounded border font-mono ${FLAG_STYLES[flag] ?? 'bg-gray-700/40 text-gray-400 border-gray-600'}`}
            >
              {flag.replace(/_/g, ' ')}
            </span>
          ))}
        </div>
      )}

    </div>
  );
}
