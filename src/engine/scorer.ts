import type { EngineFeatures, RiskResult, RiskScores, RiskCategory } from './types';
import { applyRugHeuristics } from './heuristics';
import { buildExplanation } from './explain';
import { loadLearnedModel, getSimilarityBoost, getModelVersion } from './learner';
import type { Coin } from '../App';

/** Base version — displayed when no training data exists yet */
export const MODEL_VERSION = '1.0.0-rules';

export function scoreToken(
  mintAddress: string,
  feats: EngineFeatures,
  dataCompleteness: 'fast' | 'full' = 'fast',
): RiskResult {
  const flags = applyRugHeuristics(feats);
  const learnedModel = loadLearnedModel();

  // ── Base score from flag severities (adjusted by learned multipliers) ────
  const severityWeights = { critical: 30, high: 15, medium: 8, low: 3 };
  const riskFromFlags = flags.reduce((sum, f) => {
    const base = severityWeights[f.severity];
    const multiplier = learnedModel?.flagStats[f.code]?.learnedMultiplier ?? 1.0;
    return sum + base * multiplier;
  }, 0);

  // ── Age signal ────────────────────────────────────────────────────────────
  // Fresh coins (< 2 min) are higher risk due to unknown behavior
  let agePenalty = 0;
  if (feats.ageMinutes < 2) agePenalty = 10;
  else if (feats.ageMinutes < 10) agePenalty = 5;

  // ── Positive factors reduce risk score ───────────────────────────────────
  let positiveReduction = 0;
  if (feats.mintAuthorityActive === false) positiveReduction += 15;
  if (feats.freezeAuthorityActive === false) positiveReduction += 8;
  if (feats.lpLocked === true) positiveReduction += 20;
  if (feats.isGraduated) positiveReduction += 10;
  if (feats.isKingOfHill) positiveReduction += 5;
  if (feats.hasTwitter) positiveReduction += 3;
  if (feats.hasTelegram) positiveReduction += 3;
  if (feats.hasWebsite) positiveReduction += 3;
  if (feats.replyCount > 20) positiveReduction += 5;
  if (feats.top10HolderPct !== null && feats.top10HolderPct < 35) positiveReduction += 10;
  if (feats.devHoldPct !== null && feats.devHoldPct < 5) positiveReduction += 12;
  if (feats.dexBoostActive === true) positiveReduction += 8; // paid DexScreener listing signals team investment

  const overallRisk = Math.min(100, Math.max(0,
    50 + riskFromFlags + agePenalty - positiveReduction
  ));

  // ── Derived probabilities ─────────────────────────────────────────────────
  const rugPullProbability = Math.min(1, (
    flags.filter(f => ['MINT_AUTH_ACTIVE', 'LP_DEV_CONTROLLED', 'RAPID_LP_WITHDRAWAL', 'DEV_DUMPING'].includes(f.code)).length * 0.25
  ));

  const collapseRiskProbability = Math.min(1, overallRisk / 100);
  const sustainabilityScore = Math.max(0, 1 - overallRisk / 100);

  // ── Confidence: how much data did we have? ────────────────────────────────
  // Low confidence = fast score from WS data only
  // High confidence = full score with Solana RPC holder data + trained model
  let confidenceScore = 30; // base for WS-only data
  if (feats.mintAuthorityActive !== null) confidenceScore += 20;
  if (feats.top10HolderPct !== null) confidenceScore += 20;
  if (feats.devHoldPct !== null) confidenceScore += 15;
  if (feats.lpLocked !== null) confidenceScore += 15;
  if (feats.holderCount !== null) confidenceScore += 5;
  // Bonus from historical pattern matching — grows as training data accumulates
  confidenceScore += getSimilarityBoost(flags.map(f => f.code));
  confidenceScore = Math.min(100, confidenceScore);

  // ── Category ──────────────────────────────────────────────────────────────
  let category: RiskCategory;
  if (rugPullProbability > 0.6 || overallRisk > 80) {
    category = 'likely_rug_or_severe_risk';
  } else if (overallRisk > 55) {
    category = 'high_collapse_risk';
  } else if (sustainabilityScore > 0.5 && overallRisk < 50) {
    category = 'potentially_sustainable';
  } else {
    category = 'insufficient_data';
  }

  const scores: RiskScores = {
    overallRiskScore: overallRisk,
    rugPullProbability,
    collapseRiskProbability,
    sustainabilityScore,
    confidenceScore,
  };

  const explanation = buildExplanation(scores, flags, feats);

  return {
    mintAddress,
    category,
    scores,
    flags,
    explanation,
    modelVersion: getModelVersion(),
    generatedAt: Date.now(),
    dataCompleteness,
  };
}

// ── Helper: derive EngineFeatures from a Coin object ─────────────────────
// Used for fast scoring (WS data only, before RPC calls complete).

export function coinToFeatures(coin: Coin): EngineFeatures {
  return {
    // On-chain structural — null until populated by onChain.ts
    mintAuthorityActive: null,
    freezeAuthorityActive: null,
    lpLocked: null,
    lpOwnedByDev: null,

    // Holder distribution — null until populated by onChain.ts
    top10HolderPct: coin.top10 === -1 ? null : coin.top10,
    devHoldPct: coin.devHold === -1 ? null : coin.devHold,
    holderCount: null,
    devDumpPct24h: null,
    liquidityRemovedPct24h: null,

    // Behavioral
    ageMinutes: coin.age,
    marketCapUsd: coin.mc,
    volume5m: coin.volume5m,
    botVolumeRatio: null,
    timeToAthMinutes: null,
    maxDrawdown1h: null,
    holderGrowth24h: null,
    volatility1h: null,

    // Social signals (from IPFS metadata, available after enrichment)
    hasTwitter: !!coin.twitter,
    hasTelegram: !!coin.telegram,
    hasWebsite: !!coin.website,
    replyCount: coin.replyCount ?? 0,

    // pump.fun launch signals
    isGraduated: coin.isGraduated ?? false,
    isKingOfHill: coin.isKingOfHill ?? false,
    initialBuySol: 0,  // populated from WS event if stored
    vSolReserves: coin.vSolReserves ?? 0,
    vTokenReserves: coin.vTokenReserves ?? 0,

    dexBoostActive: null,
    priorLaunchMaxMcap: null,
  };
}
