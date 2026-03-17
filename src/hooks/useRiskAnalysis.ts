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

export function useRiskAnalysis(selectedCoin: Coin | null) {
  const [result, setResult] = useState<RiskResult | null>(null);
  const [features, setFeatures] = useState<EngineFeatures | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!selectedCoin) { setResult(null); setFeatures(null); return; }

    setLoading(true);
    setError(null);
    setFeatures(null);

    (async () => {
      try {
        // Step 1: fast score from existing Coin data
        const fastFeats = coinToFeatures(selectedCoin);
        const fastResult = scoreToken(selectedCoin.address, fastFeats, 'fast');
        if (!cancelled) setResult(fastResult);

        // Step 2: enrich with Solana RPC on-chain data
        const fullFeats = await enrichFeaturesOnChain(selectedCoin.address, fastFeats);
        const fullResult = scoreToken(selectedCoin.address, fullFeats, 'full');
        if (!cancelled) setFeatures(fullFeats);

        // Step 3: optionally enrich summary with local Ollama LLM
        const ollamaResult = await enrichWithOllama(
          fullResult.explanation,
          fullResult.scores,
          fullResult.flags,
        );
        const finalResult: RiskResult = ollamaResult
          ? { ...fullResult, explanation: ollamaResult }
          : fullResult;

        if (!cancelled) {
          setResult(finalResult);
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

  return { result, features, loading, error };
}
