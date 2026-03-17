# AI Decision Engine — Implementation Guide
> **Phase 1 COMPLETE as of 2026-03-16.**
> Original design by Gemini; revised and fully implemented in the existing Vite + React codebase.
> For a quick current-state summary see `CLAUDE.md` at the project root.

---

## 0. CURRENT APPLICATION STATE

> All files below are **already built and working**. Do not recreate them.

### Core App Files

| File | What It Does |
|------|-------------|
| `src/App.tsx` | Main app. `Coin` interface (with `quickRiskScore`, `isManualLookup`). Scanner tab with HIGH CONFIDENCE / ALL COINS toggle. AI Lab with real engine stats + recent learnings. `generateAIAnalysis()` **removed** — replaced by engine. |
| `src/services/pumpFunService.ts` | pumpportal.fun WebSocket + IPFS metadata + CoinGecko SOL price. |
| `src/services/tokenLookupService.ts` | CA paste lookup. DexScreener primary → Solana RPC fallback. Browser-safe (no Node Buffer). |
| `src/hooks/usePumpFunCoins.ts` | Live coin feed. Fast-scores each coin on WS arrival, sets `quickRiskScore`. |
| `src/solana/connection.ts` | Solana `Connection`. Reads `VITE_SOLANA_CLUSTER` / `VITE_RPC_ENDPOINT`. For wallet only — do not use in token lookups. |
| `src/solana/WalletContext.tsx` | Phantom wallet provider. |
| `src/components/HeaderWallet.tsx` | Wallet connect/disconnect. |
| `src/components/RealBalancePanel.tsx` | On-chain SOL balance (read-only). |
| `src/components/TestTransactionButton.tsx` | Devnet test transaction. |

### AI Engine Files (all complete)

| File | What It Does |
|------|-------------|
| `src/engine/types.ts` | `EngineFeatures`, `RiskResult`, `RiskScores`, `RiskFlag`, `RiskCategory`, `ExplanationResult` |
| `src/engine/heuristics.ts` | 9 rug-pull rules → `RiskFlag[]` |
| `src/engine/scorer.ts` | Flags + features → risk/confidence scores. `coinToFeatures()`. |
| `src/engine/explain.ts` | Template explanations. `enrichWithOllama()` (localhost:11434, graceful fallback). |
| `src/engine/onChain.ts` | Solana RPC enrichment — mint auth, freeze auth, top-10 holders, dev hold %. |
| `src/engine/feedback.ts` | localStorage training dataset. `logAnalysis()`, `recordOutcome()`, `getRecentOutcomes()`, `wasModelCorrect()`, `getFeedbackStats()`. |
| `src/engine/index.ts` | Re-exports all public engine API + types. |
| `src/hooks/useRiskAnalysis.ts` | Fast score → onChain enrichment → Ollama pipeline for selected coin. |
| `src/components/RiskAnalysisPanel.tsx` | Full AI verdict UI. Risk score, flags, positive signals, outcome recorder (RUGGED / COLLAPSED / HELD / PUMPED), model correctness indicator. |

### `Coin` Interface — Current Fields

```typescript
// src/App.tsx — export interface Coin
id: number;
address: string;
name: string; symbol: string;
age: number;          // minutes since launch
mc: number;           // market cap USD
volume5m: number;
price: number;
holders: number;
devHold: number;      // % — -1 = not yet loaded
top10: number;        // % — -1 = not yet loaded
bundlePct: number;    // % — -1 = not yet loaded
sniperHold: number;   // % — -1 = not yet loaded
isBundled: boolean;
image: string;
priceHistory: { time: string; price: number }[];
// pump.fun fields
description?: string;
createdTimestamp?: number;
isGraduated?: boolean;
raydiumPool?: string | null;
twitter?: string | null; telegram?: string | null; website?: string | null;
replyCount?: number;
isKingOfHill?: boolean;
vSolReserves?: number; vTokenReserves?: number;
// Engine fields (added during Phase 1)
quickRiskScore?: number;   // fast score set on WS arrival, used for filter
isManualLookup?: boolean;  // true when loaded via CA paste
```

---

## 1. ARCHITECTURAL DECISIONS (Confirmed)

| Decision | Choice | Rationale |
|----------|--------|-----------|
| Backend | **None for Phase 1** — pure TypeScript in the browser | App is already frontend-only. Add backend in Phase 2 only if ML models need it. |
| LLM for explanations | **No external API** — template-based first, local Ollama optional | Avoids API keys and costs. Ollama (localhost:11434) can be integrated as an opt-in enhancement with graceful fallback. |
| ML model | **Rule-based TypeScript engine first (Phase 1)**, Python XGBoost later (Phase 2) | No training data yet. Rules deliver value immediately. |
| Coin filtering | **Filter by confidence score by default** — only show coins that pass the risk threshold | Scanner should surface actionable coins, not noise. |
| Filter toggle | **Add a toggle** — "HIGH CONFIDENCE" (filtered) vs "ALL COINS" (raw feed for manual sniping) | Power users need to see everything for manual sniping without the filter. |

---

## 2. INTEGRATION APPROACH

**Do not create a separate application.** The AI engine is a set of TypeScript
modules that slot into the existing app at three points:

1. **`usePumpFunCoins` hook** — run a fast initial score on each coin as it arrives
   via WebSocket. Use this score to decide whether the coin passes the filter.

2. **`analyzeCoin()` in App.tsx** — when a user selects a coin, run the full
   deep analysis (including Solana RPC calls for holder data) and replace the
   basic `generateAIAnalysis()` call with the engine's output.

3. **AI Lab tab** — replace the hardcoded model version / accuracy stats with
   real engine metadata, feedback log summary, and self-improvement status.

---

## 3. FILES CREATED IN PHASE 1 ✅

> All of these exist and are working. The code in sections 4–13 reflects what was implemented.

```
src/
  engine/
    types.ts        ✅ EngineFeatures, RiskResult, RiskFlag, RiskCategory
    heuristics.ts   ✅ 9 rug-pull rules
    scorer.ts       ✅ scoreToken() + coinToFeatures()
    explain.ts      ✅ buildExplanation() + enrichWithOllama() (Ollama optional)
    onChain.ts      ✅ enrichFeaturesOnChain() via Solana RPC
    feedback.ts     ✅ logAnalysis, recordOutcome, getRecentOutcomes, wasModelCorrect, getFeedbackStats
    index.ts        ✅ Re-exports

  hooks/
    useRiskAnalysis.ts   ✅ fast → onChain → Ollama pipeline

  components/
    RiskAnalysisPanel.tsx  ✅ Verdict UI + outcome recorder

  services/
    tokenLookupService.ts  ✅ CA paste lookup (DexScreener + RPC fallback) [added beyond original plan]
```

**Modified files:**
- `src/App.tsx` ✅ filter toggle, `useRiskAnalysis`, `RiskAnalysisPanel`, real AI Lab stats, `quickRiskScore`/`isManualLookup` on Coin
- `src/hooks/usePumpFunCoins.ts` ✅ fast-scores each coin on WS arrival

**Added beyond original plan:**
- `src/services/tokenLookupService.ts` — CA paste lookup using DexScreener (no RPC/key needed)
- `feedback.ts` — extended with `getRecentOutcomes()`, `wasModelCorrect()`, auto-create entry on `recordOutcome()`
- `RiskAnalysisPanel` — outcome recording UI (RUGGED/COLLAPSED/HELD/PUMPED) + model correctness banner
- `CLAUDE.md` — project brief auto-loaded by Claude Code each session

---

## 4. ENGINE TYPES — `src/engine/types.ts`

```typescript
// ── Risk category ─────────────────────────────────────────────────────────

export type RiskCategory =
  | 'potentially_sustainable'   // lower relative risk
  | 'high_collapse_risk'        // likely hype spike, no substance
  | 'likely_rug_or_severe_risk' // structural red flags
  | 'insufficient_data';        // not enough signals yet

// ── Individual risk flag ──────────────────────────────────────────────────

export type FlagSeverity = 'low' | 'medium' | 'high' | 'critical';

export interface RiskFlag {
  code: string;
  label: string;
  severity: FlagSeverity;
  details: string;
}

// ── Structured feature object fed into the scorer ─────────────────────────
// Fields mirror the Coin interface but are all explicit (no -1 sentinels).
// null = genuinely unknown / not loaded.

export interface EngineFeatures {
  // On-chain structural
  mintAuthorityActive: boolean | null;
  freezeAuthorityActive: boolean | null;
  lpLocked: boolean | null;
  lpOwnedByDev: boolean | null;

  // Holder distribution (populated via Solana RPC)
  top10HolderPct: number | null;   // 0–100
  devHoldPct: number | null;       // 0–100
  devDumpPct24h: number | null;    // % of supply sold by dev in 24h
  liquidityRemovedPct24h: number | null;

  // Behavioral / time-series
  ageMinutes: number;
  marketCapUsd: number;
  volume5m: number;
  botVolumeRatio: number | null;   // 0–1 estimate
  timeToAthMinutes: number | null;
  maxDrawdown1h: number | null;    // negative %, e.g. -65
  holderGrowth24h: number | null;
  volatility1h: number | null;

  // pump.fun social signals (from IPFS metadata)
  hasTwitter: boolean;
  hasTelegram: boolean;
  hasWebsite: boolean;
  replyCount: number;

  // pump.fun launch signals (from pumpportal.fun WS)
  isGraduated: boolean;
  isKingOfHill: boolean;
  initialBuySol: number;    // SOL spent on initial buy at creation
  vSolReserves: number;     // lamports
  vTokenReserves: number;   // raw token units
}

// ── Engine output ─────────────────────────────────────────────────────────

export interface RiskScores {
  overallRiskScore: number;         // 0–100, higher = more risky
  rugPullProbability: number;       // 0–1
  collapseRiskProbability: number;  // 0–1
  sustainabilityScore: number;      // 0–1, higher = better
  confidenceScore: number;          // 0–100, how much data we had (used for filter)
}

export interface ExplanationResult {
  summary: string;
  rationale: string[];
  positiveSignals: string[];
  negativeSignals: string[];
  disclaimer: string;
}

export interface RiskResult {
  mintAddress: string;
  category: RiskCategory;
  scores: RiskScores;
  flags: RiskFlag[];
  explanation: ExplanationResult;
  modelVersion: string;
  generatedAt: number;  // unix ms
  dataCompleteness: 'fast' | 'full';
  // 'fast' = scored from WS data only (for filtering)
  // 'full' = scored after Solana RPC holder analysis
}
```

---

## 5. RUG-PULL HEURISTICS — `src/engine/heuristics.ts`

TypeScript port of Gemini's Python heuristics. These encode known pump.fun
rug-pull patterns as explicit rules. Each rule emits a `RiskFlag`.

```typescript
import type { EngineFeatures, RiskFlag } from './types';

export function applyRugHeuristics(feats: EngineFeatures): RiskFlag[] {
  const flags: RiskFlag[] = [];

  // ── Structural authority flags ──────────────────────────────────────────

  if (feats.mintAuthorityActive === true) {
    flags.push({
      code: 'MINT_AUTH_ACTIVE',
      label: 'Mint authority still active',
      severity: 'high',
      details: 'Dev can mint unlimited new tokens and dump them — a classic Solana rug pattern.',
    });
  }

  if (feats.freezeAuthorityActive === true) {
    flags.push({
      code: 'FREEZE_AUTH_ACTIVE',
      label: 'Freeze authority still active',
      severity: 'medium',
      details: 'Active freeze authority can be abused to restrict transfers or lock holders out.',
    });
  }

  if (feats.lpLocked === false && feats.lpOwnedByDev === true) {
    flags.push({
      code: 'LP_DEV_CONTROLLED',
      label: 'Liquidity pool tokens controlled by dev',
      severity: 'critical',
      details: 'Developer can remove all liquidity at any time — the most common LP rug pattern.',
    });
  }

  // ── Holder concentration ────────────────────────────────────────────────

  if (feats.top10HolderPct !== null && feats.top10HolderPct > 60) {
    flags.push({
      code: 'TOP10_CONCENTRATED',
      label: 'Highly concentrated holder base',
      severity: 'high',
      details: `Top 10 wallets control ${feats.top10HolderPct.toFixed(1)}% of supply — concentrated dumps are likely.`,
    });
  }

  if (feats.devHoldPct !== null && feats.devHoldPct > 20) {
    flags.push({
      code: 'DEV_HOLD_HIGH',
      label: 'Large dev / insider holdings',
      severity: 'medium',
      details: `Dev-associated wallets hold ${feats.devHoldPct.toFixed(1)}% of supply. Watch for sell pressure into volume spikes.`,
    });
  }

  // ── Dev dumping behavior ─────────────────────────────────────────────────

  if (feats.devDumpPct24h !== null && feats.devDumpPct24h > 15) {
    flags.push({
      code: 'DEV_DUMPING',
      label: 'Developer / insiders actively dumping',
      severity: 'high',
      details: `Dev wallets sold ~${feats.devDumpPct24h.toFixed(1)}% of supply in 24h — a common exit pattern.`,
    });
  }

  // ── Liquidity dynamics ───────────────────────────────────────────────────

  if (feats.liquidityRemovedPct24h !== null && feats.liquidityRemovedPct24h > 40) {
    flags.push({
      code: 'RAPID_LP_WITHDRAWAL',
      label: 'Rapid liquidity withdrawal',
      severity: 'critical',
      details: `~${feats.liquidityRemovedPct24h.toFixed(1)}% of liquidity removed in 24h — strong LP rug signal.`,
    });
  }

  // ── Volume manipulation ──────────────────────────────────────────────────

  if (feats.botVolumeRatio !== null && feats.botVolumeRatio > 0.7) {
    flags.push({
      code: 'BOT_DOMINATED_VOLUME',
      label: 'Volume appears bot-dominated',
      severity: 'medium',
      details: 'Trade patterns suggest heavy wash-trading or bots, which can fake organic demand before a dump.',
    });
  }

  // ── Price behavior ───────────────────────────────────────────────────────

  if (
    feats.timeToAthMinutes !== null &&
    feats.timeToAthMinutes < 10 &&
    feats.maxDrawdown1h !== null &&
    feats.maxDrawdown1h < -70
  ) {
    flags.push({
      code: 'FLASH_PUMP_DUMP',
      label: 'Very short-lived pump followed by deep dump',
      severity: 'high',
      details: 'Price spiked then crashed within minutes — a classic farm-and-dump launch pattern.',
    });
  }

  // ── Social / metadata quality ────────────────────────────────────────────

  if (!feats.hasTwitter && !feats.hasTelegram && !feats.hasWebsite) {
    flags.push({
      code: 'NO_SOCIAL_PRESENCE',
      label: 'No social links or website',
      severity: 'low',
      details: 'No community channels or website linked. May be legitimate but reduces accountability.',
    });
  }

  // ── Graduation / bonding curve signals ───────────────────────────────────
  // A coin still on the bonding curve (not graduated) has limited on-chain risk
  // visibility since LP hasn't been created yet — flag data incompleteness.
  if (!feats.isGraduated && feats.ageMinutes > 120) {
    flags.push({
      code: 'STALLED_ON_BONDING_CURVE',
      label: 'Over 2h old, still on bonding curve',
      severity: 'medium',
      details: 'Did not graduate to Raydium within 2 hours — suggests low organic demand.',
    });
  }

  return flags;
}
```

---

## 6. RISK SCORER — `src/engine/scorer.ts`

Combines heuristics flags + raw features into final scores.

```typescript
import type { EngineFeatures, RiskResult, RiskScores, RiskCategory } from './types';
import { applyRugHeuristics } from './heuristics';
import { buildExplanation } from './explain';

export const MODEL_VERSION = '1.0.0-rules';

export function scoreToken(
  mintAddress: string,
  feats: EngineFeatures,
  dataCompleteness: 'fast' | 'full' = 'fast',
): RiskResult {
  const flags = applyRugHeuristics(feats);

  // ── Base score from flag severities ──────────────────────────────────────
  const severityWeights = { critical: 30, high: 15, medium: 8, low: 3 };
  let riskFromFlags = flags.reduce(
    (sum, f) => sum + severityWeights[f.severity],
    0
  );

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
  // High confidence = full score with Solana RPC holder data
  let confidenceScore = 30; // base for WS-only data
  if (feats.mintAuthorityActive !== null) confidenceScore += 20;
  if (feats.top10HolderPct !== null) confidenceScore += 20;
  if (feats.devHoldPct !== null) confidenceScore += 15;
  if (feats.lpLocked !== null) confidenceScore += 15;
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
    modelVersion: MODEL_VERSION,
    generatedAt: Date.now(),
    dataCompleteness,
  };
}

// ── Helper: derive EngineFeatures from a Coin object ─────────────────────
// Used for fast scoring (WS data only, before RPC calls complete).
import type { Coin } from '../App';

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
  };
}
```

---

## 7. ON-CHAIN FEATURE POPULATION — `src/engine/onChain.ts`

Populates the `null` fields in `EngineFeatures` via Solana RPC.
Uses the existing `connection` from `src/solana/connection.ts`.
Called when a coin is **selected** (not for every coin in the list).

```typescript
import { PublicKey } from '@solana/web3.js';
import { connection } from '../solana/connection';
import type { EngineFeatures } from './types';

/**
 * Enrich an EngineFeatures object with live on-chain data.
 * Returns a new object — does not mutate the input.
 *
 * Data fetched:
 *   - Token supply & mint authority status
 *   - Top token account holders (for top10 %, dev hold %)
 *   - Freeze authority status
 *
 * Note: LP lock analysis requires the Raydium pool address (raydiumPool
 * on the Coin object). Implemented in Phase 1.2 once coins start graduating.
 */
export async function enrichFeaturesOnChain(
  mintAddress: string,
  feats: EngineFeatures,
): Promise<EngineFeatures> {
  const mint = new PublicKey(mintAddress);

  try {
    const [supplyInfo, largestAccounts] = await Promise.all([
      connection.getTokenSupply(mint),
      connection.getTokenLargestAccounts(mint),
    ]);

    const totalSupply = Number(supplyInfo.value.amount);
    const accounts = largestAccounts.value;

    // Mint authority: if supplyInfo.value.decimals exists the mint is active
    // The actual authority check requires getParsedAccountInfo
    const mintInfo = await connection.getParsedAccountInfo(mint);
    const mintData = (mintInfo.value?.data as any)?.parsed?.info;
    const mintAuthorityActive = mintData?.mintAuthority !== null;
    const freezeAuthorityActive = mintData?.freezeAuthority !== null;

    // Top-10 holder concentration
    const top10Amount = accounts
      .slice(0, 10)
      .reduce((sum, acc) => sum + Number(acc.amount), 0);
    const top10HolderPct = totalSupply > 0
      ? (top10Amount / totalSupply) * 100
      : null;

    // Largest single holder as dev proxy (heuristic — improve with wallet clustering later)
    const largestHolder = accounts[0];
    const devHoldPct = largestHolder && totalSupply > 0
      ? (Number(largestHolder.amount) / totalSupply) * 100
      : null;

    return {
      ...feats,
      mintAuthorityActive,
      freezeAuthorityActive,
      top10HolderPct,
      devHoldPct,
      lpLocked: null,        // TODO: check Raydium pool when raydiumPool address available
      lpOwnedByDev: null,    // TODO: same
    };
  } catch {
    // Return original features if RPC fails — non-critical
    return feats;
  }
}
```

---

## 8. EXPLANATION ENGINE — `src/engine/explain.ts`

Template-based by default. If Ollama is running locally it will use it;
otherwise falls back to templates silently.

```typescript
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

  const rationale = [
    `Overall risk score: ${overallRiskScore}/100 (higher = more risky).`,
    `Estimated rug-pull probability: ${(rugProb * 100).toFixed(0)}%.`,
    `Estimated collapse probability: ${(collapseProb * 100).toFixed(0)}%.`,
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
```

---

## 9. SELF-IMPROVEMENT — `src/engine/feedback.ts`

Phase 1 self-improvement is localStorage-based. Every analysis is logged.
When outcomes become known (coin rugged, held, etc.) feedback is recorded.
The AI Lab tab shows accuracy stats from this log.
In Phase 2 this log will be exported to train the ML model.

```typescript
import type { RiskResult, RiskCategory } from './types';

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
): void {
  const entries = loadFeedback();
  const idx = entries.findIndex(e => e.mintAddress === mintAddress);
  if (idx >= 0) {
    entries[idx].outcome = outcome;
    entries[idx].outcomeNotes = notes;
    entries[idx].outcomeTimestamp = Date.now();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  }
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
```

---

## 10. ENGINE PUBLIC API — `src/engine/index.ts`

```typescript
export { scoreToken, coinToFeatures, MODEL_VERSION } from './scorer';
export { applyRugHeuristics } from './heuristics';
export { enrichFeaturesOnChain } from './onChain';
export { buildExplanation, enrichWithOllama } from './explain';
export { logAnalysis, recordOutcome, loadFeedback, getFeedbackStats } from './feedback';
export type {
  EngineFeatures, RiskResult, RiskScores, RiskFlag,
  RiskCategory, FlagSeverity, ExplanationResult,
} from './types';
```

---

## 11. REACT HOOK — `src/hooks/useRiskAnalysis.ts`

```typescript
import { useEffect, useState } from 'react';
import type { Coin } from '../App';
import type { RiskResult } from '../engine/types';
import {
  scoreToken,
  coinToFeatures,
  enrichFeaturesOnChain,
  enrichWithOllama,
  logAnalysis,
} from '../engine';

export function useRiskAnalysis(selectedCoin: Coin | null) {
  const [result, setResult] = useState<RiskResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!selectedCoin) { setResult(null); return; }

    setLoading(true);
    setError(null);

    (async () => {
      try {
        // Step 1: fast score from existing Coin data
        const fastFeats = coinToFeatures(selectedCoin);
        const fastResult = scoreToken(selectedCoin.address, fastFeats, 'fast');
        if (!cancelled) setResult(fastResult);

        // Step 2: enrich with Solana RPC on-chain data
        const fullFeats = await enrichFeaturesOnChain(selectedCoin.address, fastFeats);
        const fullResult = scoreToken(selectedCoin.address, fullFeats, 'full');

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

  return { result, loading, error };
}
```

---

## 12. COIN CONFIDENCE FILTER + ALL-COINS TOGGLE

### How filtering works

When a new coin arrives via WebSocket:
1. Run `scoreToken(coinToFeatures(coin), 'fast')` immediately
2. Store the `overallRiskScore` and `confidenceScore` on the coin
3. The scanner list filters to only show coins where `overallRiskScore < SHOW_THRESHOLD`

### Toggle behavior

```
[● HIGH CONFIDENCE]  [○ ALL COINS]
```

- **HIGH CONFIDENCE mode** (default): Only show coins with `overallRiskScore < 60`
- **ALL COINS mode**: Show every new token as it arrives, regardless of score

This is added to the scanner header in App.tsx.

### App.tsx changes required

```typescript
// New state in App component:
const [showAllCoins, setShowAllCoins] = useState(false);
const RISK_FILTER_THRESHOLD = 60; // coins with score < 60 shown in filtered mode

// Filter the coins array for display:
const displayedCoins = showAllCoins
  ? coins
  : coins.filter(coin =>
      coin.quickRiskScore === undefined ||           // not yet scored
      coin.quickRiskScore < RISK_FILTER_THRESHOLD    // passes filter
    );
```

The `quickRiskScore` field needs to be added to the `Coin` interface:

```typescript
// Add to the Coin interface in src/App.tsx:
quickRiskScore?: number;  // fast score from engine, set on WS arrival
```

### usePumpFunCoins.ts changes required

In the WS token handler, after the stub coin is created, immediately score it:

```typescript
import { scoreToken, coinToFeatures } from '../engine';

// After creating stub coin:
const quickFeats = coinToFeatures(stub);
const quickResult = scoreToken(stub.address, quickFeats, 'fast');
stub.quickRiskScore = quickResult.scores.overallRiskScore;
```

---

## 13. RISKANALYSISPANEL COMPONENT — `src/components/RiskAnalysisPanel.tsx`

Replaces the text block currently rendered in the "AI VERDICT" section.

```tsx
import React from 'react';
import { AlertTriangle, Shield, Info, Loader2 } from 'lucide-react';
import type { RiskResult } from '../engine/types';

interface Props {
  result: RiskResult | null;
  loading: boolean;
  error: string | null;
}

const categoryLabel: Record<string, string> = {
  potentially_sustainable: 'Potentially sustainable pattern',
  high_collapse_risk: 'High collapse / bubble risk',
  likely_rug_or_severe_risk: 'Likely rug / severe structural risk',
  insufficient_data: 'Insufficient data',
};

const categoryColor: Record<string, string> = {
  potentially_sustainable: 'text-emerald-400',
  high_collapse_risk: 'text-amber-300',
  likely_rug_or_severe_risk: 'text-red-400',
  insufficient_data: 'text-zinc-400',
};

export const RiskAnalysisPanel: React.FC<Props> = ({ result, loading, error }) => {
  if (loading && !result) {
    return (
      <div className="flex items-center gap-2 text-zinc-500 text-xs py-2">
        <Loader2 className="w-3 h-3 animate-spin" />
        Analyzing on-chain data…
      </div>
    );
  }

  if (error) {
    return <div className="text-xs text-red-400">Analysis error: {error}</div>;
  }

  if (!result) return null;

  const { scores, category, flags, explanation } = result;

  return (
    <div className="space-y-3 text-sm">
      {/* Score header */}
      <div className="flex items-center justify-between">
        <div>
          <div className="text-xs text-zinc-400 uppercase tracking-widest">RISK SCORE</div>
          <div className="flex items-baseline gap-1">
            <span className="text-3xl font-semibold text-white">{scores.overallRiskScore}</span>
            <span className="text-xs text-zinc-500">/100</span>
          </div>
        </div>
        <div className="text-right">
          <div className={`text-xs font-semibold uppercase ${categoryColor[category]}`}>
            {categoryLabel[category]}
          </div>
          <div className="text-[10px] text-zinc-500 mt-0.5">
            {(scores.confidenceScore).toFixed(0)}% data loaded • v{result.modelVersion}
          </div>
        </div>
      </div>

      {/* 3 sub-scores */}
      <div className="grid grid-cols-3 gap-2 text-center text-xs">
        <div className="bg-zinc-950 rounded-xl py-3">
          <div className="text-zinc-500">RUG PROB</div>
          <div className="text-base font-semibold text-red-400">
            {(scores.rugPullProbability * 100).toFixed(0)}%
          </div>
        </div>
        <div className="bg-zinc-950 rounded-xl py-3">
          <div className="text-zinc-500">COLLAPSE</div>
          <div className="text-base font-semibold text-amber-300">
            {(scores.collapseRiskProbability * 100).toFixed(0)}%
          </div>
        </div>
        <div className="bg-zinc-950 rounded-xl py-3">
          <div className="text-zinc-500">SUSTAIN</div>
          <div className="text-base font-semibold text-emerald-400">
            {(scores.sustainabilityScore * 100).toFixed(0)}%
          </div>
        </div>
      </div>

      {/* Summary */}
      <div className="bg-zinc-950 rounded-xl p-3">
        <div className="flex items-center gap-1.5 mb-1 text-xs font-semibold text-zinc-300">
          <Shield className="w-3 h-3 text-purple-400" /> Summary
          {loading && <Loader2 className="w-2.5 h-2.5 animate-spin text-zinc-500 ml-1" />}
        </div>
        <div className="text-xs text-zinc-400 leading-relaxed">{explanation.summary}</div>
      </div>

      {/* Risk flags */}
      {flags.length > 0 && (
        <div className="bg-zinc-950 rounded-xl p-3">
          <div className="flex items-center gap-1.5 mb-2 text-xs font-semibold text-zinc-300">
            <AlertTriangle className="w-3 h-3 text-amber-400" /> Risk Flags
          </div>
          <ul className="space-y-1.5 text-xs">
            {flags.slice(0, 5).map(f => (
              <li key={f.code} className="flex gap-2">
                <span className={`mt-1 h-1.5 w-1.5 flex-none rounded-full ${
                  f.severity === 'critical' ? 'bg-red-500' :
                  f.severity === 'high' ? 'bg-amber-400' : 'bg-zinc-500'
                }`} />
                <span>
                  <span className="font-medium text-zinc-200">{f.label}</span>
                  <span className="text-zinc-500"> — {f.details}</span>
                </span>
              </li>
            ))}
          </ul>
          {flags.length > 5 && (
            <div className="text-[10px] text-zinc-600 mt-1">+{flags.length - 5} more flags</div>
          )}
        </div>
      )}

      {/* Positive signals */}
      {explanation.positiveSignals.length > 0 && (
        <div className="text-xs text-zinc-500 space-y-0.5">
          {explanation.positiveSignals.map((s, i) => (
            <div key={i} className="flex gap-1.5">
              <span className="text-emerald-500">✓</span> {s}
            </div>
          ))}
        </div>
      )}

      {/* Disclaimer */}
      <div className="bg-zinc-950 rounded-xl p-3">
        <div className="flex items-center gap-1.5 mb-1 text-[10px] font-semibold text-zinc-400 uppercase">
          <Info className="w-2.5 h-2.5" /> Disclaimer
        </div>
        <div className="text-[10px] text-zinc-600 leading-relaxed">{explanation.disclaimer}</div>
      </div>
    </div>
  );
};
```

---

## 14. DATA & FEATURE SPECIFICATION

Full list of features the engine uses, their source, and why they matter.

| Feature | Type | Source | Rationale |
|---------|------|--------|-----------|
| `mintAuthorityActive` | bool | Solana RPC | Active mint auth = infinite dilution risk |
| `freezeAuthorityActive` | bool | Solana RPC | Can lock holder wallets |
| `lpLocked` | bool | Solana RPC (pool account) | Unlocked LP = instant rug capability |
| `lpOwnedByDev` | bool | Solana RPC | Dev retaining LP tokens |
| `top10HolderPct` | float | Solana RPC `getTokenLargestAccounts` | Concentration = dump coordination risk |
| `devHoldPct` | float | Solana RPC (heuristic: largest holder) | High dev supply = sell pressure into pumps |
| `devDumpPct24h` | float | Trade history (Phase 2) | Active dumping signal |
| `liquidityRemovedPct24h` | float | Pool events (Phase 2) | LP rug signal |
| `botVolumeRatio` | float | Trade clustering (Phase 2) | Wash-trade / artificial demand |
| `ageMinutes` | float | `createdTimestamp` (WS event) | Fresh launches are highest volatility |
| `marketCapUsd` | float | `marketCapSol × solPrice` | Absolute size context |
| `volume5m` | float | WS trade events (Phase 2) | Real demand signal |
| `timeToAthMinutes` | float | Price history (Phase 2) | Flash pump = dump incoming |
| `maxDrawdown1h` | float | Price history (Phase 2) | Confirms dump after pump |
| `hasTwitter/Telegram/Website` | bool | IPFS metadata | Social accountability |
| `replyCount` | int | IPFS metadata / pumpportal | Community engagement |
| `isGraduated` | bool | pumpportal WS | Survived bonding curve (positive) |
| `isKingOfHill` | bool | pumpportal WS | Community recognition (mildly positive) |
| `initialBuySol` | float | pumpportal WS | Large initial buy by creator = suspicious |
| `vSolReserves` | int | pumpportal WS | Bonding curve state |
| `vTokenReserves` | int | pumpportal WS | Bonding curve state |

---

## 15. AI LAB TAB UPDATES

The existing AI Lab tab in `App.tsx` should show real engine data instead of hardcoded values.

**Replace hardcoded values with:**
```typescript
import { MODEL_VERSION } from './engine';
import { getFeedbackStats } from './engine/feedback';

const stats = getFeedbackStats();
// Use stats.totalAnalyzed, stats.highRiskAccuracy, MODEL_VERSION
// in the AI Lab tab display
```

**Add to "RECENT AI LEARNINGS" section:**
- Last 3 high-confidence risk flags triggered across recent coins
- Accuracy trend (from feedback log)
- When Ollama is detected, show "LLM ENHANCED" badge

---

## 16. SELF-IMPROVEMENT LOOP (Phase 1)

```
New coin arrives via WS
    └─► Fast score (WS data) → filter decision → shown in list or not
              │
         Coin selected by user
              │
    └─► Full score (Solana RPC) → RiskAnalysisPanel shown
    └─► Analysis logged to localStorage (feedback.ts)
              │
         (Later) User marks outcome: "Rugged" / "Held" / "Pumped"
              │
    └─► Outcome stored in localStorage
    └─► AI Lab tab shows accuracy stats
              │
    └─► (Phase 2) Export feedback log → Python training data
```

---

## 17. PHASE 2 PLANNING — Backend + ML (When Needed)

Add a backend only when the rule-based engine proves insufficient
or when enough labeled feedback data (target: 500+ outcomes) has accumulated.

**Phase 2 additions:**
- `backend/` — Python FastAPI service (Gemini's original structure, kept intact)
- XGBoost model trained on labeled feedback from Phase 1's localStorage log
- Real 5-min volume via trade event subscription on pumpportal.fun WS
- LP lock verification via Raydium pool account parsing
- Dev wallet clustering (group wallets by timing + behavior)
- Vite proxy routes `/api/analyze` to `http://localhost:8000`

**Gemini's original backend code** (sections 2.1–2.11 of the original file)
remains a valid implementation target for Phase 2. Port the TypeScript
`heuristics.ts`, `scorer.ts`, and `types.ts` back to Python when building it.

---

## 18. RISK DISCLAIMER TEXT

Use this exact block in the UI and in any future API responses:

> **IMPORTANT — NOT FINANCIAL ADVICE**
> This tool is experimental research software only. It is not financial advice,
> investment advice, or a trading recommendation of any kind.
> Memecoins and Solana tokens are extremely high-risk assets that can lose all
> value instantly. The risk scores are based on historical on-chain patterns and
> heuristic rules — they do not predict or guarantee any future outcome.
> Past performance of the model on similar tokens is not indicative of future results.
> Never invest funds you cannot afford to lose entirely. Always do your own research.

---

## 19. BUILD ORDER — PHASE 1 COMPLETE ✅

> All steps below are done. This section is kept for reference.

**Original 15 steps (all complete):**

1. ✅ `src/engine/types.ts`
2. ✅ `src/engine/heuristics.ts`
3. ✅ `src/engine/explain.ts` — templates + Ollama path (both implemented)
4. ✅ `src/engine/scorer.ts` + `coinToFeatures()`
5. ✅ `src/engine/feedback.ts`
6. ✅ `src/engine/index.ts`
7. ✅ Add `quickRiskScore` + `isManualLookup` to `Coin` interface in `App.tsx`
8. ✅ Update `usePumpFunCoins.ts` — fast-scores each coin on WS arrival
9. ✅ Add `showAllCoins` toggle + `displayedCoins` filter to `App.tsx`
10. ✅ `src/engine/onChain.ts`
11. ✅ `src/hooks/useRiskAnalysis.ts`
12. ✅ `src/components/RiskAnalysisPanel.tsx`
13. ✅ Wire `useRiskAnalysis` + `RiskAnalysisPanel` into `App.tsx` — `generateAIAnalysis()` removed
14. ✅ AI Lab tab — real engine stats, recent learnings from feedback log
15. ✅ Ollama path in `explain.ts`

**Additional steps completed beyond original plan:**

16. ✅ `src/services/tokenLookupService.ts` — CA paste lookup
    - DexScreener as primary (free, no API key, CORS-open)
    - Solana RPC fallback for brand-new tokens (Metaplex metadata + bonding curve parsing)
    - Browser-safe: DataView + TextEncoder/Decoder, no Node.js Buffer
17. ✅ Outcome recording UI in `RiskAnalysisPanel`
    - RUGGED / COLLAPSED / HELD / PUMPED buttons
    - Shows recorded outcome with color badge
    - Model correctness banner when prediction was wrong
18. ✅ `feedback.ts` extended
    - `getRecentOutcomes(n)` — last N labeled entries
    - `wasModelCorrect(entry)` — compares predicted risk vs actual outcome
    - `recordOutcome()` now auto-creates entry if coin was never formally analyzed
19. ✅ AI Lab tab — RECENT LEARNINGS section shows actual recorded outcomes with ✓/✗ correctness indicators
20. ✅ `CLAUDE.md` — project brief auto-loaded by Claude Code each session

---

## 20. PHASE 2 ROADMAP (Not Yet Started)

Priority order once Phase 1 training data reaches ~500 labeled outcomes:

1. **Trade event subscription** — subscribe to `subscribeTokenTrade` on pumpportal.fun WS to populate `volume5m` and `priceHistory` for live coins
2. **Export training data** — button in AI Lab to download localStorage feedback as JSON for ML training
3. **Dev wallet clustering** — group wallets by timing/behavior for more accurate `devHold`
4. **LP lock verification** — parse Raydium pool accounts for `lpLocked` / `lpOwnedByDev` on graduated coins
5. **Python ML backend** — FastAPI + XGBoost trained on the feedback export (see Gemini's original backend design in the pre-update version of this file)
6. **Vite proxy** — route `/api/analyze` to `http://localhost:8000` Python backend once built

> The Phase 2 backend should be a separate `backend/` directory at the project root.
> Do not modify the frontend engine — the Python model replaces `scoreToken()` calls via the proxy.
