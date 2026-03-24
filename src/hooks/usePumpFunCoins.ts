/**
 * usePumpFunCoins.ts
 * ------------------
 * Drives the live pump.fun coin feed.
 *
 * Data flow (no pump.fun REST API — Cloudflare blocks server-side proxies):
 *   pumpportal.fun WS → new token event
 *     └─► add stub coin to list immediately (name/symbol/MC)
 *     └─► fetch IPFS metadata URI → update image / description / socials
 *
 * SOL price: fetched from CoinGecko on mount and refreshed every 5 min.
 * Age ticker: every 10 s recalculates age from stored createdTimestamp.
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import type { Coin } from '../App';
import {
  PumpPortalNewToken,
  PumpPortalTradeEvent,
  fetchTokenMetadata,
  fetchSolPrice,
  subscribeBackendFeed,
  subscribeTradeEvents,
} from '../services/pumpFunService';
import { scoreToken, coinToFeatures } from '../engine';
import { addToReviewQueue } from '../engine/autoTrainer';
import { forwardTradeEvent } from '../services/hypcApiService';
import type { HypeResult } from '../services/hypcApiService';

const REFRESH_INTERVAL_S = 15; // seconds between DexScreener MC refreshes

// ── Helpers ───────────────────────────────────────────────────────────────

/** Deterministic numeric ID from a base58 mint address. */
function mintToId(mint: string): number {
  let h = 0;
  for (let i = 0; i < mint.length; i++) {
    h = (Math.imul(31, h) + mint.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

/**
 * Build a Coin from a pumpportal.fun "create" WebSocket event.
 *
 * Price & market cap are computed from the bonding-curve reserves:
 *   price_sol  = vSolInBondingCurve (lamports) / 1e9
 *              ÷ vTokensInBondingCurve (raw units) × 1e6   (6 decimals)
 *   price_usd  = price_sol × solPrice
 *   mc_usd     = marketCapSol × solPrice
 *
 * On-chain analysis fields (devHold, bundlePct, top10, sniperHold) are
 * set to -1 ("not loaded") — the UI renders "—" for these.
 */
function portalTokenToCoin(token: PumpPortalNewToken, solPrice: number): Coin {
  const mcUsd = token.marketCapSol * solPrice;
  const priceUsd =
    token.vTokensInBondingCurve > 0
      ? (token.vSolInBondingCurve / 1e9 / (token.vTokensInBondingCurve / 1e6)) * solPrice
      : 0;

  return {
    id: mintToId(token.mint),
    address: token.mint,
    name: token.name || 'Unknown',
    symbol: token.symbol || '???',
    age: 0,
    mc: mcUsd,
    volume5m: 0,
    price: priceUsd,
    holders: 0,
    devHold: -1,
    top10: -1,
    bundlePct: -1,
    sniperHold: -1,
    isBundled: false,
    image: `https://api.dicebear.com/7.x/identicon/svg?seed=${token.mint}`,
    priceHistory: [{ time: '0m', price: priceUsd }],
    description: '',
    createdTimestamp: Date.now(),
    isGraduated: false,
    raydiumPool: null,
    twitter: null,
    telegram: null,
    website: null,
    replyCount: 0,
    isKingOfHill: false,
    vSolReserves: token.vSolInBondingCurve,
    vTokenReserves: token.vTokensInBondingCurve,
  };
}

// ── Hook ──────────────────────────────────────────────────────────────────

export interface UsePumpFunCoinsResult {
  coins: Coin[];
  isLoading: boolean;       // true while the WebSocket is still connecting
  error: string | null;
  wsConnected: boolean;
  refreshCountdown: number; // seconds until next auto-refresh (15 → 0)
  forceRefresh: () => void; // trigger an immediate DexScreener MC refresh
}

export function usePumpFunCoins(): UsePumpFunCoinsResult {
  const [coins, setCoins] = useState<Coin[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [refreshCountdown, setRefreshCountdown] = useState(REFRESH_INTERVAL_S);

  // Shared SOL price — updated every 5 min, used synchronously in WS handler
  const solPriceRef = useRef<number>(0);

  // Mints currently being enriched — prevents duplicate metadata fetches
  const enrichingRef = useRef<Set<string>>(new Set());

  // Rolling 5-minute trade buffer per mint: { time (ms), sol (SOL amount) }
  const tradeBufferRef = useRef<Map<string, { time: number; sol: number }[]>>(new Map());

  // subscribeMint is returned by subscribeNewTokens; stored in ref so onToken can call it
  const subscribeMintRef = useRef<(mint: string) => void>(() => {});

  // Mirror of coins state for async refresh (avoids stale closure)
  const coinsRef = useRef<Coin[]>([]);
  useEffect(() => { coinsRef.current = coins; }, [coins]);

  // ── 1. SOL price (CoinGecko — free, CORS-open) ───────────────────────────
  useEffect(() => {
    const refresh = async () => {
      const p = await fetchSolPrice();
      if (p > 0) solPriceRef.current = p;
    };
    refresh();
    const id = setInterval(refresh, 5 * 60_000);
    return () => clearInterval(id);
  }, []);

  // ── 2. WebSocket — new token + trade events ──────────────────────────────
  useEffect(() => {
    // Trade-events WS (pumpportal.fun) — per-mint buy/sell for real-time price/volume.
    // Degrades gracefully if pumpportal.fun is unreachable (e.g. IP blocked).
    const { cleanup: tradeCleanup, subscribeMint } = subscribeTradeEvents(
      (trade: PumpPortalTradeEvent) => {
        const now = Date.now();
        const fiveMinAgo = now - 5 * 60_000;
        const solPrice = solPriceRef.current;

        // Forward to backend velocity tracker (fire-and-forget)
        // vSolInBondingCurve may be undefined for graduated tokens (PumpSwap/Raydium)
        forwardTradeEvent(trade.mint, trade.traderPublicKey ?? '', trade.vSolInBondingCurve ?? 0, now);

        // Update rolling 5-minute trade buffer for this mint (capped at 50 entries)
        const buf = tradeBufferRef.current.get(trade.mint) ?? [];
        const newBuf = [
          ...buf.filter((t) => t.time > fiveMinAgo),
          { time: now, sol: trade.solAmount },
        ].slice(-50);
        tradeBufferRef.current.set(trade.mint, newBuf);

        // Derived values from trade
        const vol5mUsd = newBuf.reduce((s, t) => s + t.sol, 0) * solPrice;
        const priceUsd =
          trade.vTokensInBondingCurve > 0
            ? (trade.vSolInBondingCurve / 1e9 / (trade.vTokensInBondingCurve / 1e6)) * solPrice
            : 0;
        const mcUsd = trade.marketCapSol * solPrice;
        const timeLabel = new Date().toLocaleTimeString('en-US', {
          hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
        });

        setCoins((prev) =>
          prev.map((c) => {
            if (c.address !== trade.mint) return c;
            const newHistory = [...c.priceHistory, { time: timeLabel, price: priceUsd }].slice(-30);
            return { ...c, price: priceUsd, mc: mcUsd, volume5m: vol5mUsd, priceHistory: newHistory };
          })
        );
      },
    );

    // Store subscribeMint so the onToken callback below can call it
    subscribeMintRef.current = subscribeMint;

    // Backend feed WS — new token events proxied through the backend.
    // Primary source is Helius logsSubscribe; pumpportal.fun is a supplemental
    // source on the backend side. Neither requires a direct browser connection.
    const { cleanup: feedCleanup } = subscribeBackendFeed(
      async (token: PumpPortalNewToken) => {
        if (enrichingRef.current.has(token.mint)) return;
        enrichingRef.current.add(token.mint);

        // Add stub immediately so the coin appears at the top of the list
        const stub = portalTokenToCoin(token, solPriceRef.current);

        // Fast risk score on arrival — used for confidence filter
        const quickFeats = coinToFeatures(stub);
        const quickResult = scoreToken(stub.address, quickFeats, 'fast');
        stub.quickRiskScore = quickResult.scores.overallRiskScore;

        // Queue for background outcome review after 2h (auto-training)
        addToReviewQueue({ address: stub.address, name: stub.name, symbol: stub.symbol, mc: stub.mc });

        setCoins((prev) => {
          if (prev.some((c) => c.address === token.mint)) return prev;
          return [stub, ...prev.slice(0, 49)];
        });

        // Subscribe to live trades for this mint
        subscribeMintRef.current(token.mint);

        // Enrich with metadata from IPFS / Arweave (image, description, socials)
        try {
          const meta = await fetchTokenMetadata(token.uri);
          setCoins((prev) =>
            prev.map((c) =>
              c.address !== token.mint
                ? c
                : {
                    ...c,
                    image: meta.image || c.image,
                    description: meta.description || '',
                    twitter: meta.twitter || null,
                    telegram: meta.telegram || null,
                    website: meta.website || null,
                  }
            )
          );
        } catch {
          // Non-critical — stub data is sufficient for display
        } finally {
          enrichingRef.current.delete(token.mint);
        }
        // Hype analysis is triggered automatically by the backend when it receives
        // the token event. The hype_scored WS message below will update the coin.
      },
      (connected) => {
        setWsConnected(connected);
        if (connected) {
          setIsLoading(false);
          setError(null);
        }
      },
      (mint, hype) => {
        // Backend finished hype analysis — update the coin with the scored result
        setCoins((prev) =>
          prev.map((c) =>
            c.address !== mint
              ? c
              : {
                  ...c,
                  hypeScore: (hype as HypeResult).hype_score,
                  hypeGrade: (hype as HypeResult).hype_grade,
                  hypeResult: hype as HypeResult,
                }
          )
        );
      },
    );

    // Surface a timeout error if the backend WS hasn't connected within 15 s
    const connectTimeout = setTimeout(() => {
      setIsLoading((prev) => {
        if (prev) setError('Could not connect to backend feed. Is the backend running on port 8000?');
        return false;
      });
    }, 15_000);

    return () => {
      feedCleanup();
      tradeCleanup();
      clearTimeout(connectTimeout);
    };
  }, []);

  // ── 3. Age ticker (every 10 s) ───────────────────────────────────────────
  useEffect(() => {
    const id = setInterval(() => {
      setCoins((prev) =>
        prev.map((coin) => {
          if (!coin.createdTimestamp) return coin;
          const newAge = Math.max(0, (Date.now() - coin.createdTimestamp) / 60_000);
          return { ...coin, age: newAge };
        })
      );
    }, 10_000);
    return () => clearInterval(id);
  }, []);

  // ── 4. DexScreener MC refresh ─────────────────────────────────────────────
  const refreshFromDex = useCallback(async () => {
    const current = coinsRef.current;
    if (current.length === 0) return;

    // Batch up to 30 addresses (DexScreener limit per request)
    const addresses = current.map((c) => c.address).slice(0, 30);
    try {
      const res = await fetch(
        `https://api.dexscreener.com/latest/dex/tokens/${addresses.join(',')}`,
        { signal: AbortSignal.timeout(8_000) },
      );
      if (!res.ok) return;
      const data = await res.json();
      const pairs = (data?.pairs ?? []) as {
        chainId: string;
        baseToken?: { address: string };
        marketCap?: number;
        fdv?: number;
        priceUsd?: string;
        liquidity?: { usd?: number };
      }[];

      // Build map: mint address → best Solana pair (highest liquidity)
      const byMint = new Map<string, typeof pairs[0]>();
      for (const p of pairs) {
        if (p.chainId !== 'solana') continue;
        const addr = p.baseToken?.address;
        if (!addr) continue;
        const existing = byMint.get(addr);
        if (!existing || (p.liquidity?.usd ?? 0) > (existing.liquidity?.usd ?? 0)) {
          byMint.set(addr, p);
        }
      }
      if (byMint.size === 0) return;

      setCoins((prev) =>
        prev.map((c) => {
          const pair = byMint.get(c.address);
          if (!pair) return c;
          const newMc    = pair.marketCap ?? pair.fdv ?? c.mc;
          const newPrice = pair.priceUsd ? parseFloat(pair.priceUsd) || c.price : c.price;
          if (newMc === c.mc && newPrice === c.price) return c;
          return { ...c, mc: newMc, price: newPrice };
        }),
      );
    } catch {
      // Silent — WS trade events remain the primary price source
    }
  }, []);

  // Countdown + auto-refresh every REFRESH_INTERVAL_S seconds
  useEffect(() => {
    let count = REFRESH_INTERVAL_S;
    setRefreshCountdown(REFRESH_INTERVAL_S);

    const id = setInterval(() => {
      count--;
      if (count <= 0) {
        count = REFRESH_INTERVAL_S;
        refreshFromDex();
      }
      setRefreshCountdown(count);
    }, 1_000);

    return () => clearInterval(id);
  }, [refreshFromDex]);

  const forceRefresh = useCallback(() => {
    refreshFromDex();
    setRefreshCountdown(REFRESH_INTERVAL_S);
  }, [refreshFromDex]);

  return { coins, isLoading, error, wsConnected, refreshCountdown, forceRefresh };
}
