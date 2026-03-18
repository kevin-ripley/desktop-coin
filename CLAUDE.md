# DesktopCoin — Project Brief for Claude

> Read this file first at the start of every session.
> Keep it up to date as features are built.
> For deep implementation detail, see `ARCHITECTURE.md`.

---

## What This App Is

A desktop Solana memecoin scanner and AI risk analyzer. It watches pump.fun token launches in real time, scores each coin using an on-chain rule-based engine, lets users look up any token by contract address, records outcomes to train the model, and imports real trading history from Axiom CSV or on-chain wallet scan so the AI can learn from actual P&L.

**Stack:** Vite + React + TypeScript + Tailwind CSS (frontend) + FastAPI + XGBoost + SQLite (optional ML backend). Frontend outputs a single HTML file via `vite-plugin-singlefile`.

---

## Current State (as of 2026-03-18, last updated 2026-03-19)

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
    bot_jupiter.py                Jupiter v6 REST client. HTTP errors logged with status + body.
                                  get_quote_for_dex() forces single-DEX pricing via excludeDexes + onlyDirectRoutes.
    bot_keypair.py                Loads BOT_PRIVATE_KEY from env. get_keypair(), get_public_key_str().
  routers/
    bot.py                        GET /api/bot/logs — diagnostic log endpoint (newest-first, limit 500).
                                  All other bot endpoints: pubkey, status, start, stop, reset, targets,
                                  trades/sync, trades, stats.
```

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

## What's Next

### AI Scanner
1. **DEV_DUMPING + RAPID_LP_WITHDRAWAL data** — these two critical flags are coded but always dormant; need a data source for `devDumpPct24h` and `liquidityRemovedPct24h`
2. **Bundle detection** — populate `bundlePct` / `sniperHold` using a dedicated service
3. **Token name resolution in wallet scan** — look up symbol/name for imported trades via DexScreener after import
4. **Birdeye OHLCV** — use candlestick endpoint for proper `volatility1h` calculation
5. **Online learning** — incremental XGBoost updates without full retrains
6. **Trade analytics panel** — win rate by risk score bucket, optimal entry conditions

### Jupiter Bot
7. **Bot spread history** — record per-mint spread observations to identify tokens with recurring spread windows
8. **Larger position size tuning** — at 0.01 SOL, medium priority fee = 1.1% drag. At 0.05 SOL, same fee = 0.22% drag. Consider scaling position size to improve profitability ratio.
9. **Slippage-exceeded retry** — on on-chain failure (timed_out=False), requote immediately and retry once before skipping, rather than waiting for the next scan cycle.

---

## Reference Files

- `ARCHITECTURE.md` — full system diagram, data flows, and component relationships
- `gemini_instructions.md` — original implementation blueprint (Sections 0–19)
- `CLAUDE.md` — this file (current state + quick reference)
