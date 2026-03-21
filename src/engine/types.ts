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

  // Holder distribution (populated via Helius/Solana RPC)
  top10HolderPct: number | null;   // 0–100
  devHoldPct: number | null;       // 0–100
  holderCount: number | null;      // exact total token holders (Helius getTokenAccounts)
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

  // DexScreener market signals
  dexBoostActive: boolean | null;    // developer paid for DexScreener boost — positive signal
  priorLaunchMaxMcap: number | null; // highest MC ($) reached by a prior launch with same symbol

  // Technical / multi-timeframe signals (populated by dexScreenerService)
  priceChangeM5:  number | null;  // % price change in last 5 minutes
  priceChangeH1:  number | null;  // % price change in last 1 hour (signed, not abs)
  priceChangeH6:  number | null;  // % price change in last 6 hours
  buyPressureH1:  number | null;  // buys / (buys + sells) in h1 window, 0–1
  volumeH1usd:    number | null;  // USD trading volume in the last 1 hour
  volumeH6usd:    number | null;  // USD trading volume in the last 6 hours (estimated)

  // Research-derived signals (from AI agent output)
  clusterConcentration: number | null;  // 0–1 ratio: shadow cluster holdings / top holders total
  launchVelocityScore:  number | null;  // MC gained per minute in first 30 min ($USD/min)
  devExitScore:         number | null;  // 0–1 sell pressure proxy weighted by drawdown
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
