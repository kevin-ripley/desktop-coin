import React, { useCallback, useState } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import { SystemProgram, Transaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { connection, clusterName } from '../solana/connection';

/**
 * TestTransactionButton
 * ---------------------
 * Sends a tiny amount of SOL from your wallet *to yourself*.
 * This proves your full transaction pipeline works without any financial risk.
 *
 * ⚠️  DEVNET ONLY — uses fake SOL, not real money.
 *     Do NOT use this on mainnet until you're ready.
 *
 * Where to use: Add <TestTransactionButton /> to a "Dev Tools" or "Advanced" panel.
 * Hide it behind a toggle so regular users don't see it.
 */
export const TestTransactionButton: React.FC = () => {
  const { publicKey, sendTransaction } = useWallet();
  const [status, setStatus] = useState<'idle' | 'pending' | 'success' | 'error'>('idle');
  const [txSignature, setTxSignature] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Safety guard — prevent accidental use on mainnet
  const isDevnet = clusterName === 'devnet';

  const handleTestSend = useCallback(async () => {
    if (!publicKey) {
      alert('Connect your wallet first.');
      return;
    }

    if (!isDevnet) {
      alert('⛔ This test button only works on devnet. Switch your cluster to devnet first.');
      return;
    }

    setStatus('pending');
    setTxSignature(null);
    setErrorMessage(null);

    try {
      // Build a transfer instruction: send 0.001 devnet SOL to yourself
      // This is harmless — you're the sender AND the receiver
      const transferInstruction = SystemProgram.transfer({
        fromPubkey: publicKey,
        toPubkey: publicKey,          // ← sending to yourself
        lamports: 0.001 * LAMPORTS_PER_SOL, // ← 0.001 fake devnet SOL
      });

      // Create the transaction and add our instruction
      const transaction = new Transaction().add(transferInstruction);

      // Get the latest blockhash (like a timestamp the network uses to validate tx)
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
      transaction.recentBlockhash = blockhash;
      transaction.feePayer = publicKey;

      // sendTransaction will trigger the Phantom popup for you to approve
      const signature = await sendTransaction(transaction, connection);
      setTxSignature(signature);

      // Wait for the network to confirm the transaction went through
      await connection.confirmTransaction(
        { signature, blockhash, lastValidBlockHeight },
        'confirmed'
      );

      setStatus('success');
    } catch (e: any) {
      console.error('Test transaction failed:', e);
      setErrorMessage(e?.message || 'Unknown error');
      setStatus('error');
    }
  }, [publicKey, sendTransaction, isDevnet]);

  return (
    <div className="rounded-xl bg-zinc-800 border border-zinc-700 p-4 space-y-3">
      {/* Header with warning label */}
      <div className="flex items-center justify-between">
        <span className="text-zinc-300 font-semibold text-sm">Test Transaction</span>
        <span className="text-xs px-2 py-0.5 rounded-full bg-yellow-500/20 text-yellow-400 font-mono">
          DEV ONLY
        </span>
      </div>

      <p className="text-zinc-500 text-xs leading-relaxed">
        Sends <strong className="text-zinc-300">0.001 devnet SOL</strong> to yourself.
        Proves your wallet pipeline works. No real money involved.
      </p>

      {/* Devnet safety warning */}
      {!isDevnet && (
        <div className="text-red-400 text-xs bg-red-500/10 rounded-lg p-2">
          ⛔ You are not on devnet. Switch <code>VITE_SOLANA_CLUSTER=devnet</code> before using this.
        </div>
      )}

      {/* The button */}
      <button
        onClick={handleTestSend}
        disabled={!publicKey || status === 'pending' || !isDevnet}
        className={`w-full py-2.5 rounded-lg text-sm font-semibold transition
          ${status === 'pending'
            ? 'bg-zinc-700 text-zinc-400 cursor-wait'
            : !publicKey || !isDevnet
            ? 'bg-zinc-700 text-zinc-500 cursor-not-allowed'
            : 'bg-emerald-600 hover:bg-emerald-500 text-white cursor-pointer'
          }`}
      >
        {status === 'pending' ? 'Waiting for Phantom approval...' : 'Run Test Transaction (0.001 SOL → self)'}
      </button>

      {/* Result feedback */}
      {status === 'success' && txSignature && (
        <div className="text-xs space-y-1">
          <div className="text-emerald-400 font-semibold">✅ Transaction confirmed!</div>
          <div className="text-zinc-500">Signature:</div>
          <a
            href={`https://solscan.io/tx/${txSignature}?cluster=devnet`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sky-400 underline break-all"
          >
            {txSignature}
          </a>
          <div className="text-zinc-600 text-xs">
            (Click the link above to view on devnet Solscan — your pipeline is working!)
          </div>
        </div>
      )}

      {status === 'error' && errorMessage && (
        <div className="text-xs text-red-400 bg-red-500/10 rounded-lg p-2">
          ❌ Failed: {errorMessage}
        </div>
      )}
    </div>
  );
};
