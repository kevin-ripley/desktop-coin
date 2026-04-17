# DesktopCoin — Project Brief for Claude

> Read this file first at the start of every session.
> Keep it up to date as features are built.
> For deep implementation detail, see `ARCHITECTURE.md`.
> This is a Solana trading terminal with Python backend and TypeScript frontend. Key APIs: Jupiter (swaps), Helius (RPC), CoinGecko (prices). Devnet has limited support — pump.fun features only work on mainnet.

---

## What This App Is

A desktop Solana memecoin scanner and AI risk analyzer. It watches pump.fun token launches in real time, scores each coin using an on-chain rule-based engine, lets users look up any token by contract address, records outcomes to train the model, and imports real trading history from Axiom CSV or on-chain wallet scan so the AI can learn from actual P&L.

**Stack:** Vite + React + TypeScript + Tailwind CSS (frontend) + FastAPI + XGBoost + SQLite (optional ML backend). Frontend outputs a single HTML file via `vite-plugin-singlefile`.

---

## File Paths & Artifacts
When saving/loading ML models or any file artifacts, always verify the exact path the consuming code reads from before writing. Check imports and config for the canonical path.

---

## Current State (as of 2026-03-18, last updated 2026-03-23)

### Working Features

| Feature | Status | Key Files |
|---------|--------|-----------|
| Live pump.fun token feed | ✅ | `src/hooks/usePumpFunCoins.ts`, `src/services/pumpFunService.ts` |
| Live trade event subscription (volume5m, price, priceHistory) | ✅ | `src/services/pumpFunService.ts` |
| SOL price (CoinGecko) | ✅ | `src/services/pumpFunService.ts` → `fetchSolPrice()` |
| Token metadata (IPFS/Arweave, CORS-safe whitelist) | ✅ | `src/services/pumpFunService.ts` → `fetchTokenMetadata()` |
| AI risk scoring engine (17 heuristic flags, 3 independent probability scores) | ✅ | `src/engine/` (10 files) |
| Adaptive learned weights (per-flag rug-rate multipliers) | ✅ | `src/engine/learner.ts` |
| HIGH CONFIDENCE / ALL COINS filter toggle (4-gate filter) | ✅ | `src/App.tsx` → `showAllCoins` state |
| Risk score badge on each live coin (R##) | ✅ | `src/App.tsx` scanner list |
| Coin Analysis tab (full-width, main panel) | ✅ | `src/App.tsx` `analysis` tab |
| Full AI analysis panel | ✅ | `src/components/RiskAnalysisPanel.tsx` |
| On-chain metrics (Dev Hold, Top 10 from Helius RPC) | ✅ | `src/hooks/useRiskAnalysis.ts` |
| Outcome recording (RUGGED / COLLAPSED / HELD / PUMPED) | ✅ | `src/components/RiskAnalysisPanel.tsx` + `src/engine/feedback.ts` |
| Model correctness indicator (✓ / ✗) | ✅ | `src/engine/feedback.ts` → `wasModelCorrect()` |
| AI Lab tab — version, per-flag reliability bars, retrain | ✅ | `src/App.tsx` AI tab |
| Export training data (JSON download) | ✅ | `src/App.tsx` AI Lab |
| CA search / paste lookup | ✅ | `src/services/tokenLookupService.ts` |
| On-chain enrichment via Helius (holder count, mint auth, top-10) | ✅ | `src/engine/onChain.ts`, `src/services/heliusService.ts` |
| Holder count uses showZeroBalance:false (no inflated counts) | ✅ | `src/services/heliusService.ts` → `getTokenHolderCount()` |
| DexScreener enrichment (drawdown, botVolumeRatio, marketCap, multi-tf) | ✅ | `src/services/dexScreenerService.ts` |
| LP lock verification (Raydium AMM V4 pool parse) | ✅ | `src/services/raydiumService.ts` |
| Dev wallet clustering (early buyer wallets vs holder list) | ✅ | `src/engine/onChain.ts` → `getEarlyBuyerWallets()` |
| Birdeye token analytics (holderGrowth24h, holderCount fallback) | ✅ | `src/services/birdeyeService.ts` |
| Chart-based technical analysis (RSI-5, EMA 25/75, momentum, volume) | ✅ | `src/engine/technicals.ts` → `analyzeTechnicals()` |
| AI Trading Mindset (GREEN/RED/STANDBY/LIQUIDITY_GAP, 3-step hierarchy) | ✅ | `src/engine/technicals.ts` → `applyTradingMindset()` |
| Trade Suggestion Panel (Mindset signal, 1:2 RR SL/TP, MC-based targets) | ✅ | `src/components/TradeSuggestionPanel.tsx` |
| Price history chart from DexScreener % changes (CA paste fix) | ✅ | `src/services/tokenLookupService.ts` → `buildPriceHistoryFromChanges()` |
| Scanner improvements (age timer, volume badge, social dots, risk borders) | ✅ | `src/App.tsx` |
| 15-second DexScreener MC refresh + manual refresh button | ✅ | `src/hooks/usePumpFunCoins.ts` → `refreshFromDex()` |
| Live price sync in analysis panel (selectedCoin tracks coins[] updates) | ✅ | `src/App.tsx` useEffect sync |
| Price display formatting (no scientific notation) | ✅ | `src/App.tsx` → `fmtPrice()` |
| Portfolio tab with open positions, P&L, Close Position button | ✅ | `src/App.tsx` portfolio tab |
| Axiom CSV trade import (flexible column parser) | ✅ | `src/services/tradeImportService.ts` + `src/components/TradeImportModal.tsx` |
| Wallet scan trade import (Helius Enhanced Transactions API) | ✅ | `src/services/tradeImportService.ts` → `fetchWalletTrades()` |
| Wallet scan parses pump.fun (nativeTransfers/tokenTransfers) + Jupiter (events.swap) | ✅ | `src/services/tradeImportService.ts` |
| AI learning from imported trades (P&L → OutcomeLabel → feedback store) | ✅ | `src/services/tradeImportService.ts` → `syncTradesToFeedback()` |
| Trade Coach — mistake classification + post-exit enrichment + coaching | ✅ | `backend/services/trade_coach_service.py`, `src/components/TradeCoachPanel.tsx` |
| FastAPI ML backend (XGBoost, SQLite, feature storage, retrain API) | ✅ | `backend/` |
| Backend ML blending (60/40 → 80/20 ML/rules as samples grow) | ✅ | `src/hooks/useRiskAnalysis.ts` → `blendWithML()` |
| Each of 3 scores blended independently (collapse not derived from overall) | ✅ | `src/hooks/useRiskAnalysis.ts` |
| Feedback sync to backend | ✅ | `src/services/backendService.ts` → `reportAnalysisToBackend()` |
| Auto-trainer backend sync | ✅ | `src/engine/autoTrainer.ts` |
| ML Backend panel in AI Lab | ✅ | `src/App.tsx` AI Lab tab |
| Optional Ollama LLM enhancement | ✅ | `src/engine/explain.ts` → `enrichWithOllama()` |
| bespoke-minicheck LLM fact-checking (filters hallucinated claims) | ✅ | `src/engine/factCheck.ts` |
| Phantom wallet connect | ✅ | `src/solana/WalletContext.tsx`, `src/components/HeaderWallet.tsx` |
| SOL balance display | ✅ | `src/components/RealBalancePanel.tsx` |
| Simulation buy / SL / TP | ✅ | `src/App.tsx` → `handleQuickBuy()` |
| Training dataset (localStorage, 500-entry rolling window) | ✅ | `src/engine/feedback.ts` |
| Jupiter bot — cross-DEX spread strategy (Raydium↔Orca, pump.fun token feed) | ✅ | `src/services/jupiterBotService.ts`, `backend/services/bot_service.py` |
| Jupiter bot — LST arbitrage strategy (jitoSOL, mSOL, bSOL, jupSOL, INF) | ✅ | `src/services/lstArbitrageService.ts` |
| Jupiter bot — strategy selector UI (crossdex / lst / roundtrip) | ✅ | `src/components/JupiterBotPage.tsx` |
| Jupiter bot — live pump.fun target push (PATCH /api/bot/targets) | ✅ | `src/services/botApiService.ts`, `backend/routers/bot.py` |
| Jupiter bot — profit sweep to CUMULITIVE_WALLET on stop | ✅ | `backend/services/bot_service.py` → `sweep_profit_to_cumulative()` |
| Jupiter bot — diagnostic log panel (500-entry rolling, level filter, DEBUG toggle) | ✅ | `backend/services/bot_service.py` → `_log()`, `GET /api/bot/logs`, `src/components/JupiterBotPage.tsx` |
| Jupiter bot — parallel target scanning (flat ~200ms per cycle regardless of count) | ✅ | `backend/services/bot_service.py` → `_crossdex_scan()` parallel gather |
| Jupiter bot — accurate fee drag calculation (priority_fee × 2 + 10k base) | ✅ | `backend/services/bot_service.py` → `_compute_fee_drag_pct()` |
| Jupiter bot — on-chain failure vs timeout distinction in confirmation | ✅ | `backend/services/bot_rpc.py` → `confirm_signature()` returns `(success, timed_out)` |
| Jupiter bot — exception safety (no unhandled error kills uvicorn worker) | ✅ | `backend/services/bot_service.py` try/except + `return_exceptions=True` |
| Backend offline banner debounced (2 consecutive failures before showing) | ✅ | `src/components/JupiterBotPage.tsx` `failStreak` counter |
| Side-panel auto-bot permanently paper-only (IS_LIVE hardcoded false) | ✅ | `src/hooks/useBotEngine.ts` |
| **Sniper bot — ultra-fast snipe mode (Snipe button)** | ✅ | `backend/services/sniper_service.py` → `_snipe_buy()`, `_run_snipe_feed()` |
| Sniper — Jito bundle integration (dual submit: Jito + RPC race) | ✅ | `backend/services/jito_service.py` |
| Sniper — processed commitment detection (saves 400-800ms) | ✅ | `backend/services/pump_feed.py` → `"processed"` commitment |
| Sniper — snipe channel (lightweight SnipeEvent queue) | ✅ | `backend/services/pump_feed.py` → `subscribe_snipe()`, `_broadcast_snipe()` |
| Sniper — 12-point safety scoring (pump.fun-aware) | ✅ | `backend/services/sniper_service.py` → `_fast_safety_check()` |
| Sniper — dynamic priority fees (90th percentile for sniping) | ✅ | `backend/services/bot_rpc.py` → `get_dynamic_priority_fee()` |
| Sniper — Jupiter quote retry (3 retries × 2s for TOKEN_NOT_TRADABLE) | ✅ | `backend/services/sniper_service.py` → `_snipe_buy()` retry loop |
| Sniper — honeypot check (reverse Jupiter quote, skipped for <30s tokens) | ✅ | `backend/services/sniper_service.py` → `_honeypot_check()` |
| Sniper — pump.fun only filter (all modes via `pump_fun_only` config) | ✅ | `backend/services/sniper_service.py` → `_evaluate_candidates()` |
| Sniper — MC-based sell target (`target_mc_usd` config) | ✅ | `backend/services/sniper_service.py` → `_manage_positions()` |
| Sniper — configurable MC entry window in snipe mode | ✅ | `backend/services/sniper_service.py` → `_passes_debug_sanity()` |
| Sniper — DexScreener backend token discovery feed (45s poll) | ✅ | `backend/services/dex_discovery.py`, `sniper_service.py` → `_run_discovery_feed()` |
| Sniper — mature filter requires upward momentum (5m AND h1 positive) | ✅ | `backend/services/sniper_service.py` → `_passes_mature_filter()` |
| Sniper — wallet reconciliation (sync on-chain holdings with positions) | ✅ | `backend/services/sniper_service.py` → `sync_wallet_positions()` |
| Sniper — per-position Sell button (live Jupiter sell or paper cleanup) | ✅ | `src/components/SniperBotPage.tsx`, `backend/services/sniper_service.py` → `sell_token_by_mint()` |
| Sniper — live price refresh on status poll (DexScreener batch) | ✅ | `backend/services/sniper_service.py` → `refresh_position_prices()` |
| Sniper — dust filter (skip tokens with ui_amount < 0.001) | ✅ | `backend/services/sniper_service.py` → `sync_wallet_positions()` |
| Sniper — snipe mode UI (purple Snipe button, config panel, latency stats) | ✅ | `src/components/SniperBotPage.tsx` |
| Quiet access logs (suppress noisy polling endpoints in terminal) | ✅ | `backend/main.py` → `_QuietAccessFilter` |
| Strategy Lab — paper backtest with configurable params + slippage/fees | ✅ | `backend/services/backtest_service.py` |
| Strategy Lab — equity curve chart with buy-and-hold baseline | ✅ | `src/components/StrategyLabPage.tsx` |
| Strategy Lab — AI optimizer with code validation + error feedback | ✅ | `backend/services/strategy_service.py` |
| Strategy Lab — best-strategy tracking + configurable target | ✅ | `backend/services/strategy_service.py` |
| Strategy Lab — strategy versioning (archive + restore) | ✅ | `backend/services/strategy_service.py`, `strategy/versions/` |
| Strategy Lab — walk-forward split backtest (in-sample / out-of-sample) | ✅ | `backend/services/backtest_service.py` → `run_backtest_split()` |
| Strategy Lab — auto-populate tokens from imported trades | ✅ | `src/components/StrategyLabPage.tsx` |
| Jupiter quote log noise suppressed (TOKEN_NOT_TRADABLE, NO_ROUTES_FOUND) | ✅ | `backend/services/bot_jupiter.py` |
| Trade event 422 fix (optional v_sol_in_curve for graduated tokens) | ✅ | `backend/routers/hype.py`, `src/hooks/usePumpFunCoins.ts` |

---

## How the Learning Works

### Layer 1 — Rules + Adaptive Weights (always active)
1. Analyze a coin → `logAnalysis()` stores result including `flagCodes[]`
2. Record outcome (RUGGED / COLLAPSED / HELD / PUMPED) → `recordOutcome()` → auto-calls `trainModel()`
3. `trainModel()` computes per-flag `rugRate = bad_outcomes / total_appearances`
4. `learnedMultiplier = clamp(rugRate / overallBadRate, 0.1, 3.0)` — reliable rug predictors get up to 3×
5. `getSimilarityBoost()` adds up to +20 confidence when flag patterns match historical cases
6. Version upgrades: `1.0.0-rules` → `1.1.0-trained-{N}` at 5+ labeled outcomes

### Layer 2 — XGBoost ML (requires backend)
- Frontend syncs labeled feedback to `POST /api/feedback` on startup
- `POST /api/model/train` triggers XGBoost training (requires ≥20 labeled samples)
- `POST /api/predict` returns ML probability; frontend blends 60% ML / 40% rules → 80%/20% at 200+ samples
- Each of the 3 scores (rug/collapse/sustain) is blended independently — collapse is NOT recalculated from blendedRisk

### Layer 3 — Imported Trade Learning
- Import Axiom CSV or scan wallet via Helius → parse buys/sells → FIFO match → compute P&L
- P&L % mapped to `OutcomeLabel` — see outcome definitions below
- `syncTradesToFeedback()` calls `recordOutcome()` for each closed trade → triggers retrain

### Outcome Label Definitions

| Label | Meaning | P&L threshold | Auto-trainer (2h+ price check) |
|-------|---------|---------------|-------------------------------|
| **rugged** | Intentional malicious exit — LP pulled, dev dumped tokens, near-total loss | < −85% | liq < $50 AND price < −85% |
| **collapsed** | Organic death — faded, abandoned, nobody trading | −85% to −40% | vol < $300 OR price < −50% with low volume |
| **held** | Coin survived, maintaining solid MC — stable to moderate gains. Normal "success" outcome. | −40% to +150% | MC > $8k AND vol > $300 |
| **pumped** | Rare — consistently and constantly exploding higher in MC. High bar by design. | > +150% | MC > $500k AND vol > $30k AND still appreciating |

**Key distinction:** `rugged` = someone did it to you. `collapsed` = it just died. `held` and `pumped` are both positive outcomes — `held` means the coin is alive and solid, `pumped` means it's genuinely exploding (uncommon).

---

## AI Engine — Heuristic Flags (heuristics.ts)

17 flags across severity tiers. Order matters for tiered flags — higher severity checked first.
Flags that never had data (`devDumpPct24h`, `liquidityRemovedPct24h`) stay dormant until a data source populates them.

| Code | Severity | Trigger |
|------|----------|---------|
| `MINT_AUTH_ACTIVE` | high | mint authority not revoked |
| `FREEZE_AUTH_ACTIVE` | medium | freeze authority active |
| `LP_DEV_CONTROLLED` | critical | LP not locked AND owned by dev |
| `TOP10_CONCENTRATED` | high | top-10 holders > 60% |
| `TOP10_ELEVATED` | medium | top-10 holders 40–60% |
| `DEV_HOLD_HIGH` | high | dev holds > 25% |
| `DEV_HOLD_ELEVATED` | medium | dev holds 10–25% |
| `DEV_DUMPING` | high | devDumpPct24h > 15% (dormant — no data source yet) |
| `RAPID_LP_WITHDRAWAL` | critical | liquidityRemovedPct24h > 40% (dormant) |
| `LOW_HOLDER_COUNT` | medium | holderCount < 50 |
| `SNIPER_DOMINATED` | high | botVolumeRatio > 85% (checked before BOT_DOMINATED_VOLUME) |
| `BOT_DOMINATED_VOLUME` | medium | botVolumeRatio 70–85% |
| `FLASH_PUMP_DUMP` | high | ATH within 10 min AND drawdown > −70% |
| `NO_SOCIAL_PRESENCE` | low | no Twitter, Telegram, or website |
| `STALLED_ON_BONDING_CURVE` | medium/high | not graduated at 30 min (medium) / 90 min (high) |
| `REPEAT_LAUNCH_PUMPED` | high | same symbol previously > $100k MC |
| `REPEAT_LAUNCH` | low | same symbol previously > $10k MC |

---

## AI Engine — Score Architecture (scorer.ts)

Three independent probability scores (not derived from each other):

- **Rug Prob** — intentional exit signals: mint auth, freeze auth, LP not locked, LP dev-owned, high dev hold, prior rug launch. Reduced by verifiable safety signals.
- **Collapse Risk** — organic dump signals: bot volume, low holders, sniper domination, whale concentration, no socials, max drawdown, weak buy pressure. Reduced by graduation, holder count, strong buys.
- **Sustainability** — positive signal accumulation: LP locked, mint revoked, graduated, king-of-hill, healthy distribution, low dev hold, active socials, strong buy pressure, DexScreener boost.

`overallRisk` base = 50 + riskFromFlags + agePenalty + mcPenalty − positiveReduction
- MC < $5K + not graduated → +10 mcPenalty
- holderGrowth24h > 20% in 24h → up to +8 positiveReduction bonus

`blendWithML()` in `useRiskAnalysis.ts` blends each score independently — collapse is NOT recalculated from blendedRisk (was a bug, now fixed).

---

## AI Trading Mindset (technicals.ts)

`applyTradingMindset(priceHistory, features, currentMcap)` implements a strict 3-step entry hierarchy.

### Signal States
| Signal | Meaning |
|--------|---------|
| `GREEN` | All 3 steps pass — buy opportunity. SL/TP levels provided at 1:2 RR. |
| `RED` | Step 3 failed — price below EMA 25. Setup exists but no entry yet. |
| `STANDBY` | Step 1 or 2 not met — macro trend invalid or no mean reversion setup. |
| `LIQUIDITY_GAP` | Gate failed — volume draining or spread proxy > 1.5%. Do not trade. |

### Step Hierarchy (strict order)
1. **Liquidity Gate** — fires first: `volumeH1 / (volumeH6 / 6) < 0.6` OR last-5-price spread > 1.5%
2. **Step 1 — Macro Trend**: EMA 25 > EMA 75 AND EMA 25 slope is positive (compare vs 3–6 points earlier)
3. **Step 2 — Micro Setup**: RSI-5 dipped below 20 at some point in last 20 prices, AND current RSI > 25
4. **Step 3 — Entry Confirm**: current price > EMA 25

### GREEN Levels
- **SL**: lowest price of the previous 5 price points
- **TP**: currentPrice + 2 × (currentPrice − SL) — 1:2 risk-to-reward
- Both SL and TP converted to Market Cap for display
- Trailing note: shift to trailing stop if price closes below 1s EMA 25 after +3% profit

### Scanner Filter Usage
`checkMacroEMAStructure(priceHistory)` — lightweight export used by HIGH CONFIDENCE filter.
Returns `true` (bullish), `false` (bearish to exclude), `null` (< 10 pts → pass through).

---

## HIGH CONFIDENCE Scanner Filter (App.tsx)

4 gates — all must pass (unknown values pass through rather than exclude):

| Gate | Rule | Pass when unknown |
|------|------|------------------|
| Market Cap | `coin.mc >= $18,000` | — always required |
| Risk Score | `quickRiskScore < 60` | unscored coins pass |
| Macro EMA | EMA 25 > EMA 75 + positive slope | < 10 price points → pass |
| Dev Hold | `devHold ≤ 30%` | `devHold === -1` (not loaded) → pass |

---

## Technical Analysis (TradeSuggestionPanel)

Uses `analyzeTechnicals(priceHistory, features)` from `src/engine/technicals.ts`:
- **RSI-5** (Wilder smoothing, works with 2+ price points)
- **EMA 25 / EMA 75** (seeded from SMA, then exponential weighting)
- **Momentum trend** — normalizes m5/h1/h6 to per-hour rates, classifies as accelerating / decelerating / reversing / flat
- **Volume trend** — h1 vs baseline (h6 / 6); expanding / contracting / flat
- **Buy pressure** — h1 buys / (buys + sells) from DexScreener txns
- **Signal**: ENTRY (score ≥65) / WAIT (score ≥40) / AVOID (<40)
- Hard AVOID gates: RSI overbought, decelerating momentum + weak buys, volume contracting + sell dominance, **mint active + LP unlocked/dev-controlled (risk override)**

`TradeSuggestionPanel` now uses `applyTradingMindset()` as the **primary signal** (replaces old SignalBadge):
- Shows GREEN/RED/STANDBY/LIQUIDITY_GAP badge with 3-step checklist
- GREEN: SL MC / TP MC at 1:2 RR shown, extended targets TP1/2/3 active
- RED/STANDBY/LIQUIDITY_GAP: extended targets shown at 40% opacity as reference
- `analyzeTechnicals()` output still shown as secondary Technical Signals grid
- Only renders when risk < 55 AND confidence >= 30
- Trade levels expressed as **Market Cap** not token price (`$K` / `$M` format)

---

## Known Limitations

- `bundlePct` / `sniperHold` always `—` (requires specialized bundle detection service)
- `devHoldPct` is a heuristic (early-buyer wallet clustering) — improves with more data
- `devDumpPct24h` and `liquidityRemovedPct24h` are always `null` — `DEV_DUMPING` and `RAPID_LP_WITHDRAWAL` flags never fire (no data source populates them yet)
- LP lock verification only works for graduated coins with a Raydium pool address
- Birdeye API requires `VITE_BIRDEYE_API_KEY` — gracefully returns unchanged features if not set
- Solscan Pro `/account/defi/activities` requires upgraded plan (HTTP 401) — wallet scan uses Helius instead
- Helius wallet scan parses two formats: `events.swap` (Jupiter) and `nativeTransfers`/`tokenTransfers` (pump.fun). Other DEX formats may not be detected.
- Ollama `ERR_CONNECTION_REFUSED` in console is expected when not running — falls back to templates
- bespoke-minicheck `ERR_CONNECTION_REFUSED` is expected when Ollama not running — fact-check skipped, full LLM output used
- XGBoost backend requires ≥20 labeled outcomes to train
- 15s DexScreener refresh batches only the first 30 coins in the tracked list

---

## File Map

```
src/
  App.tsx                         Main app shell. Tabs: Scanner | Coin Analysis | Portfolio | My Trades | AI Lab
                                  fmtPrice() — USD price formatter (avoids scientific notation).
                                  selectedCoin syncs live with coins[] via useEffect.
                                  HIGH CONFIDENCE filter: 4 gates (MC >= $18k, risk < 60, EMA bullish, devHold <= 30%).
  engine/
    types.ts                      EngineFeatures, RiskResult, RiskFlag, RiskCategory, RiskScores interfaces
    heuristics.ts                 17 heuristic flags → RiskFlag[]. Severity tiers: critical/high/medium/low.
                                  Flags: MINT_AUTH_ACTIVE, FREEZE_AUTH_ACTIVE, LP_DEV_CONTROLLED,
                                  TOP10_CONCENTRATED, TOP10_ELEVATED, DEV_HOLD_HIGH, DEV_HOLD_ELEVATED,
                                  LOW_HOLDER_COUNT, SNIPER_DOMINATED (>85%, checked first), BOT_DOMINATED_VOLUME,
                                  FLASH_PUMP_DUMP, NO_SOCIAL_PRESENCE, STALLED_ON_BONDING_CURVE (30min/90min),
                                  REPEAT_LAUNCH_PUMPED, REPEAT_LAUNCH, DEV_DUMPING (dormant), RAPID_LP_WITHDRAWAL (dormant)
    scorer.ts                     Flags → 3 independent probability scores + overallRisk + confidence.
                                  coinToFeatures(). Applies learnedMultipliers. MC penalty for sub-$5k coins.
                                  Rug/Collapse/Sustain are independent signal groups, NOT derived from each other.
    explain.ts                    Template explanations + optional Ollama (localhost:11434).
                                  enrichWithOllama() takes feats: EngineFeatures as 4th param.
                                  Ground truth document injected into prompt. Temp = 0.2.
                                  LLM output piped through factCheckNarrative() post-generation.
    technicals.ts                 Chart-based TA: RSI-5, EMA 25/75, momentum, volume, buy pressure.
                                  analyzeTechnicals() → TechnicalAnalysis { signal, indicators, signalScore }
                                  applyTradingMindset() → MindsetAnalysis { signal, statusLine, reasons,
                                    step1Macro, step2Setup, step3Entry, slPrice, tpPrice, slMcap, tpMcap,
                                    rrRatio, trailingNote }
                                  checkMacroEMAStructure() → boolean | null (scanner filter helper).
                                  Risk override gate: mint active + LP dev-controlled → forced AVOID.
    factCheck.ts                  bespoke-minicheck hallucination detection for LLM output.
                                  buildGroundTruthDocument(feats, flags) → plain-English ground truth.
                                  factCheckNarrative(narrative, document) → { filtered, removedCount,
                                    checkedCount, available }. Fail-open if minicheck not running.
    onChain.ts                    Solana RPC enrichment: mint/freeze auth, top-10 holders, LP lock,
                                  dev wallet clustering. enrichFeaturesOnChain(mint, feats, raydiumPool?)
    feedback.ts                   localStorage training store. logAnalysis(), recordOutcome(),
                                  loadFeedback(), getFeedbackStats(), wasModelCorrect().
                                  Auto-retrains after each new label.
    learner.ts                    Adaptive weight learning. trainModel(), getModelVersion(),
                                  getSimilarityBoost(), loadLearnedModel().
    autoTrainer.ts                Auto-labels coins based on price action after a delay.
                                  processReviewQueue() + syncFeedbackToBackend().
                                  deriveOutcome() thresholds: rugged (liq<$50+price<-85%),
                                  collapsed (vol<$300), held (MC>$8k+vol>$300), pumped (MC>$500k+vol>$30k).
    index.ts                      Re-exports all engine public API incl. factCheck exports.
  hooks/
    usePumpFunCoins.ts            Live WS feed. Fast-scores on arrival. Subscribes to trade events.
                                  refreshFromDex(): batch DexScreener MC/price refresh (up to 30 coins).
                                  refreshCountdown: 15→0 live countdown state.
                                  forceRefresh(): immediate refresh + reset countdown.
    useRiskAnalysis.ts            Analysis pipeline: fast → onChain → DexScreener → Birdeye → Ollama.
                                  blendWithML() merges XGBoost score when backend is online.
                                  Each of the 3 scores (rug/collapse/sustain) blended independently.
  services/
    pumpFunService.ts             pumpportal.fun WebSocket (new tokens + trade events), IPFS metadata,
                                  CoinGecko SOL price.
    tokenLookupService.ts         CA lookup: DexScreener primary → Solana RPC fallback.
                                  buildPriceHistoryFromChanges() reconstructs chart from % deltas.
    heliusService.ts              Helius RPC: getTokenHolderCount() with showZeroBalance:false.
                                  Races beta + mainnet endpoints. Zero-balance accounts excluded.
    dexScreenerService.ts         enrichFeaturesFromDex(): maxDrawdown1h, botVolumeRatio, volume5m,
                                  marketCap, priceChangeM5/H1/H6, buyPressureH1, volumeH1/H6usd.
    raydiumService.ts             checkLpLock(): parses Raydium AMM V4 pool, checks locker programs.
    birdeyeService.ts             enrichFeaturesFromBirdeye(): holderGrowth24h, holderCount fallback.
                                  Requires VITE_BIRDEYE_API_KEY.
    backendService.ts             FastAPI client: checkBackendHealth(), syncFeedbackToBackend(),
                                  getMLPrediction(), reportAnalysisToBackend(), triggerBackendTrain().
    sniperApiService.ts           Sniper Bot API client. SniperConfig, SniperStatus, SniperPosition types.
                                  startSniper(), stopSniper(), sellTokenByMint(), syncWalletPositions().
                                  DEBUG_SNIPER_CONFIG with snipe mode defaults (Jito, 15% slippage, 200k fee).
    botApiService.ts              Jupiter Bot API client. getBotStatus(), startBot(), stopBot(), resetBot(),
                                  updateBotTargets(), getBotLogs(). SweepResult, BotLogEntry types.
                                  stopBot() returns SweepResult (swept_lamports, sweep_tx_sig, cumulative_wallet).
    tradeImportService.ts         Axiom CSV parser (flexible column aliases) + Helius wallet scan.
                                  Dual-path wallet parser: events.swap (Jupiter) + nativeTransfers/
                                  tokenTransfers (pump.fun). No type=SWAP filter (pump.fun = UNKNOWN type).
                                  matchAndComputePnl() FIFO-matches buys/sells.
                                  syncTradesToFeedback() feeds closed trades to AI.
                                  saveImportedTrades() / loadImportedTrades() for localStorage persistence.
  components/
    RiskAnalysisPanel.tsx         AI verdict UI. Outcome buttons with tooltips. Model correctness indicator.
                                  Outcome legend: Rugged=intentional exit, Collapsed=organic death,
                                  Held=stable MC, Pumped=rare sustained explosion.
    TradeSuggestionPanel.tsx      PRIMARY: MindsetBadge (GREEN/RED/STANDBY/LIQUIDITY_GAP) with 3-step checklist.
                                  GREEN: SL MC / TP MC at 1:2 RR + trailing exit note.
                                  SECONDARY: TechGrid (RSI-5, EMA 25/75, momentum, volume, buy pressure).
                                  Extended targets TP1/2/3 in $K/$M. Conviction bar.
                                  Only renders when risk < 55 AND confidence >= 30.
    TradeImportModal.tsx          Two-tab import UI: CSV Upload | Wallet Scan.
                                  Preview table with P&L and AI outcome labels before confirming import.
    TradeCoachPanel.tsx           Trade Coach dashboard — sub-tab on My Trades page.
                                  Mistake distribution chart, win rate by hold duration, coaching narrative,
                                  verdict table with expandable post-exit price trajectory.
    SniperBotPage.tsx             Full-page sniper control panel. Strategy selector, snipe mode config
                                  (priority fee, slippage, Jito toggle, strict safety). Positions tab with
                                  per-position Sell button + Sync Wallet button. Closed trades, diagnostic logs.
                                  Snipe mode banner (purple). Price refresh on every status poll.
    JupiterBotPage.tsx            Full-page Jupiter bot control panel. Strategy selector, config editor,
                                  stats cards, trade history, Diagnostic Log panel.
                                  Polls /api/bot/status every 2s (failStreak≥2 before offline banner).
                                  Polls /api/bot/logs every 3s. Sweep result banner on stop.
    HeaderWallet.tsx              Phantom connect/disconnect
    RealBalancePanel.tsx          On-chain SOL balance (read-only)
    TestTransactionButton.tsx     Devnet test transaction
  solana/
    connection.ts                 Solana Connection. Reads VITE_SOLANA_CLUSTER / VITE_RPC_ENDPOINT.
    WalletContext.tsx             Phantom wallet provider
  utils/
    cn.ts                         Tailwind class merge utility
backend/
  main.py                         FastAPI entry point. CORS, lifespan, router registration.
                                  Run: uvicorn backend.main:app --reload --port 8000
  db/
    database.py                   SQLAlchemy engine + session factory (SQLite: desktopcoin.db)
    models.py                     FeedbackEntry ORM model
  routers/
    feedback.py                   POST /api/feedback — store labeled training data
    predict.py                    POST /api/predict — XGBoost rug probability
    model.py                      POST /api/model/train, GET /api/model/status
  schemas/
    feedback.py                   FeedbackEntrySchema (Pydantic v2, protected_namespaces disabled)
    prediction.py                 PredictionResponseSchema, ModelStatusSchema
  services/
    features.py                   27-feature engineering pipeline (log transforms, bucketing, derived flags)
    trainer.py                    XGBoost training. Hyperparams scale with dataset size.
                                  CV with 3 folds at 50+ samples.
    predictor.py                  Inference service. Loads saved model, returns rug probability.
  seed_training_data.py           One-time script to bootstrap training data from known coin outcomes.
  services/
    bot_service.py                Core Jupiter bot logic. _crossdex_scan() parallel gather.
                                  _log() rolling 500-entry diagnostic buffer. get_logs().
                                  _compute_fee_drag_pct() — correct formula: priority_fee × 2 + 10k.
                                  sweep_profit_to_cumulative() — SOL transfer to CUMULITIVE_WALLET on stop.
                                  BotConfig defaults: strategy=crossdex, priority=medium, interval=4s,
                                    min_spread_pct=0.5%, max_targets=10, dynamic_slippage_max=500bps.
    bot_rpc.py                    Solana RPC helpers. confirm_signature() → (success: bool, timed_out: bool).
                                  timed_out=True means stop bot (unknown state). timed_out=False means
                                  on-chain failure (slippage) — safe to continue, no tokens held.
                                  get_dynamic_priority_fee() — cached 10s, percentile-based.
                                  get_all_token_accounts() — scan wallet for ALL SPL token holdings.
                                  get_account_info() — fetch parsed mint account (authority status).
    bot_jupiter.py                Jupiter v6 REST client. HTTP errors logged with status + body.
                                  get_quote_for_dex() forces single-DEX pricing via excludeDexes + onlyDirectRoutes.
                                  TOKEN_NOT_TRADABLE and NO_ROUTES_FOUND silently suppressed (expected).
    bot_keypair.py                Loads BOT_PRIVATE_KEY from env. get_keypair(), get_public_key_str().
    jito_service.py               Jito block engine client. submit_bundle(), check_bundle_status(),
                                  submit_with_jito_race() — dual Jito + RPC submission.
                                  JITO_TIP_ACCOUNTS (8 official), calc_tip_lamports().
    pump_feed.py                  Dual-source pump.fun feed: Helius logsSubscribe (processed commitment)
                                  + pumpportal.fun WS. SnipeEvent dataclass for lightweight snipe channel.
                                  subscribe_snipe() for ultra-fast event dispatch.
                                  _broadcast_snipe() with dedup. Both fast path (log parsing) and
                                  slow path (full tx fetch) feed the snipe channel.
    sniper_service.py             Core sniper: 4 strategies (survivor/pregrad/mature/snipe).
                                  _snipe_buy() ultra-fast pipeline, _fast_safety_check() 12-point scoring,
                                  _run_snipe_feed() event-driven loop, _monitor_snipe_confirmation() async.
                                  sync_wallet_positions() on-chain reconciliation, refresh_position_prices().
                                  sell_token_by_mint() with paper position cleanup + dust handling.
                                  _deployer_history, _scam_deployers, _recent_symbols in-memory tracking.
  routers/
    bot.py                        GET /api/bot/logs — diagnostic log endpoint (newest-first, limit 500).
                                  All other bot endpoints: pubkey, status, start, stop, reset, targets,
                                  trades/sync, trades, stats.
    sniper.py                     /api/sniper/* — start, stop, reset, status, candidates, trades, logs,
                                  sell-token, close-all, sync-wallet, sweep, analytics.
                                  Status endpoint calls refresh_position_prices() for live P&L.
    trade_coach.py                POST /api/trade-coach/analyze — trade coaching endpoint.
  services/
    trade_coach_service.py        Trade Coach analysis engine. OHLCV pre-fetched ONCE per unique mint
                                  (CoinGecko primary, GeckoTerminal fallback), then sliced per trade.
                                  6 mistake classifications (early_exit/late_exit/panic_sell/baghold/fomo_entry/good_exit),
                                  aggregate stats, Ollama coaching narrative (template fallback).
```

---

## Browser Compatibility

When working with browser-compatible code (frontend/React), never use Node.js-only APIs like `Buffer` directly. Use polyfills or browser-native alternatives (e.g., `Uint8Array`, base64 utilities).

---

## Testing section

After implementing any new feature or major change, run the full test suite and fix any broken tests before considering the task complete. For this project: run backend tests AND frontend tests.

---

## API Integration Guidelines

When integrating external APIs (Jupiter, Helius, CoinGecko, Birdeye), always implement request batching, rate limiting, and timeout handling from the start. Never make unbounded parallel API calls.

---

## Architecture Decisions (do not reverse without discussion)

| Decision | Reason |
|----------|--------|
| Helius for wallet scan, not Solscan | Solscan Pro `/account/defi/activities` requires an upgraded plan (HTTP 401). Helius Enhanced Transactions API is free with `VITE_HELIUS_API_KEY`. |
| No Claude/OpenAI API | Use local Ollama (llama3.2 at localhost:11434). Graceful fallback to templates. |
| pump.fun REST API blocked | Cloudflare challenge. Use pumpportal.fun WebSocket + IPFS + CoinGecko instead. |
| CA lookup uses DexScreener first | Free, no key, CORS-open. Falls back to Solana RPC for tokens not yet indexed. |
| No Node.js Buffer in browser code | Vite builds lack Buffer globally. Use DataView + TextEncoder/Decoder + Uint8Array. |
| VITE_RPC_ENDPOINT is wallet-only | Do NOT use in tokenLookupService — may be a devnet endpoint. Lookup uses its own mainnet RPC list. |
| Trade levels in Market Cap not price | Memecoins have prices like 0.000000023. MC ($K/$M) is immediately readable and actionable. |
| RSI-5 and EMA 25/75 | User's preferred TA settings for fast-moving memecoins. Do not change without user instruction. |
| Helius getTokenAccounts showZeroBalance:false | Without this, Helius returns ALL ever-created token accounts including zero-balance ones, inflating holder count 3–5×. |
| Wallet scan no type=SWAP filter | pump.fun direct trades are classified as UNKNOWN by Helius, not SWAP. Filtering by type=SWAP silently drops all pump.fun trades. |
| 3 independent probability scores | Collapse and Sustain were previously derived from overallRisk (pure complements). Now independent signal groups reading different EngineFeatures subsets. |
| Mindset over simple ENTRY/WAIT/AVOID | The 3-step hierarchy enforces discipline: no entry without macro trend + mean reversion setup + price confirmation. Hard liquidity gate prevents trading thin markets. |

---

## Environment Variables

```
# Wallet / RPC
VITE_SOLANA_CLUSTER=mainnet-beta      # wallet only (devnet or mainnet-beta)
VITE_RPC_ENDPOINT=                    # optional custom RPC for wallet only

# Trading mode (Jupiter Bot page only — side-panel bot is permanently paper)
VITE_TRADING_MODE=LIVE                # only set when ready for real trades (default: simulation)

# Helius — AI enrichment + wallet scan
VITE_HELIUS_URL=https://mainnet.helius-rpc.com/
VITE_HELIUS_BETA_URL=https://beta.helius-rpc.com
VITE_HELIUS_API_KEY=                  # get free at helius.dev

# Jupiter Bot RPC (backend Python bot)
VITE_QUICKNODE_API_ACCESS_URL=        # QuickNode endpoint — bot uses this for RPC + Metis Jupiter

# Jupiter Bot keypair + profit sweep
BOT_PRIVATE_KEY=                      # base58 private key for the bot signing wallet
CUMULITIVE_WALLET=                    # destination address for profit sweep on stop

# Optional enrichment
VITE_BIRDEYE_API_KEY=                 # get free at birdeye.so
VITE_SOLSCAN_API_KEY=                 # Solscan Pro key — currently unused (requires upgraded plan for DeFi activities)

# CoinGecko API (Demo plan — 10k calls/month, 30 req/min)
# Primary OHLCV source for Trade Coach + Strategy Lab backtests.
# Falls back to GeckoTerminal (free, no key) if not set.
VITE_COINGECKO_API_URL=https://api.coingecko.com/api/v3
VITE_COINGECKO_API_KEY=               # get Demo key at coingecko.com
```

---

## Ollama Setup (optional — for LLM narrative summaries)

```bash
# 1. Install Ollama: https://ollama.com/download
# 2. Pull required models:
ollama pull llama3.2           # narrative generation
ollama pull bespoke-minicheck  # hallucination detection (fact-checks LLM output)
# 3. Ollama runs automatically on localhost:11434
# 4. App detects it on startup — no config needed
```
- If not running: templates are used for summaries, fact-check is skipped (fail-open)
- `ERR_CONNECTION_REFUSED` in console is expected and harmless when Ollama is off

---

## Backend Setup

```bash
# From project root
pip install -r backend/requirements.txt
uvicorn backend.main:app --reload --port 8000
```

- Auto-creates `desktopcoin.db` and `backend/models/` on first start
- Requires ≥20 labeled outcomes before XGBoost can train
- Frontend syncs localStorage feedback automatically on startup
- ML blend ratio: 60% ML / 40% rules at 20 samples → 80%/20% at 200+

---

## Jupiter Bot — Strategy Architecture

### BotStrategy type
`'roundtrip' | 'crossdex' | 'lst'` — set in `BotConfig.strategy`.

### Cross-DEX Strategy (`crossdex`)
- Source of targets: pump.fun live feed — top-10 by 5m volume are pushed to backend every poll cycle via `PATCH /api/bot/targets`
- Detection: `getQuoteForDex()` queries Raydium-only then Orca-only (using `excludeDexes` + `onlyDirectRoutes=true`)
- All mints scanned in parallel via `asyncio.gather` — flat ~200ms per cycle regardless of target count
- Execution: buy on the cheaper DEX (more tokens per SOL), sell on the expensive DEX
- Fee drag = `(priority_fee_lamports × 2 + 10_000) / amount_raw × 100` — uses actual total lamports, NOT µlam/CU
  - medium priority (50k lam/tx): ~1.1% on 0.01 SOL — use for small positions
  - high priority (200k lam/tx): ~4.1% on 0.01 SOL — only viable at larger position sizes
- DEX trading fees (0.25% per leg) are already embedded in Jupiter outAmount — do NOT add to fee_drag
- Only executes if `spread_pct - fee_drag_pct > minSpreadPct`
- Default `minSpreadPct`: 0.5%, default `maxTargetsPerCycle`: 10

### LST Arbitrage Strategy (`lst`)
- Targets: `LST_TARGETS` in `src/services/lstArbitrageService.ts` — jitoSOL, mSOL, bSOL, jupSOL, INF
- Same cross-DEX mechanism as `crossdex` but using fixed LST mint list
- LST spreads widen during epoch transitions and large stake/unstake operations

### Round-trip Strategy (`roundtrip`)
- Original strategy: SOL → token → SOL on Jupiter best route
- Not competitive for professional HFT pairs (SOL/USDC spread < 0.02%)
- Still useful as a baseline for comparison

### Key files
```
src/services/jupiterBotService.ts    BotConfig (strategy/targetMints/minSpreadPct), DEFAULT_CONFIG defaults
src/services/lstArbitrageService.ts  LST_TARGETS, LST_MINTS, LST_BY_MINT
src/services/botApiService.ts        configToRequest(), updateBotTargets(), getBotLogs(), BotLogEntry type
src/hooks/useJupiterBot.ts           runCrossDexCycle() + strategy branching in runCycle()
src/components/JupiterBotPage.tsx    Strategy selector UI, Diagnostic Log panel, pump.fun feed integration
                                     failStreak counter (2 failures before showing offline banner)
backend/services/bot_jupiter.py      get_quote_for_dex(), RAYDIUM_DEXES, ORCA_DEXES
                                     HTTP errors and exceptions logged (not silently swallowed)
backend/services/bot_service.py      _crossdex_scan() parallel gather, _compute_fee_drag_pct(),
                                     _log() rolling 500-entry buffer, get_logs(), sweep_profit_to_cumulative()
                                     confirm_signature() returns (success, timed_out) tuple
backend/services/bot_rpc.py          confirm_signature() → (bool, bool): (success, timed_out)
                                     Distinguishes on-chain failure (safe, continue) from timeout (stop, inspect)
backend/routers/bot.py               GET /api/bot/logs, PATCH /api/bot/targets, StartBotRequest
```

### Confirmation result handling — CRITICAL
`confirm_signature()` returns `(success: bool, timed_out: bool)`:
- `(True, False)` — tx confirmed and succeeded → continue
- `(False, False)` — tx confirmed but FAILED on-chain (slippage exceeded, price moved) → **no tokens held, increment consecutive_errors, continue trading**
- `(False, True)` — timeout, state unknown → **tokens may be held, stop bot for manual inspection**

Do NOT treat on-chain failure as a stop condition. Only genuine timeouts warrant stopping.

### Diagnostic log system
`_log(level, msg, data)` in `bot_service.py` maintains a rolling 500-entry buffer.
Levels: `DEBUG` (scan details) | `INFO` (cycle events) | `WARN` (recoverable issues) | `ERROR` (failures).
`GET /api/bot/logs?limit=N` serves the buffer newest-first.
Frontend polls every 3s and displays a filterable panel with level badges and inline data fields.
All Jupiter HTTP errors (status code + response body) printed to stdout from `bot_jupiter.py`.

### Profit sweep
`sweep_profit_to_cumulative()` called automatically on `stop_bot()`.
Reads `CUMULITIVE_WALLET` from `.env.local`. Transfers `current_balance - starting_balance - 0.001 SOL` to that address.
No-op in simulation mode. Starting balance recorded in `_state.starting_sol_balance_lamports` at `start_bot()`.
Bot wallet public key available at `GET /api/bot/pubkey` — fund this address before going live.

### Architecture decisions (bot)
| Decision | Reason |
|----------|--------|
| `excludeDexes` + `onlyDirectRoutes` for DEX isolation | Jupiter's default routing blends multiple DEXes, obscuring per-DEX prices. Both params together force a single-source price. |
| Backend reads `_state.config["target_mints"]` live | Allows `update_targets()` to take effect without restarting the bot. |
| LST targets ordered by expected spread (jitoSOL first) | jitoSOL and mSOL have deepest pools and most frequent spread events. |
| Fee drag = `priority_fee × 2 + 10_000` (NOT µlam/CU formula) | `prioritizationFeeLamports` in Jupiter API is total lamports per tx. Old µlam/CU formula gave wrong result (underestimate at high, hard to follow at low). |
| Default priority = medium (50k lam/tx) | High (200k) = 4.1% fee drag on 0.01 SOL — makes all trades unprofitable. Medium = 1.1%. Only use high with ≥0.05 SOL positions. |
| `dynamic_slippage_max_bps` = 500 | Pump.fun tokens are highly volatile. 300 bps caused buy legs to fail on-chain immediately after landing. 500 gives Jupiter more room. |
| `maxTargetsPerCycle` default 10 | All scanned in parallel so count doesn't increase latency. 10 gives better coverage than old default of 5. |
| Side-panel auto-bot IS_LIVE hardcoded false | Only the Jupiter Bot page (backend keypair) goes live with real SOL. Side panel is paper-only forever. |
| 2 consecutive failures before offline banner | Single transient poll failure caused banner to flash. Requires 2 back-to-back failures (~4s) to show. |

---

## Sniper Bot — Ultra-Fast Snipe Mode

### Overview
The "Snipe" button (formerly "Debug Buy") activates an event-driven sniping pipeline that detects new pump.fun token launches and executes a buy within seconds. Uses Jito bundles for priority block inclusion, a 12-point safety scoring system, dynamic priority fees, and pump.fun-only filtering.

### Detection Pipeline
1. **Helius logsSubscribe** at `"processed"` commitment (fires ~0-200ms after block inclusion, before confirmation)
2. **pumpportal.fun WebSocket** as supplemental feed (richer data: name, symbol, curve reserves)
3. Both feeds broadcast to `subscribe_snipe()` lightweight queue — deduped by mint
4. The Helius slow path (`_process_helius_sig`) also feeds the snipe channel after full tx parse (reliable fallback since the fast log-parsing path often fails for pump.fun instruction data)

### Execution Flow
```
SnipeEvent → _snipe_buy() →
  1. _fast_safety_check() + get_dynamic_priority_fee() [parallel]
  2. Jupiter quote with retry (4 attempts × 2s delay for TOKEN_NOT_TRADABLE)
  3. _honeypot_check() (skipped for tokens < 30s old)
  4. get_swap_transaction() with snipe slippage (15%) + dynamic priority fee
  5. _sign_versioned_tx_sniper()
  6. submit_with_jito_race() — dual Jito + RPC submission
  7. _monitor_snipe_confirmation() — async, non-blocking
```

### 12-Point Safety Scoring

| # | Check | Score | Kill? |
|---|-------|-------|-------|
| 1 | Mint auth active (non-pump.fun program) | +40 | Yes |
| 2 | Freeze auth active (non-pump.fun program) | +50 | Yes |
| 3 | Dev initial buy > 10 SOL | +60 | Yes |
| 4 | Dev initial buy zero | +5 | Warn |
| 5 | Known scam deployer | +80 | Yes |
| 6 | Duplicate symbol (same in last hour) | +10 | Warn |
| 7 | Honeypot (zero reverse quote outAmount) | block | Yes |
| 8 | LP SOL < 0.5 in bonding curve | +20 | Warn |
| 9 | Bonding curve reserves anomaly | +25 | Warn |
| 10 | Token supply > 1 quadrillion | +15 | Warn |
| 11 | Serial deployer (> 3 tokens/hour) | +60 | Yes |
| 12 | Network congestion | adjust fee | No |

**Positive signals (reduce score):** Mint revoked (-5), Freeze revoked (-5), Dev buy 0.1-5 SOL (-5), Has IPFS metadata (-3).
**Pump.fun program authorities:** +5 each (normal for bonding curve, not a real risk).
**Threshold:** 50 (non-strict) / 30 (strict mode).

### Snipe Config (SniperConfig fields)
```python
snipe_priority_fee_lam: int   = 200_000   # base priority fee (lamports)
snipe_slippage_bps:     int   = 1500      # 15% max slippage
use_jito:               bool  = True      # dual submit: Jito + RPC
snipe_safety_strict:    bool  = False     # True = reject on warnings too
```

### Wallet Reconciliation
`POST /api/sniper/sync-wallet` scans the bot wallet's on-chain token holdings:
- Adds orphaned tokens (on-chain but not tracked) as new positions
- Removes stale positions (tracked but no tokens on-chain)
- Updates token balances that don't match on-chain
- Filters dust (ui_amount < 0.001)
- Backfills symbol/MC from DexScreener

### Position Management
- **Sell button** per position: calls `sell_token_by_mint()` which does a real Jupiter sell for live positions, or removes paper positions from tracking
- **Price refresh**: `refresh_position_prices()` called on every status poll — fetches DexScreener batch for all open positions
- **P&L calculation**: only computed when both current_price > 0 AND entry_sol > 0; wallet_sync positions show "—" for unknown entry SOL

### Key Files
```
backend/services/jito_service.py         Jito block engine client: submit_bundle(), submit_with_jito_race()
backend/services/pump_feed.py            Token detection: logsSubscribe (processed), snipe channel, SnipeEvent
backend/services/sniper_service.py       Core snipe pipeline: _snipe_buy(), _fast_safety_check(), _run_snipe_feed(),
                                         sync_wallet_positions(), refresh_position_prices(), sell_token_by_mint()
backend/services/bot_rpc.py              get_dynamic_priority_fee(), get_all_token_accounts(), get_account_info()
backend/routers/sniper.py               /api/sniper/* endpoints including /sync-wallet
src/services/sniperApiService.ts         Frontend types + API calls: syncWalletPositions(), sellTokenByMint()
src/components/SniperBotPage.tsx         Snipe button, per-position Sell, Sync Wallet, snipe config panel
```

### Architecture Decisions (sniper)
| Decision | Reason |
|----------|--------|
| `"processed"` commitment for detection | Fires 400-800ms earlier than `"confirmed"`. Risk: tx can roll back, but buy simply fails on-chain (no SOL lost). |
| Dual Jito + RPC submission | Maximizes landing probability. Same signature = idempotent. |
| Pump.fun program authority = +5 not +40/+50 | pump.fun controls mint/freeze on bonding curve tokens. Blocking these would reject every new pump.fun token. |
| Jupiter quote retry 3×2s | Brand-new tokens take 2-5s for Jupiter to index. TOKEN_NOT_TRADABLE is expected, not an error. |
| Honeypot check skipped for < 30s tokens | Jupiter can't quote tokens it hasn't indexed yet. Reverse quote would just fail with TOKEN_NOT_TRADABLE. |
| Pump.fun only filter in bypass_filters mode | Frontend scanner pushes all DexScreener tokens (BONK, etc.). Only autonomous pump_feed candidates are traded in snipe mode. |
| Dust filter < 0.001 ui_amount | Jupiter returns NO_ROUTES_FOUND for tiny balances. These are worthless residuals from partial sells. |
| Quiet access logs | Polling endpoints (/status, /logs, /hype/trade) fire every 2-3s. Suppressing 200 OK for these keeps the terminal readable. |

---

## Strategy Lab

Full-featured research workbench for developing, backtesting, and AI-optimizing trading strategies.

### Features
| Feature | Status | Key Files |
|---------|--------|-----------|
| Paper backtest with configurable params | ✅ | `backend/services/backtest_service.py` |
| Slippage + fee modeling | ✅ | `backend/services/backtest_service.py` → `BacktestConfig` |
| Buy-and-hold baseline comparison | ✅ | `backend/services/backtest_service.py` → `_compute_buy_and_hold()` |
| Equity curve chart (recharts) | ✅ | `src/components/StrategyLabPage.tsx` |
| Strategy code editor with validation | ✅ | `backend/services/strategy_service.py` → `_validate_strategy()` |
| Strategy versioning (archive + restore) | ✅ | `backend/services/strategy_service.py`, `strategy/versions/` |
| AI optimizer with error feedback to LLM | ✅ | `backend/services/strategy_service.py` → `_optimizer_loop()` |
| Best-strategy tracking (only saves improvements) | ✅ | `backend/services/strategy_service.py` |
| Configurable optimization target | ✅ | sharpe / win_rate / total_return / min_drawdown |
| Walk-forward split (in-sample / out-of-sample) | ✅ | `backend/services/backtest_service.py` → `run_backtest_split()` |
| Auto-populate tokens from My Trades | ✅ | `src/components/StrategyLabPage.tsx` "Fill from My Trades" button |

### Defaults
- **Ollama model**: `llama3.2` (set `OLLAMA_MODEL` in .env to change)
- **Backtest**: 10 SOL initial, 25% max position, 10% stop-loss, 1% slippage, 0.25% fee
- **Optimizer target**: Sharpe ratio (configurable in UI)

### Architecture Decisions (Strategy Lab)
| Decision | Reason |
|----------|--------|
| Strategy code validated before save | LLM can produce invalid code (syntax errors, missing keys, bad imports). `_validate_strategy()` catches these with compile + dry-run on sample DataFrame. |
| Error feedback to LLM | When validation fails, the error message is included in the next iteration's prompt so the LLM can self-correct. |
| Best-strategy tracking | Optimizer only permanently saves strategies that improve the target metric. Restores the best at end of run. |
| Denied module list in exec | Strategy code runs in a restricted namespace — `os`, `subprocess`, `shutil`, `sys`, `pathlib`, `socket`, `http` are blocked. |
| Strategy versioning on disk | Each save archives to `strategy/versions/strategy_v{N}.py` + `.json` sidecar with metrics. Simple, no DB needed. |
| Default model llama3.2 | Already required for narrative generation. `qwen2.5-coder` is better for code but must be pulled separately. |

---

## What's Next

### AI Scanner
1. **DEV_DUMPING + RAPID_LP_WITHDRAWAL data** — these two critical flags are coded but always dormant; need a data source for `devDumpPct24h` and `liquidityRemovedPct24h`
2. **Bundle detection** — populate `bundlePct` / `sniperHold` using a dedicated service
3. **CoinGecko OHLCV** — use true OHLC candle endpoint (requires resolving coin `id` first) for proper `volatility1h` calculation
4. **Online learning** — incremental XGBoost updates without full retrains

### Sniper Bot
5. **Velocity-based entry signal** — monitor first 10-30s of trading activity (buy velocity, unique wallets) as a quality signal at detection time
6. **IPFS metadata fetch for snipe channel** — resolve `uri` from pumpportal event to check for socials/description before buying
7. **Dev wallet history lookup** — query past token deployments for the dev wallet to build a deployer reputation score
8. **Snipe P&L tracking** — record actual entry price from Jupiter quote for accurate P&L (currently uses estimate)
9. **Position size scaling** — auto-adjust position size based on safety score (lower score = larger position)
10. **Trailing stop after TP** — implement moonbag trailing for snipe positions (currently TP/SL only)

### Jupiter Bot
11. **Bot spread history** — record per-mint spread observations to identify tokens with recurring spread windows
12. **Larger position size tuning** — at 0.01 SOL, medium priority fee = 1.1% drag. At 0.05 SOL, same fee = 0.22% drag.

---

## Reference Files

- `ARCHITECTURE.md` — full system diagram, data flows, and component relationships
- `gemini_instructions.md` — original implementation blueprint (Sections 0–19)
- `CLAUDE.md` — this file (current state + quick reference)
