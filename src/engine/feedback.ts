import type { RiskResult, RiskCategory } from './types';
import { trainModel, invalidateModelCache } from './learner';

export type OutcomeLabel = 'rugged' | 'collapsed' | 'held' | 'pumped' | 'unknown';

export interface FeedbackEntry {
  mintAddress: string;
  coinName: string;
  predictedCategory: RiskCategory;
  riskScore: number;
  confidenceScore: number;
  analysisTimestamp: number;
  outcomeTimestamp: number | null;
  outcome: OutcomeLabel;
  outcomeNotes: string;
  modelVersion: string;
  /** Flag codes that fired when this coin was analyzed — used for per-flag learning */
  flagCodes?: string[];
}

const STORAGE_KEY = 'ai_engine_feedback_v1';

export function logAnalysis(result: RiskResult, coinName: string): void {
  const entries = loadFeedback();
  // Avoid duplicates — update if already exists
  const idx = entries.findIndex(e => e.mintAddress === result.mintAddress);
  const entry: FeedbackEntry = {
    mintAddress: result.mintAddress,
    coinName,
    predictedCategory: result.category,
    riskScore: result.scores.overallRiskScore,
    confidenceScore: result.scores.confidenceScore,
    analysisTimestamp: result.generatedAt,
    outcomeTimestamp: null,
    outcome: 'unknown',
    outcomeNotes: '',
    modelVersion: result.modelVersion,
    flagCodes: result.flags.map(f => f.code),
  };
  if (idx >= 0) {
    entries[idx] = { ...entries[idx], ...entry, outcome: entries[idx].outcome };
  } else {
    entries.push(entry);
  }
  // Keep last 500 entries
  const trimmed = entries.slice(-500);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
}

export function recordOutcome(
  mintAddress: string,
  outcome: OutcomeLabel,
  notes = '',
  coinName = '',
  riskScore = -1,
): void {
  const entries = loadFeedback();
  const idx = entries.findIndex(e => e.mintAddress === mintAddress);
  if (idx >= 0) {
    entries[idx].outcome = outcome;
    entries[idx].outcomeNotes = notes;
    entries[idx].outcomeTimestamp = Date.now();
  } else {
    // Create a minimal entry so outcomes recorded without a prior analysis are saved
    entries.push({
      mintAddress,
      coinName,
      predictedCategory: 'insufficient_data',
      riskScore,
      confidenceScore: 0,
      analysisTimestamp: Date.now(),
      outcomeTimestamp: Date.now(),
      outcome,
      outcomeNotes: notes,
      modelVersion: 'manual',
    });
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(-500)));
  // Retrain with the new outcome so the next scoreToken() uses updated weights
  invalidateModelCache();
  trainModel();
}

/** Returns the last N entries that have a known outcome, newest first. */
export function getRecentOutcomes(limit = 5): FeedbackEntry[] {
  return loadFeedback()
    .filter(e => e.outcome !== 'unknown')
    .sort((a, b) => (b.outcomeTimestamp ?? 0) - (a.outcomeTimestamp ?? 0))
    .slice(0, limit);
}

/**
 * Was the model's prediction correct for this entry?
 * Correct = high risk score predicted AND outcome was bad (rugged/collapsed)
 *         = low risk score predicted AND outcome was good (held/pumped)
 */
export function wasModelCorrect(entry: FeedbackEntry): boolean | null {
  if (entry.outcome === 'unknown' || entry.riskScore < 0) return null;
  const predictedBad = entry.riskScore >= 60;
  const actuallyBad  = entry.outcome === 'rugged' || entry.outcome === 'collapsed';
  return predictedBad === actuallyBad;
}

export function loadFeedback(): FeedbackEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function getFeedbackStats() {
  const entries = loadFeedback();
  const withOutcomes = entries.filter(e => e.outcome !== 'unknown');
  const correctHighRisk = withOutcomes.filter(
    e => e.riskScore > 60 && (e.outcome === 'rugged' || e.outcome === 'collapsed')
  ).length;
  const totalHighRisk = withOutcomes.filter(e => e.riskScore > 60).length;

  return {
    totalAnalyzed: entries.length,
    withOutcomes: withOutcomes.length,
    highRiskAccuracy: totalHighRisk > 0
      ? Math.round((correctHighRisk / totalHighRisk) * 100)
      : null,
  };
}
