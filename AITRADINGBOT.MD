# DesktopCoin — Autonomous Trading Bot

> **Your livelihood is at stake. This file is the contract between you and the bot.**
> No real SOL is ever moved without your explicit, two-step permission (env flag + UI confirmation).
> Read this fully before any Stage 3 work begins.

---

## Current State (as of 2026-03-17)

### What Already Exists (do not rebuild)

| Component | Status | Location |
|-----------|--------|----------|
| Live pump.fun WS feed | ✅ | `src/hooks/usePumpFunCoins.ts` |
| 17-flag heuristic risk engine | ✅ | `src/engine/` |
| XGBoost ML backend | ✅ | `backend/` (FastAPI, port 8000) |
| AI Trading Mindset (GREEN/RED/STANDBY/LIQUIDITY_GAP) | ✅ | `src/engine/technicals.ts` → `applyTradingMindset()` |
| Trade Suggestion Panel with 3-step checklist | ✅ | `src/components/TradeSuggestionPanel.tsx` |
| Phantom wallet connect | ✅ | `src/solana/WalletContext.tsx` |
| SOL balance read (devnet-safe) | ✅ | `src/components/RealBalancePanel.tsx` |
| Simulation buy with VITE_TRADING_MODE gate | ✅ | `src/App.tsx` → `handleQuickBuy()` |
| Portfolio tab (open positions, P&L) | ✅ | `src/App.tsx` portfolio tab |
| Axiom CSV + Helius wallet import | ✅ | `src/services/tradeImportService.ts` |

### What Needs Building (this branch)

| Component | Stage | Description |
|-----------|-------|-------------|
| `BotControlPanel.tsx` | 1 | UI panel: bot status, log, Start/Stop, session P&L |
| `useBotEngine.ts` | 1 + 2 | React hook driving the autonomous loop (paper + live) |
| `paperTradeStore.ts` | 2 | localStorage paper trade log with P&L replay |
| Backend `bot_router.py` | 2 | `POST /api/bot/toggle`, `GET /api/bot/status`, `GET /api/bot/trades` |
| `jupiterService.ts` | 3 | Jupiter V6 API: quote + swap transaction builder |
| `jitoService.ts` | 3 | Jito bundle submission (MEV protection) |
| Per-trade confirmation modal | 3 | Explicit human approval before every real trade |

---

## Architecture: The Brain + The Hand

```
pumpportal.fun WS
     │ new token event
     ▼
useBotEngine (React hook — always running when bot is ON)
     │
     ├─ Gate 1: quickRiskScore < 50 AND mc >= $18k
     ├─ Gate 2: checkMacroEMAStructure() === true (EMA 25 > EMA 75 + positive slope)
     ├─ Gate 3: Rug probability (XGBoost via backend, or rule score) < 30%
     │
     ▼  (coin passes all gates)
"WATCHING" state — subscribe to trade events for this mint
     │
     ├─ Liquidity Gate: volumeH1/baseline >= 0.6 AND spread <= 1.5%
     ├─ Step 2: RSI-5 dipped below 20, now above 25
     ├─ Step 3: current price > EMA 25
     │
     ▼  (applyTradingMindset() returns GREEN)
BUY DECISION
     │
     ├─ Stage 2 (paper): log to paperTradeStore, no SOL moved
     └─ Stage 3 (live):  show confirmation modal → user approves → Jupiter swap → Jito bundle

ACTIVE POSITION — monitor every trade event
     │
     ├─ Trailing SL: price closes below EMA 25 after +3% profit → EXIT
     ├─ Hard SL: price falls to slMcap (from mindset output) → EXIT
     └─ Hard TP: price hits tpMcap (1:2 RR) → EXIT (or half-exit + trail)
```

---

## The 4 Execution Stages

### Stage 1 — Manual Assist (safe — building now)
**Goal:** The bot watches and highlights, you click.

- `BotControlPanel` added to the sidebar (below HeaderWallet)
- Shows: Bot ON/OFF toggle, "Currently watching N coins", live log of coins that reached GREEN
- `useBotEngine` hook drives the watching loop and populates the log
- **No SOL moved. No transactions built.**
- `VITE_TRADING_MODE` must be absent or `SIMULATION` for Stage 1

### Stage 2 — Paper Trading (safe — after Stage 1 is stable)
**Goal:** Prove the bot would make money before risking capital.

- When GREEN fires, bot "paper-buys" at current price with configurable SOL size (default 0.1)
- Stores to `paperTradeStore` (localStorage): entry price, entry MC, SL, TP, reason
- Monitors price and closes positions when SL/TP/trailing stop hits
- Session P&L shown in `BotControlPanel` ("Paper: +2.3 SOL over 48h, 14 trades, 57% win rate")
- **Success gate to Stage 3:** ≥ 48h of paper trading, ≥ 20 trades, net positive P&L
- `VITE_TRADING_MODE` must remain `SIMULATION`

### Stage 3 — Live Trading (REQUIRES EXPLICIT PERMISSION)
**Gate: `VITE_TRADING_MODE=LIVE` in your .env AND a per-trade UI confirmation**

- Uses Jupiter V6 API to build swap transactions (pump.fun → Raydium)
- Wraps in Jito bundle for MEV protection (sandwich prevention)
- Hard position limit: **0.1 SOL per trade** until you manually raise it in the UI
- **Every single trade shows a confirmation modal** listing: coin, amount, SL MC, TP MC, risk score
- Emergency stop button: sells all active positions immediately
- Profit sweep: bot logs when to manually move profits to cold wallet (never auto-sweeps)
- **`VITE_TRADING_MODE=LIVE` is never set by Claude — you set it yourself when ready**

### Stage 4 — Full Automation (future)
- Auto-position sizing based on Kelly criterion (% of hot wallet)
- Nightly profit summary to local log file
- Out of scope for this branch

---

## Safety Rules (non-negotiable)

1. **Wallet isolation:** Use a dedicated "hot wallet" with only trading capital. Never use the wallet containing your main SOL.
2. **`VITE_TRADING_MODE=LIVE` gate:** The swap code is dead without this env var. Claude never sets this — you do.
3. **Per-trade confirmation:** Every real trade shows a modal. The bot never executes silently.
4. **Hard SL always set:** Every entry has a stop-loss set at the mindset `slMcap`. Bot closes without asking.
5. **Position cap:** 0.1 SOL default. Can be raised in the UI but requires an explicit change.
6. **Emergency stop:** A single button sells all positions and disables the bot. Always visible.
7. **Paper trading first:** Stage 3 is not enabled until Stage 2 shows net positive over ≥ 48h.
8. **No hot wallet sweep:** The bot never moves SOL to another wallet. You do that manually.

---

## Common Pitfalls & Mitigations

| Pitfall | Mitigation |
|---------|-----------|
| **Honeypot** (can't sell) | Before any live buy: Jupiter `/quote?swapMode=ExactIn` for the sell direction. If quote fails or price impact > 15%, abort. |
| **Sandwich attack** | All transactions submitted as Jito bundles. `dontFront` tip account added. |
| **Slippage loss** | Hard 3% slippage cap on all transactions. Token too volatile → skip. |
| **Slow rug** | Trailing stop: if price closes below EMA 25 after +3% profit, exit immediately. |
| **Liquidity gap** | Bid/ask spread proxy (last-5-price spread > 1.5%) → `LIQUIDITY_GAP` signal → bot stays out. |
| **Black swan / network halt** | Emergency stop button always visible. Manual override always wins. |
| **Stale price** | Uses live pumpportal trade events + 15s DexScreener batch refresh for MC. |
| **RPC rate limits** | Uses `VITE_HELIUS_URL` for on-chain reads (paid, reliable). Falls back to public RPC. |

---

## Technology Decisions

| Decision | Reason |
|----------|--------|
| Jupiter V6 for swaps | Best liquidity aggregation on Solana. Free API, no key for quotes. |
| Jito for bundles | Sandwich protection. Worth the 0.001 SOL tip on every trade. |
| React hook (not backend) for the loop | The WS feed is already in the frontend. No duplication. Backend is for ML and trade logging. |
| No Redis | Overkill for a single-user desktop app. State in React + localStorage is sufficient. |
| Confirmation modal before every trade | Your livelihood. No silent execution. |
| Paper trading stage mandatory | Proves the strategy works before real capital is at risk. |

---

## New Environment Variables (add when ready)

```
# Stage 3 only — YOU set this when you are ready for live trading
VITE_TRADING_MODE=LIVE

# Jito tip amount in SOL (default 0.001)
VITE_JITO_TIP_SOL=0.001

# Max SOL per trade (default 0.1)
VITE_MAX_POSITION_SOL=0.1

# Hot wallet private key — NEVER commit this
# Store in .env.local (gitignored), not .env
BOT_WALLET_PRIVATE_KEY=
```

> **Note:** `BOT_WALLET_PRIVATE_KEY` is only needed for the backend-executed path (Stage 4).
> In Stage 3 (browser Phantom), Phantom signs directly — no private key stored.

---

## File Map (new files this branch)

```
src/
  components/
    BotControlPanel.tsx         Bot status, log, Start/Stop, session P&L, emergency stop
    TradeConfirmModal.tsx        Per-trade confirmation: coin, SOL amount, SL/TP MC, risk score
  hooks/
    useBotEngine.ts             Autonomous watching loop. Feeds from usePumpFunCoins.
                                States: IDLE | WATCHING | PAPER_TRADE | AWAITING_CONFIRM | IN_POSITION
  services/
    jupiterService.ts           Jupiter V6 quote + swap transaction builder
    jitoService.ts              Jito bundle submission + tip account
    paperTradeStore.ts          localStorage paper trade log + P&L computation
backend/
  routers/
    bot.py                      POST /api/bot/toggle, GET /api/bot/status, GET /api/bot/trades
  services/
    trade_logger.py             SQLite trade log (paper + live), P&L computation
```

---

## Implementation Order

1. `paperTradeStore.ts` — data model first (no UI, no risk)
2. `useBotEngine.ts` — the loop logic (paper mode only initially)
3. `BotControlPanel.tsx` — UI for Stage 1 + 2
4. Backend `bot.py` router + `trade_logger.py`
5. **PAUSE — review paper trade results for ≥ 48h**
6. `jupiterService.ts` + `jitoService.ts` — Stage 3 swap layer
7. `TradeConfirmModal.tsx` — per-trade gate
8. Wire Stage 3 into `useBotEngine.ts` behind `VITE_TRADING_MODE=LIVE` gate

---

## Warning

> Autonomous trading on Solana can lose 100% of the hot wallet's value in minutes during a
> network-wide crash or a "Black Swan" event. The risk engine reduces, but does not eliminate,
> this risk. Always have an **Emergency Stop** button visible. Always paper trade first.
> Always use a dedicated hot wallet with only the capital you can afford to lose.
