/**
 * dexScreenerService.ts
 * ---------------------
 * DexScreener enrichment for the AI engine.
 *
 * Extracts fields from the DexScreener API response that are not available
 * from the live WebSocket feed or Solana RPC:
 *
 *   maxDrawdown1h      ← priceChange.h1 (if negative)
 *   botVolumeRatio     ← derived from txns.h1 buy/sell counts
 *   volume5m           ← volume.m5 (fills in for CA lookups)
 *   dexBoostActive     ← boosts.active > 0 (paid DexScreener listing)
 *   priorLaunchMaxMcap ← max marketCap of other Solana tokens with same symbol
 *
 * Free, no API key, CORS-open.
 */

import type { EngineFeatures } from '../engine/types';

const DEXSCREENER_TOKENS_URL = 'https://api.dexscreener.com/latest/dex/tokens/';
const DEXSCREENER_SEARCH_URL = 'https://api.dexscreener.com/latest/dex/search?q=';

// Session-level liquidity cache for RAPID_LP_WITHDRAWAL detection.
// Stores the liquidity observed per mint and when it was last seen.
// If liquidity drops >40% from a reading taken 30+ min ago, the flag fires.
const _liqCache = new Map<string, { liq: number; ts: number }>();

interface DexPairFull {
  chainId: string;
  dexId: string;
  priceUsd?: string;
  priceChange?: { m5?: number; h1?: number; h6?: number; h24?: number };
  volume?: { m5?: number; h1?: number; h24?: number };
  txns?: {
    m5?:  { buys: number; sells: number };
    h1?:  { buys: number; sells: number };
    h6?:  { buys: number; sells: number };
    h24?: { buys: number; sells: number };
  };
  liquidity?: { usd?: number };
  marketCap?: number;
  fdv?: number;
  boosts?: { active?: number };
  info?: { holders?: number };
  baseToken?: { address?: string; symbol?: string; name?: string };
}

async function fetchPair(mintAddress: string): Promise<DexPairFull | null> {
  try {
    const res = await fetch(`${DEXSCREENER_TOKENS_URL}${mintAddress}`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const pairs: DexPairFull[] = data?.pairs ?? [];
    const solana = pairs.filter(p => p.chainId === 'solana');
    if (solana.length === 0) return null;
    return solana.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
  } catch {
    return null;
  }
}

/**
 * Search DexScreener for other Solana tokens with the same symbol.
 * Returns the highest market cap ($) found among prior launches,
 * excluding the current mint. Returns 0 if none found.
 *
 * Used to detect repeat pump-and-dump launches under the same name.
 */
async function findPriorLaunchMaxMcap(
  symbol: string,
  currentMint: string,
): Promise<number> {
  if (!symbol || symbol.length < 2) return 0;
  try {
    const res = await fetch(
      `${DEXSCREENER_SEARCH_URL}${encodeURIComponent(symbol)}`,
      { signal: AbortSignal.timeout(8_000) },
    );
    if (!res.ok) return 0;
    const data = await res.json();
    const pairs: DexPairFull[] = data?.pairs ?? [];

    let maxMcap = 0;
    for (const p of pairs) {
      // Only Solana, only exact symbol match, exclude the current token
      if (p.chainId !== 'solana') continue;
      if (p.baseToken?.address === currentMint) continue;
      if (p.baseToken?.symbol?.toUpperCase() !== symbol.toUpperCase()) continue;
      const mc = p.marketCap ?? p.fdv ?? 0;
      if (mc > maxMcap) maxMcap = mc;
    }
    return maxMcap;
  } catch {
    return 0;
  }
}

/**
 * Derive a bot-volume-ratio estimate from h1 transaction counts.
 *
 * Two signals combined:
 *   1. Sell pressure: if >70% of txns are sells, likely a dump in progress (high risk)
 *   2. Wash-trade balance: perfectly balanced buys/sells suggest wash trading
 *
 * Returns 0–1 where > 0.7 triggers the BOT_DOMINATED_VOLUME flag.
 */
function deriveBotVolumeRatio(txns: { buys: number; sells: number }): number {
  const total = txns.buys + txns.sells;
  if (total === 0) return 0;

  const sellRatio = txns.sells / total;
  const imbalance = Math.abs(txns.buys - txns.sells) / total;
  const washScore = 1 - imbalance; // 1.0 = perfectly balanced (suspicious), 0 = all one-sided

  // Dump signal: heavy selling pressure
  if (sellRatio > 0.7) return Math.max(washScore, 0.75);

  return washScore;
}

/**
 * Enrich EngineFeatures with DexScreener market data.
 * Only overwrites null fields — does not replace live feed data already populated.
 *
 * @param tokenSymbol  e.g. "BONK" — used for repeat-launch detection search
 */
export async function enrichFeaturesFromDex(
  mintAddress: string,
  feats: EngineFeatures,
  tokenSymbol?: string,
): Promise<EngineFeatures> {
  const [pair, priorMcap] = await Promise.all([
    fetchPair(mintAddress),
    tokenSymbol ? findPriorLaunchMaxMcap(tokenSymbol, mintAddress) : Promise.resolve(0),
  ]);
  if (!pair && priorMcap === 0) return feats;

  // maxDrawdown1h: use h1 price change if it's a drop (negative value)
  const priceChange1h = pair?.priceChange?.h1 ?? null;
  const maxDrawdown1h =
    priceChange1h !== null && priceChange1h < 0
      ? priceChange1h
      : feats.maxDrawdown1h;

  // botVolumeRatio: derived from h1 txn counts
  const h1Txns = pair?.txns?.h1;
  const botVolumeRatio =
    h1Txns && (h1Txns.buys + h1Txns.sells) > 5
      ? deriveBotVolumeRatio(h1Txns)
      : feats.botVolumeRatio;

  // volume5m: fill in if not already set by live feed
  const volume5m =
    feats.volume5m === 0 && (pair?.volume?.m5 ?? 0) > 0
      ? pair!.volume!.m5!
      : feats.volume5m;

  // marketCapUsd: prefer DexScreener's value if we don't have one
  const marketCapUsd =
    feats.marketCapUsd === 0
      ? (pair?.marketCap ?? pair?.fdv ?? 0)
      : feats.marketCapUsd;

  // holderCount: use DexScreener's info.holders if Helius didn't return one.
  // Fall back to cumulative unique-buyer estimate (h24 buys ≈ lower bound on unique holders).
  let holderCount = feats.holderCount;
  if (holderCount == null || holderCount <= 1) {
    if (pair?.info?.holders != null && pair.info.holders > 1) {
      holderCount = pair.info.holders;
    } else {
      const h24Buys = pair?.txns?.h24?.buys ?? 0;
      const h6Buys  = pair?.txns?.h6?.buys  ?? 0;
      const est = Math.max(h24Buys, h6Buys);
      if (est > 1) holderCount = est;
    }
  }

  // dexBoostActive: developer paid for a DexScreener boost — positive sustainability signal
  const dexBoostActive = pair
    ? (pair.boosts?.active ?? 0) > 0
    : feats.dexBoostActive;

  // RAPID_LP_WITHDRAWAL: compare current liquidity against a session-cached prior reading.
  // Only fires when we have a reading that is ≥30 min old and liquidity dropped >40%.
  const currentLiq = pair?.liquidity?.usd ?? 0;
  let liquidityRemovedPct24h = feats.liquidityRemovedPct24h;
  if (currentLiq > 0) {
    const cached = _liqCache.get(mintAddress);
    const now = Date.now();
    if (cached && now - cached.ts >= 30 * 60 * 1000 && cached.liq > 0) {
      const deltaPct = ((currentLiq - cached.liq) / cached.liq) * 100;
      if (deltaPct < -40) {
        liquidityRemovedPct24h = Math.abs(deltaPct);
      }
    }
    // Update cache unconditionally so the reading age is accurate
    _liqCache.set(mintAddress, { liq: currentLiq, ts: now });
  }

  // priorLaunchMaxMcap: highest MC seen in prior launches with the same symbol
  const priorLaunchMaxMcap =
    priorMcap > 0 ? priorMcap : feats.priorLaunchMaxMcap;

  // ── Technical / multi-timeframe signals ──────────────────────────────────

  // Raw signed price changes (distinct from maxDrawdown1h which is abs-negative only)
  const priceChangeM5 = pair?.priceChange?.m5 ?? null;
  const priceChangeH1 = pair?.priceChange?.h1 ?? null;
  const priceChangeH6 = pair?.priceChange?.h6 ?? null;

  // Buy pressure: fraction of h1 transactions that are buys (distinct from botVolumeRatio)
  const h1Buys  = pair?.txns?.h1?.buys  ?? 0;
  const h1Sells = pair?.txns?.h1?.sells ?? 0;
  const buyPressureH1 = (h1Buys + h1Sells) > 0
    ? h1Buys / (h1Buys + h1Sells)
    : null;

  // Volume: h1 direct, h6 estimated from txn count × avg trade size
  const volumeH1usd = pair?.volume?.h1 ?? null;
  let volumeH6usd: number | null = null;
  const h6Buys  = pair?.txns?.h6?.buys  ?? 0;
  const h6Sells = pair?.txns?.h6?.sells ?? 0;
  if (volumeH1usd !== null && (h1Buys + h1Sells) > 0 && (h6Buys + h6Sells) > 0) {
    const avgTrade = volumeH1usd / (h1Buys + h1Sells);
    volumeH6usd = avgTrade * (h6Buys + h6Sells);
  } else if ((pair?.volume as { h24?: number } | undefined)?.h24 != null) {
    // cruder fallback: h6 ≈ h24 / 4
    volumeH6usd = ((pair?.volume as { h24?: number })?.h24 ?? 0) / 4;
  }

  // devExitScore: sell pressure proxy weighted by price drawdown.
  // Formula: (1 - buyPressure) * abs(drawdown / 100), clamped 0–1.
  // A score near 1 means heavy selling + steep price drop — consistent with insider exit.
  // This provides real data for the DEV_EXIT_SIGNAL flag (previously the DEV_DUMPING
  // flag was entirely dormant with no data source).
  let devExitScore: number | null = null;
  if (buyPressureH1 !== null && maxDrawdown1h !== null && maxDrawdown1h < 0) {
    devExitScore = Math.min(1, (1 - buyPressureH1) * Math.abs(maxDrawdown1h / 100));
  }

  // devDumpPct24h: estimate dev sell-off from sell dominance + dev hold context.
  // When devHoldPct is known and sell pressure is dominant (>60% sells in h1),
  // we estimate what fraction of dev holdings were likely sold based on the
  // sell-side volume relative to market cap.
  // This is a proxy — true wallet-level tracking would require Helius/RPC.
  let devDumpPct24h = feats.devDumpPct24h;
  if (devDumpPct24h == null && feats.devHoldPct != null && feats.devHoldPct > 0) {
    const sellPressure = (h1Buys + h1Sells) > 0 ? h1Sells / (h1Buys + h1Sells) : 0;
    if (sellPressure > 0.6 && volumeH1usd !== null && marketCapUsd > 0) {
      // Estimate: if sells dominate, the sell volume as % of dev's share of MC
      const devShareUsd = marketCapUsd * (feats.devHoldPct / 100);
      if (devShareUsd > 0) {
        // Conservative: only attribute the excess sell-side to dev (above 50/50 baseline)
        const excessSellRatio = sellPressure - 0.5;
        const estimatedDevSellUsd = volumeH1usd * excessSellRatio;
        devDumpPct24h = Math.min(100, (estimatedDevSellUsd / devShareUsd) * 100);
      }
    }
  }

  // holderGrowth24h: buy-acceleration ratio as a proxy for wallet growth.
  // Compares the h1 buy rate vs the 6h average buy rate (h6Buys / 6).
  // Positive = buyers accelerating (more wallets entering); negative = decelerating.
  // Replaces the Birdeye uniqueWallet metric — free, uses already-fetched txns data.
  let holderGrowth24h = feats.holderGrowth24h ?? null;
  if (holderGrowth24h == null) {
    const h6BaseRate = h6Buys / 6;
    if (h6BaseRate > 0) {
      holderGrowth24h = ((h1Buys / h6BaseRate) - 1) * 100;
    } else if (h1Buys > 0) {
      holderGrowth24h = null; // not enough baseline data
    }
  }

  return {
    ...feats,
    maxDrawdown1h,
    botVolumeRatio,
    volume5m,
    marketCapUsd,
    holderCount,
    dexBoostActive,
    liquidityRemovedPct24h,
    devDumpPct24h,
    priorLaunchMaxMcap,
    priceChangeM5,
    priceChangeH1,
    priceChangeH6,
    buyPressureH1,
    volumeH1usd,
    volumeH6usd,
    devExitScore,
    holderGrowth24h,
  };
}
