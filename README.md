# README #

Below is a concrete, step‑by‑step path to get your prototype into a state where **you can safely test it yourself** (with a real Phantom wallet if you want), before anyone else touches it.

I’ll assume:

- The UI is a React (or similar) SPA started with `npm run dev`.
- All Solana + Phantom behavior is currently mocked.
- You’re on Windows.

I’ll break this into:

1. Decide what “personal testing” should mean (risk levels).
2. Set up your Windows dev environment.
3. Run the current prototype end‑to‑end.
4. Integrate real Solana + Phantom (web wallet) for **you** only.
5. Add a safe, minimal on‑chain test (no auto‑sniping yet).
6. Make sure auto‑buy is 100% disabled for your tests.
7. (Optional) Wrap it as a Windows desktop shell.
8. Final checklist before giving it to other people.

Throughout, I’ll point to the relevant docs so you or a dev can double‑check/code from them.

---

## 1. Decide your personal testing scope (very important)

Before changing code, be clear what you want to test right now:

**Recommended for you:**

- **Real data, no real trades** at first:
  - Connect a real Phantom wallet.
  - Read on‑chain data (balances, portfolio).
  - Use your live memecoin scanner if/when wired up.
  - Keep **all trading strictly simulated**.
- Then, **one or two very controlled real transactions**:
  - On **devnet** first (cheap, fake SOL).
  - On **mainnet** only when you’re comfortable and using tiny size (e.g. 0.0001–0.001 SOL).

Do **not** enable automatic quick‑buy on mainnet in your first personal tests. Your app is literally built to move fast on risky assets; you want strict guardrails while verifying it does what you think.

---

## 2. Prepare your Windows development environment

On your Windows machine, do this once:

1. **Install Node.js (LTS)**
   - Go to https://nodejs.org, download LTS (e.g. 20.x).
   - During install, check “Add to PATH”.
   - Verify in PowerShell / Command Prompt:
     ```bash
     node -v
     npm -v
     ```

2. **Install Git (if you don’t have it)**
   - https://git-scm.com/download/win
   - Verify:
     ```bash
     git --version
     ```

3. **Install a code editor**
   - VS Code: https://code.visualstudio.com/

4. **Install Phantom in your browser**
   - Use Chrome/Brave/Edge (Chromium).
   - Install Phantom extension from https://phantom.app/
   - Create a wallet dedicated for testing; keep main funds elsewhere.

---

## 3. Run the existing prototype locally (mock mode)

1. **Get the project source**
   - If it’s in GitHub:
     ```bash
     git clone <your-repo-url>
     cd <your-project-folder>
     ```
   - Or unzip/open the folder if you already have it.

2. **Install dependencies**
   ```bash
   npm install
   ```
   (If the project uses `yarn` or `pnpm`, use that instead; check `package.json` “packageManager” field or the lockfile.)

3. **Run in dev mode**
   ```bash
   npm run dev
   ```
   - The terminal will show a URL, often `http://localhost:5173` (Vite) or `http://localhost:3000` (Next.js).
   - Open that URL in your browser.

4. **Walk through the UI**
   - Click “Connect wallet” — right now it should show a **mock** address.
   - Check:
     - New coins stream in from your simulated pump.fun/Raydium feed.
     - Clicking a coin shows analysis (dev %, bundle risk, holders, etc).
     - Auto‑buy logic runs **in simulation only**.
     - Portfolio & PnL show simulated trades.

If anything doesn’t load, note the console/log errors (F12 → Console in the browser) before proceeding.

At this point, you have a running **UI prototype**. Next steps focus on adding real Solana + Phantom behavior *in a safe way*.

---

## 4. Wire in real Solana + Phantom (web wallet) for personal testing

The most robust way to integrate Phantom on desktop today is as a **web dApp** using the official **Solana Wallet Adapter** libraries. Phantom is a browser extension; native Windows `.exe` apps can’t talk to it directly in a clean, supported way.

So first, you’ll:

- Use **Solana Web3** + **Wallet Adapter** in your existing React app.
- Keep running it in the browser (desktop “terminal” look is purely UI).

### 4.1. Install Solana + Wallet Adapter packages

From your project root:

```bash
npm install @solana/web3.js \
  @solana/wallet-adapter-base \
  @solana/wallet-adapter-react \
  @solana/wallet-adapter-react-ui \
  @solana/wallet-adapter-wallets
```

(These are standard, per:  
https://github.com/solana-labs/wallet-adapter  
https://solana-labs.github.io/solana-web3.js/)

If your AI code already added some of these, `npm` will just affirm versions.

### 4.2. Create environment config for cluster and RPC

In project root, create a file like `.env.local` (for Vite/Next; checked into `.gitignore`):

```bash
VITE_SOLANA_CLUSTER=mainnet-beta        # or devnet for first real transfers
VITE_RPC_ENDPOINT=                      # leave empty to use default clusterApiUrl
VITE_TRADING_MODE=SIMULATION           # SIMULATION or LIVE
VITE_ENABLE_AUTO_BUY=false             # keep this false for now
```

- `VITE_` prefix is for Vite;  
  For Next.js, you’d use `NEXT_PUBLIC_...`.  
  Adjust to your actual stack, but idea is the same.

### 4.3. Create a Solana connection helper

Create `src/solana/connection.ts`:

```ts
import { Connection, clusterApiUrl } from '@solana/web3.js';

const cluster = (import.meta as any).env.VITE_SOLANA_CLUSTER || 'mainnet-beta';
const rpcEndpoint =
  (import.meta as any).env.VITE_RPC_ENDPOINT || clusterApiUrl(cluster as any);

export const connection = new Connection(rpcEndpoint, 'confirmed');
export const clusterName = cluster;
```

You’ll use this in the wallet provider and later for portfolio reads.

### 4.4. Set up WalletAdapter providers

In React, you need to wrap your app with **ConnectionProvider** and **WalletProvider**.

Create something like `src/solana/WalletContext.tsx`:

```tsx
/import React, { useMemo } from 'react';
import { ConnectionProvider, WalletProvider } from '@solana/wallet-adapter-react';
import { WalletModalProvider } from '@solana/wallet-adapter-react-ui';
// UPDATE: Changed from '@solana/wallet-adapter-wallets' to the specific package
import { PhantomWalletAdapter } from '@solana/wallet-adapter-phantom'; 
import { clusterApiUrl } from '@solana/web3.js';

// Ensure styles are imported for the modal to look correct
import '@solana/wallet-adapter-react-ui/styles.css'; 

export const SolanaWalletContext: React.FC<{ children: React.ReactNode }> = ({ children }) => {

  const clusterName = 'devnet'; // You can change this to 'devnet' or 'testnet' as needed
  // Use environment variable for RPC if available, otherwise fallback to cluster default
  const endpoint = useMemo(
    () => (import.meta as any).env.VITE_RPC_ENDPOINT || clusterApiUrl(clusterName as any),
    []
  );

  const wallets = useMemo(
    () => [
      new PhantomWalletAdapter(),
      // If you want to add Solflare or Ledger later, 
      // you would import them from their own packages and add them here.
    ],
    []
  );

  return (
    <ConnectionProvider endpoint={endpoint}>
      {/* autoConnect will try to reconnect to the wallet on page refresh */}
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>{children}</WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
};
```

Then wrap your root component with this.

- For Vite/CRA: in `src/main.tsx` or `src/index.tsx`:

```tsx
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import "./index.css";
import { SolanaWalletContext } from './solana/WalletContext';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <SolanaWalletContext>
    <App />
  </SolanaWalletContext>
);
```

- For Next.js: wrap `_app.tsx`:

```tsx
// pages/_app.tsx
import type { AppProps } from 'next/app';
import { SolanaWalletContext } from '../src/solana/WalletContext';

export default function MyApp({ Component, pageProps }: AppProps) {
  return (
    <SolanaWalletContext>
      <Component {...pageProps} />
    </SolanaWalletContext>
  );
}
```

### 4.5. Replace the mock “Connect Wallet” with real Phantom

Find the component in your top sidebar that currently renders:

- “Connect Wallet” button.
- A fake address when “connected”.

Replace its logic with the Wallet Adapter hook:

```tsx
// e.g. src/components/HeaderWallet.tsx
import React, { useCallback } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';

const truncate = (addr: string, len = 4) =>
  addr ? `${addr.slice(0, len)}...${addr.slice(-len)}` : '';

export const HeaderWallet: React.FC = () => {
  const { connected, connect, disconnect, publicKey } = useWallet();

  const handleClick = useCallback(async () => {
    if (connected) {
      await disconnect();
    } else {
      await connect(); // triggers Phantom popup
    }
  }, [connected, connect, disconnect]);

  const label = connected && publicKey ? truncate(publicKey.toBase58()) : 'Connect Wallet';

  return (
    <button onClick={handleClick} className="your-styled-button-class">
      {label}
    </button>
  );
};
```

Remove the old mock state that was faking an address.

**Test it:**

1. Restart dev server if needed:
   ```bash
   npm run dev
   ```
2. Open the app in Chrome/Brave with Phantom installed.
3. Click “Connect Wallet”.
   - Phantom should pop up, asking you to connect the site.
   - After approving, the header should show your real address, e.g. `4qfD...x9G2`.

If this works, your app is now a real Solana dApp in terms of wallet connectivity, but still **safe** because trading is still simulated.

Relevant docs:

- Wallet Adapter: https://github.com/solana-labs/wallet-adapter
- Phantom: https://docs.phantom.app/integrating/extension-and-in-app-browser-web-apps/

---

## 5. Add minimal **safe** on-chain testing

Now you want to verify that your app can:

- Read your on‑chain state.
- Send a very simple transaction (with full user approval).

Do this before wiring your memecoin auto‑sniper logic.

### 5.1. Show real SOL balance in the portfolio

In your Portfolio/Account panel, add:

```tsx
import React, { useEffect, useState } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import { LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js';
import { connection } from '../solana/connection';

export const RealBalancePanel: React.FC = () => {
  const { publicKey } = useWallet();
  const [solBalance, setSolBalance] = useState<number | null>(null);

  useEffect(() => {
    if (!publicKey) {
      setSolBalance(null);
      return;
    }

    let cancelled = false;

    (async () => {
      try {
        const lamports = await connection.getBalance(publicKey as PublicKey);
        if (!cancelled) setSolBalance(lamports / LAMPORTS_PER_SOL);
      } catch (e) {
        console.error('Error fetching balance', e);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [publicKey]);

  if (!publicKey) return <div>Connect wallet to see SOL balance.</div>;

  return (
    <div>
      <div>Address: {publicKey.toBase58()}</div>
      <div>SOL Balance: {solBalance === null ? 'Loading...' : solBalance.toFixed(4)}</div>
    </div>
  );
};
```

In your portfolio view, render `<RealBalancePanel />`.

**Test:**

- Connect wallet.
- You should see your real SOL balance.
- If you change network (e.g., Phantom → Devnet), restart the app with `VITE_SOLANA_CLUSTER=devnet` to keep everything in sync.

Docs:  
https://solana-labs.github.io/solana-web3.js/classes/Connection.html#getBalance

### 5.2. Implement a **tiny test transaction** (devnet first)

**On devnet:**

1. Set:
   ```env
   VITE_SOLANA_CLUSTER=devnet
   VITE_TRADING_MODE=SIMULATION
   VITE_ENABLE_AUTO_BUY=false
   ```
2. In Phantom, switch to Devnet network.
3. Airdrop some devnet SOL:
   ```ts
   import { connection } from '../solana/connection';
   import { LAMPORTS_PER_SOL } from '@solana/web3.js';
   import { useWallet } from '@solana/wallet-adapter-react';

   // In a quick test script or button:
   const { publicKey } = useWallet();
   await connection.requestAirdrop(publicKey, 0.5 * LAMPORTS_PER_SOL);
   ```

   Or use the airdrop button in Phantom if available.

4. Add a “Test transaction” button somewhere (e.g., in an “Advanced / Dev” panel):

```tsx
import React, { useCallback } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import { SystemProgram, Transaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { connection } from '../solana/connection';

export const TestTransactionButton: React.FC = () => {
  const { publicKey, sendTransaction } = useWallet();

  const handleTestSend = useCallback(async () => {
    if (!publicKey) {
      alert('Connect wallet first');
      return;
    }

    try {
      // Send a tiny amount to yourself (just to prove pipeline works)
      const ix = SystemProgram.transfer({
        fromPubkey: publicKey,
        toPubkey: publicKey,
        lamports: 0.001 * LAMPORTS_PER_SOL, // 0.001 DEVNET SOL
      });

      const tx = new Transaction().add(ix);
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();

      tx.recentBlockhash = blockhash;
      tx.feePayer = publicKey;

      const sig = await sendTransaction(tx, connection, { minContextSlot: undefined });
      console.log('Sent test tx', sig);

      await connection.confirmTransaction(
        { signature: sig, blockhash, lastValidBlockHeight },
        'confirmed'
      );

      alert(`Test transaction confirmed.\nSignature: ${sig}`);
    } catch (e: any) {
      console.error('Test transaction failed', e);
      alert('Transaction failed: ' + (e?.message || e));
    }
  }, [publicKey, sendTransaction]);

  return (
    <button onClick={handleTestSend} disabled={!publicKey}>
      Run Test Transaction (0.001 SOL to self)
    </button>
  );
};
```

**Test that:**

- Run `npm run dev`.
- Connect Phantom (devnet).
- Click “Run Test Transaction”.
- Phantom should pop up with a transfer confirmation.
- Approve it; see success alert and confirm in explorer (devnet.solscan.io).

If that pipeline works, you’ve proven:

- Your wallet connection is real.
- Your app can build, sign, and send Solana transactions end‑to‑end.

Docs:

- Transfer: https://docs.solana.com/developing/clients/javascript-reference#system-program-transfer
- Transaction confirm: https://solana-labs.github.io/solana-web3.js/classes/Connection.html#confirmTransaction

### 5.3. (Later) Wire this into your trading logic

Once you’re comfortable, your developers will replace the “test transfer” code with logic that:

- Uses Raydium/Jupiter swap instructions for memecoins.
- Still uses `sendTransaction` from Wallet Adapter.
- Always shows the Phantom confirmation dialog before signing.

For now, keep all memecoin trades **simulated in code** (no actual swaps) while you refine risk models, UI, etc.

---

## 6. Make 100% sure auto‑buy can’t accidentally fire real trades

You have auto quick‑buy logic for new coins (0.1 SOL, SL/TP, etc.). Before enabling any real trading, you must add hard **software kill switches**.

### 6.1. Configuration flags

Use environment variables to gate all live trading:

```env
VITE_TRADING_MODE=SIMULATION    # or LIVE
VITE_ENABLE_AUTO_BUY=false      # for now
VITE_MAX_SOL_PER_TRADE=0.02     # conservative ceiling for later
VITE_MAX_DAILY_SOL=0.2          # optional daily cap
```

In your trade execution module, do something similar to:

```ts
const mode = (import.meta as any).env.VITE_TRADING_MODE || 'SIMULATION';
const autoBuyEnabled = (import.meta as any).env.VITE_ENABLE_AUTO_BUY === 'true';

export function shouldAutoBuyCoin(coin: Coin): boolean {
  if (mode !== 'LIVE') return false;           // NO auto-buy in simulation
  if (!autoBuyEnabled) return false;
  // ... existing logic: age < 90 secs, pattern score, etc.
}
```

And in your buy execution function:

```ts
export async function executeBuy(params: BuyParams) {
  const mode = (import.meta as any).env.VITE_TRADING_MODE || 'SIMULATION';

  if (mode === 'SIMULATION') {
    // Perform simulated update only
    return simulateBuy(params);
  }

  // LIVE mode: call real on-chain trading pipeline
  return executeRealOnChainBuy(params);
}
```

For **your initial personal tests**:

- Always keep `VITE_TRADING_MODE=SIMULATION`.
- Always keep `VITE_ENABLE_AUTO_BUY=false`.
- Use only the manual “Test Transaction” button and (later) manual buy buttons that you explicitly trigger.

---

## 7. (Optional) Wrap it as a Windows desktop shell (Electron)

For production you might want actual `.exe` packaging, but **for your first tests you do not need it**. It’s safer and simpler to stick with the browser where Phantom works natively.

Still, to see how it would work:

1. **Install Electron dev deps**

   ```bash
   npm install --save-dev electron concurrently wait-on
   ```

2. **Create a minimal Electron main script** (e.g. `electron/main.js`):

   ```js
   const { app, BrowserWindow } = require('electron');
   const path = require('path');

   function createWindow() {
     const win = new BrowserWindow({
       width: 1400,
       height: 900,
       webPreferences: {
         nodeIntegration: false,
         contextIsolation: true,
       },
       frame: true, // you can style to look like a Windows terminal
     });

     // In dev: load your Vite/Next dev server
     win.loadURL('http://localhost:5173'); // adjust port as needed
   }

   app.whenReady().then(() => {
     createWindow();

     app.on('activate', () => {
       if (BrowserWindow.getAllWindows().length === 0) createWindow();
     });
   });

   app.on('window-all-closed', () => {
     if (process.platform !== 'darwin') app.quit();
   });
   ```

3. **Add scripts to `package.json`:**

   ```json
   "scripts": {
     "dev": "vite",                     // or "next dev"
     "electron": "electron ./electron/main.js",
     "dev:desktop": "concurrently \"npm run dev\" \"wait-on http://localhost:5173 && npm run electron\""
   }
   ```

4. Run:

   ```bash
   npm run dev:desktop
   ```

This will open a native window with your app loaded from the dev server.

**Important**: Phantom as a browser extension will **not** be available inside Electron by default. That’s why I recommend:

- You use the **browser** (Chrome/Brave) for real wallet testing.
- Treat Electron packaging as a later phase, likely with a different wallet story (e.g., internal key management, Ledger, or custom integration).

---

## 8. Final checklist before inviting other users

Once your own testing is stable:

1. **Functionality**
   - Wallet connect/disconnect works reliably.
   - SOL balance updates correctly.
   - AI risk scoring & coin analysis behave consistently.
   - No uncaught errors in the browser console during normal use.

2. **Safety / Risk**
   - Default deployment for testers: `TRADING_MODE=SIMULATION`.
   - Auto‑buy disabled (`ENABLE_AUTO_BUY=false`).
   - Any “Live trading” mode is:
     - Hidden behind a clear toggle with warning text.
     - Capped with `MAX_SOL_PER_TRADE` and optionally `MAX_DAILY_SOL`.
     - Requires explicit user confirmation (e.g., “I understand the risks”).

3. **Build / Deployment**
   - Run a production build:
     ```bash
     npm run build
     npm run preview  # or deploy to Netlify/Vercel
     ```
   - Test the production build yourself with Phantom before sharing the URL or binary.

4. **Documentation for testers**
   - Short README or onboarding doc:
     - How to connect Phantom.
     - Clarify whether trading is simulated or live.
     - Known limitations / things still in development.
   - Clear disclaimer: high‑risk memecoin trading, no guarantees, etc.

---

## Summary of what to actually do right now

If you want a concrete, minimal path over the next few days:

1. Get the project running locally with `npm run dev` (Step 3).
2. Install and integrate Wallet Adapter + Solana connection (Step 4).
3. Show your **real** SOL balance in the portfolio (Step 5.1).
4. Add the **Test Transaction** button on devnet and confirm it works (Step 5.2).
5. Double‑check that **all real trading logic is still simulated** and that auto‑buy is hard‑disabled (Step 6).
6. When you’re fully comfortable, slowly add very small, manual mainnet transactions for your own account only.

If you’d like, you can paste your `package.json` and the component that currently handles “Connect Wallet” and I can give you more exact edits tailored to your specific stack.