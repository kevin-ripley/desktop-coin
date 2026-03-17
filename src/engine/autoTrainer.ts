/**
 * autoTrainer.ts
 * --------------
 * Passive background training from the live coin feed.
 *
 * How it works:
 *   1. As coins arrive on the WS feed, addToReviewQueue() saves a minimal
 *      record (address, name, symbol, initial MC, timestamp) to localStorage.
 *   2. When processReviewQueue() is called (from the AI Lab), it fetches the
 *      current DexScreener state for every queued coin that is ≥2h old.
 *   3. Outcome is derived from current market data:
 *        - No pair found or vol24h < $100 → rugged / collapsed
 *        - MC > $100k + vol24h > $10k    → pumped
 *        - MC > $10k  + vol24h > $500    → held
 *        - else                          → collapsed
 *   4. logAnalysis() + recordOutcome() write the entry to the feedback store,
 *      triggering an automatic retrain of the adaptive weights.
 */

import type { Coin } from '../App';
import { logAnalysis, recordOutcome, loadFeedback } from './feedback';
import { scoreToken, coinToFeatures } from './scorer';
import type { OutcomeLabel } from './feedback';
import { syncFeedbackToBackend } from '../services/backendService';

// ── Queue storage ──────────────────────────────────────────────────────────

const QUEUE_KEY  = 'dc_review_queue_v1';
const QUEUE_MAX  = 500;
const MIN_AGE_MS = 2 * 60 * 60 * 1000; // coins must be ≥2h old to review

interface ReviewQueueEntry {
  address:     string;
  name:        string;
  symbol:      string;
  initialMcap: number;
  savedAt:     number;   // ms timestamp when first seen
}

function loadQueue(): ReviewQueueEntry[] {
  try {
    const raw = localStorage.getItem(QUEUE_KEY);
    return raw ? (JSON.parse(raw) as ReviewQueueEntry[]) : [];
  } catch {
    return [];
  }
}

function saveQueue(queue: ReviewQueueEntry[]): void {
  localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
}

/** Add a newly-seen coin to the review queue. No-op if already present. */
export function addToReviewQueue(
  coin: Pick<Coin, 'address' | 'name' | 'symbol' | 'mc'>,
): void {
  const queue = loadQueue();
  if (queue.some((e) => e.address === coin.address)) return;
  const entry: ReviewQueueEntry = {
    address:     coin.address,
    name:        coin.name,
    symbol:      coin.symbol,
    initialMcap: coin.mc,
    savedAt:     Date.now(),
  };
  saveQueue([...queue, entry].slice(-QUEUE_MAX));
}

/** Returns the number of queued coins and how many are old enough to review. */
export function getQueueStats(): { total: number; reviewable: number } {
  const queue  = loadQueue();
  const now    = Date.now();
  const reviewable = queue.filter((e) => now - e.savedAt >= MIN_AGE_MS).length;
  return { total: queue.length, reviewable };
}

// ── Outcome derivation ─────────────────────────────────────────────────────

interface DexSnapshot {
  marketCap?: number;
  fdv?: number;
  volume?: { h24?: number };
  priceChange?: { h24?: number };
  liquidity?: { usd?: number };
}

function deriveOutcome(pair: DexSnapshot | null): OutcomeLabel {
  // Not found on DexScreener = never graduated or completely dead
  if (!pair) return 'collapsed';

  const mcap        = pair.marketCap ?? pair.fdv ?? 0;
  const vol24h      = pair.volume?.h24 ?? 0;
  const priceChange = pair.priceChange?.h24 ?? 0;
  const liqUsd      = pair.liquidity?.usd ?? 0;

  // ── Rugged: liquidity was pulled AND price cratered ──────────────────────
  // Intentional malicious exit — LP gone, holders left with nothing
  if (liqUsd < 50 && priceChange < -85) return 'rugged';
  if (vol24h < 100 && priceChange < -85) return 'rugged'; // dead + cratered

  // ── Collapsed: organic death — nobody trading, price down significantly ──
  // Coin faded naturally; team abandoned or demand exhausted
  if (vol24h < 300)                        return 'collapsed';
  if (priceChange < -50 && vol24h < 2_000) return 'collapsed';

  // ── Pumped: rare — genuinely and consistently exploding ──────────────────
  // High bar by design: large MC + high volume + still appreciating
  if (mcap > 500_000 && vol24h > 30_000 && priceChange > 0) return 'pumped';

  // ── Held: coin is alive and maintaining a solid MC ────────────────────────
  // Stable to moderate gains — this is the normal "success" outcome
  if (mcap > 8_000 && vol24h > 300) return 'held';

  return 'collapsed';
}

// ── Queue processor ────────────────────────────────────────────────────────

export interface AutoTrainResult {
  processed: number;
  newLabels: number;
  skipped:   number;  // already had a manual label
  errors:    number;
}

/**
 * Process all reviewable queue entries, derive outcomes from DexScreener,
 * and write them to the feedback store (which triggers auto-retrain).
 *
 * @param onProgress  optional callback with (done, total) for UI progress
 */
export async function processReviewQueue(
  onProgress?: (done: number, total: number) => void,
): Promise<AutoTrainResult> {
  const now      = Date.now();
  const queue    = loadQueue();
  const reviewable = queue.filter((e) => now - e.savedAt >= MIN_AGE_MS);

  // Addresses that already have a human-recorded outcome — skip them
  const alreadyLabeled = new Set(
    loadFeedback()
      .filter((e) => e.outcome !== 'unknown')
      .map((e) => e.mintAddress),
  );

  const stats: AutoTrainResult = { processed: 0, newLabels: 0, skipped: 0, errors: 0 };
  const processedAddresses: string[] = [];

  const BATCH_SIZE = 5; // keep DexScreener request rate polite
  for (let i = 0; i < reviewable.length; i += BATCH_SIZE) {
    const batch = reviewable.slice(i, i + BATCH_SIZE);

    await Promise.allSettled(
      batch.map(async (entry) => {
        try {
          if (alreadyLabeled.has(entry.address)) {
            stats.skipped++;
            processedAddresses.push(entry.address);
            return;
          }

          // Fetch current market state from DexScreener
          const res = await fetch(
            `https://api.dexscreener.com/latest/dex/tokens/${entry.address}`,
            { signal: AbortSignal.timeout(8_000) },
          );
          const data  = res.ok ? await res.json() : null;
          const pairs = (data?.pairs ?? []) as (DexSnapshot & { chainId: string; liquidity?: { usd?: number } })[];
          const pair  = pairs
            .filter((p) => p.chainId === 'solana')
            .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0] ?? null;

          const outcome = deriveOutcome(pair);

          // Build a minimal Coin so we can call coinToFeatures + scoreToken
          const ageMinutes = Math.max(0, (now - entry.savedAt) / 60_000);
          const minimalCoin: Coin = {
            id:               0,
            address:          entry.address,
            name:             entry.name,
            symbol:           entry.symbol,
            age:              ageMinutes,
            mc:               entry.initialMcap,
            volume5m:         0,
            price:            0,
            holders:          0,
            devHold:         -1,
            top10:           -1,
            bundlePct:       -1,
            sniperHold:      -1,
            isBundled:        false,
            image:            '',
            priceHistory:     [],
            description:      '',
            createdTimestamp: entry.savedAt,
            isGraduated:      false,
            raydiumPool:      null,
            twitter:          null,
            telegram:         null,
            website:          null,
            replyCount:       0,
            isKingOfHill:     false,
            vSolReserves:     0,
            vTokenReserves:   0,
          };

          const feats  = coinToFeatures(minimalCoin);
          const result = scoreToken(entry.address, feats, 'fast');

          logAnalysis(result, entry.name);
          recordOutcome(
            entry.address,
            outcome,
            `auto-labeled at ${new Date().toLocaleString()}`,
            entry.name,
            result.scores.overallRiskScore,
          );

          stats.newLabels++;
          processedAddresses.push(entry.address);
        } catch {
          stats.errors++;
        }
      }),
    );

    stats.processed += batch.length;
    onProgress?.(Math.min(stats.processed, reviewable.length), reviewable.length);

    // Brief pause between batches
    if (i + BATCH_SIZE < reviewable.length) {
      await new Promise<void>((r) => setTimeout(r, 300));
    }
  }

  // Remove all processed entries (including skipped) from queue
  saveQueue(queue.filter((e) => !processedAddresses.includes(e.address)));

  // Sync newly labeled entries to the backend so the ML model can train on them.
  // Fire-and-forget — errors are handled inside syncFeedbackToBackend.
  if (stats.newLabels > 0) {
    syncFeedbackToBackend(loadFeedback()).catch(() => {});
  }

  return stats;
}
