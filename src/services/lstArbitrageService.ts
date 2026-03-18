/**
 * lstArbitrageService.ts
 * ----------------------
 * Liquid Staking Token (LST) target definitions for the cross-DEX bot strategy.
 *
 * LSTs trade at a slight premium to SOL (reflecting staking yield) but their
 * prices on Raydium vs Orca can diverge by 0.3–1.5% during periods of activity.
 * The bot buys the LST on the cheaper DEX and immediately sells on the pricier
 * DEX, capturing the spread net of fees.
 *
 * Why LSTs?
 *  - Deep, consistent liquidity on both Raydium and Orca
 *  - Spreads widen during validator epoch transitions and large stake operations
 *  - No token-specific rug/collapse risk — all are blue-chip Solana ecosystem tokens
 *  - Sanctum's unified LST router sometimes creates transient arbitrage windows
 */

import { SOL_MINT } from './jupiterBotService';

// ── LST mint addresses ────────────────────────────────────────────────────

export const JITO_SOL_MINT = 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn';
export const M_SOL_MINT    = 'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So';
export const B_SOL_MINT    = 'bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1';
export const JUP_SOL_MINT  = 'jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v';
export const INF_MINT      = '5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm';  // Infinity LST (Sanctum)

// ── LST target definitions ────────────────────────────────────────────────

export interface LstTarget {
  mint:     string;
  symbol:   string;
  decimals: number;
  /** Approximate typical daily spread range on Raydium vs Orca (for UI display) */
  typicalSpreadPct: string;
}

/**
 * Ordered by expected spread opportunity (higher = scanned first).
 * jitoSOL and mSOL have the deepest pools and most frequent spread events.
 */
export const LST_TARGETS: LstTarget[] = [
  {
    mint:             JITO_SOL_MINT,
    symbol:           'jitoSOL',
    decimals:         9,
    typicalSpreadPct: '0.3–1.2%',
  },
  {
    mint:             M_SOL_MINT,
    symbol:           'mSOL',
    decimals:         9,
    typicalSpreadPct: '0.2–0.9%',
  },
  {
    mint:             B_SOL_MINT,
    symbol:           'bSOL',
    decimals:         9,
    typicalSpreadPct: '0.2–0.8%',
  },
  {
    mint:             JUP_SOL_MINT,
    symbol:           'jupSOL',
    decimals:         9,
    typicalSpreadPct: '0.2–0.7%',
  },
  {
    mint:             INF_MINT,
    symbol:           'INF',
    decimals:         9,
    typicalSpreadPct: '0.3–1.0%',
  },
];

/** Quick lookup: mint → LstTarget */
export const LST_BY_MINT: Record<string, LstTarget> = Object.fromEntries(
  LST_TARGETS.map(t => [t.mint, t]),
);

/** Mints array for passing directly to BotConfig.targetMints */
export const LST_MINTS: string[] = LST_TARGETS.map(t => t.mint);

// ── Helpers ───────────────────────────────────────────────────────────────

/**
 * Return LST targets sorted by priority for a given cycle.
 * Currently returns the full list in definition order (highest expected spread first).
 * Future enhancement: reorder based on observed historical spread data.
 */
export function getLstTargetsForCycle(maxCount: number): LstTarget[] {
  return LST_TARGETS.slice(0, maxCount);
}

/**
 * True if the given mint is a known LST target.
 */
export function isLstMint(mint: string): boolean {
  return mint in LST_BY_MINT;
}

export { SOL_MINT };
