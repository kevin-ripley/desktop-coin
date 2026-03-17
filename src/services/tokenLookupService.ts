/**
 * tokenLookupService.ts
 * ---------------------
 * Look up any pump.fun / Solana token by mint address.
 *
 * Data sources (no API key required, all CORS-open):
 *   1. DexScreener API  — price, MC, volume, name, symbol, image, socials
 *      https://api.dexscreener.com/latest/dex/tokens/{mint}
 *   2. Metaplex + Solana RPC fallback — for tokens not yet on DexScreener
 *      (very new tokens that haven't had any trades yet)
 *
 * Holder distribution (top10/devHold) is populated later by the AI engine's
 * onChain.ts enrichment when the user triggers a full analysis.
 */

import { Connection, PublicKey } from '@solana/web3.js';
import { fetchTokenMetadata, fetchSolPrice } from './pumpFunService';
import type { Coin } from '../App';

// ── DexScreener API ───────────────────────────────────────────────────────

const DEXSCREENER_URL = 'https://api.dexscreener.com/latest/dex/tokens/';

interface DexPair {
  chainId: string;
  dexId: string;
  pairAddress: string;
  baseToken: { address: string; name: string; symbol: string };
  priceUsd?: string;
  priceChange?: { m5?: number; h1?: number; h6?: number; h24?: number };
  volume?: { m5?: number; h1?: number; h24?: number };
  liquidity?: { usd?: number };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number;
  info?: {
    imageUrl?: string;
    websites?: { label: string; url: string }[];
    socials?: { type: string; url: string }[];
  };
}

/**
 * Build a price history timeline from DexScreener priceChange data.
 * Gives the chart meaningful shape when we only have a snapshot (CA lookup).
 * Points: -24h → -6h → -1h → -5m → now
 */
function buildPriceHistoryFromChanges(
  currentPrice: number,
  changes: { m5?: number; h1?: number; h6?: number; h24?: number },
): { time: string; price: number }[] {
  if (currentPrice <= 0) return [{ time: 'now', price: 0 }];

  const points: { time: string; price: number }[] = [];

  // Work backwards: price N periods ago = currentPrice / (1 + pct/100)
  const add = (label: string, pct: number | undefined) => {
    if (pct == null || !isFinite(pct)) return;
    const pastPrice = currentPrice / (1 + pct / 100);
    if (pastPrice > 0) points.push({ time: label, price: pastPrice });
  };

  add('-24h', changes.h24);
  add('-6h',  changes.h6);
  add('-1h',  changes.h1);
  add('-5m',  changes.m5);

  // Always include the current snapshot as the last point
  points.push({ time: 'now', price: currentPrice });

  // Deduplicate — drop points with the same price as adjacent (flat line = no data)
  return points.filter((pt, i) =>
    i === 0 || Math.abs(pt.price - points[i - 1].price) / points[i - 1].price > 0.0001
  );
}

async function fetchDexScreener(mintAddress: string): Promise<DexPair | null> {
  try {
    const res = await fetch(`${DEXSCREENER_URL}${mintAddress}`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const pairs: DexPair[] = data?.pairs ?? [];
    if (pairs.length === 0) return null;
    // Pick the Solana pair with the highest liquidity
    const solanaPairs = pairs.filter(p => p.chainId === 'solana');
    if (solanaPairs.length === 0) return null;
    return solanaPairs.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
  } catch {
    return null;
  }
}

// ── Metaplex fallback (for brand-new tokens not yet on DexScreener) ───────

const METADATA_PROGRAM_ID = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
const PUMP_PROGRAM_ID     = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');

function deriveMetadataPda(mint: PublicKey): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [enc.encode('metadata'), METADATA_PROGRAM_ID.toBytes(), mint.toBytes()],
    METADATA_PROGRAM_ID,
  );
  return pda;
}

function deriveBondingCurvePda(mint: PublicKey): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [enc.encode('bonding-curve'), mint.toBytes()],
    PUMP_PROGRAM_ID,
  );
  return pda;
}

function toBytes(data: unknown): Uint8Array | null {
  if (!data) return null;
  if (data instanceof Uint8Array) return new Uint8Array(data);
  if (Array.isArray(data) && typeof data[0] === 'string')
    return Uint8Array.from(atob(data[0]), c => c.charCodeAt(0));
  return null;
}

function parseMetadataAccount(bytes: Uint8Array): { name: string; symbol: string; uri: string } {
  const data = new Uint8Array(bytes);
  const view = new DataView(data.buffer);
  let offset = 1 + 32 + 32;
  const readStr = (): string => {
    const len = view.getUint32(offset, true);
    offset += 4;
    const str = dec.decode(data.subarray(offset, offset + len)).replace(/\0/g, '').trim();
    offset += len;
    return str;
  };
  return { name: readStr(), symbol: readStr(), uri: readStr() };
}

function parseBondingCurve(bytes: Uint8Array): { vTokenReserves: bigint; vSolReserves: bigint; isComplete: boolean } | null {
  try {
    const data = new Uint8Array(bytes);
    if (data.length < 41) return null;
    const view = new DataView(data.buffer);
    return {
      vTokenReserves: view.getBigUint64(8,  true),
      vSolReserves:   view.getBigUint64(16, true),
      isComplete:     data[40] === 1,
    };
  } catch { return null; }
}

// Use the official Solana RPC only as a last resort (single call, no health checks)
const FALLBACK_RPC = new Connection('https://api.mainnet-beta.solana.com', 'confirmed');

async function fetchOnChainFallback(mint: PublicKey): Promise<{
  name: string; symbol: string; uri: string;
  price: number; mc: number; vSolReserves: number; vTokenReserves: number; isGraduated: boolean;
}> {
  const result = { name: '', symbol: '', uri: '', price: 0, mc: 0, vSolReserves: 0, vTokenReserves: 0, isGraduated: false };
  try {
    const [metaInfo, curveInfo, solPrice] = await Promise.all([
      FALLBACK_RPC.getAccountInfo(deriveMetadataPda(mint)).catch(() => null),
      FALLBACK_RPC.getAccountInfo(deriveBondingCurvePda(mint)).catch(() => null),
      fetchSolPrice(),
    ]);

    const metaBytes = toBytes(metaInfo?.data);
    if (metaBytes && metaBytes.length > 65) {
      const parsed = parseMetadataAccount(metaBytes);
      result.name   = parsed.name;
      result.symbol = parsed.symbol;
      result.uri    = parsed.uri;
    }

    const curveBytes = toBytes(curveInfo?.data);
    if (curveBytes) {
      const curve = parseBondingCurve(curveBytes);
      if (curve) {
        result.isGraduated   = curve.isComplete;
        result.vSolReserves  = Number(curve.vSolReserves);
        result.vTokenReserves = Number(curve.vTokenReserves);
        if (curve.vTokenReserves > 0n && solPrice > 0) {
          const solInCurve    = Number(curve.vSolReserves)   / 1e9;
          const tokensInCurve = Number(curve.vTokenReserves) / 1e6;
          result.price = (solInCurve / tokensInCurve) * solPrice;
          result.mc    = result.price * 1_000_000_000;
        }
      }
    }

    if (result.uri) {
      const meta = await fetchTokenMetadata(result.uri).catch(() => ({}));
      if ((meta as any).image)       result.uri = (meta as any).image; // borrow uri slot for image
    }
  } catch { /* return defaults */ }
  return result;
}

// ── Helpers ───────────────────────────────────────────────────────────────

function mintToId(mint: string): number {
  let h = 0;
  for (let i = 0; i < mint.length; i++) h = (Math.imul(31, h) + mint.charCodeAt(i)) | 0;
  return Math.abs(h);
}

// ── Main lookup ───────────────────────────────────────────────────────────

export async function lookupTokenByMint(mintAddress: string): Promise<Coin | null> {
  // Validate address format before making any network calls
  try { new PublicKey(mintAddress); } catch {
    throw new Error('Invalid Solana address — must be a base58 public key.');
  }

  // ── Primary: DexScreener (no RPC, no API key) ─────────────────────────
  const pair = await fetchDexScreener(mintAddress);

  if (pair) {
    const socials = pair.info?.socials ?? [];
    const twitter  = socials.find(s => s.type === 'twitter')?.url  ?? null;
    const telegram = socials.find(s => s.type === 'telegram')?.url ?? null;
    const website  = pair.info?.websites?.[0]?.url ?? null;
    const price    = parseFloat(pair.priceUsd ?? '0') || 0;
    const mc       = pair.marketCap ?? pair.fdv ?? 0;
    const volume5m = pair.volume?.m5 ?? 0;

    return {
      id:           mintToId(mintAddress),
      address:      mintAddress,
      name:         pair.baseToken.name,
      symbol:       pair.baseToken.symbol,
      age:          pair.pairCreatedAt ? (Date.now() - pair.pairCreatedAt) / 60_000 : 0,
      mc,
      volume5m,
      price,
      holders:      0,
      devHold:      -1,
      top10:        -1,
      bundlePct:    -1,
      sniperHold:   -1,
      isBundled:    false,
      image:        pair.info?.imageUrl ?? `https://api.dicebear.com/7.x/identicon/svg?seed=${mintAddress}`,
      priceHistory: buildPriceHistoryFromChanges(price, pair.priceChange ?? {}),
      description:  '',
      createdTimestamp: pair.pairCreatedAt ?? undefined,
      isGraduated:  pair.dexId !== 'pumpfun',  // if it's on raydium/orca it has graduated
      raydiumPool:  null,
      twitter,
      telegram,
      website,
      replyCount:   0,
      isKingOfHill: false,
      vSolReserves:   0,
      vTokenReserves: 0,
      quickRiskScore: undefined,
      isManualLookup: true,
    };
  }

  // ── Fallback: Solana RPC (for tokens not yet indexed by DexScreener) ──
  const mint = new PublicKey(mintAddress);
  const onChain = await fetchOnChainFallback(mint);

  if (!onChain.name) {
    throw new Error('Token not found. It may be too new for DexScreener and may not exist on-chain yet.');
  }

  return {
    id:           mintToId(mintAddress),
    address:      mintAddress,
    name:         onChain.name   || 'Unknown Token',
    symbol:       onChain.symbol || '???',
    age:          0,
    mc:           onChain.mc,
    volume5m:     0,
    price:        onChain.price,
    holders:      0,
    devHold:      -1,
    top10:        -1,
    bundlePct:    -1,
    sniperHold:   -1,
    isBundled:    false,
    image:        `https://api.dicebear.com/7.x/identicon/svg?seed=${mintAddress}`,
    priceHistory: [{ time: '0m', price: onChain.price }],
    description:  '',
    createdTimestamp: undefined,
    isGraduated:  onChain.isGraduated,
    raydiumPool:  null,
    twitter:      null,
    telegram:     null,
    website:      null,
    replyCount:   0,
    isKingOfHill: false,
    vSolReserves:  onChain.vSolReserves,
    vTokenReserves: onChain.vTokenReserves,
    quickRiskScore: undefined,
    isManualLookup: true,
  };
}
