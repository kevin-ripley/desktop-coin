/**
 * heuristics.test.ts
 * ------------------
 * Unit tests for applyRugHeuristics() — verifies every flag fires (and doesn't
 * fire) at its documented boundary conditions.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { applyRugHeuristics } from '../heuristics';
import type { EngineFeatures } from '../types';

// ── Baseline "clean" features — no flags should fire ────────────────────────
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

// Patch localStorage so getThreshold() uses hardcoded defaults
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

// ── Helper ────────────────────────────────────────────────────────────────────
function flagCodes(feats: EngineFeatures): string[] {
  return applyRugHeuristics(feats).map(f => f.code);
}

// ═══════════════════════════════════════════════════════════════════════════════
// STRUCTURAL AUTHORITY FLAGS
// ═══════════════════════════════════════════════════════════════════════════════

describe('MINT_AUTH_ACTIVE', () => {
  it('fires when mintAuthorityActive is true', () => {
    expect(flagCodes({ ...clean(), mintAuthorityActive: true })).toContain('MINT_AUTH_ACTIVE');
  });
  it('does NOT fire when mintAuthorityActive is false', () => {
    expect(flagCodes(clean())).not.toContain('MINT_AUTH_ACTIVE');
  });
  it('does NOT fire when mintAuthorityActive is null', () => {
    expect(flagCodes({ ...clean(), mintAuthorityActive: null })).not.toContain('MINT_AUTH_ACTIVE');
  });
  it('flag has high severity', () => {
    const flags = applyRugHeuristics({ ...clean(), mintAuthorityActive: true });
    expect(flags.find(f => f.code === 'MINT_AUTH_ACTIVE')?.severity).toBe('high');
  });
});

describe('FREEZE_AUTH_ACTIVE', () => {
  it('fires when freezeAuthorityActive is true', () => {
    expect(flagCodes({ ...clean(), freezeAuthorityActive: true })).toContain('FREEZE_AUTH_ACTIVE');
  });
  it('does NOT fire when false', () => {
    expect(flagCodes(clean())).not.toContain('FREEZE_AUTH_ACTIVE');
  });
  it('flag has medium severity', () => {
    const flags = applyRugHeuristics({ ...clean(), freezeAuthorityActive: true });
    expect(flags.find(f => f.code === 'FREEZE_AUTH_ACTIVE')?.severity).toBe('medium');
  });
});

describe('LP_DEV_CONTROLLED', () => {
  it('fires when LP is unlocked AND owned by dev', () => {
    const feats = { ...clean(), lpLocked: false, lpOwnedByDev: true };
    expect(flagCodes(feats)).toContain('LP_DEV_CONTROLLED');
  });
  it('does NOT fire when LP is locked (even if owned by dev)', () => {
    const feats = { ...clean(), lpLocked: true, lpOwnedByDev: true };
    expect(flagCodes(feats)).not.toContain('LP_DEV_CONTROLLED');
  });
  it('does NOT fire when LP is unlocked but NOT owned by dev', () => {
    const feats = { ...clean(), lpLocked: false, lpOwnedByDev: false };
    expect(flagCodes(feats)).not.toContain('LP_DEV_CONTROLLED');
  });
  it('flag has critical severity', () => {
    const flags = applyRugHeuristics({ ...clean(), lpLocked: false, lpOwnedByDev: true });
    expect(flags.find(f => f.code === 'LP_DEV_CONTROLLED')?.severity).toBe('critical');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// HOLDER CONCENTRATION FLAGS
// ═══════════════════════════════════════════════════════════════════════════════

describe('TOP10_CONCENTRATED vs TOP10_ELEVATED', () => {
  it('fires CONCENTRATED when top10HolderPct > 60', () => {
    expect(flagCodes({ ...clean(), top10HolderPct: 61 })).toContain('TOP10_CONCENTRATED');
  });
  it('fires ELEVATED when top10HolderPct is 40–60', () => {
    expect(flagCodes({ ...clean(), top10HolderPct: 50 })).toContain('TOP10_ELEVATED');
  });
  it('fires ELEVATED at exactly 41', () => {
    expect(flagCodes({ ...clean(), top10HolderPct: 41 })).toContain('TOP10_ELEVATED');
  });
  it('neither fires when top10HolderPct < 40', () => {
    const codes = flagCodes({ ...clean(), top10HolderPct: 30 });
    expect(codes).not.toContain('TOP10_CONCENTRATED');
    expect(codes).not.toContain('TOP10_ELEVATED');
  });
  it('neither fires when top10HolderPct is null', () => {
    const codes = flagCodes({ ...clean(), top10HolderPct: null });
    expect(codes).not.toContain('TOP10_CONCENTRATED');
    expect(codes).not.toContain('TOP10_ELEVATED');
  });
  it('CONCENTRATED is high, ELEVATED is medium', () => {
    const flags = applyRugHeuristics({ ...clean(), top10HolderPct: 65 });
    expect(flags.find(f => f.code === 'TOP10_CONCENTRATED')?.severity).toBe('high');
    const flags2 = applyRugHeuristics({ ...clean(), top10HolderPct: 50 });
    expect(flags2.find(f => f.code === 'TOP10_ELEVATED')?.severity).toBe('medium');
  });
  it('only one fires — CONCENTRATED wins at 65', () => {
    const codes = flagCodes({ ...clean(), top10HolderPct: 65 });
    expect(codes).toContain('TOP10_CONCENTRATED');
    expect(codes).not.toContain('TOP10_ELEVATED');
  });
});

describe('DEV_HOLD_HIGH vs DEV_HOLD_ELEVATED', () => {
  it('fires DEV_HOLD_HIGH when devHoldPct > 25', () => {
    expect(flagCodes({ ...clean(), devHoldPct: 26 })).toContain('DEV_HOLD_HIGH');
  });
  it('fires DEV_HOLD_ELEVATED when devHoldPct is 10–25', () => {
    expect(flagCodes({ ...clean(), devHoldPct: 15 })).toContain('DEV_HOLD_ELEVATED');
  });
  it('neither fires when devHoldPct < 10', () => {
    const codes = flagCodes({ ...clean(), devHoldPct: 9 });
    expect(codes).not.toContain('DEV_HOLD_HIGH');
    expect(codes).not.toContain('DEV_HOLD_ELEVATED');
  });
  it('neither fires when devHoldPct is null', () => {
    const codes = flagCodes({ ...clean(), devHoldPct: null });
    expect(codes).not.toContain('DEV_HOLD_HIGH');
    expect(codes).not.toContain('DEV_HOLD_ELEVATED');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// DORMANT FLAGS (need data sources not yet connected)
// ═══════════════════════════════════════════════════════════════════════════════

describe('DEV_DUMPING (dormant)', () => {
  it('fires when devDumpPct24h > 15', () => {
    expect(flagCodes({ ...clean(), devDumpPct24h: 16 })).toContain('DEV_DUMPING');
  });
  it('does NOT fire when null (expected production state)', () => {
    expect(flagCodes({ ...clean(), devDumpPct24h: null })).not.toContain('DEV_DUMPING');
  });
});

describe('RAPID_LP_WITHDRAWAL (dormant)', () => {
  it('fires when liquidityRemovedPct24h > 40', () => {
    expect(flagCodes({ ...clean(), liquidityRemovedPct24h: 41 })).toContain('RAPID_LP_WITHDRAWAL');
  });
  it('does NOT fire when null (expected production state)', () => {
    expect(flagCodes({ ...clean(), liquidityRemovedPct24h: null })).not.toContain('RAPID_LP_WITHDRAWAL');
  });
  it('flag has critical severity', () => {
    const flags = applyRugHeuristics({ ...clean(), liquidityRemovedPct24h: 50 });
    expect(flags.find(f => f.code === 'RAPID_LP_WITHDRAWAL')?.severity).toBe('critical');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// VOLUME / BOT FLAGS
// ═══════════════════════════════════════════════════════════════════════════════

describe('LOW_HOLDER_COUNT', () => {
  it('fires when holderCount < 50', () => {
    expect(flagCodes({ ...clean(), holderCount: 49 })).toContain('LOW_HOLDER_COUNT');
  });
  it('does NOT fire at exactly 50', () => {
    expect(flagCodes({ ...clean(), holderCount: 50 })).not.toContain('LOW_HOLDER_COUNT');
  });
  it('does NOT fire when holderCount is null', () => {
    expect(flagCodes({ ...clean(), holderCount: null })).not.toContain('LOW_HOLDER_COUNT');
  });
});

describe('SNIPER_DOMINATED vs BOT_DOMINATED_VOLUME', () => {
  it('fires SNIPER_DOMINATED when botVolumeRatio > 0.85', () => {
    expect(flagCodes({ ...clean(), botVolumeRatio: 0.86 })).toContain('SNIPER_DOMINATED');
  });
  it('fires BOT_DOMINATED when botVolumeRatio is 0.70–0.85', () => {
    expect(flagCodes({ ...clean(), botVolumeRatio: 0.75 })).toContain('BOT_DOMINATED_VOLUME');
  });
  it('only SNIPER fires at 0.86 (not both)', () => {
    const codes = flagCodes({ ...clean(), botVolumeRatio: 0.86 });
    expect(codes).toContain('SNIPER_DOMINATED');
    expect(codes).not.toContain('BOT_DOMINATED_VOLUME');
  });
  it('neither fires below 0.70', () => {
    const codes = flagCodes({ ...clean(), botVolumeRatio: 0.69 });
    expect(codes).not.toContain('SNIPER_DOMINATED');
    expect(codes).not.toContain('BOT_DOMINATED_VOLUME');
  });
  it('SNIPER is high severity, BOT is medium severity', () => {
    expect(applyRugHeuristics({ ...clean(), botVolumeRatio: 0.9 })
      .find(f => f.code === 'SNIPER_DOMINATED')?.severity).toBe('high');
    expect(applyRugHeuristics({ ...clean(), botVolumeRatio: 0.75 })
      .find(f => f.code === 'BOT_DOMINATED_VOLUME')?.severity).toBe('medium');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PRICE BEHAVIOR FLAGS
// ═══════════════════════════════════════════════════════════════════════════════

describe('FLASH_PUMP_DUMP', () => {
  it('fires when ATH within 10 min AND drawdown below -70%', () => {
    const feats = { ...clean(), timeToAthMinutes: 5, maxDrawdown1h: -75 };
    expect(flagCodes(feats)).toContain('FLASH_PUMP_DUMP');
  });
  it('does NOT fire when ATH was slow even with big drawdown', () => {
    const feats = { ...clean(), timeToAthMinutes: 15, maxDrawdown1h: -75 };
    expect(flagCodes(feats)).not.toContain('FLASH_PUMP_DUMP');
  });
  it('does NOT fire when drawdown is shallow even with fast ATH', () => {
    const feats = { ...clean(), timeToAthMinutes: 5, maxDrawdown1h: -50 };
    expect(flagCodes(feats)).not.toContain('FLASH_PUMP_DUMP');
  });
  it('does NOT fire when either field is null', () => {
    expect(flagCodes({ ...clean(), timeToAthMinutes: null, maxDrawdown1h: -75 })).not.toContain('FLASH_PUMP_DUMP');
    expect(flagCodes({ ...clean(), timeToAthMinutes: 5, maxDrawdown1h: null })).not.toContain('FLASH_PUMP_DUMP');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// SOCIAL / METADATA FLAGS
// ═══════════════════════════════════════════════════════════════════════════════

describe('NO_SOCIAL_PRESENCE', () => {
  it('fires when no Twitter, Telegram, or website', () => {
    const feats = { ...clean(), hasTwitter: false, hasTelegram: false, hasWebsite: false };
    expect(flagCodes(feats)).toContain('NO_SOCIAL_PRESENCE');
  });
  it('does NOT fire when at least one social is present', () => {
    expect(flagCodes({ ...clean(), hasTwitter: true, hasTelegram: false, hasWebsite: false }))
      .not.toContain('NO_SOCIAL_PRESENCE');
  });
  it('flag is low severity', () => {
    const flags = applyRugHeuristics({ ...clean(), hasTwitter: false, hasTelegram: false, hasWebsite: false });
    expect(flags.find(f => f.code === 'NO_SOCIAL_PRESENCE')?.severity).toBe('low');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// GRADUATION / BONDING CURVE FLAGS
// ═══════════════════════════════════════════════════════════════════════════════

describe('STALLED_ON_BONDING_CURVE', () => {
  it('fires medium severity at 31–90 min old, not graduated', () => {
    const flags = applyRugHeuristics({ ...clean(), isGraduated: false, ageMinutes: 45 });
    const flag = flags.find(f => f.code === 'STALLED_ON_BONDING_CURVE');
    expect(flag).toBeDefined();
    expect(flag?.severity).toBe('medium');
  });
  it('fires high severity at >90 min old, not graduated', () => {
    const flags = applyRugHeuristics({ ...clean(), isGraduated: false, ageMinutes: 100 });
    const flag = flags.find(f => f.code === 'STALLED_ON_BONDING_CURVE');
    expect(flag).toBeDefined();
    expect(flag?.severity).toBe('high');
  });
  it('does NOT fire when coin is graduated even at 120 min', () => {
    expect(flagCodes({ ...clean(), isGraduated: true, ageMinutes: 120 })).not.toContain('STALLED_ON_BONDING_CURVE');
  });
  it('does NOT fire when coin is young (< 30 min)', () => {
    expect(flagCodes({ ...clean(), isGraduated: false, ageMinutes: 20 })).not.toContain('STALLED_ON_BONDING_CURVE');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// REPEAT LAUNCH FLAGS
// ═══════════════════════════════════════════════════════════════════════════════

describe('REPEAT_LAUNCH_PUMPED vs REPEAT_LAUNCH', () => {
  it('fires REPEAT_LAUNCH_PUMPED when priorLaunchMaxMcap > 100k', () => {
    expect(flagCodes({ ...clean(), priorLaunchMaxMcap: 150_000 })).toContain('REPEAT_LAUNCH_PUMPED');
  });
  it('fires REPEAT_LAUNCH when priorLaunchMaxMcap is 10k–100k', () => {
    expect(flagCodes({ ...clean(), priorLaunchMaxMcap: 50_000 })).toContain('REPEAT_LAUNCH');
  });
  it('neither fires when priorLaunchMaxMcap is null', () => {
    const codes = flagCodes({ ...clean(), priorLaunchMaxMcap: null });
    expect(codes).not.toContain('REPEAT_LAUNCH_PUMPED');
    expect(codes).not.toContain('REPEAT_LAUNCH');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// RESEARCH-DERIVED SIGNALS (new flags from AI agent integration)
// ═══════════════════════════════════════════════════════════════════════════════

describe('CLUSTER_CONCENTRATED', () => {
  it('fires when clusterConcentration > 0.35 (default threshold)', () => {
    expect(flagCodes({ ...clean(), clusterConcentration: 0.40 })).toContain('CLUSTER_CONCENTRATED');
  });
  it('does NOT fire at exactly default threshold (0.35)', () => {
    expect(flagCodes({ ...clean(), clusterConcentration: 0.35 })).not.toContain('CLUSTER_CONCENTRATED');
  });
  it('does NOT fire when null', () => {
    expect(flagCodes({ ...clean(), clusterConcentration: null })).not.toContain('CLUSTER_CONCENTRATED');
  });
  it('is high severity', () => {
    const flags = applyRugHeuristics({ ...clean(), clusterConcentration: 0.5 });
    expect(flags.find(f => f.code === 'CLUSTER_CONCENTRATED')?.severity).toBe('high');
  });
});

describe('HIGH_LAUNCH_VELOCITY', () => {
  it('fires when launchVelocityScore > 1400 (default threshold)', () => {
    expect(flagCodes({ ...clean(), launchVelocityScore: 2000 })).toContain('HIGH_LAUNCH_VELOCITY');
  });
  it('does NOT fire at exactly 1400', () => {
    expect(flagCodes({ ...clean(), launchVelocityScore: 1400 })).not.toContain('HIGH_LAUNCH_VELOCITY');
  });
  it('does NOT fire when null', () => {
    expect(flagCodes({ ...clean(), launchVelocityScore: null })).not.toContain('HIGH_LAUNCH_VELOCITY');
  });
  it('is medium severity', () => {
    const flags = applyRugHeuristics({ ...clean(), launchVelocityScore: 5000 });
    expect(flags.find(f => f.code === 'HIGH_LAUNCH_VELOCITY')?.severity).toBe('medium');
  });
});

describe('DEV_EXIT_SIGNAL', () => {
  it('fires when devExitScore > 0.7 AND maxDrawdown1h < -20', () => {
    const feats = { ...clean(), devExitScore: 0.75, maxDrawdown1h: -25 };
    expect(flagCodes(feats)).toContain('DEV_EXIT_SIGNAL');
  });
  it('does NOT fire when drawdown is mild (>= -20%)', () => {
    const feats = { ...clean(), devExitScore: 0.75, maxDrawdown1h: -15 };
    expect(flagCodes(feats)).not.toContain('DEV_EXIT_SIGNAL');
  });
  it('does NOT fire when devExitScore is below threshold', () => {
    const feats = { ...clean(), devExitScore: 0.65, maxDrawdown1h: -30 };
    expect(flagCodes(feats)).not.toContain('DEV_EXIT_SIGNAL');
  });
  it('does NOT fire when devExitScore is null', () => {
    const feats = { ...clean(), devExitScore: null, maxDrawdown1h: -30 };
    expect(flagCodes(feats)).not.toContain('DEV_EXIT_SIGNAL');
  });
  it('is high severity', () => {
    const flags = applyRugHeuristics({ ...clean(), devExitScore: 0.8, maxDrawdown1h: -30 });
    expect(flags.find(f => f.code === 'DEV_EXIT_SIGNAL')?.severity).toBe('high');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// HIGH_VOLATILITY_1H
// ═══════════════════════════════════════════════════════════════════════════════

describe('HIGH_VOLATILITY_1H', () => {
  it('fires when volatility1h exceeds 60%', () => {
    expect(flagCodes({ ...clean(), volatility1h: 65 })).toContain('HIGH_VOLATILITY_1H');
  });

  it('does NOT fire at exactly 60 (boundary — strictly greater than)', () => {
    expect(flagCodes({ ...clean(), volatility1h: 60 })).not.toContain('HIGH_VOLATILITY_1H');
  });

  it('does NOT fire when volatility1h is 0 (constant price)', () => {
    expect(flagCodes({ ...clean(), volatility1h: 0 })).not.toContain('HIGH_VOLATILITY_1H');
  });

  it('does NOT fire when volatility1h is null', () => {
    expect(flagCodes({ ...clean(), volatility1h: null })).not.toContain('HIGH_VOLATILITY_1H');
  });

  it('fires when volatility1h is 100', () => {
    expect(flagCodes({ ...clean(), volatility1h: 100 })).toContain('HIGH_VOLATILITY_1H');
  });

  it('has medium severity', () => {
    const flags = applyRugHeuristics({ ...clean(), volatility1h: 80 });
    expect(flags.find(f => f.code === 'HIGH_VOLATILITY_1H')?.severity).toBe('medium');
  });

  it('includes the formatted value in detail text', () => {
    const flags = applyRugHeuristics({ ...clean(), volatility1h: 73.456 });
    const flag = flags.find(f => f.code === 'HIGH_VOLATILITY_1H');
    expect(flag?.details).toContain('73.5');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// CLEAN TOKEN PRODUCES ZERO FLAGS
// ═══════════════════════════════════════════════════════════════════════════════

describe('clean token', () => {
  it('produces no flags for a well-structured token', () => {
    expect(applyRugHeuristics(clean())).toHaveLength(0);
  });
});
