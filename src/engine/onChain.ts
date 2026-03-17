import { PublicKey } from '@solana/web3.js';
import { heliusConnection, getTokenHolderCount } from '../services/heliusService';
import type { EngineFeatures } from './types';

/**
 * Enrich an EngineFeatures object with live on-chain data.
 * Returns a new object — does not mutate the input.
 *
 * Data fetched:
 *   - Token supply & mint authority status
 *   - Top token account holders (for top10 %, dev hold %)
 *   - Freeze authority status
 *
 * Note: LP lock analysis requires the Raydium pool address (raydiumPool
 * on the Coin object). Implemented in Phase 1.2 once coins start graduating.
 */
export async function enrichFeaturesOnChain(
  mintAddress: string,
  feats: EngineFeatures,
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

    // Largest single holder as dev proxy (heuristic — improve with wallet clustering later)
    const largestHolder = accounts[0];
    const devHoldPct = largestHolder && totalSupply > 0
      ? (Number(largestHolder.amount) / totalSupply) * 100
      : null;

    return {
      ...feats,
      mintAuthorityActive,
      freezeAuthorityActive,
      top10HolderPct,
      devHoldPct,
      holderCount,
      lpLocked: null,        // TODO: check Raydium pool when raydiumPool address available
      lpOwnedByDev: null,    // TODO: same
    };
  } catch {
    // Return original features if RPC fails — non-critical
    return feats;
  }
}
