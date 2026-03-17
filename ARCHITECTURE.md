# DesktopCoin — Architecture Reference

> System design, data flows, and component relationships.
> See `CLAUDE.md` for current feature status and quick reference.

---

## System Overview

```
┌─────────────────────────────────────────────────────────────────────────┐
│                        BROWSER (Vite + React)                           │
│                                                                         │
│  ┌──────────────┐    ┌──────────────────┐    ┌──────────────────────┐  │
│  │  Live Feed   │    │   Coin Analysis  │    │   Portfolio / Trades │  │
│  │  (Scanner)   │    │   + AI Engine    │    │   + Import Modal     │  │
│  └──────┬───────┘    └────────┬─────────┘    └──────────┬───────────┘  │
│         │                    │                          │               │
│  ┌──────▼──────────────────── ▼──────────────────────── ▼───────────┐  │
│  │                    App.tsx (state + routing)                      │  │
│  └──────────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────┘
         │                    │                          │
         ▼                    ▼                          ▼
  pumpportal.fun WS    Solana / Helius RPC         Helius Enhanced
  DexScreener REST     DexScreener REST            Transactions API
  CoinGecko REST       Birdeye REST                (wallet scan)
  (15s MC refresh)     Ollama (optional)
                            │
                            ▼
                    FastAPI ML Backend
                    (localhost:8000)
                    XGBoost + SQLite
```

---

## Tab Structure

```
App.tsx
├── Scanner tab        — live pump.fun feed, risk badges, HIGH CONFIDENCE filter, refresh button
├── Coin Analysis tab  — full AI analysis, CA lookup, mindset trade suggestion panel
├── Portfolio tab      — simulated positions + imported Axiom trades
├── My Trades tab      — trade history
└── AI Lab tab         — model stats, per-flag reliability, ML backend panel
```

---

## Data Flow: Live Coin Arrival

```
pumpportal.fun WebSocket
        │
        │  new token event (name, symbol, mint, socials, initialBuySol…)
        ▼
usePumpFunCoins.ts
        │
        ├── scoreToken() [fast path — WS data only]
        │       └── engine/scorer.ts → coinToFeatures() → heuristics() → scores
        │           quickRiskScore stored on Coin object
        │
        ├── subscribeMint(mint) — subscribe to trade events for this coin
        │       └── trade events → update price, volume5m, priceHistory (ring buffer, 30pts)
        │
        ├── addToReviewQueue() — queues coin for 2h auto-training review
        │
        └── coins[] state → displayed in Scanner tab with R## badge
```

---

## Data Flow: 15-Second DexScreener Refresh

```
usePumpFunCoins.ts
        │
        ├── refreshCountdown state (15 → 0, counts every 1s)
        │
        ├── Auto-fires every 15s OR when forceRefresh() called from App.tsx
        │
        └── refreshFromDex()
                └── DexScreener /latest/dex/tokens/{addr1,addr2,...addr30}
                        → per-coin: marketCap/fdv → coin.mc
                                    priceUsd      → coin.price
                        Only updates if value changed (prevents unnecessary re-renders)

Scanner header shows: [↻ 12s] button — click to immediate refresh + reset countdown
```

---

## Data Flow: Coin Analysis (selected coin)

```
User clicks coin or pastes CA
        │
        ▼
useRiskAnalysis.ts  (pipeline, each step enriches EngineFeatures)
        │
        ├── Step 1: fast score (already done on arrival, reused)
        │
        ├── Step 2: enrichFeaturesOnChain()       [engine/onChain.ts]
        │       ├── Helius getTokenAccounts        → holderCount (showZeroBalance:false)
        │       ├── getAccountInfo(metadataPda)    → mintAuthority, freezeAuthority
        │       ├── getTokenLargestAccounts        → top10HolderPct, devHoldPct
        │       ├── getEarlyBuyerWallets()         → dev wallet clustering
        │       └── checkLpLock() [raydiumService] → lpLocked, lpOwnedByDev
        │
        ├── Step 3: enrichFeaturesFromDex()        [services/dexScreenerService.ts]
        │       └── DexScreener /tokens/{mint}
        │           → marketCapUsd, botVolumeRatio, volume5m, maxDrawdown1h
        │           → priceChangeM5/H1/H6, buyPressureH1, volumeH1/H6usd
        │           → dexBoostActive, priorLaunchMaxMcap (repeat-launch detection)
        │
        ├── Step 4: enrichFeaturesFromBirdeye()    [services/birdeyeService.ts]
        │       └── Birdeye API (if VITE_BIRDEYE_API_KEY set)
        │           → holderGrowth24h, holderCount fallback
        │
        ├── Step 5: enrichWithOllama()             [engine/explain.ts]
        │       ├── Builds ground-truth document from EngineFeatures
        │       ├── Ollama llama3.2 (localhost:11434, optional, temp=0.2)
        │       │       → narrative summary grounded in on-chain data
        │       └── factCheckNarrative() [engine/factCheck.ts]
        │               └── bespoke-minicheck checks each LLM sentence vs ground truth
        │                   Removes unverifiable claims. Fail-open if not running.
        │
        └── Step 6: blendWithML()                  [useRiskAnalysis.ts]
                └── POST /api/predict (if backend online)
                    → XGBoost probability blended with rules score
                    → All 3 scores (rug/collapse/sustain) blended independently

Final result: RiskResult + EngineFeatures → RiskAnalysisPanel + TradeSuggestionPanel

NOTE: selectedCoin in App.tsx syncs live with the coins[] array via useEffect.
      Price and MC update in real time from trade events and DexScreener refreshes.
```

---

## Data Flow: CA Paste Lookup

```
User pastes mint address into CA search field
        │
        ▼
tokenLookupService.ts → lookupTokenByMint()
        │
        ├── Primary: DexScreener /latest/dex/tokens/{mint}
        │       → price, MC, volume, name, symbol, image, socials
        │       → buildPriceHistoryFromChanges(price, priceChange{m5,h1,h6,h24})
        │           reconstructs -24h → -6h → -1h → -5m → now chart points
        │
        └── Fallback (token not yet on DexScreener):
                Solana mainnet RPC
                ├── getAccountInfo(metadataPda)  → name, symbol, URI
                └── getAccountInfo(bondingCurve) → price, MC from reserves

Result: Coin object → setSelectedCoin() → useRiskAnalysis pipeline runs
```

---

## Data Flow: AI Trading Mindset (TradeSuggestionPanel)

```
selectedCoin.priceHistory  +  riskFeatures (EngineFeatures)  +  currentMcap
        │
        ▼
engine/technicals.ts → applyTradingMindset()
        │
        ├── Liquidity Gate (fires first)
        │       ├── volumeH1 / (volumeH6 / 6) < 0.6 → LIQUIDITY_GAP
        │       └── last-5-price spread > 1.5%       → LIQUIDITY_GAP
        │
        ├── Step 1 — Macro Trend (needs 10+ price points)
        │       ├── Compute EMA 25 and EMA 75 over full price history
        │       ├── Compute EMA 25 slope (current vs 3–6 points earlier)
        │       └── EMA 25 > EMA 75 AND slope positive? → step1Macro = true
        │           Else → STANDBY
        │
        ├── Step 2 — Micro Setup (last 20 price points)
        │       ├── Rolling RSI scan: did RSI-5 drop below 20 at any point?
        │       ├── Is current RSI-5 now > 25?
        │       └── Both true? → step2Setup = true
        │           Else → STANDBY
        │
        └── Step 3 — Entry Confirm
                ├── currentPrice > EMA 25?
                │       Yes → GREEN (SL/TP calculated)
                │       No  → RED
                │
                └── GREEN levels:
                        SL = min(last 5 price points)
                        TP = currentPrice + 2 × (currentPrice − SL)  [1:2 RR]
                        slMcap = currentMcap × (slPrice / currentPrice)
                        tpMcap = currentMcap × (tpPrice / currentPrice)

TradeSuggestionPanel renders:
  • MindsetBadge (GREEN/RED/STANDBY/LIQUIDITY_GAP) with 3-step checklist
  • GREEN: SL MC / TP MC grid + trailing exit note + active extended targets (TP1/2/3)
  • RED/STANDBY/LIQUIDITY_GAP: greyed reference targets at 40% opacity
  • TechGrid always shown (RSI-5, EMA 25/75, momentum, volume, buy pressure)
  • Conviction bar
  • Hard on-chain AVOID gate still fires (mint active + LP dev-controlled)
```

---

## Data Flow: Technical Analysis (secondary signals)

```
selectedCoin.priceHistory  +  riskFeatures (EngineFeatures)
        │
        ▼
engine/technicals.ts → analyzeTechnicals()
        │
        ├── RSI-5 (Wilder smoothing, works with 2+ price points)
        │       < 35 = oversold, > 70 = overbought
        │
        ├── EMA-25 / EMA-75 (seeded from SMA, then exponential weighting)
        │       crossover: bullish (25 > 75) / bearish / neutral
        │
        ├── Momentum trend (from EngineFeatures.priceChangeM5/H1/H6)
        │       normalizes to per-hour rates → accelerating / decelerating / reversing / flat
        │
        ├── Volume trend (h1 vs h6/6 baseline)
        │       → expanding / contracting / flat
        │
        ├── Buy pressure (h1 buys / total h1 txns)
        │       > 0.60 = strong, < 0.40 = weak
        │
        └── deriveEntrySignal() → score 0–100
                Hard AVOID gates fire before scoring:
                  • RSI overbought
                  • Decelerating momentum + weak buy pressure
                  • Volume contracting + sell dominance
                  • Mint active + LP dev-controlled (on-chain risk override)
                ENTRY ≥ 65 | WAIT ≥ 40 | AVOID < 40
```

---

## Data Flow: Trade Import + AI Learning

```
User clicks Portfolio → Import Trades
        │
        ▼
TradeImportModal.tsx
        │
        ├── CSV Upload tab
        │       └── tradeImportService.parseAxiomCSV(text)
        │               Flexible column detection (40+ alias variants)
        │               Detects: date, token, mint, type, amountSol, P&L
        │               → ImportedTrade[]
        │
        └── Wallet Scan tab
                └── tradeImportService.fetchWalletTrades(walletAddress)
                        Helius Enhanced Transactions API
                        GET /v0/addresses/{wallet}/transactions  (no type filter)
                        │
                        ├── Path A: tx.events.swap exists → Jupiter trade
                        │       nativeInput + tokenOutputs → BUY
                        │       tokenInputs + nativeOutput → SELL
                        │
                        └── Path B: no events.swap → pump.fun direct trade
                                nativeTransfers: wallet spent SOL → BUY
                                tokenTransfers: wallet received tokens → BUY
                                nativeTransfers: wallet received SOL → SELL
                                tokenTransfers: wallet sent tokens → SELL

                matchAndComputePnl() FIFO matching
                → pnlSol, pnlPct, outcomeLabel, closedAt

Preview table shown → User confirms import
        │
        ▼
syncTradesToFeedback(trades)  [pnlToOutcomeLabel()]
        ├── pnlPct > +150%  → pumped
        ├── pnlPct ≥ −40%   → held
        ├── pnlPct ≥ −85%   → collapsed
        └── pnlPct < −85%   → rugged
                │
                ▼
        recordOutcome(mint, label, notes)  [engine/feedback.ts]
                └── trainModel()          [engine/learner.ts]
                        Updates learnedMultipliers for each flag
                        → next scoreToken() uses updated weights

saveImportedTrades() → localStorage ("imported_trades_v1")
```

---

## AI Engine Architecture

```
engine/
│
├── types.ts          Interface definitions
│   ├── EngineFeatures   (37 fields — structural, holder, behavioral, social, technical)
│   ├── RiskFlag         (code, label, severity, details)
│   ├── RiskResult       (category, scores, flags, explanation, modelVersion)
│   └── RiskScores       (overallRiskScore, rugPullProbability, collapseRiskProbability,
│                         sustainabilityScore, confidenceScore)
│
├── heuristics.ts     17 detection rules → RiskFlag[]
│   Severity tiers (critical > high > medium > low):
│   ├── LP_DEV_CONTROLLED      (critical) LP not locked AND dev-owned
│   ├── RAPID_LP_WITHDRAWAL    (critical) liquidityRemovedPct24h > 40% [DORMANT]
│   ├── MINT_AUTH_ACTIVE       (high)     mint authority not revoked
│   ├── TOP10_CONCENTRATED     (high)     top-10 > 60%
│   ├── DEV_HOLD_HIGH          (high)     dev > 25%
│   ├── SNIPER_DOMINATED       (high)     botVolumeRatio > 85% [checked before BOT_DOMINATED]
│   ├── FLASH_PUMP_DUMP        (high)     ATH < 10min AND drawdown > -70%
│   ├── DEV_DUMPING            (high)     devDumpPct24h > 15% [DORMANT]
│   ├── REPEAT_LAUNCH_PUMPED   (high)     same symbol prev > $100k MC
│   ├── FREEZE_AUTH_ACTIVE     (medium)   freeze authority active
│   ├── TOP10_ELEVATED         (medium)   top-10 40–60%
│   ├── DEV_HOLD_ELEVATED      (medium)   dev 10–25%
│   ├── LOW_HOLDER_COUNT       (medium)   holderCount < 50
│   ├── BOT_DOMINATED_VOLUME   (medium)   botVolumeRatio 70–85%
│   ├── STALLED_ON_BONDING_CURVE (med/hi) not graduated at 30min (med) / 90min (hi)
│   ├── NO_SOCIAL_PRESENCE     (low)      no Twitter/Telegram/website
│   └── REPEAT_LAUNCH          (low)      same symbol prev > $10k MC
│
├── scorer.ts         Flags → 3 INDEPENDENT probability scores
│   ├── coinToFeatures(coin)   extract EngineFeatures from Coin object
│   ├── Rug score:      intentional exit signals (mint, LP, dev hold, prior launch)
│   ├── Collapse score: organic dump signals (bots, low holders, whale conc, drawdown)
│   ├── Sustain score:  positive signal accumulation (LP locked, graduated, low dev, etc.)
│   └── overallRisk:    50 + flagPenalties + agePenalty + mcPenalty - positiveReduction
│                       MC < $5K + not graduated → +10 mcPenalty
│                       holderGrowth24h > 20% → up to +8 positiveReduction
│
├── technicals.ts     Chart-based TA (synchronous, no network)
│   ├── analyzeTechnicals(priceHistory, features) → TechnicalAnalysis
│   │       { signal: ENTRY|WAIT|AVOID, indicators, signalScore, signalReason }
│   ├── applyTradingMindset(priceHistory, features, mcap) → MindsetAnalysis
│   │       { signal: GREEN|RED|STANDBY|LIQUIDITY_GAP, statusLine, reasons,
│   │         step1Macro, step2Setup, step3Entry,
│   │         slPrice, tpPrice, slMcap, tpMcap, rrRatio, trailingNote }
│   └── checkMacroEMAStructure(priceHistory) → boolean | null
│           Used by HIGH CONFIDENCE scanner filter
│
├── factCheck.ts      bespoke-minicheck LLM hallucination detection
│   ├── buildGroundTruthDocument(feats, flags) → plain-English ground truth string
│   └── factCheckNarrative(narrative, document) → FactCheckResult
│           { filtered: string, removedCount, checkedCount, available }
│           Splits LLM output into sentences, checks each via bespoke-minicheck
│           Fail-open: returns full narrative if minicheck not running
│
├── feedback.ts       localStorage training store
│   ├── logAnalysis(result, coinName)
│   ├── recordOutcome(mint, label)  → auto-calls trainModel()
│   ├── loadFeedback() → FeedbackEntry[]  (500 entry rolling window)
│   └── getFeedbackStats() → { totalAnalyzed, withOutcomes, highRiskAccuracy }
│
├── learner.ts        Adaptive weight learning
│   ├── trainModel()  reads feedback → per-flag rug-rate multipliers
│   ├── learnedMultiplier = clamp(rugRate / overallBadRate, 0.1, 3.0)
│   ├── getSimilarityBoost()  up to +20 confidence from pattern matching
│   └── getModelVersion()  "1.0.0-rules" | "1.1.0-trained-{N}"
│
└── autoTrainer.ts    Auto-labeling by price action (2h+ after first seen)
    ├── processReviewQueue()  fetches DexScreener for aged coins → deriveOutcome()
    │       rugged:    liqUsd < $50 AND priceChange < -85%
    │       collapsed: vol < $300 OR (priceChange < -50% AND vol < $2k)
    │       pumped:    MC > $500k AND vol > $30k AND priceChange > 0
    │       held:      MC > $8k AND vol > $300
    └── syncFeedbackToBackend()  uploads to FastAPI after processing
```

---

## ML Backend Architecture

```
backend/
│
├── main.py           FastAPI app, CORS (localhost:5173/4173/3000), lifespan
│
├── db/
│   ├── database.py   SQLAlchemy engine, SessionLocal, desktopcoin.db
│   └── models.py     FeedbackEntry table (mint, features_json, outcome, timestamp…)
│
├── routers/
│   ├── feedback.py   POST /api/feedback       store labeled training sample
│   ├── predict.py    POST /api/predict        XGBoost rug probability
│   └── model.py      POST /api/model/train    trigger retrain
│                     GET  /api/model/status   isTrained, trainingSamples, featureImportances
│
└── services/
    ├── features.py   27-feature vector from FeedbackEntry
    │   Raw: age_minutes, market_cap_usd, volume_5m, holder_count,
    │        dev_hold_pct, top10_holder_pct, bot_volume_ratio,
    │        prior_launch_max_mcap, reply_count, initial_buy_sol,
    │        v_sol_reserves, risk_score, confidence_score,
    │        mint_authority_active, freeze_authority_active, lp_locked,
    │        lp_owned_by_dev, has_twitter, has_telegram, has_website,
    │        is_graduated, is_king_of_hill
    │   Derived: has_social, lp_risk, age_bucket, mcap_bucket,
    │            reply_has_activity (log-transformed where skewed)
    │
    ├── trainer.py    XGBoost with dataset-size-adaptive hyperparams:
    │                 n < 50:  max_depth=2, min_child_weight=1, gamma=0.0, lr=0.10
    │                 n < 200: max_depth=3, min_child_weight=2, gamma=0.05, lr=0.05
    │                 n ≥ 200: max_depth=4, min_child_weight=3, gamma=0.10, lr=0.03
    │                 CV with 3 folds at 50+ samples
    │
    └── predictor.py  Loads model from ./models/xgboost_model.json, returns p(rug)
```

---

## Frontend ML Blend Logic

```
useRiskAnalysis.ts → blendWithML()

if backend offline:          score = rulesScore (100%)

if backend online:
  samples   = backendStatus.trainingSamples
  mlWeight  = min(0.8, 0.6 + (samples - 20) / 900)   // 0.60 → 0.80
  ruleWeight = 1 - mlWeight

  blendedOverallRisk       = mlScore × mlWeight + rulesScore × ruleWeight
  blendedRugProbability    = mlRug × mlWeight + rulesRug × ruleWeight
  blendedCollapse          = mlCollapse × mlWeight + rulesCollapse × ruleWeight  ← independent
  blendedSustainability    = mlSustain × mlWeight + rulesSustain × ruleWeight    ← independent

  NOTE: collapse and sustain are NOT recalculated from blendedOverallRisk.
        Each is blended from its own signal group independently.
```

---

## Key External APIs

| Service | Used For | Auth | Rate Limit |
|---------|----------|------|------------|
| pumpportal.fun WebSocket | Live new token feed + trade events | None | None |
| DexScreener `/latest/dex/tokens/{mint}` | Price, MC, volume, social links, multi-tf data | None | Moderate |
| DexScreener `/latest/dex/tokens/{a,b,c}` | 15s batch MC refresh (up to 30 addrs) | None | Moderate |
| DexScreener `/latest/dex/search?q={symbol}` | Prior-launch max MC detection | None | Moderate |
| Helius RPC (mainnet + beta, races both) | Holder count (showZeroBalance:false), mint/freeze auth, top-10 | `VITE_HELIUS_API_KEY` | Free tier generous |
| Helius Enhanced TX API | Wallet swap history for trade import (no type filter) | `VITE_HELIUS_API_KEY` | Free tier |
| Birdeye `/defi/token_overview` | holderGrowth24h, holder count fallback | `VITE_BIRDEYE_API_KEY` | Free tier |
| CoinGecko `/simple/price?ids=solana` | SOL/USD price (refreshed every 5 min) | None | 30 req/min |
| Raydium AMM V4 program | LP lock verification | None (on-chain) | RPC rate limit |
| Solana mainnet RPC | Fallback for metadata + bonding curve | None | Low (public) |
| Ollama llama3.2 (localhost:11434) | LLM narrative summaries (optional) | None | Local only |
| Ollama bespoke-minicheck (localhost:11434) | LLM hallucination fact-checking (optional) | None | Local only |

---

## LocalStorage Keys

| Key | Content | Max Size |
|-----|---------|----------|
| `ai_engine_feedback_v1` | FeedbackEntry[] — analysis + outcome labels | 500 entries |
| `ai_engine_learned_model_v1` | LearnedModel — per-flag multipliers + version | ~5 KB |
| `imported_trades_v1` | ImportedTrade[] — Axiom CSV + wallet scan trades | 1000 entries |
| `dc_review_queue_v1` | ReviewQueueEntry[] — coins awaiting 2h auto-label | 500 entries |

---

## Component Dependency Map

```
App.tsx
├── usePumpFunCoins()          ← pumpFunService (WS) + DexScreener (15s refresh)
│       exports: coins, refreshCountdown, forceRefresh
│
├── useRiskAnalysis()          ← engine/* + all enrichment services
│
├── <RiskAnalysisPanel>        ← engine/feedback (logAnalysis, recordOutcome)
│
├── <TradeSuggestionPanel>     ← engine/technicals (analyzeTechnicals + applyTradingMindset)
│                                 Props: riskResult, features, currentPrice, mc, priceHistory
│
├── <TradeImportModal>         ← tradeImportService (parse, fetch, sync)
│
├── <HeaderWallet>             ← solana/WalletContext
├── <RealBalancePanel>         ← solana/connection + useWallet
└── <TestTransactionButton>    ← solana/connection + useWallet
```

---

## Adding a New Data Source (checklist)

1. Add new fields to `EngineFeatures` in `engine/types.ts`
2. Initialize them to `null` in `coinToFeatures()` in `engine/scorer.ts`
3. Write enrichment function in a new or existing service file
4. Call it in the pipeline in `useRiskAnalysis.ts` (after onChain, before Ollama)
5. Optionally add a heuristic rule in `engine/heuristics.ts` that uses the new fields
6. Add the feature to the backend's 27-vector in `backend/services/features.py`
7. Update `CLAUDE.md` feature table and this file's API table
