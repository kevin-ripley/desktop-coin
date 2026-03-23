/**
 * tradeImportService.ts
 * ---------------------
 * Import real trades from Axiom CSV exports or on-chain wallet history.
 *
 * Two import paths:
 *   1. Axiom CSV export  — flexible parser, handles multiple column formats
 *   2. Helius Enhanced Transactions API — fetches SWAP events for a wallet
 *      (uses VITE_HELIUS_API_KEY from .env.local)
 *
 * After import, closed trades are mapped to OutcomeLabel and fed into
 * the FeedbackEntry store so the AI model learns from real trading history.
 *
 * AI outcome mapping (P&L → label):
 *   >= +50%  →  pumped    (strong winner)
 *   >= -10%  →  held      (break-even or modest gain/loss)
 *   >= -60%  →  collapsed (significant loss)
 *   <  -60%  →  rugged    (near-total loss)
 */

import type { OutcomeLabel } from '../engine/feedback';
import { recordOutcome } from '../engine/feedback';

// ── Types ─────────────────────────────────────────────────────────────────

export interface ImportedTrade {
  id: string;
  source: 'axiom_csv' | 'helius_wallet' | 'manual';
  mintAddress: string;
  tokenName: string;
  tokenSymbol: string;
  /** buy = entry only, sell = exit only, closed = round-trip with P&L */
  type: 'buy' | 'sell' | 'closed';
  entryPriceSol: number;
  exitPriceSol?: number;
  amountSol: number;       // SOL spent on entry (or received on exit)
  tokenAmount?: number;
  pnlPct?: number;         // signed %, e.g. -35.0 or +218.0
  pnlSol?: number;         // signed SOL P&L
  timestamp: number;       // unix ms — entry time
  closedAt?: number;       // unix ms — exit time (if closed)
  signature?: string;      // Solana tx signature (wallet scan only)
  outcomeLabel?: OutcomeLabel;
  learningSynced: boolean; // true once recordOutcome() has been called
}

// ── P&L → AI outcome mapping ──────────────────────────────────────────────
//
// Label definitions:
//   pumped    > +150%   Genuinely and consistently exploding — rare by design
//   held      -40%→+150%  Coin survived and is maintaining a solid MC (stable to moderate gains)
//   collapsed -85%→-40%  Organic failure — faded, abandoned, nobody trading
//   rugged    < -85%    Near-total loss — intentional malicious exit (LP pulled, dev dumped)

export function pnlToOutcomeLabel(pnlPct: number): OutcomeLabel {
  if (pnlPct > 150)  return 'pumped';
  if (pnlPct >= -40) return 'held';
  if (pnlPct >= -85) return 'collapsed';
  return 'rugged';
}

// ── Axiom CSV parser ──────────────────────────────────────────────────────

/**
 * Column name aliases — Axiom has changed their export format over time.
 * The parser tries every alias for each logical field.
 */
const COL_ALIASES: Record<string, string[]> = {
  date:        ['date', 'time', 'timestamp', 'datetime', 'date/time', 'open time'],
  token:       ['token', 'token name', 'name', 'symbol', 'coin', 'market'],
  mint:        ['contract', 'contract address', 'address', 'mint', 'token address', 'ca', 'mint address'],
  type:        ['type', 'action', 'side', 'direction'],
  amountSol:   ['sol amount', 'amount (sol)', 'amount sol', 'sol', 'size', 'size (sol)', 'invested (sol)', 'cost'],
  tokenAmount: ['token amount', 'amount (tokens)', 'tokens', 'qty', 'quantity', 'tokens received'],
  price:       ['price', 'price (sol)', 'avg price', 'entry price', 'avg entry', 'fill price'],
  pnl:         ['p&l', 'pnl', 'profit', 'profit/loss', 'p&l (sol)', 'realized pnl', 'realized p&l', 'net pnl'],
  pnlPct:      ['p&l %', 'pnl %', 'pnl%', 'profit %', 'return %', '% p&l', 'roi', 'roi %'],
};

function normalizeHeader(h: string): string {
  return h.trim().toLowerCase().replace(/\s+/g, ' ');
}

function resolveColumnIndex(headers: string[], field: string): number {
  const aliases = COL_ALIASES[field] ?? [field];
  for (const alias of aliases) {
    const idx = headers.findIndex(h => normalizeHeader(h) === alias);
    if (idx !== -1) return idx;
  }
  return -1;
}

function parseNum(s: string | undefined): number {
  if (!s) return 0;
  return parseFloat(s.replace(/[$,%\s]/g, '').replace(/,/g, '')) || 0;
}

function cell(cells: string[], idx: number): string | undefined {
  return idx >= 0 ? cells[idx] : undefined;
}

export function parseAxiomCSV(text: string): ImportedTrade[] {
  const lines = text.trim().split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) return [];

  const delim = lines[0].includes('\t') ? '\t' : ',';
  const rawHeaders = lines[0].split(delim);

  const cols = {
    date:        resolveColumnIndex(rawHeaders, 'date'),
    token:       resolveColumnIndex(rawHeaders, 'token'),
    mint:        resolveColumnIndex(rawHeaders, 'mint'),
    type:        resolveColumnIndex(rawHeaders, 'type'),
    amountSol:   resolveColumnIndex(rawHeaders, 'amountSol'),
    tokenAmount: resolveColumnIndex(rawHeaders, 'tokenAmount'),
    price:       resolveColumnIndex(rawHeaders, 'price'),
    pnl:         resolveColumnIndex(rawHeaders, 'pnl'),
    pnlPct:      resolveColumnIndex(rawHeaders, 'pnlPct'),
  };

  const trades: ImportedTrade[] = [];

  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i]
      .split(delim)
      .map(c => c.trim().replace(/^"|"$/g, '').trim());

    if (cells.every(c => !c)) continue;

    const rawType = (cell(cells, cols.type) ?? '').toLowerCase();
    const type: 'buy' | 'sell' | 'closed' =
      rawType.includes('buy')  || rawType.includes('long')  ? 'buy'  :
      rawType.includes('sell') || rawType.includes('close') ? 'sell' : 'closed';

    const amountSol   = parseNum(cell(cells, cols.amountSol));
    const tokenAmount = parseNum(cell(cells, cols.tokenAmount));
    const priceSol    = parseNum(cell(cells, cols.price));
    const pnlSol      = parseNum(cell(cells, cols.pnl));
    const pnlPctRaw   = parseNum(cell(cells, cols.pnlPct));

    const rawDate   = cell(cells, cols.date) ?? '';
    const timestamp = rawDate ? (new Date(rawDate).getTime() || Date.now()) : Date.now();

    const mint  = cell(cells, cols.mint)  ?? '';
    const token = cell(cells, cols.token) ?? 'Unknown';

    const effectivePnlPct =
      pnlPctRaw !== 0            ? pnlPctRaw :
      amountSol > 0 && pnlSol !== 0 ? (pnlSol / amountSol) * 100 :
      undefined;

    const outcomeLabel: OutcomeLabel | undefined =
      (type === 'sell' || type === 'closed') && effectivePnlPct !== undefined
        ? pnlToOutcomeLabel(effectivePnlPct)
        : undefined;

    if (!mint && token === 'Unknown') continue;

    trades.push({
      id:            `csv-${i}-${timestamp}`,
      source:        'axiom_csv',
      mintAddress:   mint,
      tokenName:     token,
      tokenSymbol:   token,
      type,
      entryPriceSol: priceSol,
      amountSol,
      tokenAmount:   tokenAmount || undefined,
      pnlPct:        effectivePnlPct,
      pnlSol:        pnlSol || undefined,
      timestamp,
      outcomeLabel,
      learningSynced: false,
    });
  }

  return trades;
}

// ── Helius wallet scan ────────────────────────────────────────────────────

const HELIUS_KEY = (import.meta.env.VITE_HELIUS_API_KEY as string | undefined) ?? '';
const HELIUS_API = 'https://api.helius.xyz/v0';

// Wrapped SOL mint — used to filter out wSOL token transfers
const WSOL_MINT = 'So11111111111111111111111111111111111111112';

interface HeliusSwapEvent {
  nativeInput?:  { account: string; amount: string };
  nativeOutput?: { account: string; amount: string };
  tokenInputs?:  { mint: string; tokenAmount: number }[];
  tokenOutputs?: { mint: string; tokenAmount: number }[];
}

// Top-level transfer arrays — used by pump.fun and many DEXes
// (events.swap is only populated for Jupiter aggregator swaps)
interface HeliusNativeTransfer {
  fromUserAccount: string;
  toUserAccount:   string;
  amount:          number; // lamports
}

interface HeliusTokenTransfer {
  fromUserAccount: string;
  toUserAccount:   string;
  tokenAmount:     number;
  mint:            string;
}

interface HeliusTx {
  signature:        string;
  timestamp:        number;
  type?:            string;
  source?:          string;
  events?:          { swap?: HeliusSwapEvent };
  nativeTransfers?: HeliusNativeTransfer[];
  tokenTransfers?:  HeliusTokenTransfer[];
}

/**
 * Fetch up to 100 SWAP transactions for a wallet via Helius Enhanced Transactions API.
 * Requires VITE_HELIUS_API_KEY to be set in .env.local.
 */
export async function fetchWalletTrades(walletAddress: string): Promise<ImportedTrade[]> {
  if (!HELIUS_KEY) {
    throw new Error('VITE_HELIUS_API_KEY is not set. Check your .env.local file.');
  }

  // Fetch ALL transactions via pagination (Helius returns max 100 per request).
  // No type filter — pump.fun trades are classified as UNKNOWN by Helius, not SWAP.
  const allTxns: HeliusTx[] = [];
  let beforeSig: string | undefined;
  const MAX_PAGES = 10; // safety cap: 10 × 100 = 1000 transactions max

  for (let page = 0; page < MAX_PAGES; page++) {
    let url = `${HELIUS_API}/addresses/${encodeURIComponent(walletAddress)}/transactions` +
      `?api-key=${HELIUS_KEY}&limit=100`;
    if (beforeSig) url += `&before=${beforeSig}`;

    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Helius API returned HTTP ${res.status}${body ? ': ' + body.slice(0, 120) : ''}. Check your API key.`);
    }

    const batch: HeliusTx[] = await res.json();
    if (!Array.isArray(batch) || batch.length === 0) break;

    allTxns.push(...batch);
    // Use the last signature as cursor for the next page
    beforeSig = batch[batch.length - 1].signature;
    // If we got fewer than 100, there are no more pages
    if (batch.length < 100) break;
  }

  const raw: ImportedTrade[] = [];

  for (const tx of allTxns) {
    const ts   = (tx.timestamp ?? 0) * 1000;
    const sig  = tx.signature;
    const swap = tx.events?.swap;

    // ── Path A: Jupiter aggregator — events.swap is populated ──────────────
    if (swap) {
      const solIn  = swap.nativeInput  ? Number(swap.nativeInput.amount)  / 1e9 : 0;
      const solOut = swap.nativeOutput ? Number(swap.nativeOutput.amount) / 1e9 : 0;
      const tokenOut = swap.tokenOutputs?.find(t => t.mint !== WSOL_MINT);
      const tokenIn  = swap.tokenInputs?.find(t => t.mint !== WSOL_MINT);

      if (solIn > 0 && tokenOut && tokenOut.tokenAmount > 0) {
        raw.push({
          id: `helius-${sig}`, source: 'helius_wallet',
          mintAddress: tokenOut.mint, tokenName: tokenOut.mint.slice(0, 8) + '...', tokenSymbol: '???',
          type: 'buy', entryPriceSol: solIn / tokenOut.tokenAmount,
          amountSol: solIn, tokenAmount: tokenOut.tokenAmount,
          timestamp: ts, signature: sig, learningSynced: false,
        });
      } else if (solOut > 0 && tokenIn && tokenIn.tokenAmount > 0) {
        raw.push({
          id: `helius-${sig}`, source: 'helius_wallet',
          mintAddress: tokenIn.mint, tokenName: tokenIn.mint.slice(0, 8) + '...', tokenSymbol: '???',
          type: 'sell', entryPriceSol: solOut / tokenIn.tokenAmount,
          amountSol: solOut, tokenAmount: tokenIn.tokenAmount,
          timestamp: ts, signature: sig, learningSynced: false,
        });
      }
      continue;
    }

    // ── Path B: pump.fun / direct DEX — use top-level transfer arrays ───────
    // pump.fun trades don't populate events.swap; data lives in
    // nativeTransfers (SOL moved) and tokenTransfers (tokens moved).
    const natTx  = tx.nativeTransfers  ?? [];
    const tokTx  = tx.tokenTransfers   ?? [];
    if (natTx.length === 0 || tokTx.length === 0) continue;

    const wallet = walletAddress;

    // SOL the wallet spent (sent out)
    const solSpent = natTx
      .filter(t => t.fromUserAccount === wallet)
      .reduce((s, t) => s + t.amount, 0) / 1e9;

    // SOL the wallet received
    const solReceived = natTx
      .filter(t => t.toUserAccount === wallet)
      .reduce((s, t) => s + t.amount, 0) / 1e9;

    // Non-wSOL tokens the wallet received
    const tokensIn = tokTx.filter(t => t.toUserAccount === wallet && t.mint !== WSOL_MINT);

    // Non-wSOL tokens the wallet sent
    const tokensOut = tokTx.filter(t => t.fromUserAccount === wallet && t.mint !== WSOL_MINT);

    if (solSpent > 0.0001 && tokensIn.length > 0) {
      // BUY: wallet paid SOL, received tokens
      const tok = tokensIn[0];
      raw.push({
        id: `helius-${sig}`, source: 'helius_wallet',
        mintAddress: tok.mint, tokenName: tok.mint.slice(0, 8) + '...', tokenSymbol: '???',
        type: 'buy', entryPriceSol: tok.tokenAmount > 0 ? solSpent / tok.tokenAmount : 0,
        amountSol: solSpent, tokenAmount: tok.tokenAmount,
        timestamp: ts, signature: sig, learningSynced: false,
      });
    } else if (solReceived > 0.0001 && tokensOut.length > 0) {
      // SELL: wallet sent tokens, received SOL
      const tok = tokensOut[0];
      raw.push({
        id: `helius-${sig}`, source: 'helius_wallet',
        mintAddress: tok.mint, tokenName: tok.mint.slice(0, 8) + '...', tokenSymbol: '???',
        type: 'sell', entryPriceSol: tok.tokenAmount > 0 ? solReceived / tok.tokenAmount : 0,
        amountSol: solReceived, tokenAmount: tok.tokenAmount,
        timestamp: ts, signature: sig, learningSynced: false,
      });
    }
  }

  const matched = matchAndComputePnl(raw);
  await resolveTokenNames(matched);
  return matched;
}

// ── Token name resolution via DexScreener ────────────────────────────────

const DEXSCREENER_TOKENS = 'https://api.dexscreener.com/latest/dex/tokens/';

/**
 * Resolve mint addresses to symbol/name via DexScreener.
 * Only looks up mints that still have the placeholder '???' symbol.
 * Results are applied in-place to keep the function transparent to callers.
 */
async function resolveTokenNames(trades: ImportedTrade[]): Promise<void> {
  // Collect unique unresolved mints
  const mints = [...new Set(
    trades
      .filter(t => t.tokenSymbol === '???' && t.mintAddress.length > 20)
      .map(t => t.mintAddress),
  )];
  if (mints.length === 0) return;

  const nameMap = new Map<string, { name: string; symbol: string }>();

  // DexScreener allows up to 30 comma-joined mints per request
  const CHUNK = 30;
  for (let i = 0; i < mints.length; i += CHUNK) {
    const chunk = mints.slice(i, i + CHUNK);
    try {
      const res = await fetch(`${DEXSCREENER_TOKENS}${chunk.join(',')}`, {
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      const pairs: { baseToken: { address: string; name: string; symbol: string } }[] =
        data.pairs ?? [];
      for (const pair of pairs) {
        const addr = pair.baseToken.address;
        if (!nameMap.has(addr)) {
          nameMap.set(addr, { name: pair.baseToken.name, symbol: pair.baseToken.symbol });
        }
      }
    } catch {
      // Non-fatal — trades keep placeholder names
    }
  }

  // Apply resolved names to all matching trades
  for (const trade of trades) {
    const resolved = nameMap.get(trade.mintAddress);
    if (resolved) {
      trade.tokenName   = resolved.name;
      trade.tokenSymbol = resolved.symbol;
    }
  }
}

// ── Match buys with sells → compute P&L ──────────────────────────────────

function matchAndComputePnl(trades: ImportedTrade[]): ImportedTrade[] {
  const byMint = new Map<string, ImportedTrade[]>();
  for (const t of trades) {
    const list = byMint.get(t.mintAddress) ?? [];
    list.push(t);
    byMint.set(t.mintAddress, list);
  }

  const result: ImportedTrade[] = [];

  for (const mintTrades of byMint.values()) {
    const buys  = mintTrades.filter(t => t.type === 'buy').sort( (a, b) => a.timestamp - b.timestamp);
    const sells = mintTrades.filter(t => t.type === 'sell').sort((a, b) => a.timestamp - b.timestamp);

    if (buys.length === 0 || sells.length === 0) {
      result.push(...mintTrades);
      continue;
    }

    // FIFO matching: pair each buy with the next sell
    let b = 0, s = 0;
    while (b < buys.length && s < sells.length) {
      const buy  = buys[b];
      const sell = sells[s];
      const pnlSol = sell.amountSol - buy.amountSol;
      const pnlPct = buy.amountSol > 0 ? (pnlSol / buy.amountSol) * 100 : 0;

      result.push({
        ...buy,
        type:         'closed',
        exitPriceSol: sell.entryPriceSol,
        pnlSol,
        pnlPct,
        closedAt:     sell.timestamp,
        outcomeLabel: pnlToOutcomeLabel(pnlPct),
      });
      b++; s++;
    }
    // Unpaired entries (open positions or partial fills)
    result.push(...buys.slice(b), ...sells.slice(s));
  }

  return result;
}

// ── Sync to AI feedback store ─────────────────────────────────────────────

/**
 * Feed closed imported trades into the AI feedback store so the model learns
 * from real P&L outcomes. Only syncs once per trade (learningSynced guard).
 * Returns number of newly synced entries.
 */
export function syncTradesToFeedback(trades: ImportedTrade[]): number {
  let count = 0;
  for (const trade of trades) {
    if (trade.learningSynced)                             continue;
    if (!trade.outcomeLabel)                              continue;
    if (trade.outcomeLabel === 'unknown')                 continue;
    if (!trade.mintAddress)                               continue;
    if (trade.type !== 'closed' && trade.type !== 'sell') continue;

    const notes = [
      `Imported from ${trade.source}.`,
      trade.pnlPct !== undefined
        ? `P&L: ${trade.pnlPct >= 0 ? '+' : ''}${trade.pnlPct.toFixed(1)}%`
        : '',
      trade.signature ? `tx: ${trade.signature.slice(0, 12)}...` : '',
    ].filter(Boolean).join(' ');

    recordOutcome(trade.mintAddress, trade.outcomeLabel, notes, trade.tokenName, -1);
    trade.learningSynced = true;
    count++;
  }
  return count;
}

// ── Persistence ───────────────────────────────────────────────────────────

const IMPORTED_TRADES_KEY = 'imported_trades_v1';

export function saveImportedTrades(trades: ImportedTrade[]): void {
  try {
    localStorage.setItem(IMPORTED_TRADES_KEY, JSON.stringify(trades.slice(-1000)));
  } catch { /* storage full */ }
}

export function loadImportedTrades(): ImportedTrade[] {
  try {
    const raw = localStorage.getItem(IMPORTED_TRADES_KEY);
    return raw ? (JSON.parse(raw) as ImportedTrade[]) : [];
  } catch {
    return [];
  }
}
