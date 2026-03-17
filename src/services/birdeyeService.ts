/**
 * birdeyeService.ts
 * -----------------
 * Birdeye token analytics enrichment.
 *
 * Populates:
 *   holderGrowth24h  ← unique wallet change over 24h
 *   holderCount      ← Birdeye holder count (fallback if Helius didn't return one)
 *   maxDrawdown1h    ← 24h price change % (stored as maxDrawdown1h if negative)
 *
 * Requires VITE_BIRDEYE_API_KEY (free at birdeye.so).
 * Gracefully returns unchanged features for all fields if key not set or API fails.
 */

import type { EngineFeatures } from '../engine/types';

const BIRDEYE_KEY = (import.meta.env.VITE_BIRDEYE_API_KEY as string | undefined) ?? '';
const BIRDEYE_BASE = 'https://public-api.birdeye.so';

interface BirdeyeTokenOverview {
  price: number;
  priceChange24hPercent: number;
  v24hUSD: number;
  v24hChangePercent: number;
  uniqueWallet24h: number;
  uniqueWalletHistory24h: number;
  holder: number;
}

async function fetchTokenOverview(mintAddress: string): Promise<BirdeyeTokenOverview | null> {
  if (!BIRDEYE_KEY) return null;
  try {
    const res = await fetch(
      `${BIRDEYE_BASE}/defi/token_overview?address=${mintAddress}`,
      {
        headers: { 'X-API-KEY': BIRDEYE_KEY, 'x-chain': 'solana' },
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (!res.ok) return null;
    const data = await res.json();
    return (data?.data as BirdeyeTokenOverview) ?? null;
  } catch {
    return null;
  }
}

export async function enrichFeaturesFromBirdeye(
  mintAddress: string,
  feats: EngineFeatures,
): Promise<EngineFeatures> {
  const overview = await fetchTokenOverview(mintAddress);
  if (!overview) return feats;

  // holderGrowth24h: % change in unique wallets over 24h
  const holderGrowth24h =
    overview.uniqueWalletHistory24h > 0
      ? ((overview.uniqueWallet24h - overview.uniqueWalletHistory24h) / overview.uniqueWalletHistory24h) * 100
      : feats.holderGrowth24h;

  // holderCount: use Birdeye's holder count if Helius didn't return one
  const holderCount =
    feats.holderCount == null && overview.holder > 0
      ? overview.holder
      : feats.holderCount;

  // maxDrawdown1h: use 24h price change if it's worse than what we already have
  const priceChange24h = overview.priceChange24hPercent;
  const maxDrawdown1h =
    priceChange24h < 0 &&
    (feats.maxDrawdown1h === null || priceChange24h < feats.maxDrawdown1h)
      ? priceChange24h
      : feats.maxDrawdown1h;

  return {
    ...feats,
    holderGrowth24h,
    holderCount,
    maxDrawdown1h,
  };
}
