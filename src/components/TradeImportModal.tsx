/**
 * TradeImportModal.tsx
 * --------------------
 * Two-mode trade import UI:
 *   1. CSV Upload  — parse Axiom CSV export file
 *   2. Wallet Scan — fetch swap history via Solscan Pro API v2.0
 *
 * After parsing, shows a preview table.
 * Clicking "Import & Teach AI" saves trades to localStorage and syncs
 * closed trades to the feedback store for model training.
 */

import { useState, useRef } from 'react';
import { Upload, Wallet, X, CheckCircle, AlertCircle, Loader } from 'lucide-react';
import {
  parseAxiomCSV,
  fetchWalletTrades,
  syncTradesToFeedback,
  type ImportedTrade,
} from '../services/tradeImportService';

const HELIUS_KEY_SET = !!(import.meta.env.VITE_HELIUS_API_KEY as string | undefined);

interface Props {
  onClose:  () => void;
  onImport: (trades: ImportedTrade[], syncedCount: number) => void;
}

type Mode = 'csv' | 'wallet';

export function TradeImportModal({ onClose, onImport }: Props) {
  const [mode,    setMode]    = useState<Mode>('csv');
  const [wallet,  setWallet]  = useState('');
  const [preview, setPreview] = useState<ImportedTrade[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error,   setError]   = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // ── CSV file handler ────────────────────────────────────────────────────

  const handleFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);

    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const text = ev.target?.result as string;
        const trades = parseAxiomCSV(text);
        if (trades.length === 0) {
          setError('No valid trades found. Make sure this is an Axiom CSV export with at least a token name or contract address column.');
          return;
        }
        setPreview(trades);
      } catch (err) {
        setError(`CSV parse error: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    reader.readAsText(file);
  };

  // ── Wallet scan handler ─────────────────────────────────────────────────

  const handleWalletScan = async () => {
    if (!wallet.trim()) return;
    setLoading(true);
    setError(null);
    setPreview(null);

    try {
      const trades = await fetchWalletTrades(wallet.trim());
      if (trades.length === 0) {
        setError('No token swap transactions found for this wallet in the last 100 transactions. Make sure this wallet has made pump.fun or DEX trades.');
      } else {
        setPreview(trades);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  // ── Import confirmation ─────────────────────────────────────────────────

  const handleImport = () => {
    if (!preview) return;
    // Only sync closed trades with a P&L outcome to the AI
    const syncedCount = syncTradesToFeedback(preview);
    onImport(preview, syncedCount);
  };

  // ── Helpers ─────────────────────────────────────────────────────────────

  const fmtPnl = (pnl?: number) => {
    if (pnl === undefined) return <span className="text-zinc-500">—</span>;
    const cls = pnl >= 0 ? 'text-emerald-400' : 'text-red-400';
    return <span className={cls}>{pnl >= 0 ? '+' : ''}{pnl.toFixed(1)}%</span>;
  };

  const outcomeBadge = (t: ImportedTrade) => {
    if (t.type === 'buy')    return <span className="text-xs text-zinc-500 bg-zinc-800 px-2 py-0.5 rounded-full">Open</span>;
    if (!t.outcomeLabel)     return <span className="text-xs text-zinc-500 bg-zinc-800 px-2 py-0.5 rounded-full">—</span>;
    const colors: Record<string, string> = {
      pumped:    'bg-emerald-900/50 text-emerald-300',
      held:      'bg-blue-900/50 text-blue-300',
      collapsed: 'bg-orange-900/50 text-orange-300',
      rugged:    'bg-red-900/50 text-red-300',
    };
    return (
      <span className={`text-xs px-2 py-0.5 rounded-full ${colors[t.outcomeLabel] ?? 'text-zinc-400 bg-zinc-800'}`}>
        {t.outcomeLabel}
      </span>
    );
  };

  const closedCount  = preview?.filter(t => t.type === 'closed' || t.type === 'sell').length ?? 0;
  const labeledCount = preview?.filter(t => !!t.outcomeLabel).length ?? 0;

  return (
    <div
      className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="bg-zinc-900 border border-zinc-800 rounded-3xl w-full max-w-3xl max-h-[90vh] flex flex-col">

        {/* Header */}
        <div className="flex items-center justify-between p-6 border-b border-zinc-800">
          <div>
            <h2 className="text-xl font-semibold tracking-tight">Import Trades</h2>
            <p className="text-xs text-zinc-500 mt-0.5">Import from Axiom CSV or wallet — closed trades teach the AI</p>
          </div>
          <button onClick={onClose} className="p-2 rounded-xl hover:bg-zinc-800 transition">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Mode tabs */}
        <div className="flex gap-2 p-4 border-b border-zinc-800">
          <button
            onClick={() => { setMode('csv'); setPreview(null); setError(null); }}
            className={`flex items-center gap-2 px-4 py-2 rounded-xl text-sm transition ${
              mode === 'csv'
                ? 'bg-purple-600 text-white'
                : 'bg-zinc-800 text-zinc-400 hover:text-white'
            }`}
          >
            <Upload className="w-4 h-4" />
            CSV Upload
          </button>
          <button
            onClick={() => { setMode('wallet'); setPreview(null); setError(null); }}
            className={`flex items-center gap-2 px-4 py-2 rounded-xl text-sm transition ${
              mode === 'wallet'
                ? 'bg-purple-600 text-white'
                : 'bg-zinc-800 text-zinc-400 hover:text-white'
            }`}
          >
            <Wallet className="w-4 h-4" />
            Wallet Scan
          </button>
        </div>

        {/* Input area */}
        <div className="p-6">
          {mode === 'csv' && (
            <div>
              <p className="text-sm text-zinc-400 mb-3">
                Export your trades from Axiom: <span className="text-zinc-300 font-mono">Portfolio → Export CSV</span>.
                The app auto-detects column names so any Axiom CSV format works.
              </p>
              <div
                className="border-2 border-dashed border-zinc-700 rounded-2xl p-8 text-center cursor-pointer hover:border-purple-600 transition"
                onClick={() => fileRef.current?.click()}
              >
                <Upload className="w-8 h-8 text-zinc-500 mx-auto mb-3" />
                <p className="text-zinc-400">Click to select your Axiom CSV file</p>
                <p className="text-xs text-zinc-600 mt-1">or drag and drop</p>
                <input ref={fileRef} type="file" accept=".csv,.tsv,.txt" className="hidden" onChange={handleFile} />
              </div>
            </div>
          )}

          {mode === 'wallet' && (
            <div>
              <p className="text-sm text-zinc-400 mb-3">
                Enter your Solana wallet address to fetch the last 100 transactions (pump.fun buys/sells, Jupiter swaps, etc.) via Helius.
                Uses <span className="font-mono text-zinc-300">VITE_HELIUS_API_KEY</span> from your{' '}
                <span className="font-mono text-zinc-300">.env.local</span>{' '}—{' '}
                {HELIUS_KEY_SET
                  ? <span className="text-emerald-400">key detected ✓</span>
                  : <span className="text-red-400">key not found — add VITE_HELIUS_API_KEY to .env.local</span>
                }
              </p>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={wallet}
                  onChange={e => setWallet(e.target.value)}
                  placeholder="Paste wallet address (base58)..."
                  className="flex-1 bg-zinc-800 border border-zinc-700 rounded-xl px-4 py-3 text-sm font-mono placeholder:text-zinc-600 focus:outline-none focus:border-purple-500"
                  onKeyDown={e => e.key === 'Enter' && handleWalletScan()}
                />
                <button
                  onClick={handleWalletScan}
                  disabled={loading || !wallet.trim()}
                  className="px-5 py-3 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 rounded-xl text-sm font-medium transition flex items-center gap-2"
                >
                  {loading ? <Loader className="w-4 h-4 animate-spin" /> : 'Scan'}
                </button>
              </div>
            </div>
          )}

          {/* Error */}
          {error && (
            <div className="mt-4 flex items-start gap-3 bg-red-950/50 border border-red-800/50 rounded-xl p-4">
              <AlertCircle className="w-5 h-5 text-red-400 shrink-0 mt-0.5" />
              <p className="text-sm text-red-300">{error}</p>
            </div>
          )}
        </div>

        {/* Preview table */}
        {preview && preview.length > 0 && (
          <>
            <div className="px-6 pb-2">
              <div className="flex items-center gap-3 text-sm">
                <CheckCircle className="w-4 h-4 text-emerald-400" />
                <span className="text-emerald-400 font-medium">{preview.length} trades parsed</span>
                <span className="text-zinc-500">·</span>
                <span className="text-zinc-400">{closedCount} closed</span>
                <span className="text-zinc-500">·</span>
                <span className="text-purple-400">{labeledCount} will teach the AI</span>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto mx-6 mb-4 border border-zinc-800 rounded-2xl">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-zinc-900 border-b border-zinc-800">
                  <tr className="text-left text-xs text-zinc-500 uppercase tracking-widest">
                    <th className="px-4 py-3">Token</th>
                    <th className="px-4 py-3">Type</th>
                    <th className="px-4 py-3">SOL</th>
                    <th className="px-4 py-3">P&L</th>
                    <th className="px-4 py-3">AI Label</th>
                    <th className="px-4 py-3">Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/50">
                  {preview.slice(0, 100).map(t => (
                    <tr key={t.id} className="hover:bg-zinc-800/30 transition">
                      <td className="px-4 py-2.5 font-medium max-w-[140px] truncate">
                        {t.tokenName}
                        {t.mintAddress && (
                          <div className="text-[10px] font-mono text-zinc-600">{t.mintAddress.slice(0, 10)}…</div>
                        )}
                      </td>
                      <td className="px-4 py-2.5">
                        <span className={`text-xs px-2 py-0.5 rounded-full font-mono ${
                          t.type === 'buy'    ? 'bg-emerald-900/50 text-emerald-400' :
                          t.type === 'sell'   ? 'bg-orange-900/50 text-orange-400'  :
                          t.type === 'closed' ? 'bg-blue-900/50 text-blue-400'      :
                          'bg-zinc-800 text-zinc-400'
                        }`}>
                          {t.type.toUpperCase()}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 font-mono text-zinc-300">
                        {t.amountSol.toFixed(3)}
                      </td>
                      <td className="px-4 py-2.5 font-mono">
                        {fmtPnl(t.pnlPct)}
                      </td>
                      <td className="px-4 py-2.5">
                        {outcomeBadge(t)}
                      </td>
                      <td className="px-4 py-2.5 text-zinc-500 text-xs">
                        {new Date(t.timestamp).toLocaleDateString()}
                      </td>
                    </tr>
                  ))}
                  {preview.length > 100 && (
                    <tr>
                      <td colSpan={6} className="px-4 py-3 text-center text-zinc-600 text-xs">
                        + {preview.length - 100} more trades (all will be imported)
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* Import button */}
            <div className="p-6 pt-0">
              <button
                onClick={handleImport}
                className="w-full py-3.5 bg-gradient-to-r from-purple-600 to-cyan-600 hover:from-purple-500 hover:to-cyan-500 rounded-2xl font-semibold text-sm transition"
              >
                Import {preview.length} Trades &amp; Teach AI ({labeledCount} outcomes)
              </button>
              {labeledCount === 0 && (
                <p className="text-xs text-zinc-500 text-center mt-2">
                  Trades will be saved to your portfolio. No closed trades with P&L were detected for AI training.
                </p>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
