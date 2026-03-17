/**
 * learner.ts
 * ----------
 * Reads the localStorage feedback dataset and computes per-flag learned weights.
 *
 * Algorithm (naive Bayes-style):
 *   For each flag code, compute:
 *     rugRate = (times flag appeared AND outcome was bad) / (times flag appeared)
 *
 *   learnedMultiplier = clamp(rugRate / overallBadRate, 0.1, 3.0)
 *     → flag rug rate equals baseline → multiplier = 1.0 (no change)
 *     → flag rug rate much higher     → multiplier > 1.0 (increase weight)
 *     → flag rug rate much lower      → multiplier < 1.0 (decrease weight)
 *
 * Minimum 5 labeled samples per flag before we trust its rate.
 * Training runs automatically whenever a new outcome is recorded.
 */

import { loadFeedback } from './feedback';

// ── Types ─────────────────────────────────────────────────────────────────

export interface FlagStat {
  code: string;
  total: number;         // times flag appeared in labeled data
  badOutcomes: number;   // times flag appeared AND outcome was rugged/collapsed
  rugRate: number;       // 0–1
  learnedMultiplier: number; // scaling factor for base severity weight
}

export interface LearnedModel {
  flagStats: Record<string, FlagStat>;
  totalLabeled: number;   // all entries with a known outcome
  trainableCount: number; // entries that also have flag data (used for per-flag learning)
  overallBadRate: number; // fraction of labeled outcomes that were rugged/collapsed
  trainedAt: number;      // unix ms
}

// ── Constants ─────────────────────────────────────────────────────────────

const MODEL_STORAGE_KEY = 'ai_engine_learned_model_v1';
/** Minimum flag occurrences before we trust the computed rug rate */
const MIN_FLAG_SAMPLES = 5;

// ── In-memory cache ───────────────────────────────────────────────────────
// undefined = not yet read; null = not in storage; LearnedModel = cached
let modelCache: LearnedModel | null | undefined = undefined;

// ── Public API ────────────────────────────────────────────────────────────

/**
 * Read all labeled feedback, compute per-flag stats, persist to localStorage.
 * Called automatically by recordOutcome() each time a new outcome is saved.
 */
export function trainModel(): LearnedModel {
  const allEntries = loadFeedback();
  const labeled = allEntries.filter((e) => e.outcome !== 'unknown');
  const trainable = labeled.filter((e) => e.flagCodes !== undefined);

  const flagStats: Record<string, FlagStat> = {};
  let badCount = 0;

  // Count overall bad outcomes
  for (const entry of labeled) {
    if (entry.outcome === 'rugged' || entry.outcome === 'collapsed') badCount++;
  }
  const overallBadRate = labeled.length > 0 ? badCount / labeled.length : 0.5;

  // Per-flag stats (only from entries that have flag data)
  for (const entry of trainable) {
    const isBad = entry.outcome === 'rugged' || entry.outcome === 'collapsed';
    for (const code of entry.flagCodes!) {
      if (!flagStats[code]) {
        flagStats[code] = { code, total: 0, badOutcomes: 0, rugRate: 0, learnedMultiplier: 1.0 };
      }
      flagStats[code].total++;
      if (isBad) flagStats[code].badOutcomes++;
    }
  }

  // Compute rug rates and learned multipliers
  for (const stat of Object.values(flagStats)) {
    stat.rugRate = stat.total > 0 ? stat.badOutcomes / stat.total : 0;
    if (stat.total >= MIN_FLAG_SAMPLES) {
      // Normalise relative to baseline: multiplier = 1.0 means "average predictive power"
      const base = overallBadRate > 0 ? stat.rugRate / overallBadRate : 1.0;
      stat.learnedMultiplier = Math.max(0.1, Math.min(3.0, base));
    }
    // else learnedMultiplier stays 1.0 — insufficient data to adjust
  }

  const model: LearnedModel = {
    flagStats,
    totalLabeled: labeled.length,
    trainableCount: trainable.length,
    overallBadRate,
    trainedAt: Date.now(),
  };

  localStorage.setItem(MODEL_STORAGE_KEY, JSON.stringify(model));
  modelCache = model;
  return model;
}

/** Load the most recently trained model. Returns null if never trained. */
export function loadLearnedModel(): LearnedModel | null {
  if (modelCache !== undefined) return modelCache;
  try {
    const raw = localStorage.getItem(MODEL_STORAGE_KEY);
    modelCache = raw ? (JSON.parse(raw) as LearnedModel) : null;
    return modelCache;
  } catch {
    return null;
  }
}

/** Call after recording a new outcome so the next scoreToken() uses fresh weights. */
export function invalidateModelCache(): void {
  modelCache = undefined;
}

/**
 * Dynamic model version string.
 * - No training data → '1.0.0-rules'
 * - Training data exists → '1.1.0-trained-{N}' where N = labeled sample count
 */
export function getModelVersion(): string {
  const model = loadLearnedModel();
  if (!model || model.totalLabeled < MIN_FLAG_SAMPLES) return '1.0.0-rules';
  return `1.1.0-trained-${model.totalLabeled}`;
}

/**
 * Confidence boost based on how many historical examples with the same dominant
 * flags we've seen. More similar examples → higher scorer confidence.
 *
 * @param activeFlagCodes  The flag codes fired on the coin being scored now.
 * @returns 0–20 point bonus to add to confidenceScore.
 */
export function getSimilarityBoost(activeFlagCodes: string[]): number {
  if (activeFlagCodes.length === 0) return 0;
  const model = loadLearnedModel();
  if (!model) return 0;

  // Sum up how many training samples had each active flag, capped per flag
  let boost = 0;
  for (const code of activeFlagCodes) {
    const stat = model.flagStats[code];
    if (stat && stat.total >= MIN_FLAG_SAMPLES) {
      boost += Math.min(5, Math.floor(stat.total / 5));
    }
  }
  return Math.min(20, boost);
}
