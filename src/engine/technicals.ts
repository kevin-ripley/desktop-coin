/**
 * technicals.ts
 * -------------
 * Pure chart-based technical analysis for the trade suggestion system.
 *
 * Two data sources are combined:
 *   1. priceHistory  — live trade events from the WebSocket feed (up to 30 pts)
 *   2. EngineFeatures — multi-timeframe data from DexScreener (m5/h1/h6 price changes,
 *                       volume, buy pressure)
 *
 * No network calls. No side effects. Safe to call on every render.
 *
 * Signal legend:
 *   ENTRY  — indicators aligned for entry: trend up, not overbought, volume supporting
 *   WAIT   — mixed signals, pullback in progress, or insufficient data to confirm
 *   AVOID  — overbought, momentum fading, or active sell pressure
 */

import type { EngineFeatures } from './types';

// ── Public types ──────────────────────────────────────────────────────────────

export type EntrySignal = 'ENTRY' | 'WAIT' | 'AVOID';

export interface TechnicalIndicators {
  // From priceHistory (null when insufficient points)
  rsi14:          number | null;
  rsiSignal:      'oversold' | 'neutral' | 'overbought' | null;
  ema8:           number | null;
  ema21:          number | null;
  emaCrossover:   'bullish' | 'bearish' | 'neutral' | null;
  priceVsEma8:    'above' | 'below' | null;

  // From DexScreener multi-timeframe (null when DexScreener data not loaded)
  momentumM5:     number | null;    // mirrors priceChangeM5
  momentumH1:     number | null;    // mirrors priceChangeH1
  momentumH6:     number | null;    // mirrors priceChangeH6
  momentumTrend:  'accelerating' | 'decelerating' | 'reversing' | 'flat' | null;

  // Volume trend (h1 vs expected-h1-from-h6-average)
  volumeAvgH1from6: number | null;  // h6 volume / 6 = hourly baseline
  volumeTrend:    'expanding' | 'contracting' | 'flat' | null;

  // Buy pressure (h1 buy fraction)
  buyPressure:    number | null;    // 0–1
  buyPressureSignal: 'strong' | 'neutral' | 'weak' | null;

  // Data quality
  pricePointCount:  number;
  dataQuality:    'rich' | 'partial' | 'sparse' | 'empty';
  // rich    = 21+ price points AND DexScreener multi-tf data
  // partial = 8+ points OR DexScreener data present
  // sparse  = 2–7 points, no DexScreener data
  // empty   = 0–1 points (CA-pasted coin not yet receiving trades)
}

export interface TechnicalAnalysis {
  indicators:   TechnicalIndicators;
  signal:       EntrySignal;
  signalReason: string[];   // human-readable reasons for the signal
  signalScore:  number;     // 0–100 strength of the technical setup
}

// ── Internal helpers ──────────────────────────────────────────────────────────

/**
 * Exponential Moving Average.
 * Seeds from the SMA of the first `min(period, n)` values, then applies EMA weighting.
 * Returns null only when prices array is empty.
 */
function computeEMA(prices: number[], period: number): number | null {
  if (prices.length === 0) return null;
  const seedCount = Math.min(period, prices.length);
  let ema = prices.slice(0, seedCount).reduce((a, b) => a + b, 0) / seedCount;
  const k = 2 / (period + 1);
  for (let i = seedCount; i < prices.length; i++) {
    ema = prices[i] * k + ema * (1 - k);
  }
  return ema;
}

/**
 * Wilder RSI.
 * Uses available observations — valid with as few as 2 price points.
 * Fewer points → faster-smoothed, less reliable, but still directionally correct.
 */
function computeRSI(prices: number[], period: number): number | null {
  if (prices.length < 2) return null;
  const changes = prices.slice(1).map((p, i) => p - prices[i]);
  const useCount = Math.min(period, changes.length);

  let avgGain = changes.slice(0, useCount).reduce((s, c) => s + (c > 0 ? c : 0), 0) / useCount;
  let avgLoss = changes.slice(0, useCount).reduce((s, c) => s + (c < 0 ? -c : 0), 0) / useCount;

  for (let i = useCount; i < changes.length; i++) {
    const gain = changes[i] > 0 ? changes[i] : 0;
    const loss = changes[i] < 0 ? -changes[i] : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
}

function classifyMomentumTrend(
  m5: number | null,
  h1: number | null,
  h6: number | null,
): TechnicalIndicators['momentumTrend'] {
  if (m5 === null && h1 === null) return null;
  if (h6 === null && h1 === null) return 'flat';

  // All three available — check for stepwise acceleration/deceleration
  if (m5 !== null && h1 !== null && h6 !== null) {
    // Normalize to per-hour rates so scales are comparable
    const rateM5 = m5 * 12;   // 5-min → per-hour
    const rateH1 = h1;
    const rateH6 = h6 / 6;

    if (rateM5 > rateH1 && rateH1 > rateH6) return 'accelerating';
    if (rateM5 < rateH1 && rateH1 < rateH6) return 'decelerating';
    // Short-term positive on longer-term negative = recovery/reversal
    if (m5 > 2 && h6 < -10) return 'reversing';
    // Short-term negative on longer-term positive = losing steam
    if (m5 < -5 && h6 > 10) return 'reversing';
  }

  // Two available
  if (h1 !== null && h6 !== null) {
    if (h1 > h6 / 6) return 'accelerating';
    if (h1 < h6 / 6 * 0.5) return 'decelerating';
  }

  return 'flat';
}

function classifyVolumeTrend(
  h1: number | null,
  avgH1fromH6: number | null,
): TechnicalIndicators['volumeTrend'] {
  if (h1 === null || avgH1fromH6 === null || avgH1fromH6 === 0) return null;
  const ratio = h1 / avgH1fromH6;
  if (ratio > 1.4) return 'expanding';
  if (ratio < 0.6) return 'contracting';
  return 'flat';
}

/**
 * Core entry signal derivation.
 * Returns ENTRY when signals positively align, WAIT for mixed/weak,
 * AVOID for overbought or fading momentum.
 */
function deriveEntrySignal(
  ind: TechnicalIndicators,
  features: EngineFeatures,
): { signal: EntrySignal; reasons: string[]; score: number } {
  const reasons: string[] = [];
  let score = 50;

  // ── Hard AVOID gates — risk score overrides TA ────────────────────────────
  // A coin the AI rates as very high risk should never show ENTRY regardless
  // of how the chart looks (could be a manipulated pump)
  if (features.marketCapUsd !== null) {
    // marketCapUsd is used as a proxy to confirm features were enriched;
    // the actual risk gate is computed from the overall flag set in the scorer
    // We receive the raw features here, so approximate from structural signals
    const criticalRisk =
      features.mintAuthorityActive === true &&
      (features.lpLocked === false || features.lpOwnedByDev === true);
    if (criticalRisk) {
      return {
        signal: 'AVOID',
        reasons: ['Mint authority active with unlocked/dev-controlled LP — high rug risk overrides TA signal.'],
        score: 5,
      };
    }
  }

  if (ind.rsiSignal === 'overbought') {
    return {
      signal: 'AVOID',
      reasons: ['RSI overbought — price extended. Wait for RSI to fall below 65 before entry.'],
      score: 10,
    };
  }
  if (ind.momentumTrend === 'decelerating' && ind.buyPressureSignal === 'weak') {
    return {
      signal: 'AVOID',
      reasons: ['Momentum decelerating with weak buy pressure — trend is fading. Avoid entry.'],
      score: 15,
    };
  }
  if (ind.buyPressureSignal === 'weak' && ind.volumeTrend === 'contracting') {
    return {
      signal: 'AVOID',
      reasons: ['Volume contracting with sell-side dominance — distribution in progress.'],
      score: 12,
    };
  }

  // ── Insufficient data → WAIT ─────────────────────────────────────────────
  if (ind.dataQuality === 'empty') {
    return {
      signal: 'WAIT',
      reasons: ['No price history yet. Monitoring — entry levels will activate as chart data builds.'],
      score: 30,
    };
  }

  // ── Positive signals ─────────────────────────────────────────────────────
  if (ind.rsiSignal === 'oversold') {
    score += 20;
    reasons.push('RSI oversold — potential bounce setup.');
  }
  if (ind.emaCrossover === 'bullish') {
    score += 18;
    reasons.push('EMA-25 above EMA-75 — uptrend confirmed.');
  } else if (ind.emaCrossover === 'bearish') {
    score -= 15;
    reasons.push('EMA-25 below EMA-75 — downtrend. Wait for crossover.');
  }
  if (ind.priceVsEma8 === 'above') {
    score += 8;
    reasons.push('Price above EMA-25 — riding the trend.');
  } else if (ind.priceVsEma8 === 'below') {
    score -= 8;
  }
  if (ind.momentumTrend === 'accelerating') {
    score += 15;
    reasons.push('Momentum accelerating across m5/h1/h6 — strong directional move.');
  } else if (ind.momentumTrend === 'reversing') {
    score += 10;
    reasons.push('Short-term reversal pattern — early recovery signal.');
  }
  if (ind.volumeTrend === 'expanding') {
    score += 12;
    reasons.push('Volume expanding — buying activity is increasing.');
  } else if (ind.volumeTrend === 'contracting') {
    score -= 8;
    reasons.push('Volume contracting — lower conviction move.');
  }
  if (ind.buyPressureSignal === 'strong') {
    score += 10;
    reasons.push(`Buy pressure ${Math.round((ind.buyPressure ?? 0) * 100)}% in h1 — buyers dominant.`);
  } else if (ind.buyPressureSignal === 'neutral') {
    score += 3;
  }

  // Positive momentum h1 without being overbought
  if (ind.momentumH1 !== null && ind.momentumH1 > 5 && ind.momentumH1 < 30) {
    score += 5;
    reasons.push('Healthy h1 gain without excessive extension.');
  }

  // Data quality penalty
  if (ind.dataQuality === 'sparse') {
    score -= 10;
    reasons.push('Limited price history — signals based on DexScreener data only.');
  }

  // High volatility in 6h without pullback yet = risky
  if (ind.momentumH6 !== null && ind.momentumH6 > 100) {
    score -= 15;
    reasons.push('Price up >100% in 6h — elevated pullback risk. Tight stop required.');
  }

  score = Math.min(100, Math.max(0, score));
  const signal: EntrySignal = score >= 65 ? 'ENTRY' : score >= 40 ? 'WAIT' : 'AVOID';
  return { signal, reasons, score };
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Main entry point. Call from TradeSuggestionPanel on every render.
 * Synchronous and fast — no network calls.
 *
 * @param priceHistory  coin.priceHistory — from live WS feed (0–30 points)
 * @param features      EngineFeatures — after DexScreener enrichment
 */
export function analyzeTechnicals(
  priceHistory: { time: string; price: number }[],
  features: EngineFeatures,
): TechnicalAnalysis {
  const prices = priceHistory.map(p => p.price).filter(p => p > 0);
  const n = prices.length;

  const hasDexMtf = features.priceChangeH1 !== null || features.priceChangeM5 !== null;

  const dataQuality: TechnicalIndicators['dataQuality'] =
    n >= 21 && hasDexMtf ? 'rich'    :
    n >= 8  || hasDexMtf ? 'partial' :
    n >= 2               ? 'sparse'  : 'empty';

  // ── RSI-5 ────────────────────────────────────────────────────────────────
  const rsi14Raw = computeRSI(prices, 5);
  const rsi14    = rsi14Raw !== null ? Math.round(rsi14Raw * 10) / 10 : null;
  const rsiSignal: TechnicalIndicators['rsiSignal'] =
    rsi14 === null ? null :
    rsi14 < 35     ? 'oversold'   :
    rsi14 > 70     ? 'overbought' : 'neutral';

  // ── EMA 25/75 ─────────────────────────────────────────────────────────────
  const ema8  = computeEMA(prices, 25);
  const ema21 = computeEMA(prices, 75);
  const currentPrice = prices[prices.length - 1] ?? null;

  const emaCrossover: TechnicalIndicators['emaCrossover'] =
    ema8 !== null && ema21 !== null
      ? (ema8 > ema21 ? 'bullish' : ema8 < ema21 ? 'bearish' : 'neutral')
      : null;

  const priceVsEma8: TechnicalIndicators['priceVsEma8'] =
    currentPrice !== null && ema8 !== null
      ? (currentPrice >= ema8 ? 'above' : 'below')
      : null;

  // ── Momentum (DexScreener) ────────────────────────────────────────────────
  const momentumM5 = features.priceChangeM5;
  const momentumH1 = features.priceChangeH1;
  const momentumH6 = features.priceChangeH6;
  const momentumTrend = classifyMomentumTrend(momentumM5, momentumH1, momentumH6);

  // ── Volume trend ─────────────────────────────────────────────────────────
  const volumeH1usd    = features.volumeH1usd;
  const volumeH6usd    = features.volumeH6usd;
  const volumeAvgH1from6: number | null = volumeH6usd !== null ? volumeH6usd / 6 : null;
  const volumeTrend    = classifyVolumeTrend(volumeH1usd, volumeAvgH1from6);

  // ── Buy pressure ──────────────────────────────────────────────────────────
  const buyPressure = features.buyPressureH1;
  const buyPressureSignal: TechnicalIndicators['buyPressureSignal'] =
    buyPressure === null ? null :
    buyPressure > 0.60   ? 'strong' :
    buyPressure < 0.40   ? 'weak'   : 'neutral';

  const indicators: TechnicalIndicators = {
    rsi14, rsiSignal,
    ema8, ema21, emaCrossover, priceVsEma8,
    momentumM5, momentumH1, momentumH6, momentumTrend,
    volumeAvgH1from6, volumeTrend,
    buyPressure, buyPressureSignal,
    pricePointCount: n,
    dataQuality,
  };

  const { signal, reasons: signalReason, score: signalScore } =
    deriveEntrySignal(indicators, features);

  return { indicators, signal, signalReason, signalScore };
}

// ═══════════════════════════════════════════════════════════════════════════
// TRADING MINDSET ENGINE
// High-frequency memecoin scalping logic with strict 3-step hierarchy.
// Timeframe A (Macro): full price history → EMA structure + slope
// Timeframe B (Micro): last 20 points   → RSI mean reversion detection
// ═══════════════════════════════════════════════════════════════════════════

export type MindsetSignal = 'GREEN' | 'RED' | 'STANDBY' | 'LIQUIDITY_GAP';

export interface MindsetAnalysis {
  signal:      MindsetSignal;
  statusLine:  string;
  reasons:     string[];

  // Step status — null = not evaluated yet (gated by prior step)
  step1Macro:  boolean | null;
  step2Setup:  boolean | null;
  step3Entry:  boolean | null;

  // Populated only when signal === 'GREEN'
  slPrice?:      number;
  tpPrice?:      number;
  slMcap?:       number;
  tpMcap?:       number;
  rrRatio?:      number;
  trailingNote?: string;
}

/**
 * Apply the elite scalping mindset hierarchy to the current coin's price data.
 *
 * Strict order:
 *   Liquidity gate → Step 1 (macro EMA) → Step 2 (micro RSI reversion) → Step 3 (entry confirm)
 *
 * @param priceHistory  Live WebSocket trade price points
 * @param features      EngineFeatures (volumeH1/H6 used for liquidity gate)
 * @param currentMcap   Current market cap in USD (for SL/TP MC conversion)
 */
export function applyTradingMindset(
  priceHistory: { time: string; price: number }[],
  features: EngineFeatures,
  currentMcap: number,
): MindsetAnalysis {
  const prices = priceHistory.map(p => p.price).filter(p => p > 0);
  const n = prices.length;
  const currentPrice = n > 0 ? prices[n - 1] : 0;

  // ── Operational Rule: Liquidity Gate ────────────────────────────────────
  // Gate 1: volume declining (DexScreener data available)
  if (features.volumeH1usd !== null && features.volumeH6usd !== null) {
    const avgH1 = features.volumeH6usd / 6;
    if (avgH1 > 0 && features.volumeH1usd / avgH1 < 0.6) {
      return {
        signal: 'LIQUIDITY_GAP',
        statusLine: 'High Risk: Liquidity Gap. Stand by.',
        reasons: ['Volume declining — h1 volume is below 60% of h6 average. Liquidity is draining.'],
        step1Macro: null, step2Setup: null, step3Entry: null,
      };
    }
  }

  // Gate 2: spread proxy — if last 5 price points span > 1.5%, depth is suspect
  if (n >= 5) {
    const last5 = prices.slice(-5);
    const hi = Math.max(...last5);
    const lo = Math.min(...last5);
    const avg = last5.reduce((s, v) => s + v, 0) / last5.length;
    if (avg > 0 && (hi - lo) / avg > 0.015) {
      return {
        signal: 'LIQUIDITY_GAP',
        statusLine: 'High Risk: Liquidity Gap. Stand by.',
        reasons: [`Spread proxy ${((hi - lo) / avg * 100).toFixed(1)}% > 1.5% — bid/ask gap too wide, thin liquidity.`],
        step1Macro: null, step2Setup: null, step3Entry: null,
      };
    }
  }

  // Need at least 10 price points for any meaningful EMA/RSI analysis
  if (n < 10) {
    return {
      signal: 'STANDBY',
      statusLine: 'Insufficient price data. Stand by.',
      reasons: [`Only ${n} price points available — need 10+ to evaluate macro trend.`],
      step1Macro: null, step2Setup: null, step3Entry: null,
    };
  }

  // ── Step 1: Macro Trend (10s chart) ─────────────────────────────────────
  // EMA 25 must be ABOVE EMA 75 AND slope of EMA 25 must be POSITIVE
  const ema25 = computeEMA(prices, 25);
  const ema75 = computeEMA(prices, 75);

  // Slope: compare current EMA 25 vs EMA 25 computed on prices without the last ~5 points
  const slopeLookback = Math.max(3, Math.min(6, Math.floor(n / 4)));
  const ema25Earlier  = computeEMA(prices.slice(0, n - slopeLookback), 25);
  const slopePositive = ema25 !== null && ema25Earlier !== null ? ema25 > ema25Earlier : null;

  const step1Macro =
    ema25 !== null && ema75 !== null && slopePositive !== null
      ? ema25 > ema75 && slopePositive
      : null;

  if (step1Macro === false) {
    const reason =
      ema25 !== null && ema75 !== null && ema25 <= ema75
        ? `EMA 25 (${ema25.toExponential(2)}) is below EMA 75 — trend is INVALID. Stand by.`
        : 'EMA 25 slope is flat or negative — uptrend not confirmed. Stand by.';
    return {
      signal: 'STANDBY',
      statusLine: reason,
      reasons: [reason],
      step1Macro: false, step2Setup: null, step3Entry: null,
    };
  }

  if (step1Macro === null) {
    return {
      signal: 'STANDBY',
      statusLine: 'Insufficient price history for macro EMA evaluation. Stand by.',
      reasons: ['Need more price data to evaluate EMA 25 / EMA 75 structure.'],
      step1Macro: null, step2Setup: null, step3Entry: null,
    };
  }

  // ── Step 2: Micro Setup (1s chart) — Mean Reversion ─────────────────────
  // RSI 5 must have dropped BELOW 20 (oversold) and then crossed BACK ABOVE 25
  const microWindow = Math.min(20, n);
  const microPrices = prices.slice(-microWindow);

  // Scan for RSI < 20 at any point before the current reading
  let rsiWasOversold = false;
  for (let i = 5; i < microPrices.length - 1; i++) {
    const rsiAtI = computeRSI(microPrices.slice(0, i + 1), 5);
    if (rsiAtI !== null && rsiAtI < 20) {
      rsiWasOversold = true;
      break;
    }
  }

  const rsiCurrent = computeRSI(microPrices, 5);
  const step2Setup =
    rsiCurrent !== null
      ? rsiWasOversold && rsiCurrent > 25
      : null;

  if (!step2Setup) {
    let reason: string;
    if (rsiCurrent === null) {
      reason = 'Not enough price data for RSI-5 calculation.';
    } else if (!rsiWasOversold) {
      reason = `RSI-5 is ${rsiCurrent.toFixed(1)} — no oversold dip below 20 detected yet. Waiting for mean reversion setup.`;
    } else {
      reason = `RSI-5 is ${rsiCurrent.toFixed(1)} — oversold dip detected, but waiting for cross back above 25.`;
    }
    return {
      signal: 'STANDBY',
      statusLine: 'Buy opportunity is RED. No mean reversion setup yet.',
      reasons: [
        '✓ Step 1: Macro trend bullish — EMA 25 above EMA 75 with positive slope.',
        `✗ Step 2: ${reason}`,
      ],
      step1Macro: true, step2Setup: false, step3Entry: null,
    };
  }

  // ── Step 3: Entry Confirmation (1s chart) ────────────────────────────────
  // Price must close a candle ABOVE EMA 25
  const step3Entry = ema25 !== null && currentPrice > 0
    ? currentPrice > ema25
    : null;

  if (!step3Entry) {
    return {
      signal: 'RED',
      statusLine: 'Buy opportunity is RED. Price below EMA 25. Wait.',
      reasons: [
        '✓ Step 1: Macro trend bullish.',
        '✓ Step 2: RSI mean reversion confirmed.',
        `✗ Step 3: Price is BELOW EMA 25 — wait for a 1s candle close above EMA 25.`,
      ],
      step1Macro: true, step2Setup: true, step3Entry: false,
    };
  }

  // ── All 3 steps pass → GREEN ─────────────────────────────────────────────
  // SL = lowest price of the previous 5 price points ("previous 5s candle low")
  const prev5 = prices.slice(Math.max(0, n - 6), n - 1);
  const slPrice = prev5.length > 0 ? Math.min(...prev5) : currentPrice * 0.95;

  // TP = 1:2 Risk-to-Reward
  const riskPerUnit = currentPrice - slPrice;
  const tpPrice     = currentPrice + 2 * riskPerUnit;

  // Convert to MC (proportional to price ratio)
  const slMcap = currentMcap > 0 && currentPrice > 0
    ? currentMcap * (slPrice / currentPrice)
    : undefined;
  const tpMcap = currentMcap > 0 && currentPrice > 0
    ? currentMcap * (tpPrice / currentPrice)
    : undefined;

  return {
    signal:     'GREEN',
    statusLine: 'Buy opportunity is GREEN.',
    reasons: [
      '✓ Step 1: EMA 25 above EMA 75 with positive slope — macro trend BULLISH.',
      `✓ Step 2: RSI dipped below 20 and crossed back above 25 — mean reversion confirmed.`,
      '✓ Step 3: Price closed above EMA 25 — entry momentum confirmed.',
    ],
    step1Macro: true,
    step2Setup: true,
    step3Entry: true,
    slPrice,
    tpPrice,
    slMcap,
    tpMcap,
    rrRatio:      2,
    trailingNote: 'Trailing exit: shift to trailing stop if price closes below 1s EMA 25 after hitting +3% profit.',
  };
}

/**
 * Lightweight macro EMA check for the scanner HIGH CONFIDENCE filter.
 *
 * Returns:
 *   true  — EMA 25 is above EMA 75 with positive slope (bullish structure)
 *   false — EMA 25 is below EMA 75 or slope is negative (avoid)
 *   null  — not enough price data to determine (< 10 points → pass through)
 */
export function checkMacroEMAStructure(
  priceHistory: { time: string; price: number }[],
): boolean | null {
  const prices = priceHistory.map(p => p.price).filter(p => p > 0);
  const n = prices.length;
  if (n < 10) return null; // insufficient data — don't filter out

  const ema25 = computeEMA(prices, 25);
  const ema75 = computeEMA(prices, 75);
  if (ema25 === null || ema75 === null) return null;

  const lookback    = Math.max(3, Math.min(6, Math.floor(n / 4)));
  const ema25Earlier = computeEMA(prices.slice(0, n - lookback), 25);
  const slopePositive = ema25Earlier !== null ? ema25 > ema25Earlier : null;

  return ema25 > ema75 && (slopePositive !== false);
}
