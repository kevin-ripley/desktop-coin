/**
 * paperTradeStore.ts
 * ------------------
 * localStorage-backed paper trade log for the autonomous bot (Stage 2).
 *
 * Paper trades are purely simulated — no SOL is ever moved.
 * Each entry records the entry conditions, SL/TP levels, and final outcome.
 *
 * Storage key: dc_paper_trades_v1
 * Rolling window: last 200 trades (older purged on write)
 */

const STORAGE_KEY = 'dc_paper_trades_v1';
const MAX_ENTRIES = 200;

// ── Types ──────────────────────────────────────────────────────────────────

export type PaperTradeStatus = 'open' | 'closed_tp' | 'closed_sl' | 'closed_trail' | 'closed_manual';

export interface PaperTrade {
  id:             string;       // `${mint}-${timestamp}`
  mint:           string;
  coinName:       string;
  coinSymbol:     string;

  // Entry
  entryPrice:     number;       // USD price at entry
  entryMcap:      number;       // USD market cap at entry
  paperSolAmount: number;       // SOL position size (simulated or real)
  entryTimestamp: number;       // ms

  // Risk levels (from applyTradingMindset)
  slPrice:        number;       // stop-loss price
  tpPrice:        number;       // take-profit price
  slMcap:         number;       // stop-loss market cap
  tpMcap:         number;       // take-profit market cap

  // Why the bot entered
  riskScore:      number;       // quickRiskScore at entry
  entryReason:    string;       // e.g. "GREEN: EMA+RSI+price"

  // Close
  status:         PaperTradeStatus;
  closePrice?:    number;
  closeMcap?:     number;
  closeTimestamp?: number;

  // P&L (computed on close)
  pnlSol?:        number;       // SOL gain/loss
  pnlPct?:        number;       // % gain/loss vs entry

  // Stage 3 live-trade fields (absent on paper trades)
  isLive?:        boolean;      // true = real SOL was moved
  entryTxSig?:    string;       // Solana tx signature of the buy swap
  exitTxSig?:     string;       // Solana tx signature of the sell swap
}

// ── Helpers ────────────────────────────────────────────────────────────────

/** Unique ID for a paper trade. */
export function makePaperTradeId(mint: string): string {
  return `${mint.slice(0, 8)}-${Date.now()}`;
}

/** Compute P&L given close price. */
export function computePaperPnl(
  trade: PaperTrade,
  closePrice: number,
): { pnlPct: number; pnlSol: number } {
  if (trade.entryPrice <= 0) return { pnlPct: 0, pnlSol: 0 };
  const pnlPct = ((closePrice - trade.entryPrice) / trade.entryPrice) * 100;
  const pnlSol = trade.paperSolAmount * (pnlPct / 100);
  return { pnlPct, pnlSol };
}

// ── Storage API ────────────────────────────────────────────────────────────

/** Load all paper trades from localStorage. */
export function loadPaperTrades(): PaperTrade[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    return JSON.parse(raw) as PaperTrade[];
  } catch {
    return [];
  }
}

/** Save trades to localStorage (caps at MAX_ENTRIES newest). */
export function savePaperTrades(trades: PaperTrade[]): void {
  try {
    const capped = trades.slice(-MAX_ENTRIES);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(capped));
  } catch {
    // localStorage full — silently skip
  }
}

/** Append a new paper trade. */
export function addPaperTrade(trade: PaperTrade): PaperTrade[] {
  const trades = loadPaperTrades();
  const updated = [...trades, trade];
  savePaperTrades(updated);
  return updated;
}

/** Update an existing paper trade (by id). */
export function updatePaperTrade(
  id: string,
  patch: Partial<PaperTrade>,
): PaperTrade[] {
  const trades = loadPaperTrades();
  const updated = trades.map(t => (t.id === id ? { ...t, ...patch } : t));
  savePaperTrades(updated);
  return updated;
}

/** Clear all paper trades (use with care). */
export function clearPaperTrades(): void {
  localStorage.removeItem(STORAGE_KEY);
}

// ── Aggregate stats ────────────────────────────────────────────────────────

export interface PaperStats {
  totalTrades:   number;
  openTrades:    number;
  closedTrades:  number;
  winTrades:     number;       // closed_tp + positive pnlPct
  lossTrades:    number;
  winRate:       number;       // 0–1
  totalPnlSol:   number;
  totalPnlPct:   number;       // average per trade
  bestTrade?:    PaperTrade;
  worstTrade?:   PaperTrade;
}

export function getPaperStats(trades: PaperTrade[]): PaperStats {
  const closed = trades.filter(t => t.status !== 'open');
  const wins   = closed.filter(t => (t.pnlPct ?? 0) > 0);
  const losses = closed.filter(t => (t.pnlPct ?? 0) <= 0);

  const totalPnlSol = closed.reduce((s, t) => s + (t.pnlSol ?? 0), 0);
  const totalPnlPct = closed.length > 0
    ? closed.reduce((s, t) => s + (t.pnlPct ?? 0), 0) / closed.length
    : 0;

  const sortedByPnl = [...closed].sort((a, b) => (b.pnlPct ?? 0) - (a.pnlPct ?? 0));

  return {
    totalTrades:  trades.length,
    openTrades:   trades.filter(t => t.status === 'open').length,
    closedTrades: closed.length,
    winTrades:    wins.length,
    lossTrades:   losses.length,
    winRate:      closed.length > 0 ? wins.length / closed.length : 0,
    totalPnlSol,
    totalPnlPct,
    bestTrade:    sortedByPnl[0],
    worstTrade:   sortedByPnl[sortedByPnl.length - 1],
  };
}
