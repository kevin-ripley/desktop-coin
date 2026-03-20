/**
 * HypeScoreBadge.tsx
 * ------------------
 * Inline badge showing HypeGrade (S/A/B/C/D) in the scanner list.
 * Rendered immediately after the R## risk badge.
 *
 * Grades:
 *   S  bright green   — multiple strong positive signals
 *   A  green          — clear positive signals
 *   B  amber          — mixed signals, watch
 *   C  gray           — weak/neutral signals (default unknown)
 *   D  red            — active red flags
 *
 * Shows nothing (null) when grade is undefined (graceful degradation).
 */

import type { HypeGrade } from '../services/hypcApiService';

interface HypeScoreBadgeProps {
  grade:  HypeGrade | undefined;
  score?: number;
}

const GRADE_STYLES: Record<HypeGrade, string> = {
  S: 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40',
  A: 'bg-green-900/40  text-green-300  border border-green-800',
  B: 'bg-amber-900/40  text-amber-300  border border-amber-800',
  C: 'bg-gray-700/40   text-gray-400   border border-gray-600',
  D: 'bg-red-900/40    text-red-300    border border-red-800',
};

export default function HypeScoreBadge({ grade, score }: HypeScoreBadgeProps) {
  if (!grade) return null;

  const label  = score !== undefined ? `H:${grade}` : `H:${grade}`;
  const styles = GRADE_STYLES[grade] ?? GRADE_STYLES.C;

  return (
    <div
      className={`px-2 py-px text-[10px] rounded font-mono ${styles}`}
      title={score !== undefined ? `Hype Score: ${score.toFixed(0)}/100` : 'Hype Score'}
    >
      {label}
    </div>
  );
}
