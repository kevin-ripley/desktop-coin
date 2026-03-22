import { useEffect, useState } from 'react';
import type { Coin } from '../App';
import type { RiskResult, EngineFeatures } from '../engine/types';
import {
  scoreToken,
  coinToFeatures,
  enrichFeaturesOnChain,
  enrichWithOllama,
  logAnalysis,
} from '../engine';
import { enrichFeaturesFromDex } from '../services/dexScreenerService';
import {
  getMLPrediction,
  reportAnalysisToBackend,
  type MLPrediction,
} from '../services/backendService';
import { loadFeedback } from '../engine/feedback';
import {
  getRugGatePrediction,
  type RugGateResult,
} from '../services/strategyLabService';

/** Cache full analysis results for 5 minutes to avoid re-fetching on re-selection. */
const CACHE_TTL_MS = 5 * 60_000;
interface CachedAnalysis {
  result: RiskResult;
  features: EngineFeatures;
  rugGate: RugGateResult | null;
  ts: number;
}
const analysisCache = new Map<string, CachedAnalysis>();

/** Blend rule-based scores with ML prediction when backend has enough data. */
function blendWithML(base: RiskResult, ml: MLPrediction): RiskResult {
  // Only blend when ML has reasonable confidence (≥20 training samples = confidence > 0)
  if (ml.trainingSamples < 20) return base;

  // Weight: 60% ML, 40% rules — grows toward 80/20 at 200+ samples
  const mlWeight = Math.min(0.8, 0.4 + (ml.trainingSamples / 200) * 0.4);
  const rulesWeight = 1 - mlWeight;

  const blendedRisk = Math.round(
    ml.overallRiskScore * mlWeight + base.scores.overallRiskScore * rulesWeight,
  );
  const blendedRug = ml.rugProbability * mlWeight + base.scores.rugPullProbability * rulesWeight;
  const blendedSustain = ml.sustainabilityScore * mlWeight + base.scores.sustainabilityScore * rulesWeight;

  // Blend collapse independently — do NOT recalculate from blendedRisk (that
  // was the old formula; collapse is now its own independent signal group)
  const blendedCollapse =
    ml.collapseRiskProbability * mlWeight + base.scores.collapseRiskProbability * rulesWeight;

  return {
    ...base,
    modelVersion: ml.modelVersion,
    scores: {
      ...base.scores,
      overallRiskScore:        Math.min(100, Math.max(0, blendedRisk)),
      rugPullProbability:      Math.min(1, Math.max(0, blendedRug)),
      collapseRiskProbability: Math.min(1, Math.max(0, blendedCollapse)),
      sustainabilityScore:     Math.min(1, Math.max(0, blendedSustain)),
    },
  };
}

export function useRiskAnalysis(selectedCoin: Coin | null) {
  const [result,   setResult]   = useState<RiskResult | null>(null);
  const [features, setFeatures] = useState<EngineFeatures | null>(null);
  const [loading,  setLoading]  = useState(false);
  const [error,    setError]    = useState<string | null>(null);
  const [rugGate,  setRugGate]  = useState<RugGateResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!selectedCoin) { setResult(null); setFeatures(null); setRugGate(null); return; }

    // Serve from cache if recent enough — avoids re-fetching on coin re-selection
    const cached = analysisCache.get(selectedCoin.address);
    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      setResult(cached.result);
      setFeatures(cached.features);
      setRugGate(cached.rugGate);
      return;
    }

    setLoading(true);
    setError(null);
    setFeatures(null);
    setRugGate(null);

    (async () => {
      try {
        // Step 1: fast score from existing Coin data
        const fastFeats  = coinToFeatures(selectedCoin);
        const fastResult = scoreToken(selectedCoin.address, fastFeats, 'fast');
        if (!cancelled) setResult(fastResult);

        // Step 2: enrich with Solana RPC on-chain data
        const onChainFeats = await enrichFeaturesOnChain(
          selectedCoin.address,
          fastFeats,
          selectedCoin.raydiumPool,
        );

        // Step 2.5: enrich with DexScreener market data (includes holderGrowth24h proxy)
        const fullFeats = await enrichFeaturesFromDex(
          selectedCoin.address,
          onChainFeats,
          selectedCoin.symbol,
        );

        const fullResult = scoreToken(selectedCoin.address, fullFeats, 'full');
        if (!cancelled) setFeatures(fullFeats);

        // Step 3: optional Ollama LLM narrative enrichment + bespoke-minicheck fact-check
        const ollamaResult = await enrichWithOllama(
          fullResult.explanation,
          fullResult.scores,
          fullResult.flags,
          fullFeats,
        );
        let finalResult: RiskResult = ollamaResult
          ? { ...fullResult, explanation: ollamaResult }
          : fullResult;

        // Step 4: backend ML prediction + rug gate (in parallel, fire-and-forget report)
        const existingOutcome = loadFeedback()
          .find(e => e.mintAddress === selectedCoin.address)?.outcome ?? 'unknown';

        // reportAnalysisToBackend is fire-and-forget — don't block score display on it
        reportAnalysisToBackend(
          selectedCoin.address,
          selectedCoin.name,
          fullFeats,
          fullResult.scores.overallRiskScore,
          fullResult.scores.confidenceScore,
          fullResult.category,
          fullResult.modelVersion,
          fullResult.flags.map((f) => f.code),
          existingOutcome,
        );

        const [mlPred, rugGatePred] = await Promise.all([
          getMLPrediction(selectedCoin.address, fullFeats),
          getRugGatePrediction(selectedCoin.address, fullFeats),
        ]);

        if (mlPred) {
          finalResult = blendWithML(finalResult, mlPred);
        }

        if (!cancelled) {
          // Cache the completed analysis for 5 minutes
          analysisCache.set(selectedCoin.address, {
            result: finalResult,
            features: fullFeats,
            rugGate: rugGatePred,
            ts: Date.now(),
          });
          setResult(finalResult);
          setRugGate(rugGatePred);
          logAnalysis(finalResult, selectedCoin.name);
        }
      } catch (e: any) {
        if (!cancelled) {
          setError(e?.message ?? 'Analysis failed');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [selectedCoin?.address]);

  return { result, features, loading, error, rugGate };
}
