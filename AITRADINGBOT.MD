Building an autonomous trading bot for Solana memecoins requires a precise "Hand" (Execution Layer) and a "Brain" (Logic Layer) that works in tandem with your existing **DesktopCoin** architecture. Because your livelihood depends on this, we will prioritize **Risk Guardrails** and **MEV Protection** over pure speed.

Based on your `ARCHITECTURE.md` and the 1s/10s mindset, here is the implementation plan for an autonomous agent integrated into your React/FastAPI stack.

---

### 1. The Execution Engine (The "Hand")
Your current system is an analysis tool; to trade, it needs a **Private Key Management** service and a **Transaction Signer**.

* **Technology Choice:** Since your backend is FastAPI (Python), use `solders` and `solana-py`. However, for the fastest WebSocket handling, a small Node.js sidecar service using `@solana/web3.js` is often more stable for 1-second interval execution.
* **The Jito Integration (Crucial):** Memecoin markets are infested with "Sandwich" bots. To protect your capital:
    * **Bundle Transactions:** Use Jito’s Block Engine to send your buy/sell orders as bundles. This ensures your trade either lands exactly as intended or doesn't land at all (no partial fills).
    * **DontFront:** Add a `jitodontfront` account to your transaction instructions to prevent MEV bots from front-running you.
* **Wallet Isolation:** Never use your main "livelihood" wallet for the bot. Use a **"Hot Wallet"** that only contains the current trading capital. Program the bot to "sweep" profits back to a cold wallet every evening.

### 2. The Autonomous Loop (The "Brain")
You will implement a "Heartbeat" function in your FastAPI backend that runs independently of your React UI.

**The Workflow:**
1.  **Monitor:** Listen to the `pumpportal.fun` WebSocket for new coin launches or liquidity additions.
2.  **Macro Filter (10s):** The backend checks if the EMA 25 is above EMA 75. If false, the coin is ignored.
3.  **Risk Score (XGBoost):** Pass the coin through your existing `engine/scorer.ts` logic. If the "Rug Probability" is > 30%, discard it.
4.  **Ollama Validation (The Narrative Check):**
    * *Constraint:* Ollama is slow (3–10 seconds per inference). Do **not** use it for the 1s entry trigger.
    * *Usage:* Use Ollama as a "Gatekeeper." While the bot is "Watching" a coin that passed the Macro Filter, Ollama scans the coin's name, description, and social links.
    * *Prompt:* `"Does this memecoin name/description look like a 'honeypot' or a low-effort scam? Answer only with a score 1-10."`
5.  **The 1s Trigger:** Once Ollama and XGBoost give a "Green," the bot waits for the RSI 5 (1s) to cross 25 and price to be above EMA 25.

### 3. Integration with DesktopCoin Architecture
Following your `ARCHITECTURE.md` component dependency map, you should add the following:

* **Backend (FastAPI):**
    * `autonomous_engine.py`: A background task (using `asyncio`) that holds the "Start/Stop" state in a Redis cache.
    * `POST /trade-bot/toggle`: An endpoint to switch the state.
* **Frontend (React):**
    * **`<AutonomousTogglePanel>`:** A new component in `App.tsx` that displays the current "Bot Status" (Active/Idle), current Hot Wallet balance, and a big Start/Stop button.
    * **`useAutonomousBot()` Hook:** Tracks the bot's live logs (e.g., "Watching $PEPE," "RSI too high, waiting").

### 4. Common Pitfalls & Success Strategies
To protect your livelihood, your bot must be "Pessimistic" by default.

| Pitfall | AI Strategy to Avoid It |
| :--- | :--- |
| **Honeypots** | Before buying, simulate the trade using a "Simulated Swap" API (like Jupiter's quote engine) to see if a **Sell** is even possible. |
| **Slippage Loss** | Set a hard limit of **3% slippage**. If the memecoin is so volatile that 3% isn't enough, it's too risky for an autonomous bot. |
| **The "Slow Rug"** | Use your 1s EMA 25 as a **Trailing Stop Loss**. If the price closes below the 1s EMA, the bot sells immediately, regardless of profit. |
| **Liquidity Gaps** | If the `Bid/Ask` spread is > 1.5%, the bot must stay "RED." Buying into a gap means you are instantly down 1.5%. |

### 5. Implementation Roadmap
1.  **Stage 1 (Manual Assist):** Update your UI to show the "Buy Opportunity is GREEN" status based on your new 1s/10s logic, but **you** still click the button.
2.  **Stage 2 (Paper Trading):** Log "Simulated Trades" to a database. See if the bot would have actually made money over 48 hours.
3.  **Stage 3 (Strict Autonomous):** Enable the "Execute" function but cap the position size at **0.1 SOL** per trade until you have 100 successful trades.
4.  **Stage 4 (Full Integration):** Connect the "Start/Stop" toggle to your main dashboard.

**Warning:** Autonomous trading on Solana can lose 100% of the hot wallet's value in minutes during a network-wide crash or a "Black Swan" event. **Always maintain a "Emergency Stop" button that sells all active positions and shuts down the service.**