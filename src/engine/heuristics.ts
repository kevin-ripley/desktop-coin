import type { EngineFeatures, RiskFlag } from './types';
import { getThreshold } from './researchConfig';

export function applyRugHeuristics(feats: EngineFeatures): RiskFlag[] {
  const flags: RiskFlag[] = [];

  // ── Structural authority flags ──────────────────────────────────────────

  if (feats.mintAuthorityActive === true) {
    flags.push({
      code: 'MINT_AUTH_ACTIVE',
      label: 'Mint authority still active',
      severity: 'high',
      details: 'Dev can mint unlimited new tokens and dump them — a classic Solana rug pattern.',
    });
  }

  if (feats.freezeAuthorityActive === true) {
    flags.push({
      code: 'FREEZE_AUTH_ACTIVE',
      label: 'Freeze authority still active',
      severity: 'medium',
      details: 'Active freeze authority can be abused to restrict transfers or lock holders out.',
    });
  }

  if (feats.lpLocked === false && feats.lpOwnedByDev === true) {
    flags.push({
      code: 'LP_DEV_CONTROLLED',
      label: 'Liquidity pool tokens controlled by dev',
      severity: 'critical',
      details: 'Developer can remove all liquidity at any time — the most common LP rug pattern.',
    });
  }

  // ── Holder concentration ────────────────────────────────────────────────

  if (feats.top10HolderPct !== null && feats.top10HolderPct > 60) {
    flags.push({
      code: 'TOP10_CONCENTRATED',
      label: 'Highly concentrated holder base',
      severity: 'high',
      details: `Top 10 wallets control ${feats.top10HolderPct.toFixed(1)}% of supply — concentrated dumps are likely.`,
    });
  } else if (feats.top10HolderPct !== null && feats.top10HolderPct > 40) {
    flags.push({
      code: 'TOP10_ELEVATED',
      label: 'Elevated whale concentration',
      severity: 'medium',
      details: `Top 10 wallets hold ${feats.top10HolderPct.toFixed(1)}% of supply — above healthy levels, monitor for dump events.`,
    });
  }

  if (feats.devHoldPct !== null && feats.devHoldPct > 25) {
    flags.push({
      code: 'DEV_HOLD_HIGH',
      label: 'Very large dev / insider holdings',
      severity: 'high',
      details: `Dev-associated wallets hold ${feats.devHoldPct.toFixed(1)}% of supply — extreme exit risk on any volume spike.`,
    });
  } else if (feats.devHoldPct !== null && feats.devHoldPct > 10) {
    flags.push({
      code: 'DEV_HOLD_ELEVATED',
      label: 'Elevated dev / insider holdings',
      severity: 'medium',
      details: `Dev-associated wallets hold ${feats.devHoldPct.toFixed(1)}% of supply. Watch for sell pressure into pumps.`,
    });
  }

  // ── Dev dumping behavior ─────────────────────────────────────────────────

  if (feats.devDumpPct24h !== null && feats.devDumpPct24h > 15) {
    flags.push({
      code: 'DEV_DUMPING',
      label: 'Developer / insiders actively dumping',
      severity: 'high',
      details: `Dev wallets sold ~${feats.devDumpPct24h.toFixed(1)}% of supply in 24h — a common exit pattern.`,
    });
  }

  // ── Liquidity dynamics ───────────────────────────────────────────────────

  if (feats.liquidityRemovedPct24h !== null && feats.liquidityRemovedPct24h > 40) {
    flags.push({
      code: 'RAPID_LP_WITHDRAWAL',
      label: 'Rapid liquidity withdrawal',
      severity: 'critical',
      details: `~${feats.liquidityRemovedPct24h.toFixed(1)}% of liquidity removed in 24h — strong LP rug signal.`,
    });
  }

  // ── Volume manipulation ──────────────────────────────────────────────────

  if (feats.holderCount !== null && feats.holderCount < 50) {
    flags.push({
      code: 'LOW_HOLDER_COUNT',
      label: 'Very few unique holders',
      severity: 'medium',
      details: `Only ${feats.holderCount} unique holders — token distribution is dangerously narrow. A few exits will collapse price.`,
    });
  }

  if (feats.botVolumeRatio !== null && feats.botVolumeRatio > 0.85) {
    // Extreme case: near-total sniper/bot dominance
    flags.push({
      code: 'SNIPER_DOMINATED',
      label: 'Sniper / bot dominated volume',
      severity: 'high',
      details: `${(feats.botVolumeRatio * 100).toFixed(0)}% of volume is bots or snipers — near-zero organic demand.`,
    });
  } else if (feats.botVolumeRatio !== null && feats.botVolumeRatio > 0.7) {
    flags.push({
      code: 'BOT_DOMINATED_VOLUME',
      label: 'Volume appears bot-dominated',
      severity: 'medium',
      details: 'Trade patterns suggest heavy wash-trading or bots, which can fake organic demand before a dump.',
    });
  }

  // ── Price behavior ───────────────────────────────────────────────────────

  if (
    feats.timeToAthMinutes !== null &&
    feats.timeToAthMinutes < 10 &&
    feats.maxDrawdown1h !== null &&
    feats.maxDrawdown1h < -70
  ) {
    flags.push({
      code: 'FLASH_PUMP_DUMP',
      label: 'Very short-lived pump followed by deep dump',
      severity: 'high',
      details: 'Price spiked then crashed within minutes — a classic farm-and-dump launch pattern.',
    });
  }

  // ── Social / metadata quality ────────────────────────────────────────────

  if (!feats.hasTwitter && !feats.hasTelegram && !feats.hasWebsite) {
    flags.push({
      code: 'NO_SOCIAL_PRESENCE',
      label: 'No social links or website',
      severity: 'low',
      details: 'No community channels or website linked. May be legitimate but reduces accountability.',
    });
  }

  // ── Graduation / bonding curve signals ───────────────────────────────────
  // A coin still on the bonding curve (not graduated) has limited on-chain risk
  // visibility since LP hasn't been created yet — flag data incompleteness.
  if (!feats.isGraduated && feats.ageMinutes > 30) {
    const severity = feats.ageMinutes > 90 ? 'high' : 'medium';
    flags.push({
      code: 'STALLED_ON_BONDING_CURVE',
      label: feats.ageMinutes > 90 ? 'Over 90 min old, still on bonding curve' : 'Over 30 min old, still on bonding curve',
      severity,
      details: `${Math.round(feats.ageMinutes)} min old and has not graduated to Raydium — organic demand is likely exhausted.`,
    });
  }

  // ── Repeat launch detection ───────────────────────────────────────────────
  // Prior token with same symbol that previously reached >$100k market cap
  // is a strong indicator of serial pump-and-dump behavior.
  if (feats.priorLaunchMaxMcap !== null && feats.priorLaunchMaxMcap > 100_000) {
    flags.push({
      code: 'REPEAT_LAUNCH_PUMPED',
      label: 'Same symbol previously reached >$100k market cap',
      severity: 'high',
      details: `A prior token with this symbol peaked at ~$${(feats.priorLaunchMaxMcap / 1000).toFixed(0)}k. Serial re-launches of the same name are a common pump-and-dump pattern.`,
    });
  } else if (feats.priorLaunchMaxMcap !== null && feats.priorLaunchMaxMcap > 10_000) {
    flags.push({
      code: 'REPEAT_LAUNCH',
      label: 'Same symbol launched before',
      severity: 'low',
      details: `A prior token with this symbol reached ~$${(feats.priorLaunchMaxMcap / 1000).toFixed(0)}k. This name has been used before — do additional research on the team's history.`,
    });
  }

  // ── Research-derived signals (from AI agent output) ──────────────────────

  // Cluster Concentration: shadow wallets controlling a disproportionate share of supply.
  // Distinct from devHoldPct — catches coordinated wallets that aren't obviously the dev.
  const clusterThreshold = getThreshold('cluster_concentration_threshold', 0.35);
  if (feats.clusterConcentration !== null && feats.clusterConcentration > clusterThreshold) {
    flags.push({
      code: 'CLUSTER_CONCENTRATED',
      label: 'Shadow wallet cluster detected',
      severity: 'high',
      details: `${(feats.clusterConcentration * 100).toFixed(1)}% of supply is held by a coordinated early-buyer cluster — coordinated dump risk beyond just the dev wallet.`,
    });
  }

  // Launch Velocity: unusually fast MC growth per unique wallet during bonding curve.
  // High velocity = sniper/shill pump, not organic demand.
  const velocityThreshold = getThreshold('launch_velocity_threshold', 1400);
  if (feats.launchVelocityScore !== null && feats.launchVelocityScore > velocityThreshold) {
    flags.push({
      code: 'HIGH_LAUNCH_VELOCITY',
      label: 'Abnormally fast bonding curve velocity',
      severity: 'medium',
      details: `Market cap grew at ~$${Math.round(feats.launchVelocityScore).toLocaleString()}/min in early launch — suggests coordinated sniping, not organic accumulation.`,
    });
  }

  // Dev Exit Signal: sell pressure weighted by price drawdown.
  // Wakes up the dormant DEV_DUMPING flag using DexScreener buy/sell data as proxy.
  const devExitThreshold = getThreshold('dev_exit_threshold', 0.7);
  if (
    feats.devExitScore !== null &&
    feats.devExitScore > devExitThreshold &&
    feats.maxDrawdown1h !== null &&
    feats.maxDrawdown1h < -20
  ) {
    flags.push({
      code: 'DEV_EXIT_SIGNAL',
      label: 'Insider exit pattern detected',
      severity: 'high',
      details: `High sell pressure (exit score ${(feats.devExitScore * 100).toFixed(0)}%) combined with ${feats.maxDrawdown1h.toFixed(1)}% drawdown — consistent with coordinated insider exit.`,
    });
  }

  // HIGH_VOLATILITY_1H — extreme price swings suggest wash trading or pump-and-dump cycle
  if (feats.volatility1h !== null && feats.volatility1h > 60) {
    flags.push({
      code: 'HIGH_VOLATILITY_1H',
      label: 'Extreme 1h price volatility',
      severity: 'medium',
      details: `Log-return std dev is ${feats.volatility1h.toFixed(1)}% — abnormally high price swings consistent with manipulation or wash trading.`,
    });
  }

  return flags;
}
