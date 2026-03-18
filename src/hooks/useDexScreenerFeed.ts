/**
 * useDexScreenerFeed.ts
 * ---------------------
 * Polls DexScreener for already-trading Solana memecoins that are NOT
 * captured by the pumpportal.fun new-token WebSocket.
 *
 * Sources (all free, no API key, CORS-open):
 *   1. /token-profiles/latest/v1  — recently added / updated token profiles
 *      (newly listed tokens with images/socials — catches coins minutes to hours old)
 *   2. /token-boosts/top/v1       — tokens with active DexScreener boosts
 *      (community-highlighted tokens with momentum)
 *
 * Both sources return up to 30 tokens. After filtering for Solana:
 *   - deduplicate addresses
 *   - batch-fetch full pair data via /latest/dex/tokens/{addresses}
 *   - build Coin objects with priceHistory from % change deltas
 *   - quick-score each coin on arrival
 *
 * Poll interval: 60 seconds (conservative — DexScreener has no documented rate limit).
 * Max coins held: 50 (oldest dropped when window fills up).
 *
 * The hook merges cleanly with usePumpFunCoins: deduplication by address
 * is handled in App.tsx before passing to the bot engine and scanner.
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import type { Coin } from '../App';
import { buildPriceHistoryFromChanges } from '../services/tokenLookupService';
import { scoreToken, coinToFeatures } from '../engine';
import { fetchSolPrice } from '../services/pumpFunService';

// ── Config ─────────────────────────────────────────────────────────────────

const POLL_INTERVAL_MS = 60_000;   // 60 s between polls
const MAX_COINS        = 50;       // rolling window size
const BATCH_SIZE       = 30;       // DexScreener batch limit per /tokens call

const PROFILES_URL     = 'https://api.dexscreener.com/token-profiles/latest/v1';
const BOOSTS_URL       = 'https://api.dexscreener.com/token-boosts/top/v1';
const TOKENS_URL       = 'https://api.dexscreener.com/latest/dex/tokens/';

// ── DexScreener API types ──────────────────────────────────────────────────

interface DexProfile {
  chainId:      string;
  tokenAddress: string;
  icon?:        string;
  description?: string;
  links?:       { type: string; label?: string; url: string }[];
}

interface DexBoost {
  chainId:      string;
  tokenAddress: string;
  icon?:        string;
  description?: string;
  links?:       { type: string; label?: string; url: string }[];
}

interface DexPair {
  chainId:      string;
  dexId:        string;
  pairAddress:  string;
  baseToken:    { address: string; name: string; symbol: string };
  priceUsd?:    string;
  priceChange?: { m5?: number; h1?: number; h6?: number; h24?: number };
  volume?:      { m5?: number; h1?: number; h6?: number; h24?: number };
  txns?:        {
    m5?:  { buys: number; sells: number };
    h1?:  { buys: number; sells: number };
    h6?:  { buys: number; sells: number };
    h24?: { buys: number; sells: number };
  };
  liquidity?:   { usd?: number };
  marketCap?:   number;
  fdv?:         number;
  pairCreatedAt?: number;
  info?: {
    imageUrl?: string;
    websites?: { label: string; url: string }[];
    socials?:  { type: string; url: string }[];
  };
  boosts?: { active?: number };
}

// ── Helpers ────────────────────────────────────────────────────────────────

function mintToId(mint: string): number {
  let h = 0;
  for (let i = 0; i < mint.length; i++) h = (Math.imul(31, h) + mint.charCodeAt(i)) | 0;
  return Math.abs(h);
}

/** Convert a DexScreener pair + optional profile into a Coin object. */
function pairToCoin(
  pair: DexPair,
  profile: DexProfile | DexBoost | null,
): Coin {
  const price  = parseFloat(pair.priceUsd ?? '0') || 0;
  const mc     = pair.marketCap ?? pair.fdv ?? 0;
  const mint   = pair.baseToken.address;

  // Price history from % changes (gives the chart 5 meaningful points)
  const priceHistory = buildPriceHistoryFromChanges(price, pair.priceChange ?? {});

  // Socials — prefer profile links, fall back to pair info socials
  const socialLinks = [
    ...(profile?.links ?? []),
    ...(pair.info?.socials ?? []),
  ];
  const twitterEntry  = socialLinks.find(l => l.type === 'twitter');
  const telegramEntry = socialLinks.find(l => l.type === 'telegram');
  const websiteEntry  = pair.info?.websites?.[0];

  // Volume 5m
  const volume5m = pair.volume?.m5 ?? 0;

  // Age in minutes
  const age = pair.pairCreatedAt ? (Date.now() - pair.pairCreatedAt) / 60_000 : 0;

  // Image: profile icon → pair info image → identicon fallback
  const image =
    profile?.icon ??
    pair.info?.imageUrl ??
    `https://api.dicebear.com/7.x/identicon/svg?seed=${mint}`;

  return {
    id:               mintToId(mint),
    address:          mint,
    name:             pair.baseToken.name  || 'Unknown',
    symbol:           pair.baseToken.symbol || '???',
    age,
    mc,
    volume5m,
    price,
    holders:          0,
    devHold:          -1,
    top10:            -1,
    bundlePct:        -1,
    sniperHold:       -1,
    isBundled:        false,
    image,
    priceHistory,
    description:      profile?.description ?? '',
    createdTimestamp: pair.pairCreatedAt ?? undefined,
    isGraduated:      pair.dexId !== 'pumpfun',
    raydiumPool:      null,
    twitter:          twitterEntry?.url  ?? null,
    telegram:         telegramEntry?.url ?? null,
    website:          websiteEntry?.url  ?? null,
    replyCount:       0,
    isKingOfHill:     false,
    vSolReserves:     0,
    vTokenReserves:   0,
    quickRiskScore:   undefined,
    isManualLookup:   false,
    // Tag so the scanner can show the source
    fromDexFeed:      true,
  } as Coin & { fromDexFeed: boolean };
}

/** Fetch token profiles or boosts from DexScreener, filtered to Solana. */
async function fetchSolanaAddresses(url: string): Promise<string[]> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return [];
    const data: (DexProfile | DexBoost)[] = await res.json();
    return data
      .filter(d => d.chainId === 'solana')
      .map(d => d.tokenAddress)
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** Batch-fetch full pair data for a list of mint addresses. */
async function fetchPairs(addresses: string[]): Promise<Map<string, DexPair>> {
  const byMint = new Map<string, DexPair>();
  if (addresses.length === 0) return byMint;

  // Slice to batch limit
  const batch = addresses.slice(0, BATCH_SIZE);

  try {
    const res = await fetch(
      `${TOKENS_URL}${batch.join(',')}`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!res.ok) return byMint;
    const data = await res.json();
    const pairs: DexPair[] = data?.pairs ?? [];

    for (const p of pairs) {
      if (p.chainId !== 'solana') continue;
      const addr = p.baseToken?.address;
      if (!addr) continue;
      // Keep highest-liquidity pair per address
      const existing = byMint.get(addr);
      if (!existing || (p.liquidity?.usd ?? 0) > (existing.liquidity?.usd ?? 0)) {
        byMint.set(addr, p);
      }
    }
  } catch { /* silent */ }

  return byMint;
}

// ── Hook ───────────────────────────────────────────────────────────────────

export interface UseDexScreenerFeedResult {
  dexCoins:     Coin[];
  isLoading:    boolean;
  lastFetchAt:  number | null;   // ms timestamp of last successful fetch
  forceRefresh: () => void;      // trigger an immediate out-of-cycle fetch
}

export function useDexScreenerFeed(): UseDexScreenerFeedResult {
  const [dexCoins, setDexCoins]       = useState<Coin[]>([]);
  const [isLoading, setIsLoading]     = useState(false);
  const [lastFetchAt, setLastFetchAt] = useState<number | null>(null);

  const solPriceRef = useRef<number>(150); // rough fallback; overwritten on first fetch

  // ── SOL price sync (shared with usePumpFunCoins but we need our own ref) ─
  useEffect(() => {
    fetchSolPrice().then(p => { if (p > 0) solPriceRef.current = p; });
    const id = setInterval(() => {
      fetchSolPrice().then(p => { if (p > 0) solPriceRef.current = p; });
    }, 5 * 60_000);
    return () => clearInterval(id);
  }, []);

  // ── Main fetch function ────────────────────────────────────────────────

  const doFetch = useCallback(async () => {
    setIsLoading(true);
    try {
      // 1. Fetch Solana addresses from both sources in parallel
      const [profileAddrs, boostAddrs] = await Promise.all([
        fetchSolanaAddresses(PROFILES_URL),
        fetchSolanaAddresses(BOOSTS_URL),
      ]);

      // Deduplicate
      const uniqueAddrs = [...new Set([...profileAddrs, ...boostAddrs])];
      if (uniqueAddrs.length === 0) return;

      // 2. Batch-fetch full pair data
      const pairsMap = await fetchPairs(uniqueAddrs);
      if (pairsMap.size === 0) return;

      // 3. Convert to Coin objects
      const newCoins: Coin[] = [];
      for (const [, pair] of pairsMap) {
        // Basic quality gates — skip dust/inactive pairs
        const mc    = pair.marketCap ?? pair.fdv ?? 0;
        const price = parseFloat(pair.priceUsd ?? '0') || 0;
        if (mc < 1_000 || price <= 0) continue;

        const coin = pairToCoin(pair, null);

        // Quick risk score
        const feats  = coinToFeatures(coin);
        const scored = scoreToken(coin.address, feats, 'fast');
        coin.quickRiskScore = scored.scores.overallRiskScore;

        newCoins.push(coin);
      }

      if (newCoins.length === 0) return;

      // 4. Merge with existing dexCoins — replace updated entries, append new ones
      setDexCoins(prev => {
        const existingMap = new Map(prev.map(c => [c.address, c]));
        for (const coin of newCoins) {
          existingMap.set(coin.address, coin);  // upsert
        }
        // Keep rolling window of MAX_COINS newest (by createdTimestamp or insertion order)
        const merged = [...existingMap.values()];
        merged.sort((a, b) =>
          (b.createdTimestamp ?? 0) - (a.createdTimestamp ?? 0),
        );
        return merged.slice(0, MAX_COINS);
      });

      setLastFetchAt(Date.now());
    } catch { /* silent — source is supplementary */ }
    finally {
      setIsLoading(false);
    }
  }, []);

  // ── Poll on mount and every POLL_INTERVAL_MS ──────────────────────────

  useEffect(() => {
    doFetch();
    const id = setInterval(doFetch, POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [doFetch]);

  return { dexCoins, isLoading, lastFetchAt, forceRefresh: doFetch };
}
