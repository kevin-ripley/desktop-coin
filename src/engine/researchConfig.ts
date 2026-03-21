/**
 * researchConfig.ts
 * -----------------
 * Stores and retrieves AI agent research output (thresholds + weights).
 *
 * The agent produces either:
 *   - A flat object:  { "launch_velocity_threshold": 1400, ... }
 *   - An array of experiment result objects (from a research run log)
 *
 * If no config is imported, getThreshold() returns the hardcoded default —
 * so the app behaves exactly as before until the user applies research output.
 */

const STORAGE_KEY = 'research_config_v1';

export interface ResearchConfig {
  importedAt: string;       // ISO date string
  version: string;          // e.g. "research-v1" or whatever the agent labels it
  raw: Record<string, number>;  // all key→value pairs (after field mapping)
  meta?: ExperimentSummary; // present when input was an experiment results array
}

// ── Experiment result array format (agent research log) ───────────────────

export interface ExperimentResult {
  experiment?: string;
  timestamp?: string;
  val_precision?: number;
  profit_factor?: number;
  rows_fetched?: number;
  rows_loaded?: number;
  train_size?: number;
  val_size?: number;
  rug_rate?: number;
  cluster_concentration_median?: number;
  launch_velocity_p99?: number;
  [key: string]: unknown;
}

export interface ExperimentSummary {
  experimentName: string;
  datasetSize: number;
  rugRate: number | null;
  valPrecision: number | null;
  profitFactor: number | null;
  selectedTimestamp: string | null;
  totalEntries: number;
}

/**
 * Maps experiment result field names → internal threshold key names.
 * Add new mappings here as the agent produces more signals.
 */
export const EXPERIMENT_FIELD_MAP: Record<string, string> = {
  launch_velocity_p99:           'launch_velocity_threshold',
  cluster_concentration_median:  'cluster_concentration_threshold',
  rug_rate:                      'rug_rate_baseline',
};

/**
 * Extract thresholds from either a flat object or an experiment results array.
 * Picks the best array entry (largest dataset → highest precision → latest timestamp).
 * Returns mapped thresholds + a summary for display.
 */
export function extractThresholdsFromExperiment(
  input: Record<string, unknown> | ExperimentResult[],
): { thresholds: Record<string, number>; meta: ExperimentSummary | null } {
  // ── Array of experiment results ──────────────────────────────────────────
  if (Array.isArray(input)) {
    const entries = input as ExperimentResult[];
    if (entries.length === 0) {
      return { thresholds: {}, meta: null };
    }

    // Pick best entry: largest rows_loaded/rows_fetched, then val_precision, then latest timestamp
    const best = [...entries].sort((a, b) => {
      const rowsA = (a.rows_loaded ?? a.rows_fetched) ?? 0;
      const rowsB = (b.rows_loaded ?? b.rows_fetched) ?? 0;
      if (rowsB !== rowsA) return rowsB - rowsA;
      const precA = a.val_precision ?? 0;
      const precB = b.val_precision ?? 0;
      if (precB !== precA) return precB - precA;
      return (b.timestamp ?? '').localeCompare(a.timestamp ?? '');
    })[0];

    // Build threshold map from recognized experiment fields
    const thresholds: Record<string, number> = {};
    for (const [field, thresholdKey] of Object.entries(EXPERIMENT_FIELD_MAP)) {
      const val = best[field];
      if (typeof val === 'number' && isFinite(val)) {
        thresholds[thresholdKey] = val;
      }
    }
    // Also pass through any keys that already match threshold names directly
    for (const [key, val] of Object.entries(best)) {
      if (key in THRESHOLD_DEFAULTS && typeof val === 'number' && isFinite(val as number)) {
        thresholds[key] = val as number;
      }
    }

    const meta: ExperimentSummary = {
      experimentName: best.experiment ?? 'unknown',
      datasetSize: (best.rows_loaded ?? best.rows_fetched) ?? 0,
      rugRate: best.rug_rate ?? null,
      valPrecision: best.val_precision ?? null,
      profitFactor: best.profit_factor ?? null,
      selectedTimestamp: best.timestamp ?? null,
      totalEntries: entries.length,
    };

    return { thresholds, meta };
  }

  // ── Flat object (original format) ────────────────────────────────────────
  const thresholds: Record<string, number> = {};
  for (const [key, val] of Object.entries(input)) {
    if (typeof val === 'number' && isFinite(val)) {
      // Direct pass-through for keys that already match threshold names
      thresholds[key] = val;
    }
  }
  return { thresholds, meta: null };
}

/** Save the parsed agent JSON to localStorage */
export function saveResearchConfig(raw: Record<string, number>, version = 'imported'): void {
  const config: ResearchConfig = {
    importedAt: new Date().toISOString(),
    version,
    raw,
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
}

/** Load the current research config (null if never imported) */
export function loadResearchConfig(): ResearchConfig | null {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (!stored) return null;
    return JSON.parse(stored) as ResearchConfig;
  } catch {
    return null;
  }
}

/** Clear the imported config and revert to hardcoded defaults */
export function clearResearchConfig(): void {
  localStorage.removeItem(STORAGE_KEY);
}

/**
 * Get a threshold value from the imported research config.
 * Falls back to `defaultValue` if no config has been imported or the key is missing.
 *
 * Usage in heuristics.ts:
 *   const threshold = getThreshold('cluster_concentration_threshold', 0.35);
 */
export function getThreshold(key: string, defaultValue: number): number {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (!stored) return defaultValue;
    const config = JSON.parse(stored) as ResearchConfig;
    const val = config.raw[key];
    return typeof val === 'number' && isFinite(val) ? val : defaultValue;
  } catch {
    return defaultValue;
  }
}

/** Default threshold values — used for preview display */
export const THRESHOLD_DEFAULTS: Record<string, number> = {
  cluster_concentration_threshold: 0.35,
  launch_velocity_threshold: 1400,
  dev_exit_threshold: 0.7,
};
