import React, { useCallback, useState } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import { SendTransactionError, SystemProgram, Transaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { connection, clusterName } from '../solana/connection';

export const TestTransactionButton: React.FC = () => {
  const { publicKey, signTransaction } = useWallet();
  const [status, setStatus] = useState<'idle' | 'airdropping' | 'signing' | 'pending' | 'success' | 'error'>('idle');
  const [txSignature, setTxSignature] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorLogs, setErrorLogs] = useState<string[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [airdropMsg, setAirdropMsg] = useState<string | null>(null);

  const isDevnet = clusterName === 'devnet';
  const isNoBalance = (msg: string) => msg.includes('no record of a prior credit');

  // ── Airdrop ──────────────────────────────────────────────────────────────
  const handleAirdrop = useCallback(async () => {
    if (!publicKey) { alert('Connect your wallet first.'); return; }
    setStatus('airdropping');
    setAirdropMsg(null);
    try {
      const sig = await connection.requestAirdrop(publicKey, 1 * LAMPORTS_PER_SOL);
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
      await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
      setAirdropMsg('✅ Airdropped 1 devnet SOL — you can now run the test transaction.');
    } catch (e: any) {
      setAirdropMsg(`❌ Airdrop failed: ${e?.message ?? e}`);
    } finally {
      setStatus('idle');
    }
  }, [publicKey]);

  // ── Send transaction ──────────────────────────────────────────────────────
  const handleTestSend = useCallback(async () => {
    if (!publicKey) { alert('Connect your wallet first.'); return; }
    if (!signTransaction) { alert('Your wallet does not support signTransaction.'); return; }
    if (!isDevnet) {
      alert('⛔ This test button only works on devnet. Switch your cluster to devnet first.');
      return;
    }

    setStatus('signing');
    setTxSignature(null);
    setErrorMessage(null);
    setErrorLogs(null);
    setAttempt(0);

    try {
      const ix = SystemProgram.transfer({
        fromPubkey: publicKey,
        toPubkey: publicKey,
        lamports: 0.001 * LAMPORTS_PER_SOL,
      });

      const transaction = new Transaction().add(ix);

      const { blockhash, lastValidBlockHeight: _lastValidBlockHeight } =
        await connection.getLatestBlockhash('confirmed');
      transaction.recentBlockhash = blockhash;
      transaction.feePayer = publicKey;

      const signedTx = await signTransaction(transaction);
      const rawTx = signedTx.serialize();

      setStatus('pending');

      let signature: string;
      try {
        signature = await connection.sendRawTransaction(rawTx, {
          skipPreflight: false,
          preflightCommitment: 'confirmed',
        });
      } catch (sendErr) {
        // Catch SendTransactionError and extract simulation logs for a clear message
        if (sendErr instanceof SendTransactionError) {
          const logs = await sendErr.getLogs(connection);
          setErrorLogs(logs ?? []);
          const base = sendErr.message;
          if (isNoBalance(base)) {
            throw new Error(
              'Your devnet wallet has no SOL. Click "Airdrop 1 SOL" below to fund it, then try again.'
            );
          }
          throw new Error(base);
        }
        throw sendErr;
      }

      setTxSignature(signature);

      // ── Confirmation: WebSocket (instant) + polling fallback (400 ms) ──
      //
      // onSignature is push-based — the RPC notifies us the moment a validator
      // confirms, so we don't have to wait for the next poll tick.
      // The poll loop runs in parallel as a safety net in case the WS drops,
      // and also fires resubmits every 2 s to keep the tx alive on devnet.
      const POLL_MS = 400;
      const RESUBMIT_EVERY_MS = 2000;
      const TIMEOUT_MS = 90_000;

      let wsSubId: number | null = null;

      const wsConfirm = new Promise<void>((resolve, reject) => {
        wsSubId = connection.onSignature(
          signature,
          (result) => {
            if (result.err) reject(new Error(`On-chain error: ${JSON.stringify(result.err)}`));
            else resolve();
          },
          'confirmed',
        );
      });

      const pollConfirm = (async () => {
        const start = Date.now();
        let lastResubmit = Date.now();
        let pollCount = 0;

        while (Date.now() - start < TIMEOUT_MS) {
          await new Promise(r => setTimeout(r, POLL_MS));
          pollCount++;
          setAttempt(pollCount);

          const { value } = await connection.getSignatureStatus(signature);
          if (value?.err) throw new Error(`On-chain error: ${JSON.stringify(value.err)}`);
          if (value?.confirmationStatus === 'confirmed' || value?.confirmationStatus === 'finalized') return;

          if (Date.now() - lastResubmit >= RESUBMIT_EVERY_MS) {
            lastResubmit = Date.now();
            connection.sendRawTransaction(rawTx, { skipPreflight: true }).catch(() => {});
          }
        }
        throw new Error('Timed out after 90 s — transaction was not confirmed. Check the explorer link.');
      })();

      try {
        await Promise.race([wsConfirm, pollConfirm]);
      } finally {
        if (wsSubId !== null) {
          try { connection.removeSignatureListener(wsSubId); } catch (_) {}
        }
      }

      setStatus('success');
    } catch (e: any) {
      console.error('Test transaction failed:', e);
      setErrorMessage(e?.message || 'Unknown error');
      setStatus('error');
    }
  }, [publicKey, signTransaction, isDevnet]);

  const buttonLabel = () => {
    if (status === 'signing') return 'Waiting for Phantom approval...';
    if (status === 'pending') return `Confirming… (~${(attempt * 0.4).toFixed(1)} s)`;
    if (status === 'airdropping') return 'Requesting airdrop…';
    return 'Run Test Transaction (0.001 SOL → self)';
  };

  const needsFunding = status === 'error' && errorMessage?.includes('no SOL');

  return (
    <div className="rounded-xl bg-zinc-800 border border-zinc-700 p-4 space-y-3">
      {/* Header */}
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

      {!isDevnet && (
        <div className="text-red-400 text-xs bg-red-500/10 rounded-lg p-2">
          ⛔ Not on devnet. Set <code>VITE_SOLANA_CLUSTER=devnet</code> and restart.
        </div>
      )}

      {/* Airdrop feedback */}
      {airdropMsg && (
        <div className={`text-xs rounded-lg p-2 ${airdropMsg.startsWith('✅') ? 'text-emerald-400 bg-emerald-500/10' : 'text-red-400 bg-red-500/10'}`}>
          {airdropMsg}
        </div>
      )}

      {/* Send button */}
      <button
        onClick={handleTestSend}
        disabled={!publicKey || status === 'signing' || status === 'pending' || status === 'airdropping' || !isDevnet}
        className={`w-full py-2.5 rounded-lg text-sm font-semibold transition
          ${status === 'signing' || status === 'pending' || status === 'airdropping'
            ? 'bg-zinc-700 text-zinc-400 cursor-wait'
            : !publicKey || !isDevnet
            ? 'bg-zinc-700 text-zinc-500 cursor-not-allowed'
            : 'bg-emerald-600 hover:bg-emerald-500 text-white cursor-pointer'
          }`}
      >
        {buttonLabel()}
      </button>

      {/* Airdrop button — always visible on devnet so wallet can be funded */}
      {isDevnet && publicKey && (
        <button
          onClick={handleAirdrop}
          disabled={status === 'airdropping' || status === 'signing' || status === 'pending'}
          className="w-full py-2 rounded-lg text-xs font-semibold border border-zinc-600 hover:border-yellow-500 hover:text-yellow-400 text-zinc-400 transition disabled:opacity-40 disabled:cursor-wait"
        >
          {status === 'airdropping' ? 'Requesting…' : 'Airdrop 1 devnet SOL'}
        </button>
      )}

      {/* Success */}
      {status === 'success' && txSignature && (
        <div className="text-xs space-y-1">
          <div className="text-emerald-400 font-semibold">✅ Transaction confirmed!</div>
          <div className="text-zinc-500">Signature:</div>
          <a
            href={`https://explorer.solana.com/tx/${txSignature}?cluster=devnet`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sky-400 underline break-all"
          >
            {txSignature}
          </a>
          <div className="text-zinc-600">Click the link above to view on Solana Explorer (devnet).</div>
        </div>
      )}

      {/* Error */}
      {status === 'error' && errorMessage && (
        <div className="text-xs bg-red-500/10 rounded-lg p-2 space-y-2">
          <div className="text-red-400">❌ {errorMessage}</div>

          {/* Simulation logs */}
          {errorLogs && errorLogs.length > 0 && (
            <details className="text-zinc-500">
              <summary className="cursor-pointer text-zinc-400 hover:text-white">Simulation logs</summary>
              <pre className="mt-1 text-[10px] whitespace-pre-wrap break-all">{errorLogs.join('\n')}</pre>
            </details>
          )}

          {/* Prompt to airdrop if the wallet was empty */}
          {needsFunding && (
            <div className="text-yellow-400">
              👆 Click "Airdrop 1 devnet SOL" above to fund your wallet, then retry.
            </div>
          )}

          {/* Solscan link if a signature was captured before the error */}
          {txSignature && (
            <div className="space-y-1">
              <div className="text-zinc-400">Verify on Solscan (tx may still have landed):</div>
              <a
                href={`https://explorer.solana.com/tx/${txSignature}?cluster=devnet`}
                target="_blank"
                rel="noopener noreferrer"
                className="text-sky-400 underline break-all"
              >
                {txSignature}
              </a>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
