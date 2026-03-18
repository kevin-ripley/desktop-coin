/**
 * useBotEngine.ts
 * ---------------
 * Drives the autonomous paper-trading bot loop (Stage 1 + Stage 2).
 *
 * ⚠️  Stage 3 (real trades) is NOT implemented here.
 *     Real SOL execution requires VITE_TRADING_MODE=LIVE and is wired in
 *     separately after successful paper trading results.
 *
 * States per tracked coin:
 *   idle       → watching (passes gates 1-3)
 *   watching   → GREEN (applyTradingMindset returns GREEN)
 *   GREEN      → paper-entered (logged to paperTradeStore)
 *   paper trade → monitors every coin update for SL / TP / trailing stop
 *
 * Exposed:
 *   isRunning       — bot ON/OFF
 *   toggle()        — flip isRunning
 *   emergencyStop() — close all open paper trades at current price + stop bot
 *   watchList       — coins currently being watched (passed gates 1-3)
 *   botLog[]        — human-readable event log (newest first, max 100)
 *   paperTrades[]   — current in-memory paper trade list (live-updated)
 *   paperStats      — aggregate P&L stats from paperTradeStore
 */

import { useState, useEffect, useRef, useCallback } from 'react';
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

// ── Config ─────────────────────────────────────────────────────────────────

const RISK_GATE          = 50;   // quickRiskScore must be below this
const MIN_MC_USD         = 18_000;
const MAX_RUG_PROB       = 0.30; // rug probability gate (0–1)
const PAPER_SOL_SIZE     = 0.1;  // simulated SOL per trade
const MAX_WATCH_LIST     = 20;   // max coins watched simultaneously
const LOG_MAX            = 100;  // max log entries kept

// ── Types ──────────────────────────────────────────────────────────────────

export interface BotLogEntry {
  timestamp: number;
  level:     'info' | 'watch' | 'green' | 'entry' | 'exit' | 'warn';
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
  isRunning:     boolean;
  toggle:        () => void;
  emergencyStop: () => void;
  watchList:     WatchedCoin[];
  botLog:        BotLogEntry[];
  paperTrades:   PaperTrade[];
  paperStats:    PaperStats;
  openPositions: PaperTrade[];  // paper trades with status === 'open'
}

// ── Hook ───────────────────────────────────────────────────────────────────

export function useBotEngine(coins: Coin[]): UseBotEngineResult {
  const [isRunning, setIsRunning]     = useState(false);
  const [watchList, setWatchList]     = useState<WatchedCoin[]>([]);
  const [botLog, setBotLog]           = useState<BotLogEntry[]>([]);
  const [paperTrades, setPaperTrades] = useState<PaperTrade[]>(() => loadPaperTrades());
  const [paperStats, setPaperStats]   = useState<PaperStats>(() => getPaperStats(loadPaperTrades()));

  // Set of mints we've already entered a paper trade on (so we don't double-enter)
  const enteredMintsRef = useRef<Set<string>>(new Set());

  // Sync enteredMintsRef from persisted trades on mount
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
      timestamp: Date.now(),
      level,
      message,
      mint,
      coinName,
    }, ...prev].slice(0, LOG_MAX));
  }, []);

  // ── Reload paper trades from storage ───────────────────────────────────

  const reloadTrades = useCallback(() => {
    const trades = loadPaperTrades();
    setPaperTrades(trades);
    setPaperStats(getPaperStats(trades));
  }, []);

  // ── Main engine loop — fires when coins[] updates ───────────────────────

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

      // ── Gate 4: Full rug probability (uses feature scorer) ─────────────
      const feats = coinToFeatures(coin);
      const scored = scoreToken(coin.address, feats, 'fast');
      if (scored.scores.rugPullProbability > MAX_RUG_PROB) continue;

      // This coin passes all gates — add to watch list if not already there
      setWatchList(prev => {
        const alreadyWatching = prev.some(w => w.mint === coin.address);
        if (alreadyWatching) return prev;
        if (prev.length >= MAX_WATCH_LIST) return prev; // at capacity
        log('watch', `Watching ${coin.symbol} — risk ${Math.round(scored.scores.overallRiskScore)}, MC $${(coin.mc / 1000).toFixed(1)}k`, coin.address, coin.name);
        return [...prev, {
          mint:       coin.address,
          coinName:   coin.name,
          coinSymbol: coin.symbol,
          addedAt:    Date.now(),
          riskScore:  scored.scores.overallRiskScore,
        }];
      });

      // ── Check for GREEN mindset on watched coins ────────────────────────
      if (coin.priceHistory && coin.priceHistory.length >= 5) {
        const mindset = applyTradingMindset(coin.priceHistory, feats, coin.mc);

        if (mindset.signal === 'GREEN') {
          // Already have an open paper position for this coin?
          if (enteredMintsRef.current.has(coin.address)) continue;

          // Must have valid SL/TP from mindset
          if (
            mindset.slPrice === undefined ||
            mindset.tpPrice === undefined ||
            mindset.slMcap  === undefined ||
            mindset.tpMcap  === undefined
          ) continue;

          // ── Paper entry ─────────────────────────────────────────────────
          enteredMintsRef.current.add(coin.address);

          const trade: PaperTrade = {
            id:             makePaperTradeId(coin.address),
            mint:           coin.address,
            coinName:       coin.name,
            coinSymbol:     coin.symbol,
            entryPrice:     coin.price,
            entryMcap:      coin.mc,
            paperSolAmount: PAPER_SOL_SIZE,
            entryTimestamp: Date.now(),
            slPrice:        mindset.slPrice,
            tpPrice:        mindset.tpPrice,
            slMcap:         mindset.slMcap,
            tpMcap:         mindset.tpMcap,
            riskScore:      scored.scores.overallRiskScore,
            entryReason:    `GREEN: ${mindset.statusLine}`,
            status:         'open',
          };

          addPaperTrade(trade);
          reloadTrades();
          log('entry', `PAPER BUY ${coin.symbol} @ $${coin.price.toPrecision(4)} | SL MC $${(mindset.slMcap / 1000).toFixed(1)}k | TP MC $${(mindset.tpMcap / 1000).toFixed(1)}k`, coin.address, coin.name);
        }
      }

      // ── Monitor open paper positions for SL / TP ────────────────────────
      const openTrades = loadPaperTrades().filter(
        t => t.status === 'open' && t.mint === coin.address,
      );

      for (const trade of openTrades) {
        const currentPrice = coin.price;
        if (currentPrice <= 0) continue;

        // Stop Loss hit
        if (currentPrice <= trade.slPrice) {
          const { pnlPct, pnlSol } = computePaperPnl(trade, currentPrice);
          updatePaperTrade(trade.id, {
            status:         'closed_sl',
            closePrice:     currentPrice,
            closeMcap:      coin.mc,
            closeTimestamp: Date.now(),
            pnlPct,
            pnlSol,
          });
          enteredMintsRef.current.delete(coin.address);
          reloadTrades();
          log('exit', `SL HIT ${coin.symbol} | ${pnlPct.toFixed(1)}% | ${pnlSol >= 0 ? '+' : ''}${pnlSol.toFixed(3)} SOL (paper)`, coin.address, coin.name);
          continue;
        }

        // Take Profit hit
        if (currentPrice >= trade.tpPrice) {
          const { pnlPct, pnlSol } = computePaperPnl(trade, currentPrice);
          updatePaperTrade(trade.id, {
            status:         'closed_tp',
            closePrice:     currentPrice,
            closeMcap:      coin.mc,
            closeTimestamp: Date.now(),
            pnlPct,
            pnlSol,
          });
          enteredMintsRef.current.delete(coin.address);
          reloadTrades();
          log('exit', `TP HIT ${coin.symbol} | +${pnlPct.toFixed(1)}% | +${pnlSol.toFixed(3)} SOL (paper)`, coin.address, coin.name);
          continue;
        }

        // Trailing stop: price crossed back below EMA 25 after +3%
        // We approximate this with the mindset check on current price history
        if (coin.priceHistory && coin.priceHistory.length >= 5) {
          const currentMindset = applyTradingMindset(coin.priceHistory, feats, coin.mc);
          const profitPct = ((currentPrice - trade.entryPrice) / trade.entryPrice) * 100;

          if (profitPct > 3 && currentMindset.signal !== 'GREEN' && currentMindset.signal !== 'RED') {
            // Price moved above EMA then fell back below — trailing stop triggered
            const { pnlPct, pnlSol } = computePaperPnl(trade, currentPrice);
            updatePaperTrade(trade.id, {
              status:         'closed_trail',
              closePrice:     currentPrice,
              closeMcap:      coin.mc,
              closeTimestamp: Date.now(),
              pnlPct,
              pnlSol,
            });
            enteredMintsRef.current.delete(coin.address);
            reloadTrades();
            log('exit', `TRAIL STOP ${coin.symbol} | ${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(1)}% | ${pnlSol >= 0 ? '+' : ''}${pnlSol.toFixed(3)} SOL (paper)`, coin.address, coin.name);
          }
        }
      }
    }

    // Remove from watch list coins that are no longer in the feed (purged from 50-coin window)
    const activeMints = new Set(coins.map(c => c.address));
    setWatchList(prev => prev.filter(w => activeMints.has(w.mint)));

  }, [coins, isRunning, log, reloadTrades]);

  // ── Toggle ──────────────────────────────────────────────────────────────

  const toggle = useCallback(() => {
    setIsRunning(prev => {
      const next = !prev;
      if (next) {
        log('info', 'Bot started — watching for GREEN signals');
      } else {
        log('info', 'Bot paused');
        setWatchList([]);
      }
      return next;
    });
  }, [log]);

  // ── Emergency stop ─────────────────────────────────────────────────────

  const emergencyStop = useCallback(() => {
    // Close all open paper positions at current price
    const allTrades = loadPaperTrades();
    const opens = allTrades.filter(t => t.status === 'open');

    for (const trade of opens) {
      const coin = coins.find(c => c.address === trade.mint);
      const closePrice = coin?.price ?? trade.entryPrice;
      const { pnlPct, pnlSol } = computePaperPnl(trade, closePrice);
      updatePaperTrade(trade.id, {
        status:         'closed_manual',
        closePrice,
        closeTimestamp: Date.now(),
        pnlPct,
        pnlSol,
      });
    }

    enteredMintsRef.current.clear();
    setWatchList([]);
    setIsRunning(false);
    reloadTrades();
    log('warn', `Emergency stop — closed ${opens.length} open paper position(s)`);
  }, [coins, log, reloadTrades]);

  return {
    isRunning,
    toggle,
    emergencyStop,
    watchList,
    botLog,
    paperTrades,
    paperStats,
    openPositions: paperTrades.filter(t => t.status === 'open'),
  };
}
