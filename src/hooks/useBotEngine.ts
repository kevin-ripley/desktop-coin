/**
 * useBotEngine.ts
 * ---------------
 * Drives the autonomous bot loop (Stage 1 + Stage 2 + Stage 3).
 *
 * Stage 1 — watches coins and logs when GREEN fires
 * Stage 2 — paper-buys on GREEN, monitors SL/TP/trailing stop
 * Stage 3 — real SOL execution via Phantom + Jupiter + Jito
 *           ONLY active when VITE_TRADING_MODE=LIVE
 *
 * Stage 3 flow:
 *   1. GREEN signal fires → hook emits pendingTrade (does NOT execute yet)
 *   2. UI shows TradeConfirmModal — user has 15s to confirm or cancel
 *   3. On confirm → hook calls confirmLiveTrade():
 *        a. Runs honeypot check (sell quote) — aborts if route fails / impact > 15%
 *        b. Gets buy quote (SOL → token)
 *        c. Gets swap transaction from Jupiter
 *        d. Sends via Phantom wallet.sendTransaction()
 *        e. Waits for confirmation (30s timeout)
 *        f. Stores as PaperTrade with isLive=true + entryTxSig
 *   4. Position is monitored exactly like a paper trade for SL/TP/trailing stop
 *   5. On exit → sells via Phantom (token → SOL), stores exitTxSig
 *
 * Safety gates (Stage 3):
 *   - VITE_TRADING_MODE must equal "LIVE"
 *   - Wallet must be connected
 *   - Position cap: VITE_MAX_POSITION_SOL (default 0.1 SOL)
 *   - Sell route verified before executing buy (honeypot prevention)
 *   - Emergency stop closes all live positions via Jupiter sell swaps
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import type { WalletContextState } from '@solana/wallet-adapter-react';
import { Connection, VersionedTransaction } from '@solana/web3.js';
import type { Coin } from '../App';
import { applyTradingMindset, checkMacroEMAStructure } from '../engine/technicals';
import { coinToFeatures, scoreToken } from '../engine';
import {
  loadPaperTrades,
  addPaperTrade,
  updatePaperTrade,
  computePaperPnl,
  getPaperStats,
  makePaperTradeId,
  type PaperTrade,
  type PaperStats,
} from '../services/paperTradeStore';
import {
  getJupiterQuote,
  getSwapTransaction,
  uiToRaw,
  base64ToUint8Array,
  SOL_MINT,
} from '../services/jupiterBotService';
import type { PendingTrade } from '../components/TradeConfirmModal';

// ── Environment ───────────────────────────────────────────────────────────

const QN_URL = (import.meta.env.VITE_QUICKNODE_API_ACCESS_URL as string | undefined) ?? '';

// Side-panel auto-bot is PAPER ONLY — live execution is handled exclusively by
// the Jupiter Bot page (backend keypair + profit sweep to CUMULITIVE_WALLET).
export const IS_LIVE = false;

const MAX_POSITION_SOL = parseFloat(
  (import.meta.env.VITE_MAX_POSITION_SOL as string | undefined) ?? '0.1',
);

// ── Config ─────────────────────────────────────────────────────────────────

const RISK_GATE          = 50;
const MIN_MC_USD         = 18_000;
const MAX_RUG_PROB       = 0.30;
const PAPER_SOL_SIZE     = MAX_POSITION_SOL;
const MAX_WATCH_LIST     = 20;
const LOG_MAX            = 100;
const CONFIRM_TIMEOUT_MS = 15_000;   // 15s to confirm before auto-cancel
const HONEYPOT_IMPACT    = 15;       // % sell price impact — hard abort

// ── Types ──────────────────────────────────────────────────────────────────

export interface BotLogEntry {
  timestamp: number;
  level:     'info' | 'watch' | 'green' | 'entry' | 'exit' | 'warn' | 'live';
  message:   string;
  mint?:     string;
  coinName?: string;
}

export interface WatchedCoin {
  mint:        string;
  coinName:    string;
  coinSymbol:  string;
  addedAt:     number;
  riskScore:   number;
}

export interface UseBotEngineResult {
  isRunning:        boolean;
  isLive:           boolean;
  toggle:           () => void;
  emergencyStop:    () => void;
  confirmLiveTrade: () => Promise<void>;
  cancelLiveTrade:  () => void;
  pendingTrade:     PendingTrade | null;
  watchList:        WatchedCoin[];
  botLog:           BotLogEntry[];
  paperTrades:      PaperTrade[];
  paperStats:       PaperStats;
  openPositions:    PaperTrade[];
}

// ── Connection helper ──────────────────────────────────────────────────────

function makeConnection(): Connection {
  // Side panel bot is paper-only — connection is only used for live mode (IS_LIVE=false),
  // so this function is effectively unreachable. Kept for structural completeness.
  const ep = QN_URL || 'https://api.devnet.solana.com';
  return new Connection(ep, 'confirmed');
}

async function awaitConfirm(
  connection: Connection,
  sig: string,
  timeoutMs = 30_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const status = await connection.getSignatureStatus(sig, {
        searchTransactionHistory: false,
      });
      const cs = status?.value?.confirmationStatus;
      if (cs === 'confirmed' || cs === 'finalized') return !status.value?.err;
    } catch { /* retry */ }
    await new Promise<void>(r => setTimeout(r, 1_500));
  }
  return false;
}

// ── Hook ───────────────────────────────────────────────────────────────────

export function useBotEngine(
  coins: Coin[],
  wallet?: WalletContextState,
): UseBotEngineResult {
  const [isRunning, setIsRunning]         = useState(false);
  const [watchList, setWatchList]         = useState<WatchedCoin[]>([]);
  const [botLog, setBotLog]               = useState<BotLogEntry[]>([]);
  const [paperTrades, setPaperTrades]     = useState<PaperTrade[]>(() => loadPaperTrades());
  const [paperStats, setPaperStats]       = useState<PaperStats>(() => getPaperStats(loadPaperTrades()));
  const [pendingTrade, setPendingTrade]   = useState<PendingTrade | null>(null);

  const enteredMintsRef   = useRef<Set<string>>(new Set());
  const connectionRef     = useRef<Connection>(makeConnection());
  // Track mints where a live sell is in-flight to avoid double-selling
  const exitingMintsRef   = useRef<Set<string>>(new Set());

  // Sync enteredMintsRef from persisted open trades on mount
  useEffect(() => {
    const persisted = loadPaperTrades();
    persisted.filter(t => t.status === 'open').forEach(t => enteredMintsRef.current.add(t.mint));
    setPaperTrades(persisted);
    setPaperStats(getPaperStats(persisted));
  }, []);

  // ── Logging helper ──────────────────────────────────────────────────────

  const log = useCallback((
    level: BotLogEntry['level'],
    message: string,
    mint?: string,
    coinName?: string,
  ) => {
    setBotLog(prev => [{
      timestamp: Date.now(), level, message, mint, coinName,
    }, ...prev].slice(0, LOG_MAX));
  }, []);

  const reloadTrades = useCallback(() => {
    const trades = loadPaperTrades();
    setPaperTrades(trades);
    setPaperStats(getPaperStats(trades));
  }, []);

  // ── Live execution helper — execute a Jupiter swap via Phantom ──────────

  const executeSwapViaPhantom = useCallback(async (
    inputMint:  string,
    outputMint: string,
    amountRaw:  number,
    label:      string,    // for logging
  ): Promise<string | null> => {
    if (!wallet?.publicKey || !wallet?.sendTransaction) {
      log('warn', `${label}: wallet not connected`);
      return null;
    }
    const quote = await getJupiterQuote(inputMint, outputMint, amountRaw, 50);
    if (!quote) {
      log('warn', `${label}: Jupiter quote failed`);
      return null;
    }
    const swapResp = await getSwapTransaction(quote, wallet.publicKey.toBase58(), {
      dynamicSlippageMaxBps: 300,
      priorityFeeLevel:      'medium',
    });
    if (!swapResp) {
      log('warn', `${label}: swap transaction build failed`);
      return null;
    }
    const txBytes  = base64ToUint8Array(swapResp.swapTransaction);
    const tx       = VersionedTransaction.deserialize(txBytes);
    const sig      = await wallet.sendTransaction(tx, connectionRef.current, {
      maxRetries: 3, skipPreflight: false,
    });
    return sig;
  }, [wallet, log]);

  // ── confirmLiveTrade — called when user clicks Confirm in the modal ─────

  const confirmLiveTrade = useCallback(async () => {
    const pt = pendingTrade;
    if (!pt) return;

    // Dismiss the modal immediately — user has already clicked
    setPendingTrade(null);

    if (!IS_LIVE) {
      log('warn', 'confirmLiveTrade called outside LIVE mode — ignoring');
      return;
    }
    if (!wallet?.publicKey || !wallet?.sendTransaction) {
      log('warn', 'Live trade failed — wallet not connected');
      enteredMintsRef.current.delete(pt.mint);
      return;
    }

    // ── Step 1: Honeypot check (sell quote) ────────────────────────────────
    log('live', `Honeypot check for ${pt.coinSymbol}…`, pt.mint, pt.coinName);
    const estimatedTokens = Math.max(1_000_000, Math.round(
      (pt.solAmount * 1e9) / (pt.entryPrice > 0 ? pt.entryPrice : 1),
    ));
    const sellCheck = await getJupiterQuote(pt.mint, SOL_MINT, estimatedTokens, 100);

    if (!sellCheck) {
      log('warn', `${pt.coinSymbol} — sell route unavailable, aborting (possible honeypot)`, pt.mint);
      enteredMintsRef.current.delete(pt.mint);
      return;
    }
    const sellImpact = parseFloat(sellCheck.priceImpactPct ?? '0');
    if (sellImpact > HONEYPOT_IMPACT) {
      log('warn', `${pt.coinSymbol} — sell impact ${sellImpact.toFixed(1)}% exceeds ${HONEYPOT_IMPACT}%, aborting`, pt.mint);
      enteredMintsRef.current.delete(pt.mint);
      return;
    }

    // ── Step 2: Execute buy swap ───────────────────────────────────────────
    log('live', `Executing BUY ${pt.coinSymbol} — ${pt.solAmount} SOL`, pt.mint, pt.coinName);
    const amountRaw = uiToRaw(pt.solAmount, SOL_MINT);
    const buySig = await executeSwapViaPhantom(SOL_MINT, pt.mint, amountRaw, `BUY ${pt.coinSymbol}`);

    if (!buySig) {
      log('warn', `${pt.coinSymbol} — buy swap failed`, pt.mint);
      enteredMintsRef.current.delete(pt.mint);
      return;
    }

    log('live', `BUY submitted: ${buySig.slice(0, 8)}… — awaiting confirmation`, pt.mint);

    // ── Step 3: Wait for on-chain confirmation ─────────────────────────────
    const confirmed = await awaitConfirm(connectionRef.current, buySig);
    if (!confirmed) {
      log('warn', `${pt.coinSymbol} — buy tx did not confirm in 30s`, pt.mint);
      enteredMintsRef.current.delete(pt.mint);
      return;
    }

    // ── Step 4: Store as live trade ────────────────────────────────────────
    const trade: PaperTrade = {
      id:             makePaperTradeId(pt.mint),
      mint:           pt.mint,
      coinName:       pt.coinName,
      coinSymbol:     pt.coinSymbol,
      entryPrice:     pt.entryPrice,
      entryMcap:      pt.entryMcap,
      paperSolAmount: pt.solAmount,
      entryTimestamp: Date.now(),
      slPrice:        pt.slPrice,
      tpPrice:        pt.tpPrice,
      slMcap:         pt.slMcap,
      tpMcap:         pt.tpMcap,
      riskScore:      pt.riskScore,
      entryReason:    `LIVE GREEN: ${pt.mindsetStatusLine}`,
      status:         'open',
      isLive:         true,
      entryTxSig:     buySig,
    };
    addPaperTrade(trade);
    reloadTrades();
    log('entry', `LIVE BUY confirmed ${pt.coinSymbol} — tx ${buySig.slice(0, 8)}…`, pt.mint, pt.coinName);
  }, [pendingTrade, wallet, executeSwapViaPhantom, log, reloadTrades]);

  // ── cancelLiveTrade — called when user cancels / countdown expires ──────

  const cancelLiveTrade = useCallback(() => {
    if (!pendingTrade) return;
    const mint = pendingTrade.mint;
    log('info', `Trade cancelled by user — ${pendingTrade.coinSymbol}`);
    enteredMintsRef.current.delete(mint);
    setPendingTrade(null);
  }, [pendingTrade, log]);

  // ── Live exit helper ─────────────────────────────────────────────────────

  const executeLiveExit = useCallback(async (trade: PaperTrade, coin: Coin, reason: string) => {
    if (exitingMintsRef.current.has(trade.mint)) return;
    exitingMintsRef.current.add(trade.mint);

    log('live', `Executing SELL ${trade.coinSymbol} — ${reason}`, trade.mint);

    // We don't know the exact token amount held — approximate from entry.
    // For a real app you'd query the token account balance here.
    const estimatedTokens = Math.max(1_000_000, Math.round(
      (trade.paperSolAmount * 1e9) / (trade.entryPrice > 0 ? trade.entryPrice : 1),
    ));

    const sellSig = await executeSwapViaPhantom(
      trade.mint, SOL_MINT, estimatedTokens, `SELL ${trade.coinSymbol}`,
    );

    const currentPrice = coin.price;
    const { pnlPct, pnlSol } = computePaperPnl(trade, currentPrice);

    updatePaperTrade(trade.id, {
      status:         reason.startsWith('SL') ? 'closed_sl'
                    : reason.startsWith('TP') ? 'closed_tp'
                    : reason.startsWith('TRAIL') ? 'closed_trail'
                    : 'closed_manual',
      closePrice:     currentPrice,
      closeMcap:      coin.mc,
      closeTimestamp: Date.now(),
      pnlPct,
      pnlSol,
      exitTxSig:      sellSig ?? undefined,
    });

    enteredMintsRef.current.delete(trade.mint);
    exitingMintsRef.current.delete(trade.mint);
    reloadTrades();

    const tag = sellSig ? `tx ${sellSig.slice(0, 8)}…` : 'tx failed (check wallet)';
    log('exit', `LIVE SELL ${trade.coinSymbol} | ${reason} | ${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(1)}% | ${tag}`, trade.mint);
  }, [executeSwapViaPhantom, log, reloadTrades]);

  // ── Main engine loop ─────────────────────────────────────────────────────

  useEffect(() => {
    if (!isRunning) return;

    for (const coin of coins) {
      // ── Gate 1: Minimum MC ─────────────────────────────────────────────
      if (coin.mc < MIN_MC_USD) continue;

      // ── Gate 2: Risk score ─────────────────────────────────────────────
      if (coin.quickRiskScore !== undefined && coin.quickRiskScore >= RISK_GATE) continue;

      // ── Gate 3: Macro EMA structure ────────────────────────────────────
      const macroOk = checkMacroEMAStructure(coin.priceHistory ?? []);
      if (macroOk === false) continue;

      // ── Gate 4: Full rug probability ───────────────────────────────────
      const feats  = coinToFeatures(coin);
      const scored = scoreToken(coin.address, feats, 'fast');
      if (scored.scores.rugPullProbability > MAX_RUG_PROB) continue;

      // Add to watch list if not already watching
      setWatchList(prev => {
        if (prev.some(w => w.mint === coin.address)) return prev;
        if (prev.length >= MAX_WATCH_LIST) return prev;
        log('watch', `Watching ${coin.symbol} — risk ${Math.round(scored.scores.overallRiskScore)}, MC $${(coin.mc / 1000).toFixed(1)}k`, coin.address, coin.name);
        return [...prev, {
          mint:       coin.address,
          coinName:   coin.name,
          coinSymbol: coin.symbol,
          addedAt:    Date.now(),
          riskScore:  scored.scores.overallRiskScore,
        }];
      });

      // ── GREEN signal check ─────────────────────────────────────────────
      if (coin.priceHistory && coin.priceHistory.length >= 5) {
        const mindset = applyTradingMindset(coin.priceHistory, feats, coin.mc);

        if (mindset.signal === 'GREEN') {
          if (enteredMintsRef.current.has(coin.address)) continue;
          if (
            mindset.slPrice === undefined || mindset.tpPrice === undefined ||
            mindset.slMcap  === undefined || mindset.tpMcap  === undefined
          ) continue;

          enteredMintsRef.current.add(coin.address);

          if (IS_LIVE && wallet?.publicKey != null) {
            // ── Stage 3: Emit pending trade — do NOT execute yet ───────────
            // Don't overwrite an already-pending trade
            setPendingTrade(prev => {
              if (prev) return prev;
              log('live', `GREEN — awaiting confirmation: ${coin.symbol}`, coin.address, coin.name);
              return {
                mint:              coin.address,
                coinName:          coin.name,
                coinSymbol:        coin.symbol,
                coinImage:         coin.image,
                solAmount:         MAX_POSITION_SOL,
                entryPrice:        coin.price,
                entryMcap:         coin.mc,
                slPrice:           mindset.slPrice!,
                tpPrice:           mindset.tpPrice!,
                slMcap:            mindset.slMcap!,
                tpMcap:            mindset.tpMcap!,
                riskScore:         scored.scores.overallRiskScore,
                mindsetStatusLine: mindset.statusLine ?? 'GREEN signal',
                expiresAt:         Date.now() + CONFIRM_TIMEOUT_MS,
              };
            });
          } else {
            // ── Stage 2: Paper trade ───────────────────────────────────────
            const trade: PaperTrade = {
              id:             makePaperTradeId(coin.address),
              mint:           coin.address,
              coinName:       coin.name,
              coinSymbol:     coin.symbol,
              entryPrice:     coin.price,
              entryMcap:      coin.mc,
              paperSolAmount: PAPER_SOL_SIZE,
              entryTimestamp: Date.now(),
              slPrice:        mindset.slPrice!,
              tpPrice:        mindset.tpPrice!,
              slMcap:         mindset.slMcap!,
              tpMcap:         mindset.tpMcap!,
              riskScore:      scored.scores.overallRiskScore,
              entryReason:    `GREEN: ${mindset.statusLine ?? ''}`,
              status:         'open',
              isLive:         false,
            };
            addPaperTrade(trade);
            reloadTrades();
            log('entry', `PAPER BUY ${coin.symbol} @ $${coin.price.toPrecision(4)} | SL MC ${(mindset.slMcap! / 1000).toFixed(1)}k | TP MC ${(mindset.tpMcap! / 1000).toFixed(1)}k`, coin.address, coin.name);
          }
        }
      }

      // ── Monitor open positions for SL / TP / trailing stop ────────────
      const openTrades = loadPaperTrades().filter(
        t => t.status === 'open' && t.mint === coin.address,
      );

      for (const trade of openTrades) {
        const currentPrice = coin.price;
        if (currentPrice <= 0) continue;

        // Stop Loss
        if (currentPrice <= trade.slPrice) {
          if (trade.isLive) {
            executeLiveExit(trade, coin, 'SL HIT');
          } else {
            const { pnlPct, pnlSol } = computePaperPnl(trade, currentPrice);
            updatePaperTrade(trade.id, { status: 'closed_sl', closePrice: currentPrice, closeMcap: coin.mc, closeTimestamp: Date.now(), pnlPct, pnlSol });
            enteredMintsRef.current.delete(coin.address);
            reloadTrades();
            log('exit', `SL HIT ${coin.symbol} | ${pnlPct.toFixed(1)}% | ${pnlSol >= 0 ? '+' : ''}${pnlSol.toFixed(3)} SOL (paper)`, coin.address, coin.name);
          }
          continue;
        }

        // Take Profit
        if (currentPrice >= trade.tpPrice) {
          if (trade.isLive) {
            executeLiveExit(trade, coin, 'TP HIT');
          } else {
            const { pnlPct, pnlSol } = computePaperPnl(trade, currentPrice);
            updatePaperTrade(trade.id, { status: 'closed_tp', closePrice: currentPrice, closeMcap: coin.mc, closeTimestamp: Date.now(), pnlPct, pnlSol });
            enteredMintsRef.current.delete(coin.address);
            reloadTrades();
            log('exit', `TP HIT ${coin.symbol} | +${pnlPct.toFixed(1)}% | +${pnlSol.toFixed(3)} SOL (paper)`, coin.address, coin.name);
          }
          continue;
        }

        // Trailing stop
        if (coin.priceHistory && coin.priceHistory.length >= 5) {
          const currentMindset = applyTradingMindset(coin.priceHistory, feats, coin.mc);
          const profitPct = ((currentPrice - trade.entryPrice) / trade.entryPrice) * 100;

          if (profitPct > 3 && currentMindset.signal !== 'GREEN' && currentMindset.signal !== 'RED') {
            if (trade.isLive) {
              executeLiveExit(trade, coin, 'TRAIL STOP');
            } else {
              const { pnlPct, pnlSol } = computePaperPnl(trade, currentPrice);
              updatePaperTrade(trade.id, { status: 'closed_trail', closePrice: currentPrice, closeMcap: coin.mc, closeTimestamp: Date.now(), pnlPct, pnlSol });
              enteredMintsRef.current.delete(coin.address);
              reloadTrades();
              log('exit', `TRAIL STOP ${coin.symbol} | ${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(1)}% | ${pnlSol >= 0 ? '+' : ''}${pnlSol.toFixed(3)} SOL (paper)`, coin.address, coin.name);
            }
          }
        }
      }
    }

    // Prune watch list — coins no longer in feed
    const activeMints = new Set(coins.map(c => c.address));
    setWatchList(prev => prev.filter(w => activeMints.has(w.mint)));

  }, [coins, isRunning, wallet, log, reloadTrades, executeLiveExit]);

  // ── Toggle ──────────────────────────────────────────────────────────────

  const toggle = useCallback(() => {
    setIsRunning(prev => {
      const next = !prev;
      if (next) {
        log('info', IS_LIVE ? 'Bot started — LIVE MODE active' : 'Bot started — paper mode');
      } else {
        log('info', 'Bot paused');
        setWatchList([]);
        setPendingTrade(null);
      }
      return next;
    });
  }, [log]);

  // ── Emergency stop ─────────────────────────────────────────────────────

  const emergencyStop = useCallback(() => {
    const allTrades = loadPaperTrades();
    const opens = allTrades.filter(t => t.status === 'open');

    for (const trade of opens) {
      const coin = coins.find(c => c.address === trade.mint);
      const closePrice = coin?.price ?? trade.entryPrice;

      if (trade.isLive && coin) {
        // Fire-and-forget live sell — emergency mode, don't await
        executeLiveExit(trade, coin, 'EMERGENCY STOP');
      } else {
        const { pnlPct, pnlSol } = computePaperPnl(trade, closePrice);
        updatePaperTrade(trade.id, { status: 'closed_manual', closePrice, closeTimestamp: Date.now(), pnlPct, pnlSol });
      }
    }

    setPendingTrade(null);
    enteredMintsRef.current.clear();
    exitingMintsRef.current.clear();
    setWatchList([]);
    setIsRunning(false);
    reloadTrades();
    log('warn', `Emergency stop — closed ${opens.length} position(s)${IS_LIVE ? ' (live sells initiated)' : ' (paper)'}`);
  }, [coins, log, reloadTrades, executeLiveExit]);

  return {
    isRunning,
    isLive: IS_LIVE,
    toggle,
    emergencyStop,
    confirmLiveTrade,
    cancelLiveTrade,
    pendingTrade,
    watchList,
    botLog,
    paperTrades,
    paperStats,
    openPositions: paperTrades.filter(t => t.status === 'open'),
  };
}
