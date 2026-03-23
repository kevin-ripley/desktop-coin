/**
 * tradeAnalytics.test.ts
 * ----------------------
 * Unit tests for the pure helper functions exported from TradeAnalyticsPanel:
 *   - riskBucket()
 *   - computeBucketStats()
 *
 * No rendering required — these are pure functions that only read their arguments.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { riskBucket, computeBucketStats } from '../TradeAnalyticsPanel';
import type { FeedbackEntry } from '../../engine/feedback';

// Stub localStorage so wasModelCorrect / loadFeedback don't throw
beforeEach(() => {
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
    clear: () => {},
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ── Minimal FeedbackEntry factory ─────────────────────────────────────────────

function makeEntry(overrides: Partial<FeedbackEntry> = {}): FeedbackEntry {
  return {
    mintAddress: 'mint123',
    coinName: 'TestCoin',
    predictedCategory: 'insufficient_data',
    riskScore: 50,
    confidenceScore: 40,
    flagCodes: [],
    outcome: 'held',
    analysisTimestamp: Date.now(),
    ...overrides,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// riskBucket()
// ═══════════════════════════════════════════════════════════════════════════════

describe('riskBucket()', () => {
  it('0 maps to 0–20', () => expect(riskBucket(0)).toBe('0–20'));
  it('19 maps to 0–20', () => expect(riskBucket(19)).toBe('0–20'));
  it('20 maps to 20–40', () => expect(riskBucket(20)).toBe('20–40'));
  it('39 maps to 20–40', () => expect(riskBucket(39)).toBe('20–40'));
  it('40 maps to 40–60', () => expect(riskBucket(40)).toBe('40–60'));
  it('59 maps to 40–60', () => expect(riskBucket(59)).toBe('40–60'));
  it('60 maps to 60–80', () => expect(riskBucket(60)).toBe('60–80'));
  it('79 maps to 60–80', () => expect(riskBucket(79)).toBe('60–80'));
  it('80 maps to 80–100', () => expect(riskBucket(80)).toBe('80–100'));
  it('100 maps to 80–100', () => expect(riskBucket(100)).toBe('80–100'));
});

// ═══════════════════════════════════════════════════════════════════════════════
// computeBucketStats()
// ═══════════════════════════════════════════════════════════════════════════════

describe('computeBucketStats()', () => {
  it('returns 5 buckets for an empty array, all with total=0 and winRate=null', () => {
    const stats = computeBucketStats([]);
    expect(stats).toHaveLength(5);
    for (const b of stats) {
      expect(b.total).toBe(0);
      expect(b.winRate).toBeNull();
    }
  });

  it('ignores entries with outcome=unknown', () => {
    const entries = [makeEntry({ outcome: 'unknown', riskScore: 30 })];
    const stats = computeBucketStats(entries);
    for (const b of stats) {
      expect(b.total).toBe(0);
      expect(b.winRate).toBeNull();
    }
  });

  it('100% win rate when model predicted correctly (low risk → good outcome)', () => {
    // riskScore 30 = bucket 20–40; outcome 'held' = good → model was correct
    const entry = makeEntry({ riskScore: 30, outcome: 'held' });
    const stats = computeBucketStats([entry]);
    const bucket = stats.find(b => b.bucket === '20–40')!;
    expect(bucket.total).toBe(1);
    expect(bucket.winRate).toBe(100);
  });

  it('0% win rate when model was wrong (low risk → bad outcome)', () => {
    // riskScore 30 = low risk prediction; outcome 'rugged' = bad → model was wrong
    const entry = makeEntry({ riskScore: 30, outcome: 'rugged' });
    const stats = computeBucketStats([entry]);
    const bucket = stats.find(b => b.bucket === '20–40')!;
    expect(bucket.total).toBe(1);
    expect(bucket.winRate).toBe(0);
  });

  it('computes correct win rate for mixed correct/incorrect in one bucket', () => {
    // 3 entries in 40–60 bucket: 2 correct, 1 wrong → 67%
    const correct1 = makeEntry({ riskScore: 50, outcome: 'rugged' });  // high-ish risk → bad = correct
    const correct2 = makeEntry({ riskScore: 50, outcome: 'collapsed' }); // same
    const wrong    = makeEntry({ riskScore: 50, outcome: 'pumped' });    // high-ish risk → good = wrong
    // Note: riskScore 50 is NOT >= 60, so model predicted safe → good = correct, bad = wrong
    // Let's use riskScore 65 for a "predicted bad" scenario
    const c1 = makeEntry({ riskScore: 65, outcome: 'rugged' });   // predicted bad (>=60), actually bad = correct
    const c2 = makeEntry({ riskScore: 65, outcome: 'collapsed' }); // predicted bad, actually bad = correct
    const w1 = makeEntry({ riskScore: 65, outcome: 'pumped' });    // predicted bad (>=60), actually good = wrong
    const stats = computeBucketStats([c1, c2, w1]);
    const bucket = stats.find(b => b.bucket === '60–80')!;
    expect(bucket.total).toBe(3);
    expect(bucket.winRate).toBe(67); // Math.round(2/3 * 100)
  });

  it('keeps buckets independent — entries in different buckets don\'t cross-contaminate', () => {
    const lowRisk  = makeEntry({ riskScore: 10, outcome: 'held' });    // 0–20: correct
    const highRisk = makeEntry({ riskScore: 90, outcome: 'pumped' });  // 80–100: wrong (predicted bad, was good)
    const stats = computeBucketStats([lowRisk, highRisk]);

    const bucket0  = stats.find(b => b.bucket === '0–20')!;
    const bucket80 = stats.find(b => b.bucket === '80–100')!;
    expect(bucket0.total).toBe(1);
    expect(bucket0.winRate).toBe(100);
    expect(bucket80.total).toBe(1);
    expect(bucket80.winRate).toBe(0);

    // Middle buckets untouched
    for (const b of stats.filter(x => x.bucket !== '0–20' && x.bucket !== '80–100')) {
      expect(b.total).toBe(0);
      expect(b.winRate).toBeNull();
    }
  });

  it('computes exactly 50% win rate', () => {
    const correct = makeEntry({ riskScore: 70, outcome: 'rugged' });  // predicted bad, actually bad
    const wrong   = makeEntry({ riskScore: 70, outcome: 'held' });    // predicted bad, actually good
    const stats = computeBucketStats([correct, wrong]);
    const bucket = stats.find(b => b.bucket === '60–80')!;
    expect(bucket.winRate).toBe(50);
  });
});
