import type { RiskScores, RiskFlag, EngineFeatures, ExplanationResult } from './types';

const DISCLAIMER =
  'This analysis is experimental research only and is not financial advice. ' +
  'Memecoins and crypto assets are extremely risky and can go to zero. ' +
  'Scores are based on on-chain heuristics and do not guarantee any future outcome. ' +
  'Always do your own research. Never trade with money you cannot afford to lose.';

// ── Template-based explanation ────────────────────────────────────────────

export function buildExplanation(
  scores: RiskScores,
  flags: RiskFlag[],
  feats: EngineFeatures,
): ExplanationResult {
  const positiveSignals: string[] = [];
  const negativeSignals: string[] = [];

  // Positive signals
  if (feats.mintAuthorityActive === false) positiveSignals.push('Mint authority revoked — no new tokens can be created.');
  if (feats.freezeAuthorityActive === false) positiveSignals.push('Freeze authority revoked — holders cannot be locked out.');
  if (feats.lpLocked === true) positiveSignals.push('Liquidity pool is locked — harder to LP rug.');
  if (feats.isGraduated) positiveSignals.push('Graduated to Raydium — survived the bonding curve.');
  if (feats.devHoldPct !== null && feats.devHoldPct < 5) positiveSignals.push(`Low dev holdings (${feats.devHoldPct.toFixed(1)}%) — reduced dump risk.`);
  if (feats.top10HolderPct !== null && feats.top10HolderPct < 35) positiveSignals.push('Healthy holder distribution — supply not overly concentrated.');
  if (feats.hasTwitter || feats.hasTelegram) positiveSignals.push('Social presence detected — some community accountability.');
  if (feats.dexBoostActive === true) positiveSignals.push('Team paid for DexScreener boost — signals active project investment.');

  // Negative signals from flags
  flags.forEach(f => {
    if (f.severity === 'critical' || f.severity === 'high') {
      negativeSignals.push(f.label);
    }
  });

  // Summary sentence
  let summary: string;
  const { rugPullProbability: rugProb, collapseRiskProbability: collapseProb, overallRiskScore } = scores;

  if (rugProb > 0.7 || overallRiskScore > 80) {
    summary = 'This token exhibits multiple structural patterns frequently observed before rug pulls on pump.fun.';
  } else if (rugProb > 0.4 || overallRiskScore > 55) {
    summary = 'This token shows elevated structural risk compared to healthier pump.fun launches.';
  } else if (scores.confidenceScore < 40) {
    summary = 'Insufficient on-chain data loaded yet. Score is based on launch data only — analysis will improve as data arrives.';
  } else {
    summary = 'No strong rug-pull patterns detected in the available data. All memecoins remain highly speculative.';
  }

  // Suppress unused variable warning
  void collapseProb;

  const rationale = [
    `Overall risk score: ${overallRiskScore}/100 (higher = more risky).`,
    `Estimated rug-pull probability: ${(rugProb * 100).toFixed(0)}%.`,
    `Estimated collapse probability: ${(scores.collapseRiskProbability * 100).toFixed(0)}%.`,
    `Data completeness: ${scores.confidenceScore}% — ${scores.confidenceScore < 50 ? 'select coin to load full on-chain analysis.' : 'on-chain data loaded.'}`,
  ];

  return {
    summary,
    rationale,
    positiveSignals,
    negativeSignals,
    disclaimer: DISCLAIMER,
  };
}

// ── Optional: Ollama local LLM enhancement ────────────────────────────────
// Ollama runs at http://localhost:11434 — no API key, completely free.
// Install: https://ollama.com  then: ollama pull llama3.2
// If Ollama is not running this function returns null and we use templates.

export async function enrichWithOllama(
  templateResult: ExplanationResult,
  scores: RiskScores,
  flags: RiskFlag[],
): Promise<ExplanationResult | null> {
  const OLLAMA_URL = 'http://localhost:11434/api/generate';

  const prompt = `You are a crypto risk analyst. Summarize this pump.fun memecoin risk analysis in 2-3 sentences.
Be factual, reference specific risks, and end with a disclaimer that this is not financial advice.

Risk score: ${scores.overallRiskScore}/100
Category: ${scores.overallRiskScore > 75 ? 'High Risk' : scores.overallRiskScore > 50 ? 'Medium Risk' : 'Lower Risk'}
Key flags: ${flags.slice(0, 3).map(f => f.label).join(', ') || 'None detected'}
Positive signals: ${templateResult.positiveSignals.slice(0, 2).join(', ') || 'None'}

Write 2-3 sentences only. No bullet points. Start directly with the analysis.`;

  try {
    const res = await fetch(OLLAMA_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'llama3.2',
        prompt,
        stream: false,
        options: { temperature: 0.3, num_predict: 150 },
      }),
      signal: AbortSignal.timeout(8_000),
    });

    if (!res.ok) return null;
    const data = await res.json();
    const ollamaSummary = data?.response?.trim();

    if (!ollamaSummary) return null;

    return {
      ...templateResult,
      summary: ollamaSummary,
    };
  } catch {
    return null; // Ollama not running — use template silently
  }
}
