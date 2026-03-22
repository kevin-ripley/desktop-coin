import { Connection, PublicKey } from '@solana/web3.js';
import { heliusConnection, getTokenHolderCount } from '../services/heliusService';
import { checkLpLock } from '../services/raydiumService';
import type { EngineFeatures } from './types';

/**
 * Enrich an EngineFeatures object with live on-chain data.
 * Returns a new object — does not mutate the input.
 *
 * Data fetched:
 *   - Token supply & mint authority status
 *   - Top token account holders (for top10 %, dev hold %)
 *   - Freeze authority status
 *   - LP lock status (if raydiumPool address provided — graduated coins only)
 *   - Dev wallet cluster (early buyer wallets summed against holder list)
 */
export async function enrichFeaturesOnChain(
  mintAddress: string,
  feats: EngineFeatures,
  raydiumPool?: string | null,
): Promise<EngineFeatures> {
  const mint = new PublicKey(mintAddress);

  try {
    const [supplyInfo, largestAccounts, holderCount] = await Promise.all([
      heliusConnection.getTokenSupply(mint),
      heliusConnection.getTokenLargestAccounts(mint),
      getTokenHolderCount(mintAddress),
    ]);

    const totalSupply = Number(supplyInfo.value.amount);
    const accounts = largestAccounts.value;

    const mintInfo = await heliusConnection.getParsedAccountInfo(mint);
    const mintData = (mintInfo.value?.data as any)?.parsed?.info;
    const mintAuthorityActive = mintData?.mintAuthority !== null;
    const freezeAuthorityActive = mintData?.freezeAuthority !== null;

    // Top-10 holder concentration
    const top10Amount = accounts
      .slice(0, 10)
      .reduce((sum, acc) => sum + Number(acc.amount), 0);
    const top10HolderPct = totalSupply > 0
      ? (top10Amount / totalSupply) * 100
      : null;

    // Largest single holder as dev proxy (base heuristic)
    const largestHolder = accounts[0];
    const singleHolderPct = largestHolder && totalSupply > 0
      ? (Number(largestHolder.amount) / totalSupply) * 100
      : null;

    // Dev wallet clustering: get early buyer wallets and sum their holdings
    let devHoldPct = singleHolderPct;
    let clusterConcentration: number | null = null;
    try {
      // Use a 5-minute window (wider than before) to catch more shadow wallets
      const earlyBuyers = await getEarlyBuyerWallets(mintAddress, heliusConnection, 5);
      if (earlyBuyers.size > 0 && totalSupply > 0) {
        let clusterAmount = 0;
        let topHoldersTotal = 0;
        const top20 = accounts.slice(0, 20);
        // Fetch all 20 accounts in parallel instead of sequential awaits
        const parsedAccounts = await Promise.all(
          top20.map(a => heliusConnection.getParsedAccountInfo(new PublicKey(a.address))),
        );
        for (let i = 0; i < top20.length; i++) {
          const account = top20[i];
          const parsed  = parsedAccounts[i];
          const owner = (parsed.value?.data as any)?.parsed?.info?.owner as string | undefined;
          const amt = Number(account.amount);
          topHoldersTotal += amt;
          if (owner && earlyBuyers.has(owner)) {
            clusterAmount += amt;
          }
        }
        const clusterPct = (clusterAmount / totalSupply) * 100;
        // devHoldPct: higher of single-holder proxy or cluster total (existing logic)
        devHoldPct = Math.max(singleHolderPct ?? 0, clusterPct);
        // clusterConcentration: ratio of cluster holdings vs total supply held by top-20
        // This is a separate signal — how dominant the coordinated group is within top holders
        if (topHoldersTotal > 0) {
          clusterConcentration = clusterAmount / topHoldersTotal;
        }
      }
    } catch {
      // Fall back to single-holder proxy — non-critical
    }

    // LP lock check (only for graduated coins with a known Raydium pool)
    let lpLocked: boolean | null = null;
    let lpOwnedByDev: boolean | null = null;
    if (raydiumPool) {
      try {
        const lpResult = await checkLpLock(raydiumPool, heliusConnection);
        lpLocked = lpResult.lpLocked;
        lpOwnedByDev = lpResult.lpOwnedByDev;
      } catch {
        // Non-critical — leave as null
      }
    }

    return {
      ...feats,
      mintAuthorityActive,
      freezeAuthorityActive,
      top10HolderPct,
      devHoldPct,
      holderCount,
      lpLocked,
      lpOwnedByDev,
      clusterConcentration,
    };
  } catch {
    // Return original features if RPC fails — non-critical
    return feats;
  }
}

/**
 * Collect the wallets that were the fee-payers for the first N minutes of
 * transactions on this token mint. These are likely insider / dev wallets.
 * windowMinutes defaults to 3 (original behavior); pass 5 for shadow wallet detection.
 */
async function getEarlyBuyerWallets(
  mintAddress: string,
  connection: Connection,
  windowMinutes = 3,
): Promise<Set<string>> {
  try {
    const mint = new PublicKey(mintAddress);
    const sigs = await connection.getSignaturesForAddress(mint, { limit: 30 });
    if (sigs.length === 0) return new Set();

    const firstSigTime = sigs[sigs.length - 1].blockTime ?? 0;
    const cutoff = firstSigTime + windowMinutes * 60;

    const earlyBuyers = new Set<string>();
    for (const sig of sigs) {
      if ((sig.blockTime ?? 0) > cutoff) continue;
      try {
        const tx = await connection.getParsedTransaction(sig.signature, {
          maxSupportedTransactionVersion: 0,
        });
        const feePayer = tx?.transaction?.message?.accountKeys?.[0]?.pubkey?.toBase58();
        if (feePayer) earlyBuyers.add(feePayer);
      } catch { /* skip individual tx errors */ }
    }
    return earlyBuyers;
  } catch {
    return new Set();
  }
}
