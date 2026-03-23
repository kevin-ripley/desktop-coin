/**
 * scorer.test.ts
 * --------------
 * Tests for the risk scoring engine:
 * - scoreToken() produces valid score ranges
 * - rugPullProbability, collapseRisk, sustainability are independent
 * - Positive signals reduce risk
 * - New research flags (CLUSTER_CONCENTRATED, HIGH_LAUNCH_VELOCITY, DEV_EXIT_SIGNAL) contribute correctly
 * - coinToFeatures() maps coin fields correctly
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { scoreToken, coinToFeatures } from '../scorer';
import type { EngineFeatures } from '../types';
import type { Coin } from '../../App';

// Stub localStorage so learner / researchConfig don't throw
beforeEach(() => {
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
    clear: () => {},
  });
});

// ── Minimal "clean" features ──────────────────────────────────────────────────
function clean(): EngineFeatures {
  return {
    mintAuthorityActive: false,
    freezeAuthorityActive: false,
    lpLocked: true,
    lpOwnedByDev: false,
    top10HolderPct: 30,
    devHoldPct: 3,
    holderCount: 200,
    devDumpPct24h: null,
    liquidityRemovedPct24h: null,
    ageMinutes: 15,
    marketCapUsd: 50_000,
    volume5m: 5_000,
    botVolumeRatio: 0.2,
    timeToAthMinutes: 25,
    maxDrawdown1h: -10,
    holderGrowth24h: 10,
    volatility1h: null,
    hasTwitter: true,
    hasTelegram: true,
    hasWebsite: true,
    replyCount: 5,
    isGraduated: true,
    isKingOfHill: false,
    initialBuySol: 0,
    vSolReserves: 10_000,
    vTokenReserves: 800_000_000,
    dexBoostActive: null,
    priorLaunchMaxMcap: null,
    priceChangeM5: 5,
    priceChangeH1: 12,
    priceChangeH6: 20,
    buyPressureH1: 0.55,
    volumeH1usd: 10_000,
    volumeH6usd: 60_000,
    clusterConcentration: null,
    launchVelocityScore: null,
    devExitScore: null,
  };
}

// ── Minimal "worst case" features ─────────────────────────────────────────────
function worst(): EngineFeatures {
  return {
    ...clean(),
    mintAuthorityActive: true,
    freezeAuthorityActive: true,
    lpLocked: false,
    lpOwnedByDev: true,
    top10HolderPct: 80,
    devHoldPct: 40,
    holderCount: 10,
    ageMinutes: 1,
    marketCapUsd: 2_000,
    botVolumeRatio: 0.95,
    timeToAthMinutes: 3,
    maxDrawdown1h: -80,
    hasTwitter: false,
    hasTelegram: false,
    hasWebsite: false,
    isGraduated: false,
    buyPressureH1: 0.15,
    priorLaunchMaxMcap: 200_000,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// SCORE RANGES
// ═══════════════════════════════════════════════════════════════════════════════

describe('score ranges', () => {
  it('overallRiskScore is always 0–100', () => {
    [clean(), worst()].forEach(feats => {
      const r = scoreToken('test', feats);
      expect(r.scores.overallRiskScore).toBeGreaterThanOrEqual(0);
      expect(r.scores.overallRiskScore).toBeLessThanOrEqual(100);
    });
  });

  it('rugPullProbability is always 0–0.98', () => {
    [clean(), worst()].forEach(feats => {
      const r = scoreToken('test', feats);
      expect(r.scores.rugPullProbability).toBeGreaterThanOrEqual(0);
      expect(r.scores.rugPullProbability).toBeLessThanOrEqual(0.98);
    });
  });

  it('collapseRiskProbability is always 0–0.98', () => {
    [clean(), worst()].forEach(feats => {
      const r = scoreToken('test', feats);
      expect(r.scores.collapseRiskProbability).toBeGreaterThanOrEqual(0);
      expect(r.scores.collapseRiskProbability).toBeLessThanOrEqual(0.98);
    });
  });

  it('sustainabilityScore is always 0–0.97', () => {
    [clean(), worst()].forEach(feats => {
      const r = scoreToken('test', feats);
      expect(r.scores.sustainabilityScore).toBeGreaterThanOrEqual(0);
      expect(r.scores.sustainabilityScore).toBeLessThanOrEqual(0.97);
    });
  });

  it('confidenceScore is always 0–100', () => {
    [clean(), worst()].forEach(feats => {
      const r = scoreToken('test', feats);
      expect(r.scores.confidenceScore).toBeGreaterThanOrEqual(0);
      expect(r.scores.confidenceScore).toBeLessThanOrEqual(100);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// DIRECTIONAL CORRECTNESS
// ═══════════════════════════════════════════════════════════════════════════════

describe('directional correctness', () => {
  it('worst-case token has higher overallRisk than clean token', () => {
    const cleanResult = scoreToken('clean', clean());
    const worstResult = scoreToken('worst', worst());
    expect(worstResult.scores.overallRiskScore).toBeGreaterThan(cleanResult.scores.overallRiskScore);
  });

  it('worst-case token has higher rug probability than clean token', () => {
    const cleanResult = scoreToken('clean', clean());
    const worstResult = scoreToken('worst', worst());
    expect(worstResult.scores.rugPullProbability).toBeGreaterThan(cleanResult.scores.rugPullProbability);
  });

  it('clean token has higher sustainability than worst-case token', () => {
    const cleanResult = scoreToken('clean', clean());
    const worstResult = scoreToken('worst', worst());
    expect(cleanResult.scores.sustainabilityScore).toBeGreaterThan(worstResult.scores.sustainabilityScore);
  });

  it('LP locked reduces rug probability', () => {
    const unlocked = scoreToken('u', { ...clean(), lpLocked: false });
    const locked   = scoreToken('l', { ...clean(), lpLocked: true });
    expect(locked.scores.rugPullProbability).toBeLessThan(unlocked.scores.rugPullProbability);
  });

  it('mint authority revoked reduces rug probability', () => {
    const active  = scoreToken('a', { ...clean(), mintAuthorityActive: true });
    const revoked = scoreToken('r', { ...clean(), mintAuthorityActive: false });
    expect(revoked.scores.rugPullProbability).toBeLessThan(active.scores.rugPullProbability);
  });

  it('low holder count increases collapse risk', () => {
    const few  = scoreToken('f', { ...clean(), holderCount: 20 });
    const many = scoreToken('m', { ...clean(), holderCount: 500 });
    expect(few.scores.collapseRiskProbability).toBeGreaterThan(many.scores.collapseRiskProbability);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// INDEPENDENCE OF SCORES (key architecture requirement)
// ═══════════════════════════════════════════════════════════════════════════════

describe('score independence', () => {
  it('high rug probability does NOT force high collapse risk', () => {
    // Mint auth active = rug signal, but good holder distribution = low collapse
    const feats = {
      ...clean(),
      mintAuthorityActive: true,
      lpOwnedByDev: true,
      holderCount: 500,
      buyPressureH1: 0.7,
      isGraduated: true,
    };
    const r = scoreToken('test', feats);
    // rug should be elevated due to mint auth
    expect(r.scores.rugPullProbability).toBeGreaterThan(0.2);
    // collapse should remain lower (good holder distribution, buy pressure)
    expect(r.scores.collapseRiskProbability).toBeLessThan(r.scores.rugPullProbability);
  });

  it('collapseRisk is NOT simply 1 - sustainabilityScore', () => {
    const r = scoreToken('test', clean());
    const sum = r.scores.collapseRiskProbability + r.scores.sustainabilityScore;
    // If they were complements this would equal exactly 1.0
    expect(Math.abs(sum - 1.0)).toBeGreaterThan(0.01);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// NEW RESEARCH-DERIVED FLAGS CONTRIBUTE TO SCORES
// ═══════════════════════════════════════════════════════════════════════════════

describe('research flag contributions', () => {
  // Use a neutral baseline: on-chain fields are null so positive reductions from
  // "lpLocked === true" and "mintAuthorityActive === false" don't clamp rugScore to 0.
  function neutral(): EngineFeatures {
    return {
      ...clean(),
      mintAuthorityActive: null,
      freezeAuthorityActive: null,
      lpLocked: null,
      lpOwnedByDev: null,
      devHoldPct: null,
    };
  }

  it('CLUSTER_CONCENTRATED raises rug probability (+15 to rugScore)', () => {
    const without = scoreToken('a', { ...neutral(), clusterConcentration: 0.1 });
    const with_   = scoreToken('b', { ...neutral(), clusterConcentration: 0.5 });
    expect(with_.scores.rugPullProbability).toBeGreaterThan(without.scores.rugPullProbability);
  });

  it('HIGH_LAUNCH_VELOCITY raises collapse risk (+12 to collapseScore)', () => {
    // Use isGraduated:false so the -15 graduation reduction doesn't cancel the +12 velocity contribution
    const base    = { ...neutral(), isGraduated: false };
    const without = scoreToken('a', { ...base, launchVelocityScore: 100 });
    const with_   = scoreToken('b', { ...base, launchVelocityScore: 5000 });
    expect(with_.scores.collapseRiskProbability).toBeGreaterThan(without.scores.collapseRiskProbability);
  });

  it('DEV_EXIT_SIGNAL raises rug probability (+20 to rugScore)', () => {
    const without = scoreToken('a', { ...neutral(), devExitScore: 0.1, maxDrawdown1h: -30 });
    const with_   = scoreToken('b', { ...neutral(), devExitScore: 0.8, maxDrawdown1h: -30 });
    expect(with_.scores.rugPullProbability).toBeGreaterThan(without.scores.rugPullProbability);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// AGE PENALTY
// ═══════════════════════════════════════════════════════════════════════════════

describe('age penalty', () => {
  // Use features with null on-chain data so overallRisk isn't clamped to 0 by
  // massive positive reductions (LP locked, mint revoked, graduated, etc.)
  function nullOnChain(): EngineFeatures {
    return {
      ...clean(),
      mintAuthorityActive: null,
      freezeAuthorityActive: null,
      lpLocked: null,
      lpOwnedByDev: null,
      isGraduated: false,
      top10HolderPct: null,
      devHoldPct: null,
      hasTwitter: false,
      hasTelegram: false,
      hasWebsite: false,
    };
  }

  it('very new coin (< 2 min) gets +12 agePenalty', () => {
    const newCoin = scoreToken('n', { ...nullOnChain(), ageMinutes: 1 });
    const older   = scoreToken('o', { ...nullOnChain(), ageMinutes: 15 });
    expect(newCoin.scores.overallRiskScore).toBeGreaterThan(older.scores.overallRiskScore);
  });

  it('moderately new coin (2–10 min) gets +6 agePenalty', () => {
    const brand = scoreToken('b', { ...nullOnChain(), ageMinutes: 1 });
    const mid   = scoreToken('m', { ...nullOnChain(), ageMinutes: 5 });
    const old   = scoreToken('o', { ...nullOnChain(), ageMinutes: 20 });
    expect(brand.scores.overallRiskScore).toBeGreaterThan(mid.scores.overallRiskScore);
    expect(mid.scores.overallRiskScore).toBeGreaterThan(old.scores.overallRiskScore);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// CATEGORY ASSIGNMENT
// ═══════════════════════════════════════════════════════════════════════════════

describe('category assignment', () => {
  it('clean token gets potentially_sustainable', () => {
    const r = scoreToken('test', clean());
    expect(r.category).toBe('potentially_sustainable');
  });

  it('worst-case token gets likely_rug_or_severe_risk', () => {
    const r = scoreToken('test', worst());
    expect(r.category).toBe('likely_rug_or_severe_risk');
  });

  it('result has required fields', () => {
    const r = scoreToken('mint123', clean());
    expect(r.mintAddress).toBe('mint123');
    expect(r.flags).toBeInstanceOf(Array);
    expect(r.explanation).toBeDefined();
    expect(r.generatedAt).toBeGreaterThan(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// coinToFeatures()
// ═══════════════════════════════════════════════════════════════════════════════

describe('coinToFeatures', () => {
  function makeCoin(overrides: Partial<Coin> = {}): Coin {
    return {
      id: 1,
      address: 'mint123',
      name: 'TestCoin',
      symbol: 'TEST',
      age: 10,
      mc: 30_000,
      volume5m: 1_000,
      price: 0.00001,
      holders: 0,
      devHold: -1,
      top10: -1,
      bundlePct: -1,
      sniperHold: -1,
      isBundled: false,
      image: '',
      priceHistory: [],
      description: '',
      createdTimestamp: Date.now(),
      isGraduated: false,
      raydiumPool: null,
      twitter: '@test',
      telegram: 't.me/test',
      website: null,
      replyCount: 3,
      isKingOfHill: false,
      vSolReserves: 5000,
      vTokenReserves: 900_000_000,
      ...overrides,
    };
  }

  it('maps twitter/telegram/website to boolean flags', () => {
    const f = coinToFeatures(makeCoin({ twitter: '@x', telegram: null, website: null }));
    expect(f.hasTwitter).toBe(true);
    expect(f.hasTelegram).toBe(false);
    expect(f.hasWebsite).toBe(false);
  });

  it('maps devHold -1 → null (not loaded)', () => {
    const f = coinToFeatures(makeCoin({ devHold: -1 }));
    expect(f.devHoldPct).toBeNull();
  });

  it('maps devHold with a real value', () => {
    const f = coinToFeatures(makeCoin({ devHold: 12 }));
    expect(f.devHoldPct).toBe(12);
  });

  it('maps top10 -1 → null (not loaded)', () => {
    const f = coinToFeatures(makeCoin({ top10: -1 }));
    expect(f.top10HolderPct).toBeNull();
  });

  it('computes launchVelocityScore when age is 0 < age < 30', () => {
    const f = coinToFeatures(makeCoin({ age: 10, mc: 30_000 }));
    expect(f.launchVelocityScore).toBeCloseTo(3_000); // 30_000 / 10
  });

  it('launchVelocityScore is null when age >= 30', () => {
    const f = coinToFeatures(makeCoin({ age: 35, mc: 30_000 }));
    expect(f.launchVelocityScore).toBeNull();
  });

  it('launchVelocityScore is null when age is 0', () => {
    const f = coinToFeatures(makeCoin({ age: 0, mc: 30_000 }));
    expect(f.launchVelocityScore).toBeNull();
  });

  it('on-chain fields default to null (not loaded yet)', () => {
    const f = coinToFeatures(makeCoin());
    expect(f.mintAuthorityActive).toBeNull();
    expect(f.freezeAuthorityActive).toBeNull();
    expect(f.lpLocked).toBeNull();
    expect(f.lpOwnedByDev).toBeNull();
    expect(f.holderCount).toBeNull();
  });

  it('research fields default to null', () => {
    const f = coinToFeatures(makeCoin());
    expect(f.clusterConcentration).toBeNull();
    expect(f.devExitScore).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// coinToFeatures — volatility1h computation
// ═══════════════════════════════════════════════════════════════════════════════

describe('coinToFeatures — volatility1h', () => {
  function makeCoinWithPrices(prices: number[]): Coin {
    return {
      id: 1,
      address: 'mint123',
      name: 'TestCoin',
      symbol: 'TEST',
      age: 10,
      mc: 30_000,
      volume5m: 1_000,
      price: 0.00001,
      holders: 0,
      devHold: -1,
      top10: -1,
      bundlePct: -1,
      sniperHold: -1,
      isBundled: false,
      image: '',
      priceHistory: prices.map((price, i) => ({ time: String(i), price })),
      isGraduated: false,
      raydiumPool: null,
      twitter: null,
      telegram: null,
      website: null,
      replyCount: 0,
      isKingOfHill: false,
      vSolReserves: 5000,
      vTokenReserves: 900_000_000,
    };
  }

  it('returns null for fewer than 5 price points', () => {
    expect(coinToFeatures(makeCoinWithPrices([])).volatility1h).toBeNull();
    expect(coinToFeatures(makeCoinWithPrices([1, 2, 3])).volatility1h).toBeNull();
    expect(coinToFeatures(makeCoinWithPrices([1, 2, 3, 4])).volatility1h).toBeNull();
  });

  it('returns a number (not null) for 5 or more price points', () => {
    const f = coinToFeatures(makeCoinWithPrices([1, 1.1, 1.2, 1.15, 1.3]));
    expect(f.volatility1h).not.toBeNull();
    expect(typeof f.volatility1h).toBe('number');
  });

  it('returns 0 for constant prices (no variance)', () => {
    const f = coinToFeatures(makeCoinWithPrices([5, 5, 5, 5, 5, 5]));
    expect(f.volatility1h).toBe(0);
  });

  it('returns a positive value for volatile prices', () => {
    const f = coinToFeatures(makeCoinWithPrices([1, 2, 0.5, 3, 0.8, 4]));
    expect(f.volatility1h).toBeGreaterThan(0);
  });

  it('uses only the last 12 prices from a longer array', () => {
    // First 8 prices are constant (no variance), last 5 are highly volatile
    const stable   = [10, 10, 10, 10, 10, 10, 10, 10];
    const volatile_ = [10, 20, 5, 30, 8];  // 5 points — will be the last 5 of 13
    const allPrices = [...stable, ...volatile_];
    const f = coinToFeatures(makeCoinWithPrices(allPrices));
    // Volatile tail pushes volatility above 0
    expect(f.volatility1h).toBeGreaterThan(0);

    // By contrast, only the 8 stable prices (< 12) → still non-null because total ≥ 5
    const fStable = coinToFeatures(makeCoinWithPrices(stable));
    expect(fStable.volatility1h).toBe(0);
  });

  it('filters out zero prices before computing (prevents log(0))', () => {
    // Two valid prices at start, rest are zeros — fewer than 5 valid → null
    const f = coinToFeatures(makeCoinWithPrices([1, 2, 0, 0, 0, 0]));
    expect(f.volatility1h).toBeNull();
  });
});
