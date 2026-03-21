/**
 * backendService.ts
 * -----------------
 * HTTP client for the local FastAPI ML backend.
 *
 * If the backend is not running, all functions return null/false gracefully.
 * The frontend rule-based engine is always the fallback.
 *
 * Backend URL: VITE_BACKEND_URL env var, default http://localhost:8000
 */

import type { FeedbackEntry } from '../engine/feedback';
import type { EngineFeatures } from '../engine/types';

const BACKEND =
  (import.meta.env.VITE_BACKEND_URL as string | undefined) ?? 'http://localhost:8000';

const TIMEOUT = 5_000; // ms

function fetchWithTimeout(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT) });
}

// ── ML circuit breaker ─────────────────────────────────────────────────────
// After 3 consecutive non-OK responses from /api/predict, back off for 5 min.
// This suppresses repeated 503 console spam when the model isn't trained yet.

const ML_BACKOFF_MS = 5 * 60_000; // 5 minutes
let mlFailCount   = 0;
let mlNextRetryAt = 0;

function mlCircuitOpen(): boolean {
  if (mlNextRetryAt > 0 && Date.now() < mlNextRetryAt) return true; // still in backoff
  return false;
}

function onMlSuccess() { mlFailCount = 0; mlNextRetryAt = 0; }
function onMlFailure() {
  mlFailCount++;
  if (mlFailCount >= 3) mlNextRetryAt = Date.now() + ML_BACKOFF_MS;
}

// ── Helpers ────────────────────────────────────────────────────────────────

/** Convert camelCase EngineFeatures to snake_case for the Python backend. */
function featuresToSnake(f: EngineFeatures): Record<string, unknown> {
  return {
    mint_authority_active:      f.mintAuthorityActive,
    freeze_authority_active:    f.freezeAuthorityActive,
    lp_locked:                  f.lpLocked,
    lp_owned_by_dev:            f.lpOwnedByDev,
    top10_holder_pct:           f.top10HolderPct,
    dev_hold_pct:               f.devHoldPct,
    holder_count:               f.holderCount,
    dev_dump_pct_24h:           f.devDumpPct24h,
    liquidity_removed_pct_24h:  f.liquidityRemovedPct24h,
    age_minutes:                f.ageMinutes,
    market_cap_usd:             f.marketCapUsd,
    volume_5m:                  f.volume5m,
    bot_volume_ratio:           f.botVolumeRatio,
    time_to_ath_minutes:        f.timeToAthMinutes,
    max_drawdown_1h:            f.maxDrawdown1h,
    holder_growth_24h:          f.holderGrowth24h,
    volatility_1h:              f.volatility1h,
    has_twitter:                f.hasTwitter,
    has_telegram:               f.hasTelegram,
    has_website:                f.hasWebsite,
    reply_count:                f.replyCount,
    is_graduated:               f.isGraduated,
    is_king_of_hill:            f.isKingOfHill,
    initial_buy_sol:            f.initialBuySol,
    v_sol_reserves:             f.vSolReserves,
    v_token_reserves:           f.vTokenReserves,
    dex_boost_active:           f.dexBoostActive,
    prior_launch_max_mcap:      f.priorLaunchMaxMcap,
  };
}

// ── Public API ─────────────────────────────────────────────────────────────

export interface MLPrediction {
  mintAddress:              string;
  rugProbability:           number;  // 0–1
  collapseRiskProbability:  number;  // 0–1
  sustainabilityScore:      number;  // 0–1
  overallRiskScore:         number;  // 0–100
  modelVersion:             string;
  confidence:               number;  // 0–1
  trainingSamples:          number;
  featureImportance?:       Record<string, number>;
}

export interface BackendModelStatus {
  isTrained:          boolean;
  modelVersion:       string;
  trainingSamples:    number;
  labeledSamples:     number;
  badOutcomeRate:     number;
  lastTrainedAt:      string | null;
  featureImportance:  Record<string, number> | null;
  accuracyEstimate:   number | null;
}

/** Returns true if the backend is reachable. */
export async function checkBackendHealth(): Promise<boolean> {
  try {
    const res = await fetchWithTimeout(`${BACKEND}/api/health`);
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Push all feedback entries from localStorage to the backend for persistent
 * storage.  Entries without `features` data will be stored but won't
 * contribute to ML training until features are attached.
 */
export async function syncFeedbackToBackend(entries: FeedbackEntry[]): Promise<boolean> {
  if (entries.length === 0) return true;
  try {
    const payload = {
      entries: entries.map((e) => ({
        mint_address:       e.mintAddress,
        coin_name:          e.coinName,
        predicted_category: e.predictedCategory,
        risk_score:         e.riskScore,
        confidence_score:   e.confidenceScore,
        analysis_timestamp: e.analysisTimestamp,
        outcome_timestamp:  e.outcomeTimestamp ?? null,
        outcome:            e.outcome,
        outcome_notes:      e.outcomeNotes,
        model_version:      e.modelVersion,
        flag_codes:         e.flagCodes ?? [],
        source:             'frontend',
        // features is not stored on FeedbackEntry in the current frontend schema;
        // the backend will accept null and skip the row for ML training.
        features:           null,
      })),
    };
    const res = await fetchWithTimeout(`${BACKEND}/api/feedback/batch`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(payload),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Send a completed analysis (features + result) to the backend for storage.
 * This is what allows the ML model to train — features are stored alongside labels.
 * Fire-and-forget: errors are silently swallowed.
 */
export async function reportAnalysisToBackend(
  mintAddress: string,
  coinName: string,
  feats: EngineFeatures,
  riskScore: number,
  confidenceScore: number,
  predictedCategory: string,
  modelVersion: string,
  flagCodes: string[],
  knownOutcome: string = 'unknown',
): Promise<void> {
  try {
    await fetchWithTimeout(`${BACKEND}/api/feedback`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({
        mint_address:       mintAddress,
        coin_name:          coinName,
        predicted_category: predictedCategory,
        risk_score:         riskScore,
        confidence_score:   confidenceScore,
        analysis_timestamp: Date.now(),
        outcome:            knownOutcome,
        outcome_notes:      '',
        model_version:      modelVersion,
        flag_codes:         flagCodes,
        features:           featuresToSnake(feats),
        source:             'frontend',
      }),
    });
  } catch {
    // Backend not running — silently ignore
  }
}

/** Get an ML prediction for a set of already-enriched features. */
export async function getMLPrediction(
  mintAddress: string,
  feats: EngineFeatures,
): Promise<MLPrediction | null> {
  if (mlCircuitOpen()) return null; // in backoff — skip silently
  try {
    const res = await fetchWithTimeout(`${BACKEND}/api/predict`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({
        mint_address: mintAddress,
        features:     featuresToSnake(feats),
      }),
    });
    if (!res.ok) { onMlFailure(); return null; }
    const data = await res.json();
    onMlSuccess();
    return {
      mintAddress:             data.mint_address,
      rugProbability:          data.rug_probability,
      collapseRiskProbability: data.collapse_probability ?? data.rug_probability,
      sustainabilityScore:     data.sustainability_score,
      overallRiskScore:        data.overall_risk_score,
      modelVersion:            data.model_version,
      confidence:              data.confidence,
      trainingSamples:         data.training_samples,
      featureImportance:       data.feature_importance ?? undefined,
    };
  } catch {
    return null;
  }
}

/** Trigger a retrain on the backend. Returns updated status or null on failure. */
export async function triggerBackendTrain(): Promise<BackendModelStatus | null> {
  try {
    const res = await fetchWithTimeout(`${BACKEND}/api/model/train`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res.ok) return null;
    const data = await res.json();
    return snakeToStatus(data);
  } catch {
    return null;
  }
}

/** Get backend model status without triggering a retrain. */
export async function getBackendModelStatus(): Promise<BackendModelStatus | null> {
  try {
    const res = await fetchWithTimeout(`${BACKEND}/api/model/status`);
    if (!res.ok) return null;
    const data = await res.json();
    return snakeToStatus(data);
  } catch {
    return null;
  }
}

// ── Private helpers ────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function snakeToStatus(data: any): BackendModelStatus {
  return {
    isTrained:         data.is_trained,
    modelVersion:      data.model_version,
    trainingSamples:   data.training_samples,
    labeledSamples:    data.labeled_samples,
    badOutcomeRate:    data.bad_outcome_rate,
    lastTrainedAt:     data.last_trained_at ?? null,
    featureImportance: data.feature_importance ?? null,
    accuracyEstimate:  data.accuracy_estimate ?? null,
  };
}
