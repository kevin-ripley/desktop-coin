/**
 * BotControlPanel.tsx
 * -------------------
 * UI panel for the autonomous paper-trading bot (Stage 1 + 2).
 *
 * Shows:
 *   • Bot ON/OFF toggle (play/pause)
 *   • "Paper Trading" badge (never shows "LIVE" until Stage 3 is wired)
 *   • Watch list count + active open positions
 *   • Session P&L summary (paper SOL, win rate, trade count)
 *   • Live event log (newest on top)
 *   • Emergency stop button (stops bot + closes all open paper positions)
 *
 * ⚠️  This panel NEVER executes real transactions.
 *     Real SOL requires VITE_TRADING_MODE=LIVE (not set by default).
 */

import React, { useState } from 'react';
import type { UseBotEngineResult, BotLogEntry } from '../hooks/useBotEngine';

// ── Helpers ────────────────────────────────────────────────────────────────

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-US', {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
}

function fmtSol(sol: number): string {
  const sign = sol >= 0 ? '+' : '';
  return `${sign}${sol.toFixed(3)} SOL`;
}

function fmtPct(pct: number): string {
  const sign = pct >= 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

const LOG_LEVEL_STYLE: Record<BotLogEntry['level'], string> = {
  info:  'text-zinc-400',
  watch: 'text-blue-400',
  green: 'text-emerald-400',
  entry: 'text-emerald-300 font-semibold',
  exit:  'text-amber-300',
  warn:  'text-red-400',
};

const LOG_LEVEL_PREFIX: Record<BotLogEntry['level'], string> = {
  info:  '·',
  watch: '👁',
  green: '●',
  entry: '▶',
  exit:  '◀',
  warn:  '⚠',
};

// ── Component ──────────────────────────────────────────────────────────────

interface BotControlPanelProps {
  engine: UseBotEngineResult;
}

export const BotControlPanel: React.FC<BotControlPanelProps> = ({ engine }) => {
  const {
    isRunning, toggle, emergencyStop,
    watchList, botLog, paperStats, openPositions,
  } = engine;

  const [showLog, setShowLog] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);

  const pnlPositive = paperStats.totalPnlSol >= 0;

  return (
    <div className={`rounded-2xl border p-4 space-y-3 transition-colors ${
      isRunning
        ? 'bg-emerald-950/40 border-emerald-800/50'
        : 'bg-zinc-900 border-zinc-800'
    }`}>

      {/* Header row */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-white">Auto Bot</span>
          <span className="px-2 py-0.5 rounded-full text-[9px] font-bold uppercase tracking-widest bg-blue-900/50 text-blue-300 border border-blue-800">
            Paper
          </span>
          {isRunning && (
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
          )}
        </div>

        {/* Start / Pause button */}
        <button
          onClick={toggle}
          className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition flex items-center gap-1.5 ${
            isRunning
              ? 'bg-zinc-700 hover:bg-zinc-600 text-zinc-200'
              : 'bg-emerald-600 hover:bg-emerald-500 text-white'
          }`}
        >
          {isRunning ? (
            <>
              <svg className="w-3 h-3" viewBox="0 0 10 10" fill="currentColor">
                <rect x="1" y="1" width="3" height="8" rx="0.5" />
                <rect x="6" y="1" width="3" height="8" rx="0.5" />
              </svg>
              Pause
            </>
          ) : (
            <>
              <svg className="w-3 h-3" viewBox="0 0 10 10" fill="currentColor">
                <path d="M2 1.5 L9 5 L2 8.5 Z" />
              </svg>
              Start
            </>
          )}
        </button>
      </div>

      {/* Status row */}
      <div className="flex items-center gap-3 text-[11px]">
        <div className="text-zinc-500">
          Watching
          <span className="ml-1 font-semibold text-zinc-200">{watchList.length}</span>
        </div>
        <div className="w-px h-3 bg-zinc-700" />
        <div className="text-zinc-500">
          Open
          <span className="ml-1 font-semibold text-zinc-200">{openPositions.length}</span>
        </div>
        <div className="w-px h-3 bg-zinc-700" />
        <div className="text-zinc-500">
          Trades
          <span className="ml-1 font-semibold text-zinc-200">{paperStats.closedTrades}</span>
        </div>
      </div>

      {/* P&L summary (only show after at least 1 closed trade) */}
      {paperStats.closedTrades > 0 && (
        <div className={`rounded-xl p-3 text-[11px] space-y-1 ${
          pnlPositive ? 'bg-emerald-950/60 border border-emerald-900/50' : 'bg-red-950/40 border border-red-900/40'
        }`}>
          <div className="flex justify-between">
            <span className="text-zinc-500">Paper P&L</span>
            <span className={`font-semibold ${pnlPositive ? 'text-emerald-400' : 'text-red-400'}`}>
              {fmtSol(paperStats.totalPnlSol)}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-zinc-500">Win rate</span>
            <span className="text-zinc-300">{(paperStats.winRate * 100).toFixed(0)}%</span>
          </div>
          {paperStats.bestTrade && (
            <div className="flex justify-between">
              <span className="text-zinc-500">Best</span>
              <span className="text-emerald-400">{fmtPct(paperStats.bestTrade.pnlPct ?? 0)} {paperStats.bestTrade.coinSymbol}</span>
            </div>
          )}
        </div>
      )}

      {/* Open positions mini-list */}
      {openPositions.length > 0 && (
        <div className="space-y-1">
          <div className="text-[9px] uppercase tracking-widest text-zinc-600">Open paper positions</div>
          {openPositions.slice(0, 4).map(pos => {
            const elapsed = Math.floor((Date.now() - pos.entryTimestamp) / 60_000);
            return (
              <div key={pos.id} className="flex items-center justify-between text-[11px] bg-zinc-950 rounded-lg px-2 py-1.5">
                <span className="text-zinc-300 font-mono">{pos.coinSymbol}</span>
                <span className="text-zinc-500">{elapsed}m ago</span>
                <span className="text-zinc-400 font-mono">{pos.paperSolAmount.toFixed(2)} SOL</span>
              </div>
            );
          })}
          {openPositions.length > 4 && (
            <div className="text-[10px] text-zinc-600 text-center">+{openPositions.length - 4} more</div>
          )}
        </div>
      )}

      {/* Log toggle */}
      <button
        onClick={() => setShowLog(s => !s)}
        className="w-full text-[10px] text-zinc-600 hover:text-zinc-400 transition text-left"
      >
        {showLog ? '▲ Hide log' : `▼ Show log (${botLog.length})`}
      </button>

      {/* Event log */}
      {showLog && (
        <div className="space-y-0.5 max-h-48 overflow-y-auto pr-1">
          {botLog.length === 0 ? (
            <div className="text-[10px] text-zinc-700 italic">No events yet</div>
          ) : (
            botLog.map((entry, i) => (
              <div key={i} className="flex gap-1.5 text-[10px] font-mono leading-relaxed">
                <span className="text-zinc-700 shrink-0">{fmtTime(entry.timestamp)}</span>
                <span className={`shrink-0 ${LOG_LEVEL_STYLE[entry.level]}`}>
                  {LOG_LEVEL_PREFIX[entry.level]}
                </span>
                <span className={LOG_LEVEL_STYLE[entry.level]}>{entry.message}</span>
              </div>
            ))
          )}
        </div>
      )}

      {/* Emergency stop */}
      {(isRunning || openPositions.length > 0) && (
        <div>
          {confirmStop ? (
            <div className="flex gap-2">
              <button
                onClick={() => { emergencyStop(); setConfirmStop(false); }}
                className="flex-1 py-1.5 rounded-xl text-[11px] font-semibold bg-red-700 hover:bg-red-600 text-white transition"
              >
                Confirm Stop All
              </button>
              <button
                onClick={() => setConfirmStop(false)}
                className="flex-1 py-1.5 rounded-xl text-[11px] text-zinc-400 bg-zinc-800 hover:bg-zinc-700 transition"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              onClick={() => setConfirmStop(true)}
              className="w-full py-1.5 rounded-xl text-[11px] font-semibold border border-red-900/50 text-red-500 hover:bg-red-950/50 transition"
            >
              Emergency Stop
            </button>
          )}
        </div>
      )}

      {/* Disclaimer */}
      <div className="text-[9px] text-zinc-700 leading-relaxed">
        Paper mode only — no real SOL is moved. Set VITE_TRADING_MODE=LIVE only after reviewing paper trade results.
      </div>
    </div>
  );
};
