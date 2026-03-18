/**
 * heliusService.ts
 * ----------------
 * Helius-specific RPC helpers for mainnet token data.
 *
 * Helius is used ONLY for AI engine enrichment (onChain.ts).
 * The wallet connection (src/solana/connection.ts) stays on devnet
 * and is intentionally kept separate.
 *
 * URL strategy:
 *   - Beta URL (VITE_HELIUS_BETA_URL) is lowest latency but in beta
 *   - Mainnet URL (VITE_HELIUS_URL) is stable
 *   - fetch calls race both simultaneously — whichever responds first wins
 *   - heliusConnection uses beta if available, mainnet otherwise
 *
 * Env vars (set in .env.local):
 *   VITE_HELIUS_URL      — e.g. https://mainnet.helius-rpc.com/
 *   VITE_HELIUS_BETA_URL — e.g. https://beta.helius-rpc.com  (optional, lowest latency)
 *   VITE_HELIUS_API_KEY  — your Helius API key
 */

import { Connection } from '@solana/web3.js';

const HELIUS_BASE      = (import.meta.env.VITE_HELIUS_URL      as string | undefined) ?? '';
const HELIUS_BETA_BASE = (import.meta.env.VITE_HELIUS_BETA_URL as string | undefined) ?? '';
const HELIUS_KEY       = (import.meta.env.VITE_HELIUS_API_KEY  as string | undefined) ?? '';

const FALLBACK_RPC = 'https://api.mainnet-beta.solana.com';

// ── URL builders ──────────────────────────────────────────────────────────

function appendKey(base: string): string {
  const b = base.endsWith('/') ? base : base + '/';
  return `${b}?api-key=${HELIUS_KEY}`;
}

/** Stable mainnet Helius URL, or public fallback if not configured. */
export function getHeliusRpcUrl(): string {
  if (!HELIUS_BASE || !HELIUS_KEY) return FALLBACK_RPC;
  return appendKey(HELIUS_BASE);
}

/** Beta Helius URL if configured, otherwise falls back to mainnet URL. */
export function getHeliusBetaUrl(): string {
  if (!HELIUS_BETA_BASE || !HELIUS_KEY) return getHeliusRpcUrl();
  return appendKey(HELIUS_BETA_BASE);
}

/**
 * Active Helius RPC URLs for fetch calls.
 *
 * beta.helius-rpc.com does not send CORS headers, so browser preflight
 * requests are blocked when it is included. Use only the stable mainnet
 * URL for all direct fetch() calls from the browser.
 */
function getActiveUrls(): string[] {
  const mainnet = getHeliusRpcUrl();
  return [mainnet];
}

// ── Connection (used by @solana/web3.js RPC calls in onChain.ts) ──────────

/**
 * Solana Connection routed through the stable Helius mainnet endpoint.
 * Used for standard @solana/web3.js RPC calls (getTokenSupply, etc.).
 *
 * We intentionally use the stable URL here — the beta endpoint is only
 * used for direct fetch races where a failure is easy to handle. The
 * Connection object has no built-in fallback mechanism.
 */
export const heliusConnection = new Connection(getHeliusRpcUrl(), 'confirmed');

// ── Fetch helper — races all available endpoints ──────────────────────────

/**
 * POST a JSON-RPC request to all active Helius URLs simultaneously.
 * Returns the first successful response. Falls back gracefully if all fail.
 */
async function heliusFetch(body: object): Promise<any> {
  const urls = getActiveUrls();
  const payload = JSON.stringify(body);

  const attempts = urls.map(async (url) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data?.error) throw new Error(data.error.message);
    return data;
  });

  // Race: first to resolve wins; if all reject, return null
  return new Promise((resolve) => {
    let settled = false;
    let rejections = 0;
    for (const p of attempts) {
      p.then((v) => { if (!settled) { settled = true; resolve(v); } })
       .catch(() => { if (++rejections === attempts.length && !settled) { settled = true; resolve(null); } });
    }
  });
}

// ── Public API ────────────────────────────────────────────────────────────

/**
 * Get the exact total number of token holders via Helius's enhanced
 * `getTokenAccounts` RPC method.
 *
 * Standard Solana RPC cannot count holders efficiently — it requires scanning
 * all program accounts. Helius returns a `total` field directly.
 *
 * Races beta + mainnet endpoints; returns null if neither responds.
 */
export async function getTokenHolderCount(mintAddress: string): Promise<number | null> {
  if (!HELIUS_KEY) return null; // Helius not configured

  // displayOptions.showZeroBalance: false filters out token accounts with a
  // zero balance — i.e. wallets that bought and sold but never closed their
  // token account. Without this filter, `total` counts every account ever
  // created for the mint, which inflates the number significantly.
  const data = await heliusFetch({
    jsonrpc: '2.0',
    id: 'holder-count',
    method: 'getTokenAccounts',
    params: {
      mint: mintAddress,
      page: 1,
      limit: 1,
      displayOptions: { showZeroBalance: false },
    },
  });

  const total = data?.result?.total;
  return typeof total === 'number' ? total : null;
}
