import React, { useEffect, useState } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import { LAMPORTS_PER_SOL } from '@solana/web3.js';
import { connection, clusterName } from '../solana/connection';

/**
 * RealBalancePanel
 * ----------------
 * Safely reads and displays the connected wallet's SOL balance.
 * This is READ-ONLY — it never sends any transaction.
 *
 * Where to use: Drop <RealBalancePanel /> inside your Portfolio or sidebar panel.
 */
export const RealBalancePanel: React.FC = () => {
  const { publicKey } = useWallet();
  const [solBalance, setSolBalance] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // If wallet is disconnected, reset everything
    if (!publicKey) {
      setSolBalance(null);
      setError(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    (async () => {
      try {
        // getBalance returns lamports (1 SOL = 1,000,000,000 lamports)
        const lamports = await connection.getBalance(publicKey);
        if (!cancelled) {
          setSolBalance(lamports / LAMPORTS_PER_SOL);
        }
      } catch (e: any) {
        if (!cancelled) {
          console.error('Error fetching balance:', e);
          setError('Could not fetch balance. Check your network.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    // Cleanup: prevent stale state if the component unmounts or publicKey changes
    return () => {
      cancelled = true;
    };
  }, [publicKey]);

  if (!publicKey) {
    return (
      <div className="text-zinc-500 text-sm">
        Connect your wallet to see your SOL balance.
      </div>
    );
  }

  return (
    <div className="rounded-xl bg-zinc-800 p-4 space-y-2 text-sm">
      {/* Network badge — clearly shows devnet so you know it's safe */}
      <div className="flex items-center gap-2">
        <span
          className={`px-2 py-0.5 rounded-full text-xs font-semibold uppercase tracking-wide
            ${clusterName === 'devnet'
              ? 'bg-yellow-500/20 text-yellow-400'
              : 'bg-red-500/20 text-red-400'
            }`}
        >
          {clusterName}
        </span>
        <span className="text-zinc-500">Network</span>
      </div>

      {/* Wallet address (truncated for display) */}
      <div className="text-zinc-400">
        <span className="text-zinc-600">Address: </span>
        {publicKey.toBase58().slice(0, 6)}...{publicKey.toBase58().slice(-6)}
      </div>

      {/* Balance */}
      <div className="text-white text-lg font-semibold">
        {loading
          ? 'Loading...'
          : error
          ? <span className="text-red-400 text-sm">{error}</span>
          : `◎ ${solBalance?.toFixed(4) ?? '—'} SOL`
        }
      </div>
    </div>
  );
};
