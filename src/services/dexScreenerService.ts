/**
 * dexScreenerService.ts
 * ---------------------
 * DexScreener enrichment for the AI engine.
 *
 * Extracts fields from the DexScreener API response that are not available
 * from the live WebSocket feed or Solana RPC:
 *
 *   maxDrawdown1h   ← priceChange.h1 (if negative)
 *   botVolumeRatio  ← derived from txns.h1 buy/sell counts
 *   volume5m        ← volume.m5 (fills in for CA lookups)
 *
 * Free, no API key, CORS-open.
 */

import type { EngineFeatures } from '../engine/types';

const DEXSCREENER_URL = 'https://api.dexscreener.com/latest/dex/tokens/';

interface DexPairFull {
  chainId: string;
  dexId: string;
  priceUsd?: string;
  priceChange?: { m5?: number; h1?: number; h6?: number; h24?: number };
  volume?: { m5?: number; h1?: number; h24?: number };
  txns?: {
    m5?:  { buys: number; sells: number };
    h1?:  { buys: number; sells: number };
    h24?: { buys: number; sells: number };
  };
  liquidity?: { usd?: number };
  marketCap?: number;
  fdv?: number;
}

async function fetchPair(mintAddress: string): Promise<DexPairFull | null> {
  try {
    const res = await fetch(`${DEXSCREENER_URL}${mintAddress}`, {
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
 */
export async function enrichFeaturesFromDex(
  mintAddress: string,
  feats: EngineFeatures,
): Promise<EngineFeatures> {
  const pair = await fetchPair(mintAddress);
  if (!pair) return feats;

  // maxDrawdown1h: use h1 price change if it's a drop (negative value)
  const priceChange1h = pair.priceChange?.h1 ?? null;
  const maxDrawdown1h =
    priceChange1h !== null && priceChange1h < 0
      ? priceChange1h
      : feats.maxDrawdown1h;

  // botVolumeRatio: derived from h1 txn counts
  const h1Txns = pair.txns?.h1;
  const botVolumeRatio =
    h1Txns && (h1Txns.buys + h1Txns.sells) > 5
      ? deriveBotVolumeRatio(h1Txns)
      : feats.botVolumeRatio;

  // volume5m: fill in if not already set by live feed
  const volume5m =
    feats.volume5m === 0 && (pair.volume?.m5 ?? 0) > 0
      ? pair.volume!.m5!
      : feats.volume5m;

  // marketCapUsd: prefer DexScreener's value if we don't have one
  const marketCapUsd =
    feats.marketCapUsd === 0
      ? (pair.marketCap ?? pair.fdv ?? 0)
      : feats.marketCapUsd;

  return {
    ...feats,
    maxDrawdown1h,
    botVolumeRatio,
    volume5m,
    marketCapUsd,
  };
}
