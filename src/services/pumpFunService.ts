/**
 * pumpFunService.ts
 * -----------------
 * Data sources (pump.fun REST API is Cloudflare-blocked — do NOT use it):
 *
 *   1. pumpportal.fun WebSocket  — real-time new-token creation events (no CORS)
 *   2. IPFS / Arweave metadata   — image, description, social links per token
 *   3. CoinGecko simple price    — SOL/USD rate for market-cap calculation
 */

// ── Types ─────────────────────────────────────────────────────────────────

/** Real-time new-token creation event from pumpportal.fun WebSocket */
export interface PumpPortalNewToken {
  signature: string;
  mint: string;
  traderPublicKey: string;
  txType: 'create';
  initialBuy: number;          // SOL spent on first buy (0 if none)
  bondingCurveKey: string;
  vTokensInBondingCurve: number; // raw token units in curve
  vSolInBondingCurve: number;    // lamports of SOL in curve
  marketCapSol: number;          // market cap in SOL at launch moment
  name: string;
  symbol: string;
  uri: string;                   // IPFS / Arweave metadata URI
  pool: string;
}

/** Real-time buy/sell trade event for a subscribed token */
export interface PumpPortalTradeEvent {
  signature: string;
  mint: string;
  traderPublicKey: string;
  txType: 'buy' | 'sell';
  tokenAmount: number;           // token units traded
  solAmount: number;             // SOL amount of this trade
  newTokenBalance: number;       // trader's new token balance
  bondingCurveKey: string;
  vTokensInBondingCurve: number; // updated reserves after trade
  vSolInBondingCurve: number;
  marketCapSol: number;
}

/** On-chain token metadata fetched from the URI in each WS event */
export interface TokenMetadata {
  name?: string;
  symbol?: string;
  description?: string;
  image?: string;
  twitter?: string;
  telegram?: string;
  website?: string;
  showName?: boolean;
  createdOn?: string;
}

// ── Constants ─────────────────────────────────────────────────────────────

const PUMP_PORTAL_WS  = 'wss://pumpportal.fun/api/data';
const BACKEND_WS_BASE = 'ws://localhost:8000';
const SOL_PRICE_URL =
  'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd';

// ── Metadata helpers ──────────────────────────────────────────────────────

/**
 * Hosts known to serve CORS-permissive responses.
 * Only fetch metadata from these domains to avoid browser console CORS errors.
 */
const CORS_SAFE_HOSTS = new Set([
  'ipfs.io',
  'gateway.pinata.cloud',
  'nftstorage.link',
  'arweave.net',
  'cf-ipfs.com',
  'dweb.link',
]);

/** Returns true if the URL's hostname is in the CORS-safe whitelist or is a Pinata subdomain. */
function isCorsAllowed(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return CORS_SAFE_HOSTS.has(hostname) || hostname.endsWith('.mypinata.cloud');
  } catch {
    return false;
  }
}

/** Convert ipfs:// or ar:// URIs to a public HTTP gateway URL. */
function resolveUri(uri: string): string {
  if (uri.startsWith('ipfs://')) {
    return 'https://ipfs.io/ipfs/' + uri.slice(7);
  }
  if (uri.startsWith('ar://')) {
    return 'https://arweave.net/' + uri.slice(5);
  }
  return uri;
}

/**
 * Fetch the off-chain JSON metadata for a token.
 * Only fetches from CORS-safe hosts to avoid browser console noise.
 * Custom metadata hosts (e.g. metadata.j7tracker.com) are silently skipped.
 */
export async function fetchTokenMetadata(uri: string): Promise<TokenMetadata> {
  if (!uri) return {};
  const resolved = resolveUri(uri);
  if (!isCorsAllowed(resolved)) return {};
  try {
    const res = await fetch(resolved, {
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return {};
    return res.json();
  } catch {
    return {};
  }
}

// ── SOL price ─────────────────────────────────────────────────────────────

/**
 * Fetch the current SOL/USD price from CoinGecko.
 * Free endpoint, no API key, CORS-open.
 * Returns 0 on any failure so callers can handle gracefully.
 */
export async function fetchSolPrice(): Promise<number> {
  try {
    const res = await fetch(SOL_PRICE_URL, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return 0;
    const data = await res.json();
    return (data?.solana?.usd as number) ?? 0;
  } catch {
    return 0;
  }
}

// ── WebSocket ─────────────────────────────────────────────────────────────

/**
 * Subscribe to real-time pump.fun new-token creation events via pumpportal.fun.
 *
 * Auto-reconnects with a 5 s backoff on disconnect, re-subscribing to all
 * previously tracked mints on reconnect.
 *
 * Returns:
 *   cleanup      — permanently closes the socket
 *   subscribeMint — call with a mint address to start receiving its trade events
 *
 * @param onToken      Called for every new pump.fun token creation.
 * @param onConnected  Optional — called with `true` on open, `false` on close.
 * @param onTrade      Optional — called for every buy/sell on a subscribed mint.
 */
export function subscribeNewTokens(
  onToken: (token: PumpPortalNewToken) => void,
  onConnected?: (connected: boolean) => void,
  onTrade?: (trade: PumpPortalTradeEvent) => void,
): { cleanup: () => void; subscribeMint: (mint: string) => void } {
  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;
  const subscribedMints = new Set<string>();

  function connect() {
    ws = new WebSocket(PUMP_PORTAL_WS);

    ws.onopen = () => {
      onConnected?.(true);
      ws!.send(JSON.stringify({ method: 'subscribeNewToken' }));
      // Re-subscribe to all trade mints after reconnect
      if (subscribedMints.size > 0) {
        ws!.send(JSON.stringify({ method: 'subscribeTokenTrade', keys: [...subscribedMints] }));
      }
    };

    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.txType === 'create' && data.mint) {
          onToken(data as PumpPortalNewToken);
        } else if ((data.txType === 'buy' || data.txType === 'sell') && data.mint && onTrade) {
          onTrade(data as PumpPortalTradeEvent);
        }
      } catch {
        // Silently ignore malformed frames
      }
    };

    ws.onclose = () => {
      onConnected?.(false);
      if (!destroyed) {
        reconnectTimer = setTimeout(connect, 5_000);
      }
    };

    ws.onerror = () => {
      ws?.close();
    };
  }

  connect();

  function subscribeMint(mint: string) {
    subscribedMints.add(mint);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ method: 'subscribeTokenTrade', keys: [mint] }));
    }
    // If not yet open, the subscription will be sent on the next onopen
  }

  return {
    cleanup: () => {
      destroyed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
      ws = null;
    },
    subscribeMint,
  };
}

// ── Backend-proxied feed ───────────────────────────────────────────────────

/**
 * Subscribe to new token events via the backend WebSocket at /api/hype/feed.
 * The backend proxies both Helius logsSubscribe (primary) and pumpportal.fun
 * (supplemental) so the browser never needs a direct pumpportal.fun connection.
 * Also receives hype_scored events when the backend finishes analysing a token.
 */
export function subscribeBackendFeed(
  onToken: (token: PumpPortalNewToken) => void,
  onConnected?: (connected: boolean) => void,
  onHypeScored?: (mint: string, hype: unknown) => void,
): { cleanup: () => void } {
  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;

  function connect() {
    ws = new WebSocket(`${BACKEND_WS_BASE}/api/hype/feed`);

    ws.onopen = () => { onConnected?.(true); };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data as string);
        if (msg.event === 'new_token' && msg.token?.mint) {
          const t = msg.token;
          onToken({
            signature:             '',
            mint:                  t.mint,
            traderPublicKey:       t.dev_pubkey   ?? '',
            txType:                'create',
            initialBuy:            t.initial_buy  ?? 0,
            bondingCurveKey:       '',
            vTokensInBondingCurve: t.v_tokens_in_curve ?? 0,
            vSolInBondingCurve:    t.v_sol_in_curve    ?? 0,
            marketCapSol:          t.market_cap_sol    ?? 0,
            name:                  t.name   ?? '',
            symbol:                t.symbol ?? '',
            uri:                   t.uri    ?? '',
            pool:                  '',
          });
        } else if (msg.event === 'hype_scored' && msg.token?.mint && msg.hype) {
          onHypeScored?.(msg.token.mint, msg.hype);
        }
        // 'ping' events are silently ignored
      } catch {
        // Ignore malformed frames
      }
    };

    ws.onclose = () => {
      onConnected?.(false);
      if (!destroyed) reconnectTimer = setTimeout(connect, 5_000);
    };

    ws.onerror = () => { ws?.close(); };
  }

  connect();

  return {
    cleanup: () => {
      destroyed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
      ws = null;
    },
  };
}

/**
 * Subscribe to per-mint buy/sell trade events from pumpportal.fun.
 * Used for real-time price and volume tracking only — new token discovery
 * is handled by subscribeBackendFeed() instead.
 * Degrades gracefully if pumpportal.fun is unreachable.
 */
export function subscribeTradeEvents(
  onTrade: (trade: PumpPortalTradeEvent) => void,
): { cleanup: () => void; subscribeMint: (mint: string) => void } {
  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;
  const subscribedMints = new Set<string>();

  function connect() {
    ws = new WebSocket(PUMP_PORTAL_WS);

    ws.onopen = () => {
      if (subscribedMints.size > 0) {
        ws!.send(JSON.stringify({ method: 'subscribeTokenTrade', keys: [...subscribedMints] }));
      }
    };

    ws.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data as string);
        if ((data.txType === 'buy' || data.txType === 'sell') && data.mint) {
          onTrade(data as PumpPortalTradeEvent);
        }
      } catch { /* ignore */ }
    };

    ws.onclose = () => {
      if (!destroyed) reconnectTimer = setTimeout(connect, 5_000);
    };

    ws.onerror = () => { ws?.close(); };
  }

  connect();

  return {
    cleanup: () => {
      destroyed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
      ws = null;
    },
    subscribeMint: (mint: string) => {
      subscribedMints.add(mint);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ method: 'subscribeTokenTrade', keys: [mint] }));
      }
    },
  };
}
