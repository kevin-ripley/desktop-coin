# DesktopCoin — Project Brief for Claude

> Read this file first at the start of every session.
> Keep it up to date as features are built.
> For deep implementation detail, see `gemini_instructions.md`.

---

## What This App Is

A desktop Solana memecoin scanner and AI risk analyzer. It watches pump.fun token launches in real time, scores each coin using an on-chain rule-based engine, and lets users look up any token by contract address to get a full risk analysis and record outcomes to train the model.

**Stack:** Vite + React + TypeScript + Tailwind CSS. No backend. Outputs a single HTML file via `vite-plugin-singlefile`.

---

## Current State (as of 2026-03-17)

### Working Features

| Feature | Status | Key Files |
|---------|--------|-----------|
| Live pump.fun token feed | ✅ | `src/hooks/usePumpFunCoins.ts`, `src/services/pumpFunService.ts` |
| Live trade event subscription (volume5m, price, priceHistory) | ✅ | `src/services/pumpFunService.ts` → `subscribeNewTokens()` + `subscribeMint()` |
| SOL price (CoinGecko) | ✅ | `src/services/pumpFunService.ts` → `fetchSolPrice()` |
| Token metadata (IPFS/Arweave, CORS-safe whitelist) | ✅ | `src/services/pumpFunService.ts` → `fetchTokenMetadata()` |
| AI risk scoring engine | ✅ | `src/engine/` (all 8 files) |
| Adaptive learned weights (per-flag rug-rate multipliers) | ✅ | `src/engine/learner.ts` |
| HIGH CONFIDENCE / ALL COINS filter toggle | ✅ | `src/App.tsx` → `showAllCoins` state |
| Risk score badge on each live coin (R##) | ✅ | `src/App.tsx` scanner list |
| Dedicated Coin Analysis tab (full-width, main panel) | ✅ | `src/App.tsx` `analysis` tab |
| Full AI analysis panel | ✅ | `src/components/RiskAnalysisPanel.tsx` |
| On-chain metrics in Analysis tab (Dev Hold, Top 10 from RPC) | ✅ | `src/hooks/useRiskAnalysis.ts` → returns `features` |
| Outcome recording (RUGGED / COLLAPSED / HELD / PUMPED) | ✅ | `src/components/RiskAnalysisPanel.tsx` + `src/engine/feedback.ts` |
| Model correctness indicator (✓ / ✗) | ✅ | `src/engine/feedback.ts` → `wasModelCorrect()` |
| AI Lab tab — dynamic version, per-flag reliability bars, retrain button | ✅ | `src/App.tsx` AI tab |
| Export training data (JSON download) | ✅ | `src/App.tsx` AI Lab → Export Training Data button |
| CA search field on Coin Analysis tab | ✅ | `src/App.tsx` analysis tab |
| CA paste lookup (any pump.fun token by address) | ✅ | `src/services/tokenLookupService.ts` |
| On-chain enrichment via Helius (holder count, mint auth, top-10) | ✅ | `src/engine/onChain.ts`, `src/services/heliusService.ts` |
| DexScreener enrichment (maxDrawdown1h, botVolumeRatio, volume5m, marketCap) | ✅ | `src/services/dexScreenerService.ts` → `enrichFeaturesFromDex()` |
| Optional Ollama LLM enhancement | ✅ | `src/engine/explain.ts` → `enrichWithOllama()` |
| Phantom wallet connect | ✅ | `src/solana/WalletContext.tsx`, `src/components/HeaderWallet.tsx` |
| SOL balance display | ✅ | `src/components/RealBalancePanel.tsx` |
| Simulation buy / SL / TP | ✅ | `src/App.tsx` → `handleQuickBuy()` |
| Training dataset (localStorage) | ✅ | `src/engine/feedback.ts` |

### How the Learning Works

1. You analyze a coin → `logAnalysis()` stores the result **including which flags fired** (`flagCodes[]`)
2. You record what actually happened (RUGGED / COLLAPSED / HELD / PUMPED) → `recordOutcome()` saves the label then calls `trainModel()` automatically
3. `trainModel()` reads all labeled entries and computes for each flag: `rugRate = bad_outcomes / total_appearances`
4. `learnedMultiplier = clamp(rugRate / overallBadRate, 0.1, 3.0)` — flags that reliably predicted rugs get up to 3× their base weight; flags that didn't get down to 0.1×
5. On the next `scoreToken()` call, the scorer applies these multipliers instead of fixed weights
6. `getSimilarityBoost()` adds up to +20 confidence points when the active flags have many historical examples
7. Model version upgrades from `1.0.0-rules` → `1.1.0-trained-{N}` once 5+ outcomes are labeled

### Known Limitations (Phase 1)

- Adaptive weights are naive Bayes-style (per-flag rug-rate multipliers), not a true ML model — Phase 2 adds XGBoost
- `bundlePct` / `sniperHold` always `—` (requires specialized bundle detection service)
- `devHoldPct` is largest single holder as dev proxy — accurate only after RPC enrichment on coin select
- Holder count now populated via Helius `getTokenAccounts` (exact total) when a coin is selected; `—` until RPC enrichment completes
- Solana RPC uses `api.mainnet-beta.solana.com` as fallback — can be slow under load
- Ollama `ERR_CONNECTION_REFUSED` in console is expected when Ollama is not running — app falls back to template summaries silently

---

## File Map

```
src/
  App.tsx                         Main app. Tabs: Scanner, Coin Analysis, Portfolio, Trades, AI Lab.
  engine/
    types.ts                      EngineFeatures, RiskResult, RiskFlag, RiskCategory interfaces
    heuristics.ts                 9 rug-pull detection rules → RiskFlag[]
    scorer.ts                     Combines flags → risk/confidence scores. coinToFeatures().
                                  Applies learnedMultipliers from learner.ts. Dynamic modelVersion.
    explain.ts                    Template explanations + optional Ollama (localhost:11434)
    onChain.ts                    Solana RPC enrichment (mint auth, freeze auth, top-10 holders)
    feedback.ts                   localStorage training dataset. logAnalysis(), recordOutcome(),
                                  getRecentOutcomes(), wasModelCorrect(), getFeedbackStats().
                                  recordOutcome() auto-retrains after each new label.
    learner.ts                    Adaptive weight learning. trainModel() reads feedback, computes
                                  per-flag rug-rate multipliers, persists LearnedModel to localStorage.
                                  getModelVersion() returns dynamic version string.
                                  getSimilarityBoost() adds confidence from historical pattern matches.
    index.ts                      Re-exports all engine public API
  hooks/
    usePumpFunCoins.ts            Live WS feed. Fast-scores on arrival. Subscribes to trade events.
    useRiskAnalysis.ts            fast → onChain → DexScreener → Ollama pipeline. Returns result + features.
  services/
    pumpFunService.ts             pumpportal.fun WS (new tokens + trade events), IPFS metadata,
                                  CoinGecko SOL price. subscribeNewTokens() returns { cleanup, subscribeMint }.
    tokenLookupService.ts         CA lookup: DexScreener (primary) → Solana RPC (fallback)
    heliusService.ts              Helius RPC connection + getTokenHolderCount().
                                  heliusConnection uses stable mainnet URL for @solana/web3.js calls.
                                  getTokenHolderCount races beta + mainnet fetch — fastest wins.
                                  Falls back to public mainnet RPC if not configured.
    dexScreenerService.ts         DexScreener enrichment. enrichFeaturesFromDex() adds maxDrawdown1h,
                                  botVolumeRatio (from txns.h1 buy/sell counts), volume5m, marketCapUsd.
                                  Free, no API key, CORS-open. Only overwrites null/zero fields.
  components/
    RiskAnalysisPanel.tsx         AI verdict UI. Outcome buttons. Model correctness indicator.
    HeaderWallet.tsx              Phantom connect/disconnect
    RealBalancePanel.tsx          On-chain SOL balance (read-only)
    TestTransactionButton.tsx     Devnet test transaction
  solana/
    connection.ts                 Solana Connection. Reads VITE_SOLANA_CLUSTER / VITE_RPC_ENDPOINT.
    WalletContext.tsx             Phantom wallet provider
```

---

## Architecture Decisions (do not reverse without discussion)

| Decision | Reason |
|----------|--------|
| No backend (Phase 1) | App is frontend-only. Add FastAPI backend in Phase 2 when ML model is ready. |
| No Claude/OpenAI API | Use local Ollama (llama3.2 at localhost:11434) for narrative summaries. Graceful fallback to templates if not running. |
| pump.fun REST API blocked | Cloudflare challenge — cannot be proxied. Use pumpportal.fun WebSocket + IPFS + CoinGecko instead. |
| CA lookup uses DexScreener first | `api.dexscreener.com/latest/dex/tokens/{mint}` — free, no key, CORS-open. Falls back to Solana RPC only for tokens not yet indexed. |
| No Node.js Buffer in browser code | Vite builds don't have Buffer globally. Use DataView + TextEncoder/Decoder + Uint8Array instead. |
| Training data in localStorage | Phase 1 self-improvement. Export to JSON for Phase 2 ML training when 500+ outcomes are recorded. |
| VITE_RPC_ENDPOINT is for wallet only | Do NOT use it in tokenLookupService — it may be a devnet endpoint. Lookup service uses its own mainnet RPC list. |

---

## Environment Variables

```
VITE_SOLANA_CLUSTER=mainnet-beta   # or devnet (default: devnet) — wallet only
VITE_RPC_ENDPOINT=                 # optional custom RPC for wallet (devnet or mainnet)
VITE_TRADING_MODE=LIVE             # only set this when ready for real trades (default: simulation)
VITE_HELIUS_URL=https://mainnet.helius-rpc.com/   # Helius stable mainnet (AI enrichment only)
VITE_HELIUS_BETA_URL=https://beta.helius-rpc.com  # Helius beta — lowest latency, optional
VITE_HELIUS_API_KEY=               # Helius API key — get free at helius.dev
```

---

## What's Next (Phase 2 priorities)

1. **Dev wallet clustering** — group wallets by timing/behavior to improve `devHold` accuracy
2. **LP lock verification** — parse Raydium pool accounts for graduated coins
3. **Birdeye API** — token analytics, 24h volume, price history (free tier, API key required)
4. **Python ML backend** — FastAPI + XGBoost trained on the localStorage feedback export (target: 500+ labeled outcomes)

---

## Reference Files

- `gemini_instructions.md` — full implementation blueprint for the AI engine (Sections 0–19)
- `CLAUDE.md` — this file (current state + quick reference)
