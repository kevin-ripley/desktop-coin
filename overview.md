# DesktopCoin — Application Overview

> Complete guide to every page, how to use it, and what's still being built.
> Generated 2026-03-22, updated 2026-03-23 (snipe mode, wallet reconciliation, sell buttons).

---

## Table of Contents

1. [Introduction](#introduction)
2. [Prerequisites & Setup](#prerequisites--setup)
3. [Page 1 — Live Scanner](#page-1--live-scanner)
4. [Page 2 — Coin Analysis](#page-2--coin-analysis)
5. [Page 3 — Portfolio](#page-3--portfolio)
6. [Page 4 — My Trades](#page-4--my-trades)
7. [Page 5 — AI Lab](#page-5--ai-lab)
8. [Page 6 — Trading Bot (Jupiter)](#page-6--trading-bot-jupiter)
9. [Page 7 — Sniper Bot](#page-7--sniper-bot)
10. [Page 8 — Strategy Lab](#page-8--strategy-lab)
11. [Roadmap — Missing Features](#roadmap--missing-features)

---

## Introduction

DesktopCoin is a desktop Solana memecoin scanner and AI risk analyser. It watches pump.fun token launches in real time, scores each coin using an on-chain rule-based engine, lets users look up any token by contract address, records outcomes to train the model, and imports real trading history from Axiom CSV or on-chain wallet scan so the AI can learn from actual P&L.

**Architecture at a glance**

| Layer | Technology | Purpose |
|-------|-----------|---------|
| Frontend | Vite + React + TypeScript + Tailwind | All UI, WebSocket connection, analysis engine |
| AI Engine | XGBoost + adaptive rule weights | Risk scoring, heuristic flags |
| Backend | FastAPI + SQLite | Persistent feedback, ML training, bot execution |
| Data | pump.fun WS, DexScreener, Helius RPC | Live token data, on-chain metrics |

---

## Prerequisites & Setup

### Frontend only (most features)
```bash
npm install
cp .env.example .env.local        # fill in keys below
npm run dev                        # Vite dev server at http://localhost:5173
```

Required env vars for full functionality:
```
VITE_HELIUS_API_KEY=        # free at helius.dev — required for on-chain enrichment + wallet scan
VITE_BIRDEYE_API_KEY=       # free at birdeye.so — optional, enhances holder growth data
```

### Backend (ML + bots)
```bash
pip install -r backend/requirements.txt
uvicorn backend.main:app --reload --port 8000
```

Backend creates `desktopcoin.db` on first start. Requires ≥20 labeled outcomes before XGBoost can train.

### Ollama (optional — LLM narrative summaries)
```bash
ollama pull llama3.2           # narrative generation
ollama pull bespoke-minicheck  # hallucination detection
# Runs automatically at localhost:11434 — no config needed
```

If Ollama isn't running, AI explanations fall back to templates. `ERR_CONNECTION_REFUSED` in the console is expected and harmless.

---

## Page 1 — Live Scanner

**Tab icon:** ⚡ (Zap) | **Route:** `scanner`

### What This Page Does

The Live Scanner streams new pump.fun token launches in real time and applies instant AI risk scoring to each coin as it arrives. It is the primary discovery tool — every coin you analyse starts here.

### Data Sources

| Source | Refresh | Data Provided |
|--------|---------|--------------|
| Helius logsSubscribe (backend WS proxy) | Live | New token events |
| pumpportal.fun WS (per-mint trade events) | Live | volume5m, price, priceHistory |
| DexScreener batch | Every 15 s | Market cap, price updates |
| Helius RPC | On demand | Holders, dev hold %, top-10 |
| CoinGecko | Every 5 min | SOL/USD price |

### UI Layout

```
┌──────────────────────────────────────────────────────────────┐
│ [HIGH CONFIDENCE] [ALL COINS]   Paste CA...   [↺ 12s] LIVE  │
├──────────────────────────────────────────────────────────────┤
│ 🖼 COIN NAME · symbol  [NEW][DEX]  R47  S:B  V:$62k         │
│    ●●○  5m   $48k   $21k   142   12%   [ANALYZE]            │
│ ─────────────────────────────────────────────────────────────│
│ 🖼 ANOTHER COIN ...                                           │
└──────────────────────────────────────────────────────────────┘
```

**Each coin row shows:**
- Thumbnail image, name, symbol
- Status badges: `NEW` (< 5 min), `DEX` (on DexScreener), `GRAD` (graduated to Raydium), `👑 KING`
- Risk badge `R##` — red (≥ 60), amber (40–60), green (< 40)
- Hype grade `S:B` — grade S/A/B/C/D with 0–100 score
- Volume badge `V:$XXk` — 5-minute volume
- Social dots — Twitter (●) / Telegram (●) / Website (●); filled = active
- Age, market cap, 5m volume, holder count, dev hold %
- `ANALYZE` button (hover to reveal)

### Filter Modes

#### HIGH CONFIDENCE (default)
All 5 gates must pass. Unknown values pass through rather than exclude.

| Gate | Rule | Passes when unknown |
|------|------|---------------------|
| Market Cap | ≥ $18,000 | — (always required) |
| Risk Score | < 60 | Unscored coins pass |
| Macro EMA | EMA 25 > EMA 75 + positive slope | < 10 price points → pass |
| Dev Hold | ≤ 30% | devHold not loaded → pass |
| 5m Volume | ≥ $60,000 | No volume data → pass |

#### ALL COINS
Disables all gates except deduplication. Shows every token from the live feed.

### How to Use — Step by Step

**Discovering new coins:**
1. Open the app — the scanner starts automatically and begins streaming live coins.
2. Leave the filter on **HIGH CONFIDENCE** to see only coins with stronger signals.
3. Watch the risk badge `R##` and hype grade for quick triage.
4. When a coin looks interesting, click anywhere on its row to open the full **Coin Analysis** tab automatically.

**Looking up a specific token by contract address:**
1. Paste or type the mint address into the **"Paste CA…"** input box at the top.
2. The app queries DexScreener first, then falls back to Solana RPC.
3. The coin is injected into the scanner list and the **Coin Analysis** tab opens.

**Refreshing market cap data:**
- The countdown badge `↺ 12s` shows seconds until the next automatic DexScreener batch refresh.
- Click the `↺` button at any time to force an immediate refresh.

**Reading the coin row quickly:**
- `R##` — the instant AI risk score. Anything above 60 needs careful review.
- Hype grade — sentiment + social signal strength (S is best, D is weakest).
- Social dots — all grey = no socials (bearish signal for sustainability).
- Dev hold % — red if > 25%. Above 25% the AI penalises the rug probability score.
- Age — survivor strategy buys coins 90 s–8 min old. Very fresh (< 90 s) are still in the sniper dump window.

### What's Missing / Incomplete

| Gap | Impact |
|-----|--------|
| `bundlePct` always shows `—` | Can't detect bundled launches from the scanner |
| `sniperHold` always shows `—` | Can't flag sniper-dominated early buys |
| `DEV_DUMPING` flag never fires | `devDumpPct24h` has no data source |
| `RAPID_LP_WITHDRAWAL` fires only after 30 min cached baseline | Needs a second DexScreener reading 30+ min later to activate |
| DexScreener batch limited to first 30 coins | Coins 31+ don't get 15s MC refresh |

---

## Page 2 — Coin Analysis

**Tab icon:** 🔍 | **Route:** `analysis`

### What This Page Does

The full AI risk assessment panel for a single selected coin. Runs a 4-stage enrichment pipeline and returns three independent probability scores (rug, collapse, sustainability), 17+ heuristic flags, an LLM narrative, and a Trading Mindset signal with specific SL/TP levels expressed as market cap targets.

### Analysis Pipeline (runs automatically on selection)

| Stage | Time | Data Added |
|-------|------|-----------|
| 1 — Fast score | Instant | Basic heuristics from live feed data |
| 2 — On-chain | 1–3 s | Mint/freeze auth, top-10 holders, LP lock, dev wallet clustering |
| 2.5 — DexScreener | 1–2 s | Drawdown, bot volume ratio, buy pressure, price changes, liquidity |
| 3 — Full score | Immediate | Re-evaluates all flags with enriched data |
| 4 — LLM narrative | 2–8 s | Ollama generates explanation; bespoke-minicheck fact-checks it |
| 5 — ML backend | 1–2 s | XGBoost blend (if backend online + ≥20 training samples) |

### Layout Overview

```
┌─────────────────────────────────────────────────────────────┐
│ [ICON] COIN NAME (SYMBOL) · [GRAD] [KING]                   │
│ Contract: So11...aB3x                        Price: $0.000032│
├──────────────────┬──────────────────────────────────────────┤
│  Metrics Grid    │  AI VERDICT                              │
│  Price Chart     │  ├─ Risk Score: 67 / 100                 │
│  Social Links    │  ├─ Rug Prob / Collapse / Sustain        │
│  [BUY] [SL/TP]  │  ├─ Risk Flags (up to 5 shown)          │
│                  │  ├─ Positive Signals                     │
│                  │  └─ Outcome Recorder                     │
│                  ├──────────────────────────────────────────┤
│                  │  TRADING MINDSET                         │
│                  │  ├─ GREEN / RED / STANDBY / LIQUIDITY_GAP│
│                  │  ├─ SL MC / TP MC levels                 │
│                  │  └─ Technical signals grid               │
└──────────────────┴──────────────────────────────────────────┘
```

### The AI Verdict Panel

**Risk Score (0–100)**
- < 40 = green (lower risk)
- 40–60 = amber (moderate)
- ≥ 60 = red (high risk)

**Three Independent Scores**

| Score | What It Measures | Key Inputs |
|-------|-----------------|-----------|
| **Rug Prob** | Intentional exit signals | Mint auth, freeze auth, LP dev-owned, prior rug launch |
| **Collapse Risk** | Organic dump signals | Bot volume, whale concentration, low holders, no socials |
| **Sustainability** | Positive signal accumulation | LP locked, mint revoked, graduated, active socials |

These scores are independent — high rug probability does not automatically mean high collapse risk.

**Rug Gate** (second-layer ML — requires backend + `rug_detector.joblib`)
- Shows `🛡️ CLEAR` or `🛡️ BLOCKED` with probability.
- Falls back gracefully to "model not available" if file is missing.

**Heuristic Flags (17+ total)**

| Flag | Severity | Condition |
|------|----------|-----------|
| `LP_DEV_CONTROLLED` | Critical | LP not locked AND dev-owned |
| `RAPID_LP_WITHDRAWAL` | Critical | Liquidity dropped > 40% vs 30-min-old cache |
| `MINT_AUTH_ACTIVE` | High | Mint authority not revoked |
| `TOP10_CONCENTRATED` | High | Top-10 holders > 60% |
| `DEV_HOLD_HIGH` | High | Dev holds > 25% |
| `DEV_DUMPING` | High | devDumpPct24h > 15% *(dormant — no data source)* |
| `FLASH_PUMP_DUMP` | High | ATH within 10 min AND drawdown > −70% |
| `SNIPER_DOMINATED` | High | Bot volume ratio > 85% |
| `REPEAT_LAUNCH_PUMPED` | High | Symbol previously reached > $100k MC |
| `DEV_EXIT_SIGNAL` | High | Heavy sell pressure + steep price drop (proxy for dev dumping) |
| `FREEZE_AUTH_ACTIVE` | Medium | Freeze authority active |
| `TOP10_ELEVATED` | Medium | Top-10 holders 40–60% |
| `DEV_HOLD_ELEVATED` | Medium | Dev holds 10–25% |
| `BOT_DOMINATED_VOLUME` | Medium | Bot volume ratio 70–85% |
| `LOW_HOLDER_COUNT` | Medium | Fewer than 50 holders |
| `STALLED_ON_BONDING_CURVE` | Medium/High | Not graduated at 30 min / 90 min |
| `NO_SOCIAL_PRESENCE` | Low | No Twitter, Telegram, or website |
| `REPEAT_LAUNCH` | Low | Symbol previously reached > $10k MC |

**Outcome Recorder**

| Button | Meaning | P&L Equivalent |
|--------|---------|---------------|
| `RUGGED` | Intentional dev exit | < −85% |
| `COLLAPSED` | Organic death | −85% to −40% |
| `HELD` | Coin survived, stable to moderate gains | −40% to +150% |
| `PUMPED` | Consistently exploding higher (rare) | > +150% |

After recording, the AI updates adaptive weights and the version number increments.

### The Trading Mindset Panel

**3-Step Hierarchy (all must pass for GREEN)**

| Step | Check |
|------|-------|
| Liquidity Gate | volumeH1 / (volumeH6 / 6) ≥ 0.6 AND last-5 price spread ≤ 1.5% |
| Step 1 — Macro Trend | EMA 25 > EMA 75 AND positive slope |
| Step 2 — Micro Setup | RSI-5 dipped below 20 in last 20 prices; current RSI > 25 |
| Step 3 — Entry Confirm | Current price > EMA 25 |

| Badge | Meaning | Action |
|-------|---------|--------|
| 🟢 GREEN | All steps pass | Enter now; use the SL/TP levels shown |
| 🔴 RED | Price below EMA 25 | Wait for re-entry above EMA 25 |
| 🟡 STANDBY | Macro or micro setup not met | Watch; not yet time to enter |
| ⚫ LIQUIDITY_GAP | Volume draining or spread too wide | Do not trade |

**GREEN Levels (1:2 Risk:Reward)**
- **SL MC** = translated from lowest price of last 5 price points
- **TP MC** = current MC + 2 × (current MC − SL MC)
- Extended targets TP1/2/3 shown at market-cap multipliers based on current MC range

**Technical Signals Grid** (secondary reference)

| Signal | Measurement |
|--------|------------|
| RSI-5 | Wilder smoothing; oversold < 20, overbought > 70 |
| EMA Crossover | EMA 25 vs EMA 75; bullish if 25 > 75 with positive slope |
| Momentum | m5/h1/h6 normalized to per-hour rate; accelerating / decelerating / reversing |
| Volume Trend | h1 vs h6/6 baseline; expanding / contracting |
| Buy Pressure h1 | h1 buys / (buys + sells) from DexScreener |

### How to Use — Step by Step

**Analysing a coin:**
1. Click any row in the Live Scanner — the Coin Analysis tab opens automatically.
2. Wait for `100% data loaded` — usually 3–5 seconds.
3. Read the **Risk Score** first. Above 60 = exercise extreme caution.
4. Check the flags list — any `CRITICAL` or multiple `HIGH` flags are hard-stop signals.
5. If risk < 55 and confidence ≥ 30, read the **Trading Mindset** signal.
6. For GREEN — note the SL/TP market cap levels for position sizing.

**Recording an outcome:**
1. Wait until the coin's fate is clear (30 min–2 hours after analysis).
2. Return to the analysis (click it in scanner or paste the CA again).
3. Click RUGGED / COLLAPSED / HELD / PUMPED.
4. The model updates immediately; version increments after 5+ labels.

**Making a simulated buy:**
1. Connect Phantom wallet (top of sidebar).
2. Click **BUY 0.1 SOL** — creates a paper position (no real SOL spent).
3. The position appears in the **Portfolio** tab with live P&L.

**Setting a Stop-Loss / Take-Profit:**
1. Click **SET SL/TP** — modal confirms "SL @ -25% | TP @ 120%" placed.
2. This is informational only; the actual management is manual in the current version.

### What's Missing / Incomplete

| Gap | Impact |
|-----|--------|
| `volatility1h` always 0 | `HIGH_VOLATILITY_1H` flag never fires — no extreme-volatility warning |
| `devDumpPct24h` always null | `DEV_DUMPING` flag dormant (covered by `DEV_EXIT_SIGNAL` proxy) |
| `bundlePct` / `sniperHold` always `—` | Bundle detection not available |

---

## Page 3 — Portfolio

**Tab icon:** 💼 | **Route:** `portfolio`

### What This Page Does

Tracks simulated paper positions and imported real trade history in one view. Shows live P&L for open simulated positions and AI-sync status for imported trades.

### Sections

**AI Learning Banner** (when imported trades exist)
```
🧠 47 imported trades · 12 outcomes fed to AI · 3 open · 9 closed
```

**Summary Stats Row** (when positions exist)

| Card | Shows |
|------|-------|
| Open Positions | Count of paper positions currently held |
| Total Invested | SOL spent across all open positions |
| Total P&L | Aggregate unrealised % gain/loss |

**Simulated Positions**
Each card: token name, entry price, current price (live), P&L %, current value in SOL, **Close** button.

**Imported Trades**
Newest first, up to 50: BUY (green) / SELL (orange) / CLOSED (blue) badge, token name, SOL amount, P&L %, `AI ✓` badge if synced to feedback store.

### How to Use — Step by Step

**Importing trades from Axiom CSV:**
1. In Axiom: Portfolio → Export → Download CSV.
2. Click **Import Trades** in the portfolio header.
3. Drag and drop your `.csv` file into the upload zone.
4. Review the preview table — check P&L values and AI outcome labels.
5. Click **Import X Trades & Teach AI (Y outcomes)** to confirm.
6. Closed trades with clear P&L immediately update the AI model.

**Importing trades from your wallet:**
1. Click **Import Trades** → switch to the **Wallet Scan** tab.
2. Paste your Solana wallet address.
3. Click **Scan** (requires `VITE_HELIUS_API_KEY` in `.env.local`).
4. Wait for up to 100 transactions to be fetched and parsed.
5. Review the preview table, then confirm import.

**Closing a simulated position:**
1. Find the position in the Simulated Positions section.
2. Click **Close** — the position is marked closed with the current price as exit.

**Clearing imported trades:**
- Click **Clear all** next to "IMPORTED TRADES" to remove all imported data.

### What's Missing / Incomplete

| Gap | Impact |
|-----|--------|
| No Trade Analytics panel | No win-rate histogram by risk score bucket *(Phase 3 planned)* |
| Simulated positions are paper-only | No real SOL buy execution from this page |

---

## Page 4 — My Trades

**Tab icon:** 📊 | **Route:** `trades`

### What This Page Does

A chronological list of all simulated trades created via the **BUY** button in Coin Analysis.

### Layout

Each entry shows: type badge (BUY/SELL), coin name, P&L %, entry amount and price in monospace.

```
[BUY]   GROKCAT          +218%
0.25 SOL @ 0.00032 sats
```

### How to Use

This page updates automatically as you create and close simulated positions in Coin Analysis. No manual interaction is required beyond navigating here.

### What's Missing / Incomplete

| Gap | Impact |
|-----|--------|
| No Trade Analytics panel | Planned home for win rate by risk bucket, P&L chart, best/worst trades *(Phase 3)* |
| No filter or sort controls | Can't filter by outcome or sort by P&L |
| No export from this page | Use AI Lab → Export Data for a JSON download |

---

## Page 5 — AI Lab

**Tab icon:** 🧠 | **Route:** `ai`

### What This Page Does

Control centre for the self-improving risk model. Shows model health, per-flag reliability, recent outcomes, and the XGBoost ML backend panel. Trigger training, export data, and import AI research results here.

### Sections

#### Model Status Card
- **Version**: `1.0.0-rules` → `1.1.0-trained-N` after 5+ labeled outcomes
- **Progress bar**: X / 5 outcomes toward adaptive mode
- **Right side**: high-risk accuracy %, outcomes recorded count

#### Control Buttons

| Button | Action |
|--------|--------|
| **Auto-Train (N ready)** | Fetches DexScreener for 2h+ old coins, derives outcome labels, retrains automatically |
| **Retrain Model** | Manually recomputes per-flag rug rates and adaptive multipliers |
| **Export Data** | Downloads `desktopcoin-training-YYYY-MM-DD.json` with all feedback entries |

#### Flag Reliability Panel
Shows flags with ≥ 5 labeled samples:
- Red bar ≥ 70% rug rate (reliable rug predictor)
- Amber 40–70%
- Gray < 40%

Updates every time you record an outcome or run auto-train.

#### Recent Outcomes Panel
Last 6 labeled coins, newest first:
- ✓ = model was correct
- ✗ = model was wrong (highlighted red)
- ? = not yet labeled

#### ML Backend Panel

| Element | Shows |
|---------|-------|
| Status | 🟢 Connected / 🔴 Offline |
| XGBoost status | Active (≥20 samples trained) or Untrained |
| Training samples | Count in backend SQLite DB |
| ROC-AUC | Cross-validation accuracy % |
| Bad-outcome rate | % of training data that was rugged/collapsed |
| Feature importances | Top 6 features as % bar chart |

**Blend ratios:**
- 20–199 samples → 60% ML / 40% rules
- 200+ samples → 80% ML / 20% rules
- Each score (rug / collapse / sustain) blended independently

**Auto-retrain:** Recording a labeled outcome triggers automatic XGBoost retraining after a 60-second debounce — no manual step needed.

#### Research Import Panel
Paste JSON from an external AI research agent to update internal threshold parameters:
```json
{ "bot_volume_ratio_high": 0.82, "holder_count_min": 45 }
```
Shows a diff preview before applying. Warns if a value is 1000× the default (likely a unit mismatch).

### How to Use — Step by Step

**Setting up the AI for the first time:**
1. Analyse coins and record outcomes (RUGGED / COLLAPSED / HELD / PUMPED) in Coin Analysis.
2. After 5 outcomes, adaptive weights activate automatically (`1.1.0-trained-5`).
3. After 20+ outcomes, start the backend and click **Train ML Model** in the ML Backend panel.
4. XGBoost activates and blends with rule scores for all future analyses.

**Using Auto-Train:**
1. The button shows how many coins are ready: **Auto-Train (12 ready)**.
2. Coins are "ready" after ≥ 2 hours — their fate is more predictable.
3. Click the button — it processes in batches and shows `Reviewing… 5/12`.
4. A banner on completion shows how many new labels were added.
5. The model retrains automatically after auto-train completes.

**Monitoring model health:**
- Flag reliability bars ≥ 70% = most reliable rug signals.
- Recent outcomes `✗` = cases where model was wrong — use them to calibrate expectations.
- ROC-AUC > 0.9 = good accuracy.

**Importing AI research results:**
1. Paste JSON into the Research Import textarea.
2. Click **Preview Changes** — review the diff.
3. Click **Apply & Save** to update active thresholds.

### What's Missing / Incomplete

| Gap | Impact |
|-----|--------|
| Auto-retrain silently fails if backend offline | 60-second debounce fires but error is not surfaced to user |
| No built-in experiment runner | Research import accepts external results only |

---

## Page 6 — Trading Bot (Jupiter)

**Tab icon:** 🤖 | **Route:** `bot`

### What This Page Does

Automated cross-DEX arbitrage bot running on the FastAPI backend with a dedicated signing keypair. Detects price spreads between Raydium and Orca, executes when net spread exceeds the configured threshold after fee drag.

**Default: Simulation mode.** No real SOL is spent unless `VITE_TRADING_MODE=LIVE` + `VITE_SOLANA_CLUSTER=mainnet-beta` are both set.

### Strategies

| Strategy | Targets | Mechanism |
|----------|---------|-----------|
| **Cross-DEX** | Top-10 pump.fun coins by 5m volume | Raydium↔Orca spread; buy cheap, sell expensive |
| **LST Arbitrage** | jitoSOL, mSOL, bSOL, jupSOL, INF | Same mechanism; spreads widen at epoch transitions |
| **Round-trip** | SOL → token → SOL | Classic Jupiter best-route; rarely profitable on liquid pairs |

### Configuration Options

| Option | Default | Description |
|--------|---------|-------------|
| Position size | 0.01 SOL | SOL per trade |
| Priority fee | Medium (50k lam/tx) | ~1.1% drag on 0.01 SOL; ~0.22% on 0.05 SOL |
| Min spread % | 0.5% | Net spread after fee drag before executing |
| Max targets / cycle | 10 | All scanned in parallel, flat ~200ms regardless of count |
| Dynamic slippage max | 500 bps | Jupiter slippage tolerance for volatile pump.fun tokens |
| Scan interval | 4 s | Seconds between cycles |
| Stop-loss (SOL) | 0 (off) | Auto-stop if cumulative loss exceeds this |
| Take-profit (SOL) | 0 (off) | Auto-stop if cumulative profit exceeds this |

### Fee Drag Indicator

Live display next to the position size input:
- 🟢 Green — drag < 0.5% (profitable configuration)
- 🟡 Amber — drag 0.5–2% (marginal)
- 🔴 Red — drag > 2% (likely unprofitable)

A red warning appears if fee drag exceeds the configured min spread.

**Fee drag formula:** `(priority_fee_lamports × 2 + 10,000) / position_lamports × 100`

**Quick size presets:** `0.01 SOL` / `0.05 SOL` / `0.1 SOL`

### On-Chain Failure vs Timeout

The bot distinguishes two failure modes critically:

| Result | Meaning | Bot Action |
|--------|---------|-----------|
| `(True, False)` | Tx confirmed success | Continue trading |
| `(False, False)` | On-chain failure (slippage exceeded) | Retry once with fresh quotes; no tokens held; safe |
| `(False, True)` | Timeout — state unknown | Stop bot; tokens may be held; inspect wallet |

### Diagnostic Log Panel
- Filter: ALL / INFO / WARN / ERROR, with optional DEBUG toggle
- 500-entry rolling buffer, polled every 3 s
- Format: `HH:mm:ss [LEVEL] message | key=value data`

### Profit Sweep
On stop: automatically transfers `balance − starting_balance − 0.001 SOL` to `CUMULITIVE_WALLET`. Green banner confirms swept amount and provides a Solscan link.

### How to Use — Step by Step

**First-time setup:**
1. Set `BOT_PRIVATE_KEY` (base58 keypair) in `.env.local`.
2. Set `CUMULITIVE_WALLET` (destination for profit sweep) in `.env.local`.
3. Start the backend: `uvicorn backend.main:app --reload --port 8000`.
4. Fund the bot wallet with SOL (address shown in the bot page header under the key icon).
5. Optionally set `VITE_QUICKNODE_API_ACCESS_URL` for a faster, dedicated RPC endpoint.

**Running in simulation:**
1. Select **Cross-DEX** strategy (recommended for pump.fun tokens).
2. Check the fee drag indicator — ensure it's green for your chosen position size and priority.
3. Click **Start Bot** — real Jupiter quotes run but no transactions are submitted.
4. Watch the Diagnostic Log for `[SIM] Profitable spread accepted` messages.
5. Review stats cards over a few minutes to gauge strategy viability.

**Going live:**
1. Set `VITE_SOLANA_CLUSTER=mainnet-beta` and `VITE_TRADING_MODE=LIVE` in `.env.local`.
2. Restart the dev server to pick up env changes.
3. Start with small position size (0.01–0.05 SOL) and medium priority.
4. Monitor the log closely. If `Buy leg TIMED OUT` appears, click **Stop** and inspect the bot wallet.

**Stopping and sweeping profit:**
1. Click **Stop Bot** — the bot finishes any in-flight trade before stopping.
2. A green sweep banner appears showing SOL transferred to `CUMULITIVE_WALLET`.
3. Click **Reset** only if you want to clear all trade history and start fresh.

### What's Missing / Incomplete

| Gap | Impact |
|-----|--------|
| Spread streak resets on restart | Loses confidence in persistent spread windows after uvicorn restart *(Phase 2: JSON persistence)* |
| No SpreadObservation history | Can't identify which mints reliably show spreads over time *(Phase 2)* |

---

## Page 7 — Sniper Bot

**Tab icon:** 🎯 | **Route:** `sniper`

### What This Page Does

Automatically evaluates live scanner coins against strict multi-gate entry filters and opens paper positions on coins that pass. Manages positions with hard stop-loss, take-profit, moonbag trailing, and timeout exits.

**Always paper trading.** Live execution is blocked with a hard guard until the paper system is fully validated.

### Strategies

#### Survivor Momentum
- **Target:** Coins 90 s–8 min old, $15k–$60k MC
- **Thesis:** By 90 seconds the initial sniper bots have already dumped; we buy the organic breakout from real buyers
- **Exit:** −15% stop-loss, +50% take-profit (sell 75% → keep 25% moonbag with 10% trailing stop)

#### Pre-Graduation
- **Target:** Coins at 75–95% bonding curve fill ($52k–$65k MC)
- **Thesis:** Steep curve math gives asymmetric price appreciation per SOL in the final fill; Raydium listing is a near-guaranteed catalyst
- **Exit:** −15% stop-loss, +50% take-profit, OR exit at Raydium listing

### Entry Filters — Survivor

| Filter | Default | Purpose |
|--------|---------|---------|
| MC window | $15k–$60k | Avoid initial dump window / late fade |
| Age window | 90s–480s | Organic buyer window only |
| Mint revoked | Required | Honeypot prevention |
| AI risk score | < 55 | AI must agree this isn't a rug |
| Dev hold | < 25% | Dump risk floor |
| Bot volume ratio | < 70% | Reject wash-trading shells |
| Holder count | ≥ 30 | Must have real buyers |
| Liquidity | ≥ $5k | Exit liquidity floor |
| Volume trend | h1 ≥ 80% of h6 avg | Buyers must be accelerating |
| Buy pressure h1 | ≥ 45% | Selling must not dominate |
| 5m price change | > −20% | Not in a live dump |

### Entry Filters — Pre-Grad

| Filter | Default | Purpose |
|--------|---------|---------|
| MC window | $52k–$65k | Bonding curve 75–95% fill |
| Mint revoked | Required | Extreme risk near graduation |
| AI risk score | < 45 | Tighter threshold near $69k graduation |
| Dev hold | < 20% | Graduation dump risk |
| Liquidity | ≥ $15k | Deep liquidity expected near graduation |
| h1 volume | ≥ $5k | Curve must be progressing organically |
| LP not locked | Required | Not yet graduated |
| h1 price change | ≥ +5% | Must be progressing toward graduation |

### Fee & Slippage Model

**Round-trip cost estimates:**

| Component | Survivor | Pre-Grad |
|-----------|----------|----------|
| pump.fun fee (1%/leg × 2) | 2% | 2% |
| DEX LP fee (0.25%/leg × 2) | 0.5% | 0% (bonding curve, no DEX fee) |
| Priority fee (~0.1% at 0.1 SOL) | 0.1% | 0.1% |
| **Total round-trip** | **~2.35%** | **~2.1%** |

**Slippage tiers (applied at entry and exit):**

| Liquidity | Slippage Applied |
|-----------|-----------------|
| < $5,000 | Up to 10% (2.5× base) |
| $5,000–$20,000 | 3% (1.5× base) |
| > $20,000 | 2% (base rate) |

### Position Management Rules

1. **Entry:** Opens at mid-price + slippage, net of all fees
2. **Stop-loss:** Closes 100% of position at −15% from entry price
3. **Take-profit:** Closes 75% at +50%; retains 25% as moonbag
4. **Moonbag trailing:** Closes moonbag if price drops 10% from its post-TP peak
5. **Timeout:** Closes entire position after 30 min (pre-grad) or 60 min (survivor)
6. **Cooldown:** Same mint blocked for 5 minutes after any exit

### Configuration Options

| Option | Default | Description |
|--------|---------|-------------|
| Strategy | survivor | survivor / pregrad / both |
| Position size | 0.10 SOL | SOL per entry |
| Max positions | 5 | Concurrent open positions |
| Stop loss % | 15% | Hard exit below entry |
| Take profit % | 50% | Partial exit trigger (75% of tokens sold) |
| Max AI risk score | 55 | Entry ceiling |
| Min holders | 30 | Honeypot protection |
| Min liquidity (USD) | $5,000 | Exit liquidity floor |
| Min buy pressure | 45% | h1 buy dominance |
| Require revoked mint | On | Primary honeypot guard |
| Slippage % | 2% | Base slippage for the model |
| Test Mode | Off | Loosens all filters to MC ≥ $1.5k for verification |

### Display Tabs

**Open Positions**
- Entry MC, entry price, SOL in, tokens held
- `MOONBAG` badge when TP hit and trailing the remainder
- Hold time (live countdown)
- Color-coded P&L vs entry

**Closed Trades**
- Exit reason badges: `STOP` (red) / `TP` (green) / `TRAIL` (yellow) / `TIMEOUT` (gray) / `MANUAL` (blue)
- Entry MC → Exit MC, P&L in SOL and %

**Diagnostic Log**
- Level filter: ALL / INFO / WARN / ERROR
- Up to 500 entries, newest first
- Compact rejection summaries: `MC×45, Age×12, Risk×8` (rejection reason × count)

### How to Use — Step by Step

**Starting the sniper:**
1. Ensure the backend is running: `uvicorn backend.main:app --reload --port 8000`.
2. Open the Sniper Bot page and select a strategy (Survivor recommended for beginners).
3. Set position size — 0.05–0.1 SOL is a good starting point.
4. Leave **Require Revoked Mint** ON — this is the primary honeypot protection.
5. Click **Start Sniper** — the bot evaluates scanner coins every 5 seconds.

**Verifying filters are working:**
1. Enable **Test Mode** — loosens all filters to MC ≥ $1.5k so more coins pass.
2. Watch the Diagnostic Log — `PAPER BUY` messages should appear within minutes.
3. Once confirmed, disable Test Mode to return to strict filters.

**Reading closed trades:**
- `TP` exits = position reached +50%; the most desirable outcome
- `TRAIL` exits = moonbag trailing stop triggered after TP (could be anywhere from +20% to +500%)
- `STOP` exits = losses at −15% — review the log to understand why this coin passed filters

**Tuning for better win rate:**
- Win rate < 50%: raise min holder count, lower max risk score, tighten age window
- Too few entries: loosen one filter at a time — start with min buy pressure

### Snipe Mode (Ultra-Fast Token Sniping)

The **Snipe** button (purple, was "Debug Buy") activates an event-driven pipeline that detects new pump.fun token launches and executes a buy within seconds.

**How it works:**
1. Subscribes to pump.fun creation events via Helius logsSubscribe (`"processed"` commitment) + pumpportal.fun WebSocket
2. For each new token, runs a 12-point safety check in parallel with a Jupiter quote (with retry for TOKEN_NOT_TRADABLE)
3. Builds a swap transaction with dynamic priority fees (90th percentile of recent network fees)
4. Dual-submits via Jito bundle + direct RPC (first to land wins)
5. Monitors confirmation asynchronously — creates position on success

**Snipe-specific config fields:**

| Option | Default | Description |
|--------|---------|-------------|
| Priority fee (lam) | 200,000 | Base priority fee in lamports (dynamic adjustment on top) |
| Slippage (bps) | 1500 | Max slippage for fresh pump.fun tokens (15%) |
| Jito bundles | On | Dual submit: Jito block engine + direct RPC |
| Strict safety | Off | On = reject on warning flags too; Off = only hard-kill flags |

**12-point safety scoring:**
- Hard kills (score ≥ 50): Non-program mint/freeze authority, dev buy > 10 SOL, known scam deployer, serial deployer (> 3 tokens/hr), confirmed honeypot
- Warnings (logged, not blocked): No dev buy, duplicate symbol, low LP SOL, curve anomaly, large supply
- Positive signals (reduce score): Revoked authorities, healthy dev buy, IPFS metadata
- Pump.fun program holding authority = +5 (normal for bonding curve), not +40/+50

**Pump.fun only filter:** In snipe mode, only tokens from the autonomous pump_feed are traded. Frontend-pushed candidates (which include non-pump.fun tokens like BONK) are skipped.

### Wallet Reconciliation

**Sync Wallet** button scans the bot wallet on-chain and reconciles with tracked positions:
- Adds orphaned tokens (on-chain but not tracked) with DexScreener symbol/price lookup
- Removes stale positions (tracked but sold externally)
- Updates mismatched balances
- Filters dust (< 0.001 tokens)

### Per-Position Sell

Each position has a **Sell** button that:
- **Live positions:** Sells all tokens via Jupiter with 30% slippage
- **Paper positions:** Removes the position from tracking
- **Dust/rugged tokens:** If Jupiter returns NO_ROUTES_FOUND, removes the position and explains why

### What's Missing / Incomplete

| Gap | Impact |
|-----|--------|
| **Velocity-based entry signal** — no monitoring of first 10-30s trading activity | Could improve selection by filtering tokens with weak initial buy velocity |
| **IPFS metadata fetch at snipe time** — uri available but not resolved | Could check for socials/description before buying |
| **Dev wallet history lookup** — only serial deployer count, no reputation score | Past rug deployments not detected unless manually blacklisted |
| **Accurate entry price for snipe positions** — uses Jupiter quote estimate | P&L may differ from actual fill price |

---

## Page 8 — Strategy Lab

**Tab icon:** 🧪 | **Route:** `strategy-lab`

### What This Page Does

Three integrated tools for quantitative strategy development and validation:

1. **Rug Gate Testing** — second-layer GradientBoosting rug classifier
2. **Paper Backtest** — run the current `get_signal()` strategy against historical DexScreener data
3. **AI Strategy Optimizer** — Ollama LLM iteratively rewrites and backtests the strategy to maximise Sharpe ratio

### Rug Gate

A GradientBoosting classifier trained separately from the main XGBoost model. Runs automatically during Coin Analysis when the model file is available.

- **Shows:** rug probability (0–1), classification threshold, `is_rug` flag, model availability
- **Requires:** `backend/models/rug_detector.joblib` — copy from TradingAgent after training with `val_precision ≥ 0.80`

### Paper Backtest

Runs `strategy/current_strategy.py` against historical DexScreener OHLCV data for a specified token list.

**Returns:** total return %, Sharpe ratio, max drawdown %, win rate, number of trades, trade log.

### AI Strategy Optimizer

Iterative LLM refinement loop using a local Ollama model (`qwen2.5-coder:latest` by default):

1. Backtest current strategy → collect metrics
2. Prompt Ollama: provide metrics + current code → request a better version
3. Extract the new Python code → validate `get_signal()` signature
4. Save updated `strategy/current_strategy.py`
5. Repeat for N iterations

**Configuration:** iteration count (1–50), token list, Ollama model name.

**Status display:** running / stopped, current iteration / total, last metrics (Sharpe, return, drawdown, win rate), rolling 300-entry log.

### How to Use — Step by Step

**Running a backtest:**
1. Go to Strategy Lab.
2. Enter one or more token symbols (e.g., `BONK,WIF`).
3. Click **Run Backtest** — results appear within 5–30 seconds.
4. Check Sharpe ratio (> 1.0 is good) and max drawdown before trusting a strategy.

**Starting the AI optimizer:**
1. Ensure Ollama is running: `ollama serve` then `ollama pull qwen2.5-coder:latest`.
2. Enter iteration count (10 is a good starting point) and token list.
3. Click **Start Optimizer** — the loop begins automatically.
4. Watch the log panel for metric improvements per iteration.
5. Click **Stop** at any time to halt cleanly between iterations.

**Testing the Rug Gate on a specific coin:**
1. Analyse any coin in the Coin Analysis tab.
2. If the rug gate model file is loaded, the verdict appears automatically as `🛡️ CLEAR` or `🛡️ BLOCKED`.

### What's Missing / Incomplete

| Gap | Impact |
|-----|--------|
| Backtest uses DexScreener data only | Limited OHLCV coverage; no tick-level data available |
| No strategy version history | Can't roll back to a previous optimizer iteration |
| Optimizer doesn't guard against overfitting | Generated strategies may overfit to small sample sizes |

---

## Roadmap — Missing Features

### Phase 2 — Persistence Layer (Planned, Not Yet Started)

| Item | Description | Key Files |
|------|-------------|----------|
| **10A — Sniper persistence** | `SniperPosition` + `SniperTrade` SQLite tables; open positions and history restored on restart | `backend/db/models.py`, `backend/services/sniper_service.py` |
| **10D — AI learning from sniper** | Closed sniper trades feed P&L → outcome labels → XGBoost training via `_sync_trade_to_feedback()` | `backend/services/sniper_service.py` |
| **7A — Bot streak persistence** | Serialize `_spread_streak` dict to JSON on stop; restore on next start | `backend/services/bot_service.py` |
| **7B — SpreadObservation table** | Log per-mint spread observations with `GET /api/bot/spread-history` endpoint | `backend/db/models.py`, `backend/routers/bot.py` |

### Phase 3 — Analytics & Signals (Planned, Not Yet Started)

| Item | Description | Key Files |
|------|-------------|----------|
| **Item 6 — Trade analytics panel** | Win rate by risk score bucket (bar chart), outcome breakdown, best/worst trades sortable table | `src/components/TradeAnalyticsPanel.tsx` (new), `src/App.tsx` |
| **Item 4 — volatility1h** | Compute std dev of log returns from `coin.priceHistory`; add `HIGH_VOLATILITY_1H` heuristic flag (+10 to collapse risk) | `src/engine/scorer.ts`, `src/engine/heuristics.ts` |

### Phase 4 — Detection (Lower Priority)

| Item | Description | Key Files |
|------|-------------|----------|
| **Item 2 — Bundle detection** | Helius heuristic: count unique recipients in early txs; add `BUNDLE_DETECTED` flag | `src/engine/types.ts`, `src/engine/onChain.ts`, `src/engine/heuristics.ts` |

### Phase 1 — Completed ✅

| Item | What Was Done |
|------|--------------|
| **10B — Realistic sniper fees** | `PUMP_FEE_PCT` (1%) + `JUPITER_DEX_FEE_PCT` (0.25%, survivor only) + `PRIORITY_FEE_PCT` (0.1%) — fixes pre-existing bug where fees were computed but not applied |
| **10C — Slippage model** | Liquidity-tiered: < $5k → up to 10%, $5k–$20k → 3%, deep → 2% base |
| **Item 1 — RAPID_LP_WITHDRAWAL** | Session-level liquidity delta cache in `dexScreenerService.ts`; fires when liq drops > 40% vs 30-min-old reading |
| **Item 5 — Auto-retrain trigger** | `BackgroundTasks` 60-second debounce in `backend/routers/feedback.py` — retrains XGBoost after any new labeled outcome |
| **Item 9 — Slippage retry** | On `(False, False)` from `confirm_signature()`: immediate requote + profitability gate check + one retry execution in `backend/services/bot_service.py` |
| **Item 8 — Fee drag UI** | Color-coded drag pill + "fee drag exceeds min spread" warning + 0.01/0.05/0.1 SOL preset buttons in `JupiterBotPage.tsx` |

### Known Dormant Flags

| Flag | Missing Data | Active Proxy |
|------|-------------|-------------|
| `DEV_DUMPING` | `devDumpPct24h` — no data source | `DEV_EXIT_SIGNAL` covers same behavior via `devExitScore` (buyPressureH1 × maxDrawdown1h proxy) |
| `RAPID_LP_WITHDRAWAL` | `liquidityRemovedPct24h` — session cache now populates it | Fires only on a second analysis 30+ min after the first; not on initial analysis |

---

*Last updated: 2026-03-22 — DesktopCoin v1.0.0*
