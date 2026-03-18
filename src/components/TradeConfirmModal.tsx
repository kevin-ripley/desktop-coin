/**
 * TradeConfirmModal.tsx
 * ---------------------
 * Per-trade confirmation gate for Stage 3 (live trading).
 *
 * Safety rules enforced here:
 *  - Shows every relevant risk metric before the user commits real SOL
 *  - Runs a honeypot preflight: quotes the sell direction (token → SOL).
 *    If Jupiter can't route the sell OR price impact > 15%, shows a hard warning.
 *  - 15-second auto-cancel countdown — if user walks away, trade is skipped
 *  - No transaction is submitted until the user explicitly clicks Confirm
 *
 * This modal is ONLY shown when VITE_TRADING_MODE=LIVE.
 * In simulation mode useBotEngine never emits pendingTrade.
 */

import { useState, useEffect, useCallback } from 'react';
import {
  AlertTriangle, ShieldAlert, TrendingUp, TrendingDown,
  Clock, CheckCircle, XCircle, Loader,
} from 'lucide-react';
import { getJupiterQuote, SOL_MINT } from '../services/jupiterBotService';

// ── Types ──────────────────────────────────────────────────────────────────

export interface PendingTrade {
  mint:              string;
  coinName:          string;
  coinSymbol:        string;
  coinImage?:        string;
  solAmount:         number;   // SOL to spend
  entryPrice:        number;   // USD per token
  entryMcap:         number;   // USD market cap
  slPrice:           number;
  tpPrice:           number;
  slMcap:            number;
  tpMcap:            number;
  riskScore:         number;
  mindsetStatusLine: string;
  expiresAt:         number;   // timestamp ms — auto-cancel when reached
}

interface HoneypotResult {
  ok:           boolean;
  priceImpact?: number;
  outAmount?:   number;
  error?:       string;
}

interface Props {
  trade:     PendingTrade;
  onConfirm: () => void;
  onCancel:  () => void;
}

// ── Helpers ────────────────────────────────────────────────────────────────

function fmtMc(usd: number): string {
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(2)}M`;
  if (usd >= 1_000)     return `$${(usd / 1_000).toFixed(1)}K`;
  return `$${usd.toFixed(0)}`;
}

function riskColor(score: number): string {
  if (score >= 70) return 'text-red-400 bg-red-500/10 border-red-500/30';
  if (score >= 50) return 'text-amber-400 bg-amber-500/10 border-amber-500/30';
  return 'text-emerald-400 bg-emerald-500/10 border-emerald-500/30';
}

// ── Component ──────────────────────────────────────────────────────────────

export function TradeConfirmModal({ trade, onConfirm, onCancel }: Props) {
  const [secondsLeft, setSecondsLeft]       = useState(() => Math.max(0, Math.round((trade.expiresAt - Date.now()) / 1000)));
  const [honeypot, setHoneypot]             = useState<HoneypotResult | null>(null);
  const [checkingHoneypot, setChecking]     = useState(true);
  const [confirming, setConfirming]         = useState(false);

  // ── Countdown ────────────────────────────────────────────────────────────
  useEffect(() => {
    if (secondsLeft <= 0) { onCancel(); return; }
    const t = setTimeout(() => setSecondsLeft(s => s - 1), 1_000);
    return () => clearTimeout(t);
  }, [secondsLeft, onCancel]);

  // ── Honeypot preflight — quote the sell direction ─────────────────────────
  // If Jupiter can't route token → SOL, or price impact is extreme, warn hard.
  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      setChecking(true);
      try {
        // Estimate token amount from SOL spend (rough: use entry price)
        // We use 1 lamport as a representative amount — just checking routeability
        const estimatedTokens = Math.round(
          (trade.solAmount * 1e9) / (trade.entryPrice > 0 ? trade.entryPrice : 1),
        );
        const minCheck = Math.max(1_000_000, estimatedTokens); // at least 1M raw units

        const quote = await getJupiterQuote(
          trade.mint, SOL_MINT, minCheck, 100,
        );
        if (cancelled) return;

        if (!quote) {
          setHoneypot({ ok: false, error: 'No sell route found — possible honeypot' });
        } else {
          const impact = parseFloat(quote.priceImpactPct ?? '0');
          setHoneypot({
            ok:          impact < 15,
            priceImpact: impact,
            outAmount:   parseInt(quote.outAmount, 10),
            error:       impact >= 15 ? `Sell price impact ${impact.toFixed(1)}% — liquidity too thin` : undefined,
          });
        }
      } catch {
        if (!cancelled) setHoneypot({ ok: false, error: 'Sell quote failed — cannot verify exit' });
      } finally {
        if (!cancelled) setChecking(false);
      }
    };
    run();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trade.mint]);

  const handleConfirm = useCallback(async () => {
    if (confirming) return;
    setConfirming(true);
    onConfirm();
  }, [confirming, onConfirm]);

  const rrRatio = trade.entryPrice > 0
    ? ((trade.tpPrice - trade.entryPrice) / Math.max(trade.entryPrice - trade.slPrice, 0.000001)).toFixed(1)
    : '—';

  const honeypotBlocking = honeypot !== null && !honeypot.ok;
  const canConfirm = !checkingHoneypot && !honeypotBlocking && !confirming && secondsLeft > 0;

  return (
    /* Full-screen overlay */
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
      <div className="w-full max-w-md bg-zinc-900 border border-zinc-700 rounded-3xl shadow-2xl overflow-hidden">

        {/* ── Header ─────────────────────────────────────────────────── */}
        <div className="bg-amber-500/10 border-b border-amber-500/20 px-6 py-4 flex items-center gap-3">
          <ShieldAlert className="w-5 h-5 text-amber-400 shrink-0" />
          <div className="flex-1 min-w-0">
            <div className="text-sm font-bold text-amber-300">LIVE TRADE — REAL SOL</div>
            <div className="text-[11px] text-amber-400/70">Confirm to submit. Cannot be undone.</div>
          </div>
          {/* Countdown ring */}
          <div className={`relative w-10 h-10 shrink-0 flex items-center justify-center rounded-full border-2 font-bold text-sm ${
            secondsLeft <= 5 ? 'border-red-500 text-red-400' : 'border-amber-500 text-amber-300'
          }`}>
            {secondsLeft}
          </div>
        </div>

        <div className="px-6 py-5 space-y-5">

          {/* ── Coin identity ───────────────────────────────────────── */}
          <div className="flex items-center gap-3">
            {trade.coinImage && (
              <img
                src={trade.coinImage}
                alt={trade.coinSymbol}
                className="w-12 h-12 rounded-full object-cover border border-zinc-700"
                onError={e => { (e.target as HTMLImageElement).style.display = 'none'; }}
              />
            )}
            <div className="flex-1 min-w-0">
              <div className="font-bold text-white text-lg leading-tight truncate">{trade.coinName}</div>
              <div className="text-sm text-zinc-400">${trade.coinSymbol}</div>
            </div>
            <span className={`text-xs font-bold px-2.5 py-1 rounded-full border ${riskColor(trade.riskScore)}`}>
              R{Math.round(trade.riskScore)}
            </span>
          </div>

          {/* ── Mindset signal ──────────────────────────────────────── */}
          <div className="bg-emerald-500/10 border border-emerald-500/20 rounded-xl px-4 py-2.5 flex items-center gap-2">
            <div className="w-2 h-2 rounded-full bg-emerald-400" />
            <div className="text-xs text-emerald-300 font-medium">{trade.mindsetStatusLine}</div>
          </div>

          {/* ── Trade details grid ──────────────────────────────────── */}
          <div className="grid grid-cols-2 gap-3">
            <div className="bg-zinc-800 rounded-xl p-3">
              <div className="text-[10px] uppercase tracking-widest text-zinc-500 mb-1">You Spend</div>
              <div className="text-lg font-bold text-white">{trade.solAmount} SOL</div>
              <div className="text-[11px] text-zinc-500 mt-0.5">Entry MC: {fmtMc(trade.entryMcap)}</div>
            </div>
            <div className="bg-zinc-800 rounded-xl p-3">
              <div className="text-[10px] uppercase tracking-widest text-zinc-500 mb-1">Risk:Reward</div>
              <div className="text-lg font-bold text-white">1:{rrRatio}</div>
              <div className="text-[11px] text-zinc-500 mt-0.5">Jupiter best route</div>
            </div>
          </div>

          {/* ── SL / TP ─────────────────────────────────────────────── */}
          <div className="grid grid-cols-2 gap-3">
            <div className="bg-red-500/5 border border-red-500/20 rounded-xl p-3">
              <div className="flex items-center gap-1.5 mb-1">
                <TrendingDown className="w-3.5 h-3.5 text-red-400" />
                <span className="text-[10px] uppercase tracking-widest text-red-400">Stop Loss</span>
              </div>
              <div className="text-base font-bold text-red-300">{fmtMc(trade.slMcap)}</div>
              <div className="text-[10px] text-zinc-500 mt-0.5">
                {trade.entryPrice > 0
                  ? `−${(((trade.entryPrice - trade.slPrice) / trade.entryPrice) * 100).toFixed(1)}%`
                  : '—'}
              </div>
            </div>
            <div className="bg-emerald-500/5 border border-emerald-500/20 rounded-xl p-3">
              <div className="flex items-center gap-1.5 mb-1">
                <TrendingUp className="w-3.5 h-3.5 text-emerald-400" />
                <span className="text-[10px] uppercase tracking-widest text-emerald-400">Take Profit</span>
              </div>
              <div className="text-base font-bold text-emerald-300">{fmtMc(trade.tpMcap)}</div>
              <div className="text-[10px] text-zinc-500 mt-0.5">
                {trade.entryPrice > 0
                  ? `+${(((trade.tpPrice - trade.entryPrice) / trade.entryPrice) * 100).toFixed(1)}%`
                  : '—'}
              </div>
            </div>
          </div>

          {/* ── Honeypot check ──────────────────────────────────────── */}
          {checkingHoneypot ? (
            <div className="flex items-center gap-2 bg-zinc-800 rounded-xl px-4 py-3 text-xs text-zinc-400">
              <Loader className="w-3.5 h-3.5 animate-spin" />
              Checking sell route (honeypot check)…
            </div>
          ) : honeypot && (
            <div className={`flex items-start gap-2 rounded-xl px-4 py-3 text-xs border ${
              honeypot.ok
                ? 'bg-emerald-500/5 border-emerald-500/20 text-emerald-400'
                : 'bg-red-500/10 border-red-500/30 text-red-400'
            }`}>
              {honeypot.ok
                ? <CheckCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                : <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              }
              <span>
                {honeypot.ok
                  ? `Sell route verified — ${honeypot.priceImpact?.toFixed(2) ?? '?'}% price impact`
                  : honeypot.error}
              </span>
            </div>
          )}

          {/* ── Honeypot hard block ─────────────────────────────────── */}
          {honeypotBlocking && (
            <div className="flex items-start gap-2 bg-red-500/10 border border-red-500/40 rounded-xl px-4 py-3 text-xs text-red-300">
              <XCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
              <div>
                <div className="font-bold mb-0.5">Trade blocked — sell route unsafe</div>
                <div className="text-red-400/70">
                  This token may be a honeypot or has insufficient exit liquidity. No SOL will be sent.
                </div>
              </div>
            </div>
          )}

          {/* ── Countdown warning ───────────────────────────────────── */}
          {secondsLeft <= 5 && secondsLeft > 0 && (
            <div className="flex items-center gap-2 bg-red-500/10 border border-red-500/20 rounded-xl px-4 py-2 text-xs text-red-400">
              <Clock className="w-3.5 h-3.5" />
              Auto-cancelling in {secondsLeft}s…
            </div>
          )}
        </div>

        {/* ── Action buttons ───────────────────────────────────────── */}
        <div className="px-6 pb-6 flex gap-3">
          <button
            onClick={onCancel}
            className="flex-1 py-3 rounded-2xl text-sm font-semibold bg-zinc-800 text-zinc-300 hover:bg-zinc-700 transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={handleConfirm}
            disabled={!canConfirm}
            className={`flex-1 py-3 rounded-2xl text-sm font-bold transition-colors shadow-lg flex items-center justify-center gap-2 ${
              canConfirm
                ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                : 'bg-zinc-700 text-zinc-500 cursor-not-allowed'
            }`}
          >
            {confirming ? (
              <><Loader className="w-4 h-4 animate-spin" /> Sending…</>
            ) : honeypotBlocking ? (
              <>Blocked</>
            ) : (
              <>Confirm — {trade.solAmount} SOL</>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
