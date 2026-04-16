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
  let agePenalty = 0;
  if (feats.ageMinutes < 2)  agePenalty = 12;
  else if (feats.ageMinutes < 10) agePenalty = 6;

  // ── Market cap context ────────────────────────────────────────────────────
  // Sub-$5k MC = almost certainly still farm stage or dead; >$500k with LP = real
  let mcPenalty = 0;
  if (feats.marketCapUsd !== null && feats.marketCapUsd < 5_000 && !feats.isGraduated) mcPenalty = 10;

  // ── Holder growth signal ─────────────────────────────────────────────────
  let holderGrowthBonus = 0;
  if (feats.holderGrowth24h !== null && feats.holderGrowth24h > 20) holderGrowthBonus = 8;
  else if (feats.holderGrowth24h !== null && feats.holderGrowth24h > 5)  holderGrowthBonus = 4;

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
  if (feats.dexBoostActive === true) positiveReduction += 8;
  positiveReduction += holderGrowthBonus;

  const overallRisk = Math.min(100, Math.max(0,
    50 + riskFromFlags + agePenalty + mcPenalty - positiveReduction
  ));

  // ── Derived probabilities (independent signals, not derived from overallRisk) ─
  //
  // Rug Prob — intentional malicious exit by dev/team
  let rugScore = 0;
  if (feats.mintAuthorityActive === true)           rugScore += 28;
  if (feats.freezeAuthorityActive === true)         rugScore += 18;
  if (feats.lpLocked === false)                     rugScore += 20;
  if (feats.lpOwnedByDev === true)                  rugScore += 22;
  if (feats.devHoldPct !== null && feats.devHoldPct > 10)  rugScore += 15;
  if (feats.devHoldPct !== null && feats.devHoldPct > 20)  rugScore += 10; // extra
  if (flags.some(f => f.code === 'CLUSTER_CONCENTRATED'))  rugScore += 15;
  if (flags.some(f => f.code === 'DEV_EXIT_SIGNAL'))       rugScore += 20;
  // Reduce if dev hold is verifiably low or LP is locked
  if (feats.devHoldPct !== null && feats.devHoldPct < 3)   rugScore -= 15;
  if (feats.lpLocked === true)                              rugScore -= 20;
  if (feats.mintAuthorityActive === false)                  rugScore -= 18;
  const rugPullProbability = Math.min(0.98, Math.max(0, rugScore) / 100);

  // Collapse Risk — organic price collapse signals (not necessarily malicious)
  let collapseScore = 0;
  if (flags.some(f => f.code === 'BOT_DOMINATED_VOLUME'))  collapseScore += 22;
  if (flags.some(f => f.code === 'LOW_HOLDER_COUNT'))      collapseScore += 18;
  if (flags.some(f => f.code === 'SNIPER_DOMINATED'))      collapseScore += 12;
  if (feats.top10HolderPct !== null && feats.top10HolderPct > 60) collapseScore += 18;
  else if (feats.top10HolderPct !== null && feats.top10HolderPct > 40) collapseScore += 8;
  if (!feats.hasTwitter && !feats.hasTelegram && !feats.hasWebsite) collapseScore += 12;
  if (feats.holderCount !== null && feats.holderCount < 30) collapseScore += 15;
  if (feats.maxDrawdown1h !== null && feats.maxDrawdown1h < -40)   collapseScore += 18;
  if (feats.buyPressureH1 !== null && feats.buyPressureH1 < 0.35)  collapseScore += 14;
  if (flags.some(f => f.code === 'HIGH_LAUNCH_VELOCITY'))          collapseScore += 12;
  if (flags.some(f => f.code === 'HIGH_VOLATILITY_1H'))            collapseScore += 10;
  // Reduce on positive signals
  if (feats.isGraduated)                                   collapseScore -= 15;
  if (feats.holderCount !== null && feats.holderCount > 300) collapseScore -= 12;
  if (feats.buyPressureH1 !== null && feats.buyPressureH1 > 0.6)  collapseScore -= 10;
  if (feats.isKingOfHill)                                  collapseScore -= 8;
  const collapseRiskProbability = Math.min(0.98, Math.max(0, collapseScore) / 100);

  // Sustainability — independent positive signal accumulation (not just 1 - collapse)
  let sustainScore = 0;
  if (feats.lpLocked === true)                             sustainScore += 25;
  if (feats.mintAuthorityActive === false)                 sustainScore += 18;
  if (feats.freezeAuthorityActive === false)               sustainScore += 10;
  if (feats.isGraduated)                                   sustainScore += 18;
  if (feats.isKingOfHill)                                  sustainScore += 8;
  if (feats.top10HolderPct !== null && feats.top10HolderPct < 35)  sustainScore += 12;
  if (feats.devHoldPct !== null && feats.devHoldPct < 5)            sustainScore += 14;
  if (feats.holderCount !== null && feats.holderCount > 200)        sustainScore += 10;
  if (feats.holderCount !== null && feats.holderCount > 500)        sustainScore += 8; // extra
  if (feats.hasTwitter)    sustainScore += 5;
  if (feats.hasTelegram)   sustainScore += 5;
  if (feats.hasWebsite)    sustainScore += 4;
  if (feats.replyCount > 20) sustainScore += 6;
  if (feats.buyPressureH1 !== null && feats.buyPressureH1 > 0.55) sustainScore += 8;
  if (feats.dexBoostActive === true) sustainScore += 6;
  const sustainabilityScore = Math.min(0.97, Math.max(0, sustainScore) / 100);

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
    devDumpPct24h: null, // populated by dexScreenerService enrichment
    liquidityRemovedPct24h: null, // populated by dexScreenerService LP cache

    // Behavioral
    ageMinutes: coin.age,
    marketCapUsd: coin.mc,
    volume5m: coin.volume5m,
    botVolumeRatio: null,
    timeToAthMinutes: null,
    maxDrawdown1h: null,
    holderGrowth24h: null,
    volatility1h: (() => {
      const prices = (coin.priceHistory ?? []).map(p => p.price).filter(p => p > 0);
      if (prices.length < 5) return null;
      const slice = prices.slice(-12);
      const logReturns: number[] = [];
      for (let i = 1; i < slice.length; i++) {
        logReturns.push(Math.log(slice[i] / slice[i - 1]));
      }
      if (logReturns.length === 0) return null;
      const mean = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
      const variance = logReturns.reduce((a, b) => a + (b - mean) ** 2, 0) / logReturns.length;
      return Math.sqrt(variance) * 100; // std dev of log returns as %
    })(),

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

    // Technical / multi-timeframe — populated by dexScreenerService
    priceChangeM5:  null,
    priceChangeH1:  null,
    priceChangeH6:  null,
    buyPressureH1:  null,
    volumeH1usd:    null,
    volumeH6usd:    null,

    // Research-derived signals — populated during enrichment
    // launchVelocityScore: MC/min during first 30 min (computed here from existing data)
    clusterConcentration: null,
    launchVelocityScore: coin.age > 0 && coin.age < 30 ? coin.mc / coin.age : null,
    devExitScore: null,
  };
}
