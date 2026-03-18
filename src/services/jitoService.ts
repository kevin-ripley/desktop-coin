/**
 * jitoService.ts
 * ---------------
 * Jito block engine integration for bundled Solana transactions.
 *
 * Jito bundles guarantee atomic inclusion — all transactions land in the
 * same block or none do. This eliminates the price-movement risk between
 * the forward and reverse legs of an arbitrage round trip.
 *
 * Mainnet only. All functions return null/false silently on devnet.
 *
 * No SDK required — uses the Jito JSON-RPC REST API directly.
 */

const JITO_BLOCK_ENGINE = 'https://mainnet.block-engine.jito.wtf/api/v1/bundles';

/**
 * The 8 official Jito tip accounts (rotate randomly per bundle).
 * Source: https://docs.jito.wtf/lowlatencytxnsend/#tip-accounts
 */
export const JITO_TIP_ACCOUNTS: readonly string[] = [
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5',
  'HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe',
  'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY',
  'ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49',
  'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh',
  'ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt',
  'DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL',
  '3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT',
];

/** Pick a random Jito tip account (standard practice to spread load). */
export function getRandomTipAccount(): string {
  return JITO_TIP_ACCOUNTS[Math.floor(Math.random() * JITO_TIP_ACCOUNTS.length)];
}

/**
 * Calculate tip amount.
 * Rule of thumb: tip ≈ 50% of expected profit so validators prefer your bundle.
 * Clamped to [5_000, 100_000] lamports to avoid tipping more than you earn.
 */
export function calcTipLamports(expectedProfitLamports: number): number {
  const half = Math.floor(expectedProfitLamports * 0.5);
  return Math.max(5_000, Math.min(100_000, half || 10_000));
}

export interface JitoBundleResult {
  bundleId: string;
  success:  boolean;
}

/**
 * Submit a bundle of serialized transactions to the Jito block engine.
 *
 * @param serializedTxsBase64  Array of base64-encoded signed transactions.
 *                             Order matters — tip tx must come first.
 * @param cluster              Only runs on 'mainnet-beta'; returns null otherwise.
 */
export async function submitJitoBundle(
  serializedTxsBase64: string[],
  cluster: string,
): Promise<JitoBundleResult | null> {
  if (cluster !== 'mainnet-beta') return null;
  if (serializedTxsBase64.length === 0) return null;

  try {
    const res = await fetch(JITO_BLOCK_ENGINE, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id:      1,
        method:  'sendBundle',
        params:  [serializedTxsBase64],
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) return null;
    const data = await res.json();
    if (data?.error) return null;

    const bundleId = data?.result as string | null;
    return bundleId ? { bundleId, success: true } : null;
  } catch {
    return null;
  }
}
