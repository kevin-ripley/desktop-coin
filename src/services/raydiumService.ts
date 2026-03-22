/**
 * raydiumService.ts
 * -----------------
 * Checks whether the LP tokens for a Raydium AMM V4 pool are locked.
 *
 * Strategy:
 *   1. Fetch the Raydium pool account data
 *   2. Extract the LP mint address (byte offset 464, 32 bytes)
 *   3. Get the largest LP token holders
 *   4. For each holder, check if the owner is a known LP locker program
 *   5. If ≥50% of LP supply is held by a locker → lpLocked = true
 *   6. If a non-locker wallet holds ≥20% of LP → lpOwnedByDev = true
 */

import { Connection, PublicKey } from '@solana/web3.js';

const LOCKER_PROGRAMS = new Set([
  'LocktDzaV1W2Bm9DeZeiyz4J9zs4fRqNiYqQyracRXw', // Unicrypt
  'PLoCKmD3c6NHVMmGpJSb4fDgBT5ESTVMh7P2HvC7htP', // PinkLock
  '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', // Streamflow
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',  // Token program — burned LP
]);

export interface LpLockResult {
  lpLocked: boolean | null;
  lpOwnedByDev: boolean | null;
  lpMint: string | null;
}

export async function checkLpLock(
  poolAddress: string,
  connection: Connection,
): Promise<LpLockResult> {
  try {
    const poolPubkey = new PublicKey(poolAddress);
    const accountInfo = await connection.getAccountInfo(poolPubkey);
    if (!accountInfo || accountInfo.data.length < 496) {
      return { lpLocked: null, lpOwnedByDev: null, lpMint: null };
    }

    // LP mint is at byte offset 464, 32 bytes
    const lpMintBytes = accountInfo.data.slice(464, 496);
    const lpMint = new PublicKey(lpMintBytes);
    const lpMintStr = lpMint.toBase58();

    // Get LP token supply and largest holders
    const [supplyInfo, largestAccounts] = await Promise.all([
      connection.getTokenSupply(lpMint),
      connection.getTokenLargestAccounts(lpMint),
    ]);

    const totalSupply = Number(supplyInfo.value.amount);
    if (totalSupply === 0) return { lpLocked: null, lpOwnedByDev: null, lpMint: lpMintStr };

    // Check each large holder's owner — fetch all in parallel
    let lockedAmount = 0;
    let devAmount = 0;
    const top10 = largestAccounts.value.slice(0, 10);
    const parsedHolders = await Promise.all(
      top10.map(a => connection.getParsedAccountInfo(new PublicKey(a.address))),
    );
    for (let i = 0; i < top10.length; i++) {
      const account    = top10[i];
      const parsedInfo = parsedHolders[i];
      const owner = (parsedInfo.value?.data as any)?.parsed?.info?.owner as string | undefined;
      if (!owner) continue;
      const amount = Number(account.amount);
      if (LOCKER_PROGRAMS.has(owner)) {
        lockedAmount += amount;
      } else {
        const pct = (amount / totalSupply) * 100;
        if (pct > 20) devAmount += amount;
      }
    }

    const lockedPct = (lockedAmount / totalSupply) * 100;
    const devPct    = (devAmount / totalSupply) * 100;

    return {
      lpLocked:     lockedPct >= 50 ? true : devPct >= 20 ? false : null,
      lpOwnedByDev: devPct >= 20,
      lpMint:       lpMintStr,
    };
  } catch {
    return { lpLocked: null, lpOwnedByDev: null, lpMint: null };
  }
}
