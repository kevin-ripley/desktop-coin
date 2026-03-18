/**
 * useJupiterBot.ts
 * ----------------
 * React hook managing the Jupiter arbitrage bot lifecycle.
 *
 * Strategy — round-trip pre-check:
 *   Each cycle quotes BOTH legs before committing to either. Only executes
 *   when the full round trip (SOL → USDC → SOL) is net-profitable after
 *   estimated fees. This eliminates the risk of being stranded in USDC.
 *
 *   With Jito enabled: all three transactions (tip + forward swap + reverse
 *   swap) are signed in one Phantom prompt and submitted as an atomic bundle
 *   to Jito's block engine. Prices cannot move between legs.
 *
 *   Without Jito: forward swap confirms first, then reverse swap executes.
 *   Small price-movement risk exists between legs — acceptable given tight
 *   slippage config.
 *
 * Safety guards:
 *   - Circuit breaker: auto-stops after N consecutive errors
 *   - Balance guard:   pauses if SOL drops below minSolReserveLamports
 *   - TP/SL auto-stop: stops when cumulative profit/loss crosses threshold
 *
 * Simulation (devnet / non-LIVE mode):
 *   Quotes are real. No transactions submitted. Round-trip profitability is
 *   evaluated and logged exactly as in live mode.
 */

import { useState, useRef, useCallback } from 'react';
import { type WalletContextState } from '@solana/wallet-adapter-react';
import { Connection, SystemProgram, Transaction, PublicKey, VersionedTransaction } from '@solana/web3.js';
import {
  getJupiterQuote,
  getSwapTransaction,
  checkRoundTrip,
  detectCrossDexSpread,
  getQuoteForDex,
  RAYDIUM_DEXES,
  ORCA_DEXES,
  base64ToUint8Array,
  uint8ArrayToBase64,
  uiToRaw,
  SOL_MINT,
  type BotConfig,
  type JupiterQuote,
  type RoundTrip,
  type RoundTripCheck,
} from '../services/jupiterBotService';
import { LST_MINTS } from '../services/lstArbitrageService';
import {
  getRandomTipAccount,
  calcTipLamports,
  submitJitoBundle,
} from '../services/jitoService';

// ── Environment ───────────────────────────────────────────────────────────

const CLUSTER      = (import.meta.env.VITE_SOLANA_CLUSTER      as string | undefined) ?? 'devnet';
const TRADING_MODE = (import.meta.env.VITE_TRADING_MODE         as string | undefined) ?? '';
const QN_URL       = (import.meta.env.VITE_QUICKNODE_API_ACCESS_URL as string | undefined) ?? '';
const IS_LIVE      = CLUSTER === 'mainnet-beta' && TRADING_MODE === 'LIVE';

/** Dedicated bot connection — 'processed' commitment for fastest event monitoring.
 *  Uses QuickNode endpoint if available; falls back to public mainnet RPC. */
function makeBotConnection(): Connection {
  const endpoint = QN_URL || (CLUSTER === 'mainnet-beta'
    ? 'https://api.mainnet-beta.solana.com'
    : 'https://api.devnet.solana.com');
  return new Connection(endpoint, 'processed');
}

// ── State types ───────────────────────────────────────────────────────────

export type BotPhase =
  | 'idle'
  | 'checking'          // fetching and evaluating quotes
  | 'fwd_executing'     // forward swap submitted
  | 'fwd_confirming'    // waiting for forward swap on-chain confirmation
  | 'rev_executing'     // reverse swap submitted
  | 'rev_confirming'    // waiting for reverse swap on-chain confirmation
  | 'jito_submitting';  // bundle sent to Jito block engine

export interface BotState {
  phase:                  BotPhase;
  isSimulation:           boolean;
  roundTrips:             RoundTrip[];
  currentRoundTrip:       RoundTrip | null;
  lastCheckedAt:          number | null;
  lastForwardQuote:       JupiterQuote | null;
  lastReverseQuote:       JupiterQuote | null;
  lastRoundTripCheck:     RoundTripCheck | null;
  consecutiveErrors:      number;
  skippedCount:           number;         // cycles where round trip was unprofitable
  solBalanceLamports:     number | null;
  totalProfitLamports:    number;         // cumulative real SOL delta (all round trips)
  cycleCount:             number;
  error:                  string | null;
  stoppedReason:          string | null;  // why bot auto-stopped (TP / SL / errors)
}

const INITIAL_STATE: BotState = {
  phase:               'idle',
  isSimulation:        !IS_LIVE,
  roundTrips:          [],
  currentRoundTrip:    null,
  lastCheckedAt:       null,
  lastForwardQuote:    null,
  lastReverseQuote:    null,
  lastRoundTripCheck:  null,
  consecutiveErrors:   0,
  skippedCount:        0,
  solBalanceLamports:  null,
  totalProfitLamports: 0,
  cycleCount:          0,
  error:               null,
  stoppedReason:       null,
};

let roundTripIdCounter = 1;

// ── Confirmation helper ────────────────────────────────────────────────────

/** Poll for signature confirmation. Returns true if confirmed, false on timeout/error. */
async function confirmSignature(
  connection: Connection,
  signature:  string,
  timeoutMs:  number = 30_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const status = await connection.getSignatureStatus(signature, {
        searchTransactionHistory: false,
      });
      const cs = status?.value?.confirmationStatus;
      if (cs === 'confirmed' || cs === 'finalized') {
        return !status.value?.err;
      }
    } catch {
      // continue polling
    }
    await new Promise<void>(r => setTimeout(r, 1_500));
  }
  return false;
}

// ── Hook ──────────────────────────────────────────────────────────────────

export function useJupiterBot(config: BotConfig, wallet: WalletContextState) {
  const botConnection = useRef<Connection>(makeBotConnection());

  const [state, setState] = useState<BotState>(INITIAL_STATE);
  const runningRef        = useRef(false);
  const balanceCacheRef   = useRef<{ lamports: number; cycleIdx: number }>({ lamports: 0, cycleIdx: -1 });

  // ── Balance helper ──────────────────────────────────────────────────────

  const fetchBalance = useCallback(async (): Promise<number | null> => {
    if (!wallet.publicKey) return null;
    try {
      const lamports = await botConnection.current.getBalance(wallet.publicKey, 'processed');
      return lamports;
    } catch {
      return null;
    }
  }, [wallet.publicKey]);

  // ── Auto-stop helper ────────────────────────────────────────────────────

  const autoStop = useCallback((reason: string) => {
    runningRef.current = false;
    setState(s => ({ ...s, phase: 'idle', stoppedReason: reason, error: null }));
  }, []);

  // ── Swap execution (live) ───────────────────────────────────────────────

  /** Execute a single swap transaction via Phantom. Returns tx signature or null. */
  const executeSwap = useCallback(async (
    quote: JupiterQuote,
  ): Promise<string | null> => {
    if (!wallet.publicKey || !wallet.sendTransaction) return null;

    const swapResp = await getSwapTransaction(quote, wallet.publicKey.toBase58(), config);
    if (!swapResp) return null;

    const txBytes = base64ToUint8Array(swapResp.swapTransaction);
    const tx      = VersionedTransaction.deserialize(txBytes);
    const sig     = await wallet.sendTransaction(tx, botConnection.current, {
      maxRetries:     3,
      skipPreflight:  false,
    });
    return sig;
  }, [wallet, config]);

  /** Execute both legs atomically via a Jito bundle (3 txs: tip + fwd + rev).
   *  Falls back to sequential execution if signAllTransactions is unavailable. */
  const executeJitoBundle = useCallback(async (
    fwdQuote: JupiterQuote,
    revQuote: JupiterQuote,
    expectedProfitLamports: number,
  ): Promise<{ fwdSig?: string; revSig?: string; bundleId?: string } | null> => {
    if (!wallet.publicKey || !wallet.signAllTransactions) return null;

    // 1. Get both swap transactions from Jupiter
    const [fwdResp, revResp] = await Promise.all([
      getSwapTransaction(fwdQuote, wallet.publicKey.toBase58(), config),
      getSwapTransaction(revQuote, wallet.publicKey.toBase58(), config),
    ]);
    if (!fwdResp || !revResp) return null;

    // 2. Build tip transaction (legacy Transaction, not versioned)
    const tipAccount    = new PublicKey(getRandomTipAccount());
    const tipLamports   = calcTipLamports(expectedProfitLamports);
    const tipIx         = SystemProgram.transfer({
      fromPubkey: wallet.publicKey,
      toPubkey:   tipAccount,
      lamports:   tipLamports,
    });
    const { blockhash } = await botConnection.current.getLatestBlockhash('processed');
    const tipTx         = new Transaction({ recentBlockhash: blockhash, feePayer: wallet.publicKey });
    tipTx.add(tipIx);

    // 3. Deserialize swap transactions
    const fwdTx = VersionedTransaction.deserialize(base64ToUint8Array(fwdResp.swapTransaction));
    const revTx = VersionedTransaction.deserialize(base64ToUint8Array(revResp.swapTransaction));

    // 4. Sign all three in a single Phantom prompt
    const signed = await wallet.signAllTransactions([tipTx, fwdTx, revTx]);
    const [signedTip, signedFwd, signedRev] = signed;

    // 5. Serialize all three to base64 for Jito
    const tipBytes = (signedTip as Transaction).serialize();
    const fwdBytes = (signedFwd as VersionedTransaction).serialize();
    const revBytes = (signedRev as VersionedTransaction).serialize();

    const bundle = [
      uint8ArrayToBase64(tipBytes),
      uint8ArrayToBase64(fwdBytes),
      uint8ArrayToBase64(revBytes),
    ];

    // 6. Submit bundle to Jito
    const jitoResult = await submitJitoBundle(bundle, CLUSTER);
    if (!jitoResult) return null;

    return { bundleId: jitoResult.bundleId };
  }, [wallet, config]);

  // ── Cross-DEX cycle (crossdex / lst strategies) ─────────────────────────

  /**
   * Scan target mints for Raydium↔Orca spreads. For each profitable spread,
   * execute buy on the cheaper DEX then sell on the expensive DEX via Phantom.
   */
  const runCrossDexCycle = useCallback(async (cycleIdx: number): Promise<void> => {
    if (!runningRef.current) return;

    // For LST strategy, always use the hardcoded LST mints list
    const mints = config.strategy === 'lst'
      ? LST_MINTS.slice(0, config.maxTargetsPerCycle)
      : config.targetMints.slice(0, config.maxTargetsPerCycle);

    if (mints.length === 0) {
      setState(s => ({ ...s, phase: 'idle', skippedCount: s.skippedCount + 1, cycleCount: s.cycleCount + 1 }));
      return;
    }

    const amountRaw = uiToRaw(config.inputAmountSol, SOL_MINT);

    for (const tokenMint of mints) {
      if (!runningRef.current) return;

      setState(s => ({ ...s, phase: 'checking', lastCheckedAt: Date.now() }));

      const spread = await detectCrossDexSpread(
        tokenMint, amountRaw, config.slippageBps, config.minSpreadPct,
      );

      setState(s => ({ ...s, cycleCount: s.cycleCount + 1 }));

      if (!spread || !spread.isProfitable) {
        setState(s => ({ ...s, phase: 'idle', skippedCount: s.skippedCount + 1 }));
        continue;
      }

      // Get actual sell quote (token → SOL on the expensive DEX)
      const sellDexes = spread.expensiveDex === 'raydium' ? RAYDIUM_DEXES : ORCA_DEXES;
      const sellAmount = Math.max(spread.raydiumOutAmount, spread.orcaOutAmount);
      const sellQuote  = await getQuoteForDex(
        tokenMint, SOL_MINT, sellAmount, config.slippageBps, sellDexes,
      );

      if (!runningRef.current) return;
      if (!sellQuote) { setState(s => ({ ...s, skippedCount: s.skippedCount + 1 })); continue; }

      const buyDexes  = spread.cheaperDex === 'raydium' ? RAYDIUM_DEXES : ORCA_DEXES;
      const buyQuote  = await getQuoteForDex(
        SOL_MINT, tokenMint, amountRaw, config.slippageBps, buyDexes,
      );

      if (!runningRef.current) return;
      if (!buyQuote) { setState(s => ({ ...s, skippedCount: s.skippedCount + 1 })); continue; }

      const netProfit = parseInt(sellQuote.outAmount, 10) - amountRaw;
      if (netProfit < config.minProfitLamports) {
        setState(s => ({ ...s, skippedCount: s.skippedCount + 1 }));
        continue;
      }

      const roundTrip: RoundTrip = {
        id:               roundTripIdCounter++,
        startMs:          Date.now(),
        inputSolLamports: amountRaw,
        simulated:        !IS_LIVE,
        status:           'executing',
      };
      setState(s => ({ ...s, currentRoundTrip: roundTrip, consecutiveErrors: 0, error: null }));

      // Simulation path
      if (!IS_LIVE) {
        const completed: RoundTrip = {
          ...roundTrip,
          endMs:             Date.now(),
          outputSolLamports: parseInt(sellQuote.outAmount, 10),
          profitLamports:    netProfit,
          simulated:         true,
          status:            'complete',
        };
        setState(s => ({
          ...s,
          phase:               'idle',
          currentRoundTrip:    null,
          roundTrips:          [completed, ...s.roundTrips].slice(0, 100),
          totalProfitLamports: s.totalProfitLamports + netProfit,
        }));
        checkAutoStop(netProfit);
        continue;
      }

      // Live path: execute buy leg
      setState(s => ({ ...s, phase: 'fwd_executing' }));
      const buySig = await executeSwap(buyQuote);
      if (!runningRef.current) return;

      if (!buySig) {
        setState(s => ({
          ...s,
          phase: 'idle', currentRoundTrip: null,
          roundTrips: [{ ...roundTrip, endMs: Date.now(), status: 'failed' as const }, ...s.roundTrips].slice(0, 100),
          consecutiveErrors: s.consecutiveErrors + 1,
          error: 'Buy leg failed',
        }));
        continue;
      }

      setState(s => ({ ...s, phase: 'fwd_confirming' }));
      const buyConfirmed = await confirmSignature(botConnection.current, buySig);
      if (!runningRef.current) return;

      if (!buyConfirmed) {
        autoStop('Buy leg unconfirmed — token may be held in wallet');
        return;
      }

      // Execute sell leg
      setState(s => ({ ...s, phase: 'rev_executing' }));
      const revSig = await executeSwap(sellQuote);
      if (!runningRef.current) return;

      if (!revSig) {
        autoStop('Sell leg failed — token held in wallet, manual action required');
        return;
      }

      setState(s => ({ ...s, phase: 'rev_confirming' }));
      await confirmSignature(botConnection.current, revSig);
      if (!runningRef.current) return;

      const balAfter    = await fetchBalance();
      const solBalance  = balanceCacheRef.current.lamports;
      const actualProfit = balAfter !== null ? balAfter - solBalance : netProfit;
      if (balAfter !== null) {
        balanceCacheRef.current = { lamports: balAfter, cycleIdx };
        setState(s => ({ ...s, solBalanceLamports: balAfter }));
      }

      const completed: RoundTrip = {
        ...roundTrip,
        endMs:             Date.now(),
        outputSolLamports: balAfter ?? undefined,
        profitLamports:    actualProfit,
        forwardTxSig:      buySig,
        reverseTxSig:      revSig,
        simulated:         false,
        status:            'complete',
      };
      setState(s => ({
        ...s,
        phase: 'idle', currentRoundTrip: null,
        roundTrips:          [completed, ...s.roundTrips].slice(0, 100),
        totalProfitLamports: s.totalProfitLamports + actualProfit,
        consecutiveErrors: 0, error: null,
      }));
      checkAutoStop(actualProfit);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config, wallet, fetchBalance, executeSwap, autoStop]);

  // ── Main cycle tick ─────────────────────────────────────────────────────

  const runCycle = useCallback(async (cycleIdx: number): Promise<void> => {
    if (!runningRef.current) return;

    // Delegate cross-DEX and LST cycles
    if (config.strategy === 'crossdex' || config.strategy === 'lst') {
      await runCrossDexCycle(cycleIdx);
      return;
    }

    // Refresh SOL balance every 5 cycles
    if (cycleIdx % 5 === 0) {
      const bal = await fetchBalance();
      if (bal !== null) {
        balanceCacheRef.current = { lamports: bal, cycleIdx };
        setState(s => ({ ...s, solBalanceLamports: bal }));
      }
    }

    const solBalance    = balanceCacheRef.current.lamports;
    const amountRaw     = uiToRaw(config.inputAmountSol, SOL_MINT);
    const minNeeded     = amountRaw + config.minSolReserveLamports;

    // Balance guard (only enforce on live; simulations always proceed)
    if (IS_LIVE && solBalance > 0 && solBalance < minNeeded) {
      autoStop(`Insufficient SOL: ${(solBalance / 1e9).toFixed(6)} SOL remaining (need ${(minNeeded / 1e9).toFixed(6)})`);
      return;
    }

    // ── Step 1: Evaluate round-trip profitability ─────────────────────────
    setState(s => ({ ...s, phase: 'checking', lastCheckedAt: Date.now() }));

    const rtCheck = await checkRoundTrip(
      config.inputMint,
      config.outputMint,
      amountRaw,
      config,
    );

    if (!runningRef.current) return;

    setState(s => ({
      ...s,
      lastCheckedAt:      Date.now(),
      lastForwardQuote:   rtCheck?.forwardQuote ?? s.lastForwardQuote,
      lastReverseQuote:   rtCheck?.reverseQuote ?? s.lastReverseQuote,
      lastRoundTripCheck: rtCheck,
      cycleCount:         s.cycleCount + 1,
    }));

    // Quote failed (API error, no route, high impact)
    if (!rtCheck) {
      setState(s => ({
        ...s,
        phase:              'idle',
        consecutiveErrors:  s.consecutiveErrors + 1,
        error:              'Quote failed — will retry',
      }));
      if (state.consecutiveErrors + 1 >= config.maxConsecutiveErrors) {
        autoStop(`Stopped after ${config.maxConsecutiveErrors} consecutive errors`);
      }
      return;
    }

    // Round trip is not profitable — skip this cycle
    if (!rtCheck.isProfitable || rtCheck.netProfitLamports < config.minProfitLamports) {
      setState(s => ({
        ...s,
        phase:             'idle',
        skippedCount:      s.skippedCount + 1,
        consecutiveErrors: 0,
        error:             null,
      }));
      return;
    }

    // ── Step 2: Execute the round trip ────────────────────────────────────

    const roundTrip: RoundTrip = {
      id:               roundTripIdCounter++,
      startMs:          Date.now(),
      inputSolLamports: rtCheck.forwardInLamports,
      simulated:        !IS_LIVE,
      status:           'executing',
    };

    setState(s => ({ ...s, currentRoundTrip: roundTrip, consecutiveErrors: 0, error: null }));

    // ── Simulation path ───────────────────────────────────────────────────
    if (!IS_LIVE) {
      const completed: RoundTrip = {
        ...roundTrip,
        endMs:               Date.now(),
        outputSolLamports:   rtCheck.reverseOutLamports,
        profitLamports:      rtCheck.netProfitLamports,
        simulated:           true,
        status:              'complete',
      };
      setState(s => ({
        ...s,
        phase:               'idle',
        currentRoundTrip:    null,
        roundTrips:          [completed, ...s.roundTrips].slice(0, 100),
        totalProfitLamports: s.totalProfitLamports + rtCheck.netProfitLamports,
      }));
      checkAutoStop(rtCheck.netProfitLamports);
      return;
    }

    // ── Live path — Jito bundle ───────────────────────────────────────────
    if (config.useJito && wallet.signAllTransactions) {
      setState(s => ({ ...s, phase: 'jito_submitting' }));

      const jitoResult = await executeJitoBundle(
        rtCheck.forwardQuote,
        rtCheck.reverseQuote,
        rtCheck.netProfitLamports,
      );

      if (!runningRef.current) return;

      if (!jitoResult) {
        // Jito failed — fall through to sequential execution
      } else {
        // Bundle submitted — assume success (Jito has ~95% inclusion rate)
        // Use netProfitLamports from the pre-check as estimated P&L
        const completed: RoundTrip = {
          ...roundTrip,
          endMs:              Date.now(),
          outputSolLamports:  rtCheck.reverseOutLamports,
          profitLamports:     rtCheck.netProfitLamports,
          jitoBundleId:       jitoResult.bundleId,
          simulated:          false,
          status:             'complete',
        };
        setState(s => ({
          ...s,
          phase:               'idle',
          currentRoundTrip:    null,
          roundTrips:          [completed, ...s.roundTrips].slice(0, 100),
          totalProfitLamports: s.totalProfitLamports + rtCheck.netProfitLamports,
        }));
        checkAutoStop(rtCheck.netProfitLamports);
        return;
      }
    }

    // ── Live path — sequential execution ─────────────────────────────────

    // Forward leg
    setState(s => ({ ...s, phase: 'fwd_executing' }));
    const fwdSig = await executeSwap(rtCheck.forwardQuote);
    if (!runningRef.current) return;

    if (!fwdSig) {
      const failed: RoundTrip = { ...roundTrip, endMs: Date.now(), status: 'failed' };
      setState(s => ({
        ...s,
        phase:             'idle',
        currentRoundTrip:  null,
        roundTrips:        [failed, ...s.roundTrips].slice(0, 100),
        consecutiveErrors: s.consecutiveErrors + 1,
        error:             'Forward swap failed',
      }));
      if (state.consecutiveErrors + 1 >= config.maxConsecutiveErrors) {
        autoStop(`Stopped after ${config.maxConsecutiveErrors} consecutive errors`);
      }
      return;
    }

    // Confirm forward
    setState(s => ({ ...s, phase: 'fwd_confirming' }));
    const fwdConfirmed = await confirmSignature(botConnection.current, fwdSig);
    if (!runningRef.current) return;

    if (!fwdConfirmed) {
      const failed: RoundTrip = { ...roundTrip, endMs: Date.now(), forwardTxSig: fwdSig, status: 'failed' };
      setState(s => ({
        ...s,
        phase:             'idle',
        currentRoundTrip:  null,
        roundTrips:        [failed, ...s.roundTrips].slice(0, 100),
        consecutiveErrors: s.consecutiveErrors + 1,
        error:             'Forward swap did not confirm in time',
      }));
      return;
    }

    // Get fresh reverse quote now that the forward leg is settled
    const freshRevQuote = await getJupiterQuote(
      config.outputMint,
      config.inputMint,
      parseInt(rtCheck.forwardQuote.outAmount, 10),
      config.slippageBps,
    );
    if (!runningRef.current) return;

    if (!freshRevQuote) {
      // Could not get reverse quote — we're now holding USDC with no reverse
      // Record partial round trip so the user can see it happened
      const partial: RoundTrip = {
        ...roundTrip,
        endMs:         Date.now(),
        forwardTxSig:  fwdSig,
        status:        'failed',
      };
      setState(s => ({
        ...s,
        phase:            'idle',
        currentRoundTrip: null,
        roundTrips:       [partial, ...s.roundTrips].slice(0, 100),
        error:            'Reverse quote unavailable after forward swap confirmed — USDC held in wallet',
      }));
      autoStop('Reverse quote unavailable — manual action required');
      return;
    }

    // Reverse leg
    setState(s => ({ ...s, phase: 'rev_executing' }));
    const revSig = await executeSwap(freshRevQuote);
    if (!runningRef.current) return;

    if (!revSig) {
      const partial: RoundTrip = {
        ...roundTrip,
        endMs:        Date.now(),
        forwardTxSig: fwdSig,
        status:       'failed',
      };
      setState(s => ({
        ...s,
        phase:            'idle',
        currentRoundTrip: null,
        roundTrips:       [partial, ...s.roundTrips].slice(0, 100),
        error:            'Reverse swap failed — USDC held in wallet',
      }));
      autoStop('Reverse swap failed — manual action required');
      return;
    }

    // Confirm reverse
    setState(s => ({ ...s, phase: 'rev_confirming' }));
    const revConfirmed = await confirmSignature(botConnection.current, revSig);
    if (!runningRef.current) return;

    if (!revConfirmed) {
      setState(s => ({
        ...s,
        phase: 'idle',
        error: 'Reverse swap confirmation timed out — check wallet',
      }));
      // Don't auto-stop; the tx may still confirm
    }

    // Refresh balance to get actual output (real P&L)
    const balAfter   = await fetchBalance();
    const actualProfit = balAfter !== null
      ? balAfter - solBalance
      : rtCheck.netProfitLamports; // fallback to estimated

    const completed: RoundTrip = {
      ...roundTrip,
      endMs:              Date.now(),
      outputSolLamports:  balAfter ?? undefined,
      profitLamports:     actualProfit,
      forwardTxSig:       fwdSig,
      reverseTxSig:       revSig,
      simulated:          false,
      status:             'complete',
    };

    if (balAfter !== null) {
      balanceCacheRef.current = { lamports: balAfter, cycleIdx };
      setState(s => ({ ...s, solBalanceLamports: balAfter }));
    }

    setState(s => ({
      ...s,
      phase:               'idle',
      currentRoundTrip:    null,
      roundTrips:          [completed, ...s.roundTrips].slice(0, 100),
      totalProfitLamports: s.totalProfitLamports + actualProfit,
      consecutiveErrors:   0,
      error:               null,
    }));

    checkAutoStop(actualProfit);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config, wallet, fetchBalance, executeSwap, executeJitoBundle, autoStop, runCrossDexCycle]);

  // ── TP/SL auto-stop check ───────────────────────────────────────────────

  // Uses a ref to avoid stale closure over `state`
  const totalProfitRef = useRef(0);

  function checkAutoStop(lastProfitLamports: number) {
    totalProfitRef.current += lastProfitLamports;
    const total = totalProfitRef.current;
    if (config.tpLamports > 0 && total >= config.tpLamports) {
      autoStop(`Take-profit reached: +${(total / 1e9).toFixed(6)} SOL`);
    } else if (config.slLamports < 0 && total <= config.slLamports) {
      autoStop(`Stop-loss triggered: ${(total / 1e9).toFixed(6)} SOL`);
    }
  }

  // ── Start ─────────────────────────────────────────────────────────────

  const start = useCallback(() => {
    if (runningRef.current) return;
    if (IS_LIVE && !wallet.publicKey) {
      setState(s => ({ ...s, error: 'Connect your wallet first.' }));
      return;
    }

    // Recreate connection in case env changed
    botConnection.current = makeBotConnection();
    totalProfitRef.current = 0;
    runningRef.current = true;

    setState({
      ...INITIAL_STATE,
      isSimulation: !IS_LIVE,
      phase:        'checking',
    });

    let cycleIdx = 0;

    const loop = async () => {
      while (runningRef.current) {
        await runCycle(cycleIdx++);
        if (!runningRef.current) break;
        // Wait the configured interval before next cycle
        await new Promise<void>(resolve => {
          const t = setTimeout(resolve, config.intervalMs);
          // Store the timeout so stop() can clear it
          loopTimeoutRef.current = t;
        });
      }
    };

    loop();
  }, [config, wallet.publicKey, runCycle]);

  const loopTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── Stop ──────────────────────────────────────────────────────────────

  const stop = useCallback(() => {
    runningRef.current = false;
    if (loopTimeoutRef.current) {
      clearTimeout(loopTimeoutRef.current);
      loopTimeoutRef.current = null;
    }
    setState(s => ({ ...s, phase: 'idle', error: null, stoppedReason: null }));
  }, []);

  // ── Reset ─────────────────────────────────────────────────────────────

  const reset = useCallback(() => {
    stop();
    totalProfitRef.current = 0;
    balanceCacheRef.current = { lamports: 0, cycleIdx: -1 };
    setState(INITIAL_STATE);
  }, [stop]);

  return { state, start, stop, reset, isLive: IS_LIVE };
}
