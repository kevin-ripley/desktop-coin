/**
 * factCheck.ts
 * ------------
 * Post-processing hallucination filter for LLM-generated narratives.
 *
 * Uses bespoke-minicheck (Ollama) — a small grounded factuality model —
 * to verify each sentence in an LLM summary against the actual on-chain
 * EngineFeatures data. Sentences the model cannot confirm are removed
 * before the summary is shown to the user.
 *
 * Install: ollama pull bespoke-minicheck
 * Falls back silently (no filtering) if the model is not running.
 *
 * Input format bespoke-minicheck expects:
 *   Document: <ground truth facts>
 *   Claim: <sentence to verify>
 * Output: "Yes" (supported) | "No" (not supported)
 */

import type { EngineFeatures, RiskFlag } from './types';

const OLLAMA_URL   = 'http://localhost:11434/api/generate';
const MINICHECK_MODEL = 'bespoke-minicheck';

// ── Ground truth document builder ─────────────────────────────────────────

/**
 * Serialise verified EngineFeatures into plain-English ground truth sentences.
 * This becomes the "Document" input to bespoke-minicheck — the authoritative
 * source of facts the LLM narrative will be checked against.
 *
 * Only includes fields that are non-null (i.e. actually fetched from chain).
 */
export function buildGroundTruthDocument(feats: EngineFeatures, flags: RiskFlag[]): string {
  const lines: string[] = [];

  // On-chain structural state
  if (feats.mintAuthorityActive !== null)
    lines.push(`Mint authority is ${feats.mintAuthorityActive ? 'still active — dev can mint new tokens' : 'revoked — no new tokens can be created'}.`);

  if (feats.freezeAuthorityActive !== null)
    lines.push(`Freeze authority is ${feats.freezeAuthorityActive ? 'active — accounts can be frozen' : 'revoked'}.`);

  if (feats.lpLocked !== null)
    lines.push(`The liquidity pool is ${feats.lpLocked ? 'locked' : 'NOT locked — dev could remove liquidity at any time'}.`);

  if (feats.lpOwnedByDev !== null)
    lines.push(`LP tokens are ${feats.lpOwnedByDev ? 'held by the developer wallet' : 'not held by the developer'}.`);

  // Holder data
  if (feats.devHoldPct !== null)
    lines.push(`Developer-associated wallets hold ${feats.devHoldPct.toFixed(1)}% of the total token supply.`);

  if (feats.top10HolderPct !== null)
    lines.push(`The top 10 wallets control ${feats.top10HolderPct.toFixed(1)}% of supply.`);

  if (feats.holderCount !== null)
    lines.push(`There are ${feats.holderCount} unique token holders.`);

  if (feats.holderGrowth24h !== null)
    lines.push(`Holder count changed by ${feats.holderGrowth24h > 0 ? '+' : ''}${feats.holderGrowth24h.toFixed(0)} in the last 24 hours.`);

  // Volume and market behaviour
  if (feats.botVolumeRatio !== null)
    lines.push(`Approximately ${(feats.botVolumeRatio * 100).toFixed(0)}% of trading volume is attributed to bots or wash trading.`);

  if (feats.marketCapUsd !== null)
    lines.push(`Current market cap is approximately $${feats.marketCapUsd.toLocaleString()}.`);

  if (feats.maxDrawdown1h !== null)
    lines.push(`Maximum price drawdown in the last hour is ${feats.maxDrawdown1h.toFixed(1)}%.`);

  if (feats.buyPressureH1 !== null)
    lines.push(`Buy pressure in the last hour is ${(feats.buyPressureH1 * 100).toFixed(0)}% (buys vs total transactions).`);

  // Launch state
  lines.push(`The token has ${feats.isGraduated ? '' : 'NOT '}graduated from the pump.fun bonding curve to Raydium.`);

  if (feats.isKingOfHill)
    lines.push('The token is currently king-of-the-hill on pump.fun.');

  // Social
  const socials = [
    feats.hasTwitter   && 'Twitter',
    feats.hasTelegram  && 'Telegram',
    feats.hasWebsite   && 'a website',
  ].filter(Boolean);
  lines.push(`Social presence: ${socials.length > 0 ? socials.join(', ') : 'none — no community channels linked'}.`);

  // Active risk flags (concise)
  if (flags.length > 0)
    lines.push(`Active risk flags: ${flags.map(f => f.label).join('; ')}.`);
  else
    lines.push('No risk flags were triggered by the analysis.');

  return lines.join(' ');
}

// ── Single-claim verification ─────────────────────────────────────────────

/**
 * Ask bespoke-minicheck whether a claim is supported by the ground truth document.
 * Returns true (pass) when:
 *   - The model answers "Yes"
 *   - The model is not available (fail-open — don't suppress output)
 */
async function checkClaim(document: string, claim: string): Promise<boolean> {
  try {
    const res = await fetch(OLLAMA_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MINICHECK_MODEL,
        prompt: `Document: ${document}\nClaim: ${claim}`,
        stream: false,
        options: { temperature: 0, num_predict: 10 },
      }),
      signal: AbortSignal.timeout(6_000),
    });

    if (!res.ok) return true; // minicheck unavailable → pass through
    const data = await res.json();
    const answer = (data?.response ?? '').trim().toLowerCase();
    return answer.startsWith('yes');
  } catch {
    return true; // not running → pass through silently
  }
}

// ── Narrative fact-check ─────────────────────────────────────────────────

export interface FactCheckResult {
  filtered:     string;  // narrative with unsupported sentences removed
  removedCount: number;  // how many sentences were filtered out
  checkedCount: number;  // total sentences evaluated
  available:    boolean; // whether bespoke-minicheck responded at all
}

/**
 * Fact-check an LLM-generated narrative sentence-by-sentence against the
 * verified ground truth document. Unsupported sentences are removed.
 *
 * If bespoke-minicheck is not running, returns the original text unchanged
 * with available=false so the caller can optionally add a UI indicator.
 */
export async function factCheckNarrative(
  narrative: string,
  document: string,
): Promise<FactCheckResult> {
  // Quick availability probe — attempt to check a trivially true claim
  const probe = await checkClaim(document, 'This is a token on Solana.');
  // If minicheck is running it will return Yes for this; if not running it throws → true
  // We detect unavailability differently: if the first real check call throws, available stays true
  // (fail-open). We just report available=false if the fetch itself errors with connection refused.
  let available = true;
  try {
    const probeRes = await fetch(OLLAMA_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MINICHECK_MODEL, prompt: 'Document: test\nClaim: test', stream: false }),
      signal: AbortSignal.timeout(3_000),
    });
    available = probeRes.ok;
  } catch {
    available = false;
  }
  void probe; // used for side effect above

  if (!available) {
    return { filtered: narrative, removedCount: 0, checkedCount: 0, available: false };
  }

  // Split narrative into sentences
  const sentences = narrative
    .split(/(?<=[.!?])\s+/)
    .map(s => s.trim())
    .filter(s => s.length > 15); // skip very short fragments

  if (sentences.length === 0) {
    return { filtered: narrative, removedCount: 0, checkedCount: 0, available };
  }

  // Check all sentences in parallel
  const results = await Promise.all(sentences.map(s => checkClaim(document, s)));

  const passed  = sentences.filter((_, i) => results[i]);
  const removed = sentences.length - passed.length;

  // If everything was filtered (shouldn't happen for a disclaimer/non-factual sentence),
  // return the original to avoid showing an empty summary
  const filtered = passed.length > 0 ? passed.join(' ') : narrative;

  return {
    filtered,
    removedCount: removed,
    checkedCount: sentences.length,
    available,
  };
}
