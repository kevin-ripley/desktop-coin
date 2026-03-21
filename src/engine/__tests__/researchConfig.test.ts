/**
 * researchConfig.test.ts
 * ----------------------
 * Tests for the AI agent research config system:
 * - getThreshold() returns defaults when no config saved
 * - saveResearchConfig() / loadResearchConfig() roundtrip
 * - extractThresholdsFromExperiment() handles both flat objects and arrays
 * - EXPERIMENT_FIELD_MAP translates agent field names correctly
 * - Best-entry selection logic (largest dataset → highest precision → latest ts)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  getThreshold,
  saveResearchConfig,
  loadResearchConfig,
  clearResearchConfig,
  extractThresholdsFromExperiment,
  EXPERIMENT_FIELD_MAP,
  THRESHOLD_DEFAULTS,
  type ExperimentResult,
} from '../researchConfig';

// ── localStorage mock ────────────────────────────────────────────────────────
let store: Record<string, string> = {};

beforeEach(() => {
  store = {};
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store[k] ?? null,
    setItem: (k: string, v: string) => { store[k] = v; },
    removeItem: (k: string) => { delete store[k]; },
    clear: () => { store = {}; },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ═══════════════════════════════════════════════════════════════════════════════
// getThreshold()
// ═══════════════════════════════════════════════════════════════════════════════

describe('getThreshold', () => {
  it('returns hardcoded default when no config stored', () => {
    expect(getThreshold('launch_velocity_threshold', 1400)).toBe(1400);
    expect(getThreshold('cluster_concentration_threshold', 0.35)).toBe(0.35);
  });

  it('returns stored value when config has the key', () => {
    saveResearchConfig({ launch_velocity_threshold: 5000 });
    expect(getThreshold('launch_velocity_threshold', 1400)).toBe(5000);
  });

  it('returns default for a key not present in stored config', () => {
    saveResearchConfig({ other_key: 99 });
    expect(getThreshold('launch_velocity_threshold', 1400)).toBe(1400);
  });

  it('returns default when stored value is not a finite number', () => {
    // Manually inject bad data
    store['research_config_v1'] = JSON.stringify({ importedAt: '', version: '', raw: { launch_velocity_threshold: NaN } });
    expect(getThreshold('launch_velocity_threshold', 1400)).toBe(1400);
  });

  it('returns default when localStorage throws', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); } });
    expect(getThreshold('launch_velocity_threshold', 1400)).toBe(1400);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// saveResearchConfig / loadResearchConfig / clearResearchConfig
// ═══════════════════════════════════════════════════════════════════════════════

describe('save / load / clear roundtrip', () => {
  it('loadResearchConfig returns null when nothing saved', () => {
    expect(loadResearchConfig()).toBeNull();
  });

  it('saves and loads config correctly', () => {
    saveResearchConfig({ launch_velocity_threshold: 9999 }, 'v2');
    const cfg = loadResearchConfig();
    expect(cfg).not.toBeNull();
    expect(cfg!.raw['launch_velocity_threshold']).toBe(9999);
    expect(cfg!.version).toBe('v2');
    expect(cfg!.importedAt).toBeTruthy();
  });

  it('clearResearchConfig removes stored config', () => {
    saveResearchConfig({ launch_velocity_threshold: 1234 });
    clearResearchConfig();
    expect(loadResearchConfig()).toBeNull();
    expect(getThreshold('launch_velocity_threshold', 1400)).toBe(1400);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// EXPERIMENT_FIELD_MAP
// ═══════════════════════════════════════════════════════════════════════════════

describe('EXPERIMENT_FIELD_MAP', () => {
  it('maps launch_velocity_p99 to launch_velocity_threshold', () => {
    expect(EXPERIMENT_FIELD_MAP['launch_velocity_p99']).toBe('launch_velocity_threshold');
  });

  it('maps cluster_concentration_median to cluster_concentration_threshold', () => {
    expect(EXPERIMENT_FIELD_MAP['cluster_concentration_median']).toBe('cluster_concentration_threshold');
  });

  it('maps rug_rate to rug_rate_baseline', () => {
    expect(EXPERIMENT_FIELD_MAP['rug_rate']).toBe('rug_rate_baseline');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// extractThresholdsFromExperiment() — flat object input
// ═══════════════════════════════════════════════════════════════════════════════

describe('extractThresholdsFromExperiment — flat object', () => {
  it('passes through numeric keys from a flat object', () => {
    const { thresholds, meta } = extractThresholdsFromExperiment({ launch_velocity_threshold: 2000 });
    expect(thresholds['launch_velocity_threshold']).toBe(2000);
    expect(meta).toBeNull();
  });

  it('ignores non-numeric values', () => {
    const { thresholds } = extractThresholdsFromExperiment({ launch_velocity_threshold: 2000, name: 'test' as any });
    expect(Object.keys(thresholds)).toHaveLength(1);
  });

  it('ignores non-finite numbers (NaN, Infinity)', () => {
    const { thresholds } = extractThresholdsFromExperiment({ launch_velocity_threshold: NaN });
    expect(Object.keys(thresholds)).toHaveLength(0);
  });

  it('returns empty thresholds for empty flat object', () => {
    const { thresholds } = extractThresholdsFromExperiment({});
    expect(thresholds).toEqual({});
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// extractThresholdsFromExperiment() — array input
// ═══════════════════════════════════════════════════════════════════════════════

describe('extractThresholdsFromExperiment — array input', () => {
  const makeEntry = (overrides: Partial<ExperimentResult> = {}): ExperimentResult => ({
    experiment: 'gradient_boosting_launch_velocity',
    timestamp: '2026-03-21T10:00:00Z',
    val_precision: 0.97,
    profit_factor: 22.0,
    rows_loaded: 100_000,
    rug_rate: 0.56,
    launch_velocity_p99: 84_000_000,
    cluster_concentration_median: 0.0,
    ...overrides,
  });

  it('returns empty thresholds for empty array', () => {
    const { thresholds, meta } = extractThresholdsFromExperiment([]);
    expect(thresholds).toEqual({});
    expect(meta).toBeNull();
  });

  it('maps launch_velocity_p99 to launch_velocity_threshold', () => {
    const { thresholds } = extractThresholdsFromExperiment([makeEntry()]);
    expect(thresholds['launch_velocity_threshold']).toBe(84_000_000);
  });

  it('maps cluster_concentration_median to cluster_concentration_threshold', () => {
    const { thresholds } = extractThresholdsFromExperiment([makeEntry({ cluster_concentration_median: 0.25 })]);
    expect(thresholds['cluster_concentration_threshold']).toBe(0.25);
  });

  it('maps rug_rate to rug_rate_baseline', () => {
    const { thresholds } = extractThresholdsFromExperiment([makeEntry({ rug_rate: 0.56 })]);
    expect(thresholds['rug_rate_baseline']).toBe(0.56);
  });

  it('returns experiment summary metadata', () => {
    const { meta } = extractThresholdsFromExperiment([makeEntry()]);
    expect(meta).not.toBeNull();
    expect(meta!.experimentName).toBe('gradient_boosting_launch_velocity');
    expect(meta!.datasetSize).toBe(100_000);
    expect(meta!.rugRate).toBeCloseTo(0.56);
    expect(meta!.valPrecision).toBeCloseTo(0.97);
    expect(meta!.profitFactor).toBeCloseTo(22.0);
    expect(meta!.totalEntries).toBe(1);
  });

  it('selects best entry by largest rows_loaded', () => {
    const small = makeEntry({ rows_loaded: 10_000, launch_velocity_p99: 111 });
    const large = makeEntry({ rows_loaded: 200_000, launch_velocity_p99: 999 });
    const { thresholds } = extractThresholdsFromExperiment([small, large]);
    expect(thresholds['launch_velocity_threshold']).toBe(999);
  });

  it('breaks rows_loaded tie by highest val_precision', () => {
    const low  = makeEntry({ rows_loaded: 100_000, val_precision: 0.80, launch_velocity_p99: 111 });
    const high = makeEntry({ rows_loaded: 100_000, val_precision: 0.99, launch_velocity_p99: 999 });
    const { thresholds } = extractThresholdsFromExperiment([low, high]);
    expect(thresholds['launch_velocity_threshold']).toBe(999);
  });

  it('breaks tie by latest timestamp', () => {
    const old  = makeEntry({ rows_loaded: 100_000, val_precision: 0.97, timestamp: '2026-01-01T00:00:00Z', launch_velocity_p99: 111 });
    const new_ = makeEntry({ rows_loaded: 100_000, val_precision: 0.97, timestamp: '2026-03-21T00:00:00Z', launch_velocity_p99: 999 });
    const { thresholds } = extractThresholdsFromExperiment([old, new_]);
    expect(thresholds['launch_velocity_threshold']).toBe(999);
  });

  it('uses rows_fetched as fallback when rows_loaded is absent', () => {
    const entry: ExperimentResult = {
      ...makeEntry(),
      rows_loaded: undefined,
      rows_fetched: 50_000,
      launch_velocity_p99: 12345,
    };
    const { thresholds, meta } = extractThresholdsFromExperiment([entry]);
    expect(thresholds['launch_velocity_threshold']).toBe(12345);
    expect(meta!.datasetSize).toBe(50_000);
  });

  it('handles single entry correctly', () => {
    const { thresholds, meta } = extractThresholdsFromExperiment([makeEntry()]);
    expect(meta!.totalEntries).toBe(1);
    expect(thresholds['launch_velocity_threshold']).toBeDefined();
  });

  it('totalEntries reflects all entries even when best is selected', () => {
    const entries = [makeEntry(), makeEntry({ rows_loaded: 5 }), makeEntry({ rows_loaded: 10 })];
    const { meta } = extractThresholdsFromExperiment(entries);
    expect(meta!.totalEntries).toBe(3);
  });

  it('handles entries where some fields are missing', () => {
    const entry: ExperimentResult = {
      experiment: 'test',
      rows_loaded: 10_000,
      // launch_velocity_p99 is absent
    };
    const { thresholds } = extractThresholdsFromExperiment([entry]);
    expect(thresholds['launch_velocity_threshold']).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// THRESHOLD_DEFAULTS
// ═══════════════════════════════════════════════════════════════════════════════

describe('THRESHOLD_DEFAULTS', () => {
  it('contains all three default threshold keys', () => {
    expect(THRESHOLD_DEFAULTS).toHaveProperty('cluster_concentration_threshold');
    expect(THRESHOLD_DEFAULTS).toHaveProperty('launch_velocity_threshold');
    expect(THRESHOLD_DEFAULTS).toHaveProperty('dev_exit_threshold');
  });

  it('cluster_concentration_threshold default is 0.35', () => {
    expect(THRESHOLD_DEFAULTS['cluster_concentration_threshold']).toBe(0.35);
  });

  it('launch_velocity_threshold default is 1400', () => {
    expect(THRESHOLD_DEFAULTS['launch_velocity_threshold']).toBe(1400);
  });

  it('dev_exit_threshold default is 0.7', () => {
    expect(THRESHOLD_DEFAULTS['dev_exit_threshold']).toBe(0.7);
  });
});
