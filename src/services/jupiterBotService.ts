/**
 * jupiterBotService.ts
 * --------------------
 * Jupiter v6 API client and bot types.
 *
 * Key design decisions:
 *  - Dynamic slippage: delegated to Jupiter's native `dynamicSlippage` param —
 *    their system has full route visibility and outperforms any client-side calc.
 *  - Priority fees: user-selectable levels (Low/Medium/High) mapped to fixed
 *    microLamport values. Transparent, predictable, no extra RPC calls.
 *  - Round-trip pre-check: `checkRoundTrip()` quotes both legs sequentially
 *    before executing either, ensuring the full cycle is net-positive.
 *  - Metis: tried if VITE_QUICKNODE_API_ACCESS_URL is mainnet; falls back to
 *    public Jupiter API on any failure.
 */

// ── Token constants ────────────────────────────────────────────────────────

export const SOL_MINT  = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

export const TOKEN_LABELS: Record<string, string> = {
  [SOL_MINT]:  'SOL',
  [USDC_MINT]: 'USDC',
  [USDT_MINT]: 'USDT',
};

// ── DEX groupings for cross-DEX spread detection ──────────────────────────

/** Raydium DEX variants to isolate in cross-DEX spread checks. */
export const RAYDIUM_DEXES = ['Raydium', 'Raydium CLMM', 'Raydium CP'] as const;

/** Orca DEX variants to isolate in cross-DEX spread checks. */
export const ORCA_DEXES    = ['Orca', 'Orca V2'] as const;

// ── Strategy ──────────────────────────────────────────────────────────────

/**
 * Bot execution strategy:
 *  - roundtrip: SOL → token → SOL on Jupiter best route (original)
 *  - crossdex:  detect price spread between Raydium and Orca for pump.fun tokens
 *  - lst:       cross-DEX spread on LST mints (jitoSOL, mSOL, bSOL)
 */
export type BotStrategy = 'roundtrip' | 'crossdex' | 'lst';

export const LAMPORTS_PER_SOL = 1_000_000_000;
export const USDC_DECIMALS     = 1_000_000;

// ── Priority fee levels ────────────────────────────────────────────────────

/** User-visible priority fee levels (microLamports per compute unit). */
export const PRIORITY_FEE_LEVELS = {
  low:    10_000,   // ~0.001 SOL for a 200k CU tx — fine on quiet network
  medium: 50_000,   // ~0.005 SOL — handles moderate congestion
  high:   200_000,  // ~0.02 SOL  — near-guaranteed landing during congestion
} as const;

export type PriorityFeeLevel = keyof typeof PRIORITY_FEE_LEVELS;

// ── Config ────────────────────────────────────────────────────────────────

export interface BotConfig {
  // Strategy
  strategy:               BotStrategy;  // 'roundtrip' | 'crossdex' | 'lst'

  // Trading pair (used by roundtrip; crossdex/lst use targetMints)
  inputMint:              string;
  outputMint:             string;
  inputAmountSol:         number;   // SOL per round trip (e.g. 0.05)

  // Cross-DEX / LST settings
  targetMints:            string[]; // token mints to scan (crossdex/lst)
  maxTargetsPerCycle:     number;   // scan up to N mints per cycle (default 10)
  minSpreadPct:           number;   // minimum Raydium↔Orca spread % to execute (default 0.5)
  maxSpreadPct:           number;   // reject spreads above this — fake/migrating pool (default 30)

  // Execution controls
  slippageBps:            number;   // fallback static slippage (bps)
  dynamicSlippageMaxBps:  number;   // Jupiter dynamic slippage ceiling (bps)
  priorityFeeLevel:       PriorityFeeLevel;

  // Profitability gate
  minProfitLamports:      number;   // minimum net SOL profit to execute (lamports)

  // Safety guards
  maxPriceImpactPct:      number;   // skip if price impact exceeds this %
  minPoolDepthSol:        number;   // both pools must have ≥ this estimated SOL depth
  minSolReserveLamports:  number;   // keep at least this much SOL for fees
  maxConsecutiveErrors:   number;   // auto-stop after N consecutive errors

  // Auto-stop targets (0 = disabled)
  tpLamports:             number;   // take-profit: stop when cumulative profit ≥ this
  slLamports:             number;   // stop-loss:   stop when cumulative loss    ≤ this (negative)

  // Features
  useJito:                boolean;  // bundle via Jito (mainnet only)

  intervalMs:             number;   // ms between cycles
}

export const DEFAULT_CONFIG: BotConfig = {
  strategy:               'crossdex',
  inputMint:              SOL_MINT,
  outputMint:             USDC_MINT,
  inputAmountSol:         0.05,
  targetMints:            [],
  maxTargetsPerCycle:     10,
  minSpreadPct:           0.5,
  maxSpreadPct:           30.0,
  slippageBps:            50,
  dynamicSlippageMaxBps:  500,
  priorityFeeLevel:       'medium',
  minProfitLamports:      1_000,
  maxPriceImpactPct:      1.0,
  minPoolDepthSol:        5.0,
  minSolReserveLamports:  50_000,
  maxConsecutiveErrors:   10,
  tpLamports:             0,
  slLamports:             0,
  useJito:                false,
  intervalMs:             4_000,
};

// ── API types ─────────────────────────────────────────────────────────────

export interface JupiterQuote {
  inputMint:            string;
  inAmount:             string;
  outputMint:           string;
  outAmount:            string;
  otherAmountThreshold: string;
  swapMode:             string;
  slippageBps:          number;
  priceImpactPct:       string;
  routePlan:            unknown[];
  contextSlot?:         number;
  timeTaken?:           number;
}

export interface SwapResponse {
  swapTransaction:      string;   // base64 VersionedTransaction
  lastValidBlockHeight: number;
  prioritizationFeeLamports?: number;
}

// ── Round-trip types ──────────────────────────────────────────────────────

export interface RoundTripCheck {
  forwardQuote:      JupiterQuote;
  reverseQuote:      JupiterQuote;
  forwardInLamports: number;   // SOL lamports going in
  reverseOutLamports: number;  // SOL lamports coming back out
  feeEstimateLamports: number; // estimated tx fees for both legs
  netProfitLamports:   number; // reverseOut - forwardIn - fees
  isProfitable:        boolean;
}

export interface RoundTrip {
  id:                  number;
  startMs:             number;
  endMs?:              number;
  inputSolLamports:    number;   // SOL spent in forward leg
  outputSolLamports?:  number;   // SOL received from reverse leg
  profitLamports?:     number;   // output - input (negative = loss)
  forwardTxSig?:       string;
  reverseTxSig?:       string;
  jitoBundleId?:       string;
  simulated:           boolean;
  status:              'executing' | 'complete' | 'failed' | 'skipped';
  skipReason?:         string;
}

// ── Cross-DEX spread types ────────────────────────────────────────────────

/** Result of a cross-DEX spread check for a single token mint. */
export interface CrossDexSpread {
  tokenMint:          string;
  raydiumOutAmount:   number;   // raw token units out from Raydium (SOL → token)
  orcaOutAmount:      number;   // raw token units out from Orca    (SOL → token)
  spreadPct:          number;   // (max - min) / min × 100
  cheaperDex:         'raydium' | 'orca';  // buy here (more tokens per SOL)
  expensiveDex:       'raydium' | 'orca';  // sell here (fewer tokens per SOL → higher price)
  estimatedProfitPct: number;   // spreadPct minus estimated fee drag (~0.4%)
  isProfitable:       boolean;  // estimatedProfitPct > minSpreadPct
}

// ── Helpers ───────────────────────────────────────────────────────────────

/**
 * Safe base64 encoder for Uint8Array.
 * Does NOT use spread (...bytes) which can overflow the call stack for
 * large transaction payloads (~1200 bytes is common for versioned txs).
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/** Decode base64 to Uint8Array (no Buffer). */
export function base64ToUint8Array(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Convert raw token units to human-readable UI units. */
export function rawToUi(amount: string | number, mint: string): number {
  const n = typeof amount === 'string' ? parseInt(amount, 10) : amount;
  if (mint === SOL_MINT)  return n / LAMPORTS_PER_SOL;
  if (mint === USDC_MINT) return n / USDC_DECIMALS;
  if (mint === USDT_MINT) return n / USDC_DECIMALS;
  return n;
}

/** Convert UI units to raw token amount (lamports). */
export function uiToRaw(amount: number, mint: string): number {
  if (mint === SOL_MINT)  return Math.round(amount * LAMPORTS_PER_SOL);
  if (mint === USDC_MINT) return Math.round(amount * USDC_DECIMALS);
  if (mint === USDT_MINT) return Math.round(amount * USDC_DECIMALS);
  return Math.round(amount);
}

// ── API endpoint resolution ────────────────────────────────────────────────

const QN_URL        = (import.meta.env.VITE_QUICKNODE_API_ACCESS_URL as string | undefined) ?? '';
const IS_MAINNET    = QN_URL.includes('mainnet');
// QuickNode Metis endpoint: same base URL with /metis suffix (mainnet only)
const METIS_URL     = IS_MAINNET ? QN_URL.replace(/\/$/, '') + '/metis' : '';
const PUBLIC_JUPITER = 'https://public.jupiterapi.com';

function getEndpoints(): string[] {
  return METIS_URL ? [METIS_URL, PUBLIC_JUPITER] : [PUBLIC_JUPITER];
}

// ── Quote API ─────────────────────────────────────────────────────────────

/**
 * Fetch a Jupiter quote. Tries Metis first (mainnet), falls back to public API.
 * Returns null on any failure — callers must handle gracefully.
 */
export async function getJupiterQuote(
  inputMint:   string,
  outputMint:  string,
  amountRaw:   number,
  slippageBps: number = 50,
): Promise<JupiterQuote | null> {
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount:      amountRaw.toString(),
    slippageBps: slippageBps.toString(),
  });

  for (const ep of getEndpoints()) {
    try {
      const res = await fetch(`${ep}/quote?${params}`, {
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      if (data?.error) continue;
      return data as JupiterQuote;
    } catch {
      // try next endpoint
    }
  }
  return null;
}

// ── Round-trip profitability check ────────────────────────────────────────

/**
 * Quote both legs of a round trip and determine if it's net-profitable.
 *
 * Sequential (not parallel): the reverse input amount depends on the forward
 * output amount, so both calls must be made in order.
 *
 * Fee estimate is conservative: priority fee × 2 legs + 10,000 lamports base.
 */
export async function checkRoundTrip(
  inputMint:    string,
  outputMint:   string,
  amountRaw:    number,
  config:       Pick<BotConfig, 'slippageBps' | 'priorityFeeLevel' | 'maxPriceImpactPct'>,
): Promise<RoundTripCheck | null> {
  // Leg 1: forward quote
  const fwdQuote = await getJupiterQuote(inputMint, outputMint, amountRaw, config.slippageBps);
  if (!fwdQuote) return null;

  // Liquidity check on forward leg
  if (parseFloat(fwdQuote.priceImpactPct) > config.maxPriceImpactPct) return null;

  // Leg 2: reverse quote using forward's expected output
  const revQuote = await getJupiterQuote(
    outputMint,
    inputMint,
    parseInt(fwdQuote.outAmount, 10),
    config.slippageBps,
  );
  if (!revQuote) return null;

  // Liquidity check on reverse leg
  if (parseFloat(revQuote.priceImpactPct) > config.maxPriceImpactPct) return null;

  const forwardInLamports  = parseInt(fwdQuote.inAmount, 10);
  const reverseOutLamports = parseInt(revQuote.outAmount, 10);
  const priorityFee        = PRIORITY_FEE_LEVELS[config.priorityFeeLevel];
  // Rough fee: priorityFee in microLamports × estimated 300k CUs per tx × 2 legs
  // + 5000 lamports base fee per tx × 2
  const feeEstimateLamports = Math.ceil((priorityFee * 300_000) / 1_000_000) * 2 + 10_000;
  const netProfitLamports   = reverseOutLamports - forwardInLamports - feeEstimateLamports;

  return {
    forwardQuote:        fwdQuote,
    reverseQuote:        revQuote,
    forwardInLamports,
    reverseOutLamports,
    feeEstimateLamports,
    netProfitLamports,
    isProfitable:        netProfitLamports > 0,
  };
}

// ── Cross-DEX spread detection ────────────────────────────────────────────

/**
 * Quote a swap via Jupiter but restricted to a specific set of DEXes.
 * Uses `excludeDexes` (all known DEXes minus the target set) + `onlyDirectRoutes`
 * to ensure the price comes from a single source with no multi-hop blending.
 *
 * Returns null if the DEX has no pool for this pair or the quote fails.
 */
export async function getQuoteForDex(
  inputMint:    string,
  outputMint:   string,
  amountRaw:    number,
  slippageBps:  number,
  dexes:        readonly string[],
): Promise<JupiterQuote | null> {
  // All known DEX labels in Jupiter — we exclude everything NOT in `dexes`
  const ALL_KNOWN_DEXES = [
    'Raydium', 'Raydium CLMM', 'Raydium CP',
    'Orca', 'Orca V2',
    'Meteora', 'Meteora DLMM',
    'Phoenix', 'Openbook',
    'Lifinity V2', 'Saros',
    'Saber', 'Mercurial',
    'Whirlpool',
  ];
  const excludeDexes = ALL_KNOWN_DEXES.filter(d => !dexes.includes(d));

  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount:           amountRaw.toString(),
    slippageBps:      slippageBps.toString(),
    onlyDirectRoutes: 'true',
    excludeDexes:     excludeDexes.join(','),
  });

  for (const ep of getEndpoints()) {
    try {
      const res = await fetch(`${ep}/quote?${params}`, {
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      if (data?.error) continue;
      return data as JupiterQuote;
    } catch {
      // try next endpoint
    }
  }
  return null;
}

/**
 * Check if there is an exploitable price spread between Raydium and Orca
 * for the given token mint.
 *
 * Both DEXes are queried in parallel (SOL → token direction only — we need
 * to know which DEX gives more tokens per SOL, i.e. where to buy cheaply).
 * The reverse leg (token → SOL on the expensive DEX) is NOT quoted here to
 * keep latency low; the backend bot_service executes the actual reversal.
 *
 * Fee drag estimate: ~0.25% per swap × 2 hops + priority fees ≈ 0.4% total.
 */
export async function detectCrossDexSpread(
  tokenMint:   string,
  amountRaw:   number,   // SOL lamports to spend
  slippageBps: number,
  minSpreadPct: number,
): Promise<CrossDexSpread | null> {
  const [raydiumQuote, orcaQuote] = await Promise.all([
    getQuoteForDex(SOL_MINT, tokenMint, amountRaw, slippageBps, RAYDIUM_DEXES),
    getQuoteForDex(SOL_MINT, tokenMint, amountRaw, slippageBps, ORCA_DEXES),
  ]);

  if (!raydiumQuote || !orcaQuote) return null;

  const raydiumOut = parseInt(raydiumQuote.outAmount, 10);
  const orcaOut    = parseInt(orcaQuote.outAmount, 10);

  if (raydiumOut === 0 || orcaOut === 0) return null;

  const maxOut     = Math.max(raydiumOut, orcaOut);
  const minOut     = Math.min(raydiumOut, orcaOut);
  const spreadPct  = ((maxOut - minOut) / minOut) * 100;

  // Estimated fee drag: 0.25% per leg × 2 + 0.1% priority fee buffer
  const FEE_DRAG_PCT      = 0.6;
  const estimatedProfitPct = spreadPct - FEE_DRAG_PCT;

  const cheaperDex    = raydiumOut >= orcaOut ? 'raydium' : 'orca';
  const expensiveDex  = cheaperDex === 'raydium' ? 'orca' : 'raydium';

  return {
    tokenMint,
    raydiumOutAmount:    raydiumOut,
    orcaOutAmount:       orcaOut,
    spreadPct,
    cheaperDex,
    expensiveDex,
    estimatedProfitPct,
    isProfitable:        estimatedProfitPct > minSpreadPct,
  };
}

// ── Swap transaction ──────────────────────────────────────────────────────

/**
 * Request a swap transaction from Jupiter for a given quote.
 *
 * Uses Jupiter's native dynamicSlippage for real-time volatility adjustment
 * and delegates priority fee to the level selected by the user.
 */
export async function getSwapTransaction(
  quote:         JupiterQuote,
  userPublicKey: string,
  config:        Pick<BotConfig, 'dynamicSlippageMaxBps' | 'priorityFeeLevel'>,
): Promise<SwapResponse | null> {
  const body = {
    quoteResponse:             quote,
    userPublicKey,
    wrapAndUnwrapSol:          true,
    dynamicComputeUnitLimit:   true,
    dynamicSlippage:           { maxBps: config.dynamicSlippageMaxBps },
    prioritizationFeeLamports: PRIORITY_FEE_LEVELS[config.priorityFeeLevel],
  };

  for (const ep of getEndpoints()) {
    try {
      const res = await fetch(`${ep}/swap`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(body),
        signal:  AbortSignal.timeout(12_000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      if (data?.error) continue;
      return data as SwapResponse;
    } catch {
      // try next endpoint
    }
  }
  return null;
}
