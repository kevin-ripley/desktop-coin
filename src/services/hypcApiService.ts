/**
 * hypcApiService.ts
 * -----------------
 * Frontend API client for the Hype Sentiment Engine (/api/hype/*).
 *
 * Mirrors the pattern of sniperApiService.ts:
 *   - _get/_post helpers, 8s timeout, null on error
 *   - All public functions return null/undefined on failure
 *   - No throwing — callers treat null as "not available"
 */

const BACKEND_BASE = 'http://localhost:8000';

// ── Types ────────────────────────────────────────────────────────────────────

export type HypeGrade = 'S' | 'A' | 'B' | 'C' | 'D';

export interface HypeDetail {
  metadata?: {
    quality_score?: number;
    template_similarity?: number;
    image_phash?: string | null;
    flags?: string[];
  };
  dev?: {
    sol_balance?: number;
    total_launches?: number;
    graduated_count?: number;
    rug_count?: number;
    wallet_age_days?: number;
    cached?: boolean;
  };
  telegram?: {
    handle?: string;
    member_count?: number;
    pre_launch_hours?: number;
    recent_posts_1h?: number;
    reason?: string;
    cached?: boolean;
  };
  velocity?: {
    unique_buyers?: number;
    total_trades?: number;
    diversity_ratio?: number;
    time_to_10_buyers_sec?: number;
    sol_per_min?: number;
    reason?: string;
  };
}

export interface HypeResult {
  mint:              string;
  hype_score:        number;       // 0-100
  hype_grade:        HypeGrade;
  meta_score:        number;       // 0-10
  dev_score:         number;       // 0-10
  community_score:   number;       // 0-10
  velocity_score:    number;       // 0-10
  ollama_type:       string;       // 'organic' | 'coordinated' | 'scam' | ''
  ollama_confidence: number;       // 0-10
  flags:             string[];     // fired flag codes
  computed_at:       number;       // unix ms
  outcome:           string;       // 'unknown' | 'rugged' | ...
  detail?:           HypeDetail;
}

export interface AnalyzeRequest {
  mint:        string;
  name?:       string;
  symbol?:     string;
  description?: string;
  image_url?:  string;
  website?:    string;
  telegram?:   string;
  dev_pubkey?: string;
  created_ts?: number;  // unix ms
}

export interface DevCard {
  pubkey:          string;
  sol_balance:     number;
  total_launches:  number;
  graduated_count: number;
  rug_count:       number;
  wallet_age_days: number;
  score:           number;
  tokens: { mint: string; outcome: string; launch_ts: number }[];
}

// ── HTTP helpers ─────────────────────────────────────────────────────────────

async function _get<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(`${BACKEND_BASE}${path}`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    // Backend returns {} for "not found" — treat empty object as null
    if (typeof data === 'object' && data !== null && Object.keys(data).length === 0) return null;
    return data as T;
  } catch {
    return null;
  }
}

async function _post<T>(path: string, body: unknown): Promise<T | null> {
  try {
    const res = await fetch(`${BACKEND_BASE}${path}`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(body),
      signal:  AbortSignal.timeout(10_000),   // analysis can take up to ~1s
    });
    if (!res.ok) return null;
    return res.json() as Promise<T>;
  } catch {
    return null;
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/** Get cached hype score for a mint. Returns null if not yet computed. */
export async function getHypeScore(mint: string): Promise<HypeResult | null> {
  return _get<HypeResult>(`/api/hype/score/${mint}`);
}

/**
 * Trigger full hype analysis for a token.
 * Runs all 4 dimensions + optional Ollama. Typically < 1s.
 * Returns the completed HypeResult.
 */
export async function analyzeHype(req: AnalyzeRequest): Promise<HypeResult | null> {
  return _post<HypeResult>('/api/hype/analyze', {
    mint:        req.mint,
    name:        req.name        ?? '',
    symbol:      req.symbol      ?? '',
    description: req.description ?? '',
    image_url:   req.image_url   ?? '',
    website:     req.website     ?? '',
    telegram:    req.telegram    ?? '',
    dev_pubkey:  req.dev_pubkey  ?? '',
    created_ts:  req.created_ts  ?? 0,
  });
}

/** Record a confirmed outcome for a token (feeds dev reputation + rug template DB). */
export async function recordHypeOutcome(
  mint:        string,
  outcome:     'rugged' | 'collapsed' | 'held' | 'pumped',
  dev_pubkey?: string,
  description?: string,
): Promise<void> {
  await _post('/api/hype/outcome', {
    mint, outcome,
    dev_pubkey:  dev_pubkey  ?? '',
    description: description ?? '',
  });
}

/** Get dev wallet reputation card for a pubkey. */
export async function getDevCard(pubkey: string): Promise<DevCard | null> {
  return _get<DevCard>(`/api/hype/dev/${pubkey}`);
}

/**
 * Forward a single trade event to the velocity tracker.
 * Fire-and-forget — 1s timeout, silent on failure.
 */
export function forwardTradeEvent(
  mint:          string,
  traderPubkey:  string,
  vSolInCurve:   number,
  tsMs?:         number,
): void {
  fetch(`${BACKEND_BASE}/api/hype/trade`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({
      mint,
      trader_pubkey:  traderPubkey,
      v_sol_in_curve: vSolInCurve,
      ts_ms:          tsMs ?? Date.now(),
    }),
    signal: AbortSignal.timeout(1_000),
  }).catch(() => undefined);   // silent — velocity data is optional
}

/** Check if the hype feed (Helius + pumpportal) is alive. */
export async function getHypeFeedStatus(): Promise<{
  helius_active: boolean;
  pumpportal_active: boolean;
  subscriber_count: number;
  helius_key_set: boolean;
} | null> {
  return _get('/api/hype/feed/status');
}
