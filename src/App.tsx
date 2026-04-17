import { useState, useEffect, useMemo } from 'react';
import { Wallet, TrendingUp, AlertTriangle, Zap, Brain, Target, Copy, Play, Pause, Settings, BarChart2, Upload, Bot, FlaskConical } from 'lucide-react';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { format } from 'date-fns';
import { HeaderWallet } from './components/HeaderWallet';
import { RealBalancePanel } from './components/RealBalancePanel';
import { JupiterBotPage } from './components/JupiterBotPage';
import SniperBotPage from './components/SniperBotPage';
import HypeScoreBadge from './components/HypeScoreBadge';
import HypeDetailPanel from './components/HypeDetailPanel';
import type { HypeResult } from './services/hypcApiService';
import { getHypeScore, analyzeHype } from './services/hypcApiService';
import { TestTransactionButton } from './components/TestTransactionButton';
import { RiskAnalysisPanel } from './components/RiskAnalysisPanel';
import { StrategyLabPage } from './components/StrategyLabPage';
import { TradeSuggestionPanel } from './components/TradeSuggestionPanel';
import { usePumpFunCoins } from './hooks/usePumpFunCoins';
import { useRiskAnalysis } from './hooks/useRiskAnalysis';
import { getFeedbackStats, getRecentOutcomes, wasModelCorrect, loadLearnedModel, trainModel, getModelVersion, loadFeedback } from './engine';
import type { LearnedModel } from './engine';
import { lookupTokenByMint } from './services/tokenLookupService';
import { checkMacroEMAStructure } from './engine/technicals';
import { processReviewQueue, getQueueStats } from './engine/autoTrainer';
import type { AutoTrainResult } from './engine/autoTrainer';
import {
  loadResearchConfig,
  saveResearchConfig,
  clearResearchConfig,
  extractThresholdsFromExperiment,
  THRESHOLD_DEFAULTS,
  EXPERIMENT_FIELD_MAP,
  type ResearchConfig,
  type ExperimentSummary,
} from './engine/researchConfig';
import {
  checkBackendHealth,
  syncFeedbackToBackend,
  triggerBackendTrain,
  getBackendModelStatus,
  type BackendModelStatus,
} from './services/backendService';
import { useWallet } from '@solana/wallet-adapter-react';
import '@solana/wallet-adapter-react-ui/styles.css';
import { TradeImportModal } from './components/TradeImportModal';
import { TradeConfirmModal } from './components/TradeConfirmModal';
import { TradeAnalyticsPanel } from './components/TradeAnalyticsPanel';
import { TradeCoachPanel } from './components/TradeCoachPanel';
import { BotControlPanel } from './components/BotControlPanel';
import { useBotEngine } from './hooks/useBotEngine';
import { useDexScreenerFeed } from './hooks/useDexScreenerFeed';
import {
  loadImportedTrades,
  saveImportedTrades,
  fetchWalletTrades,
  type ImportedTrade,
} from './services/tradeImportService';
import {
  getSniperStatus,
  closeAllPositions,
  sellTokenByMint,
  type SniperPosition,
  type SniperTrade,
  type SellTokenResult,
} from './services/sniperApiService';

export interface Coin {
  id: number;
  address: string;
  name: string;
  symbol: string;
  age: number;        // in minutes
  mc: number;         // market cap in USD
  volume5m: number;
  price: number;
  holders: number;
  devHold: number;    // % — use -1 to mean "not yet loaded"
  top10: number;      // % — use -1 to mean "not yet loaded"
  bundlePct: number;  // % — use -1 to mean "not yet loaded"
  sniperHold: number; // % — use -1 to mean "not yet loaded"
  isBundled: boolean;
  image: string;
  priceHistory: { time: string; price: number }[];
  // pump.fun specific (populated when using live data)
  description?: string;
  createdTimestamp?: number;    // unix ms — used for real-time age calculation
  isGraduated?: boolean;        // true = coin graduated from bonding curve to Raydium
  raydiumPool?: string | null;
  twitter?: string | null;
  telegram?: string | null;
  website?: string | null;
  replyCount?: number;
  isKingOfHill?: boolean;
  vSolReserves?: number;
  vTokenReserves?: number;
  quickRiskScore?: number;  // fast score from engine, set on WS arrival
  isManualLookup?: boolean; // true when loaded via CA paste, not live feed
  fromDexFeed?: boolean;    // true when sourced from useDexScreenerFeed (not pump.fun WS)
  // Hype Sentiment Engine
  hypeScore?: number;       // 0-100 aggregated hype score
  hypeGrade?: 'S' | 'A' | 'B' | 'C' | 'D';
  hypeResult?: HypeResult;  // full breakdown for HypeDetailPanel
}

interface Trade {
  id: number;
  coinName: string;
  type: 'buy' | 'sell';
  amountSol: number;
  entryPrice: number;
  currentPrice: number;
  pnl: number;
  timestamp: Date;
  status?: 'open' | 'closed';
  closePrice?: number;
  closedAt?: Date;
}


function formatAge(minutes: number): string {
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${Math.floor(minutes)}m`;
  const h = Math.floor(minutes / 60);
  const m = Math.floor(minutes % 60);
  return m > 0 ? `${h}h${m}m` : `${h}h`;
}

/** Format a USD token price with enough significant digits to be readable. */
function fmtPrice(p: number): string {
  if (!p || p <= 0) return '—';
  if (p >= 1_000)     return `$${p.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  if (p >= 1)         return `$${p.toFixed(4)}`;
  if (p >= 0.01)      return `$${p.toFixed(6)}`;
  if (p >= 0.000001)  return `$${p.toFixed(9)}`;
  // Below 1e-6: use toPrecision to avoid scientific notation
  return `$${p.toPrecision(4)}`;
}

export function App() {
  const [selectedCoin, setSelectedCoin] = useState<Coin | null>(null);
  const [activeTab, setActiveTab] = useState<'scanner' | 'analysis' | 'trades' | 'ai' | 'portfolio' | 'bot' | 'sniper' | 'strategy-lab'>('scanner');
  const [tradesSubTab, setTradesSubTab] = useState<'analytics' | 'coach'>('analytics');
  const [trades, setTrades] = useState<Trade[]>([]);
  const [isBuying, setIsBuying] = useState(false);
  const [showModal, setShowModal] = useState(false);
  const [modalMessage, setModalMessage] = useState("");
  const [isScanning, setIsScanning] = useState(true);
  const [showAllCoins, setShowAllCoins] = useState(false);
  const [isLookingUp, setIsLookingUp] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [learnedModel, setLearnedModel] = useState<LearnedModel | null>(() => loadLearnedModel());
  const [autoTraining, setAutoTraining] = useState(false);
  const [autoTrainResult, setAutoTrainResult] = useState<AutoTrainResult | null>(null);
  const [autoTrainProgress, setAutoTrainProgress] = useState<{ done: number; total: number } | null>(null);
  const [queueStats, setQueueStats] = useState(() => getQueueStats());
  const [backendOnline, setBackendOnline] = useState<boolean | null>(null);
  const [backendStatus, setBackendStatus] = useState<BackendModelStatus | null>(null);
  const [mlTraining, setMlTraining] = useState(false);
  const [researchConfig, setResearchConfig] = useState<ResearchConfig | null>(() => loadResearchConfig());
  const [researchInput, setResearchInput] = useState('');
  const [researchPreview, setResearchPreview] = useState<{ key: string; from: number; to: number }[] | null>(null);
  const [researchMeta, setResearchMeta] = useState<ExperimentSummary | null>(null);
  const [researchError, setResearchError] = useState<string | null>(null);
  const [importedTrades, setImportedTrades] = useState<ImportedTrade[]>(() => loadImportedTrades());
  const [showImportModal, setShowImportModal] = useState(false);
  const [sniperPositions, setSniperPositions] = useState<SniperPosition[]>([]);
  const [sniperTrades, setSniperTrades]       = useState<SniperTrade[]>([]);
  const [sniperRunning, setSniperRunning]     = useState(false);
  const [sniperClosingAll, setSniperClosingAll] = useState(false);
  const [botWalletTrades, setBotWalletTrades] = useState<ImportedTrade[]>([]);
  const [botWalletLoading, setBotWalletLoading] = useState(false);
  const [botWalletError, setBotWalletError]   = useState<string | null>(null);
  const [sellingMints, setSellingMints]       = useState<Set<string>>(new Set());
  const [sellResults, setSellResults]         = useState<SellTokenResult[]>([]);
  const walletContext = useWallet();
  const { connected } = walletContext;

  // Backend health check + feedback sync on mount, then re-poll every 30s
  useEffect(() => {
    const check = async () => {
      const online = await checkBackendHealth();
      setBackendOnline(online);
      if (!online) return;
      const { loadFeedback } = await import('./engine');
      await syncFeedbackToBackend(loadFeedback());
      const status = await getBackendModelStatus();
      setBackendStatus(status);
    };
    check();
    const id = setInterval(check, 30_000);
    return () => clearInterval(id);
  }, []);

  // Poll sniper bot status for portfolio view (positions + trade history)
  useEffect(() => {
    const poll = async () => {
      const s = await getSniperStatus();
      if (s) {
        setSniperPositions(s.open_positions);
        setSniperTrades(s.closed_trades);
        setSniperRunning(s.is_running);
      }
    };
    poll();
    const id = setInterval(poll, 5_000);
    return () => clearInterval(id);
  }, []);

  // Fetch bot wallet on-chain trades when Portfolio tab is active
  const BOT_WALLET = '2KXbDkskyP9RRz8PKTXxxExBnsALnWLFSpje1UrUPMEz';
  useEffect(() => {
    if (activeTab !== 'portfolio') return;
    if (botWalletTrades.length > 0) return; // already loaded this session
    let cancelled = false;
    (async () => {
      setBotWalletLoading(true);
      setBotWalletError(null);
      try {
        const trades = await fetchWalletTrades(BOT_WALLET);
        if (!cancelled) setBotWalletTrades(trades);
      } catch (e: unknown) {
        if (!cancelled) setBotWalletError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setBotWalletLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [activeTab]); // eslint-disable-line react-hooks/exhaustive-deps

  // Live pump.fun data — replaces all mock coin state and fake price intervals
  const { coins, isLoading: coinsLoading, error: coinsError, wsConnected, refreshCountdown, forceRefresh } = usePumpFunCoins();

  // DexScreener feed — already-trading Solana memecoins (polls every 60s)
  const { dexCoins, forceRefresh: dexForceRefresh } = useDexScreenerFeed();

  // Merged coin list: pump.fun (newest first) + DexScreener feed (deduplicated by address)
  // pump.fun coins take priority — they have live trade event updates via WS
  const allCoins = useMemo(() => {
    if (dexCoins.length === 0) return coins;
    const pumpMints = new Set(coins.map(c => c.address));
    const uniqueDex = dexCoins.filter(c => !pumpMints.has(c.address));
    return [...coins, ...uniqueDex];
  }, [coins, dexCoins]);

  // Keep selectedCoin in sync with the live allCoins array so price/MC stay current
  useEffect(() => {
    if (!selectedCoin) return;
    const live = allCoins.find(c => c.address === selectedCoin.address);
    if (!live) return;
    // Only update if something meaningful changed to avoid re-triggering analysis
    if (
      live.price !== selectedCoin.price ||
      live.mc    !== selectedCoin.mc    ||
      (live.hypeResult && live.hypeResult !== selectedCoin.hypeResult)
    ) {
      // Preserve hypeResult/grade fetched by the fallback effect if live coin
      // doesn't have it yet (avoids wiping a freshly-fetched result on price ticks)
      setSelectedCoin({
        ...live,
        hypeResult: live.hypeResult ?? selectedCoin.hypeResult,
        hypeScore:  live.hypeScore  ?? selectedCoin.hypeScore,
        hypeGrade:  live.hypeGrade  ?? selectedCoin.hypeGrade,
      });
    }
  }, [allCoins]); // eslint-disable-line react-hooks/exhaustive-deps

  // Hype panel fallback: if the selected coin has no hypeResult yet (e.g. CA paste,
  // or backend missed the WS event), fetch or trigger analysis now.
  useEffect(() => {
    if (!selectedCoin || selectedCoin.hypeResult) return;
    let cancelled = false;
    (async () => {
      // 1. Try cached score first (instant)
      const cached = await getHypeScore(selectedCoin.address);
      if (!cancelled && cached) {
        setSelectedCoin(prev => prev ? { ...prev, hypeScore: cached.hype_score, hypeGrade: cached.hype_grade, hypeResult: cached } : prev);
        return;
      }
      // 2. Trigger full analysis if not cached
      const result = await analyzeHype({
        mint:        selectedCoin.address,
        name:        selectedCoin.name,
        symbol:      selectedCoin.symbol,
        description: selectedCoin.description || '',
        image_url:   selectedCoin.image || '',
        website:     selectedCoin.website || undefined,
        telegram:    selectedCoin.telegram || undefined,
        created_ts:  selectedCoin.createdTimestamp,
      });
      if (!cancelled && result) {
        setSelectedCoin(prev => prev ? { ...prev, hypeScore: result.hype_score, hypeGrade: result.hype_grade, hypeResult: result } : prev);
      }
    })();
    return () => { cancelled = true; };
  }, [selectedCoin?.address]); // eslint-disable-line react-hooks/exhaustive-deps

  // Autonomous paper-trading bot engine — now sees pump.fun + DexScreener coins
  // Pass wallet for Stage 3 live execution (no-ops in paper mode)
  const botEngine = useBotEngine(allCoins, walletContext);

  // AI engine analysis for the selected coin
  const { result: riskResult, features: riskFeatures, loading: riskLoading, error: riskError } = useRiskAnalysis(selectedCoin);

  // Engine stats for AI Lab tab
  const engineStats = getFeedbackStats();

  // HIGH CONFIDENCE filter — all 5 gates must pass (or be unknown → pass through):
  //   1. MC >= $18,000
  //   2. Risk score < 60 (or unscored)
  //   3. Macro EMA bullish: EMA 25 > EMA 75 with positive slope (or < 10 price points → pass)
  //   4. Dev hold ≤ 30% (or not yet loaded → pass)
  //   5. Volume 5m >= $60,000 (coins with no live volume data pass through)
  const RISK_FILTER_THRESHOLD = 60;
  const MIN_MC_HIGH_CONFIDENCE = 18_000;
  const MIN_VOL5M_HIGH_CONFIDENCE = 60_000;
  const displayedCoins = showAllCoins
    ? allCoins
    : allCoins.filter(coin => {
        // Gate 1: minimum market cap
        if (coin.mc < MIN_MC_HIGH_CONFIDENCE) return false;
        // Gate 2: risk score
        if (coin.quickRiskScore !== undefined && coin.quickRiskScore >= RISK_FILTER_THRESHOLD) return false;
        // Gate 3: macro EMA structure — exclude only when clearly bearish (false); null = not enough data → pass
        const macroOk = checkMacroEMAStructure(coin.priceHistory ?? []);
        if (macroOk === false) return false;
        // Gate 4: dev hold — exclude only when known and > 30%
        if (coin.devHold !== -1 && coin.devHold > 30) return false;
        // Gate 5: 5m volume — exclude only when data is available and below threshold
        if (coin.volume5m > 0 && coin.volume5m < MIN_VOL5M_HIGH_CONFIDENCE) return false;
        return true;
      });


  const copyAddress = (address: string) => {
    navigator.clipboard.writeText(address);
    setModalMessage("Coin address copied! Monitoring triggered.");
    setShowModal(true);

    const coin = allCoins.find(c => c.address === address);
    if (coin && coin.age < 1.5) {
      handleQuickBuy(coin);
    } else if (coin) {
      setSelectedCoin(coin);
      setActiveTab('analysis');
    }
  };

  const handleQuickBuy = (coin: Coin) => {
    // Hard Gate: Check if LIVE mode is enabled in your .env file
    const isLive = (import.meta as any).env.VITE_TRADING_MODE === 'LIVE';

    if (!isLive) {
      console.log("Running in SIMULATION mode as per safety guidelines.");
      setIsBuying(true); // Shows "TRANSACTING..." on the button

      // Simulation delay (1.2 seconds)
      setTimeout(() => {
        const newTrade: Trade = {
          id: Date.now(),
          coinName: coin.name,
          type: 'buy',
          amountSol: 0.1, // Fixed test amount
          entryPrice: coin.price,
          currentPrice: coin.price,
          pnl: 0,
          timestamp: new Date()
        };

        // Updates the 'Portfolio' and 'Trades' tabs locally
        setTrades(prev => [newTrade, ...prev]);

        setModalMessage(`SIMULATION: Bought 0.1 SOL of ${coin.name}!\nSL: 25% | TP: 100%`);
        setShowModal(true);
        setIsBuying(false);

        // Simulate a price change after 8 seconds to show PnL
        setTimeout(() => {
          const updatedTrade = { ...newTrade, currentPrice: coin.price * 1.6, pnl: 60 };
          setTrades(prev => prev.map(t => t.id === newTrade.id ? updatedTrade : t));
        }, 8000);
      }, 1200);

      return;
    }
    // If you ever add real trading code, it would go below this line
    // console.log("Executing REAL trade on Mainnet...");
  };

  const buyCoin = (coin: Coin) => {
    // Change '!isConnected' to '!connected'
    if (!connected) {
      setModalMessage("Please connect your Phantom wallet to simulate or execute trades.");
      setShowModal(true);
      return;
    }
    handleQuickBuy(coin);
  };

  const analyzeCoin = (coin: Coin) => {
    setSelectedCoin(coin);
    setActiveTab('analysis');
  };

  const closePosition = (tradeId: number) => {
    setTrades(prev => prev.map(t =>
      t.id === tradeId
        ? { ...t, status: 'closed' as const, closePrice: t.currentPrice, closedAt: new Date() }
        : t
    ));
  };

  const handleImportTrades = (trades: ImportedTrade[], syncedCount: number) => {
    setImportedTrades(prev => {
      // Deduplicate by id then save
      const existing = new Set(prev.map(t => t.id));
      const merged = [...prev, ...trades.filter(t => !existing.has(t.id))];
      saveImportedTrades(merged);
      return merged;
    });
    setShowImportModal(false);
    if (syncedCount > 0) {
      setModalMessage(`Imported ${trades.length} trades. ${syncedCount} closed trades fed into the AI model.`);
      setShowModal(true);
    }
  };

  return (
    <div className="flex h-screen bg-zinc-950 text-white overflow-hidden">
      {/* Sidebar */}
      <div className="w-72 bg-zinc-900 border-r border-zinc-800 flex flex-col">
        <div className="p-6 border-b border-zinc-800">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 bg-gradient-to-br from-purple-500 to-cyan-400 rounded-xl flex items-center justify-center">
              <Zap className="w-5 h-5 text-black" />
            </div>
            <div>
              <div className="font-bold text-2xl tracking-tighter">CRYPTO COIN ANALYSIS</div>
              <div className="text-[10px] text-zinc-500 -mt-1">AI POWERED</div>
            </div>
          </div>
        </div>

        <div className="px-3 py-6 flex-1">
          <div className="space-y-1">
            {[
              { id: 'scanner',      label: 'Live Scanner',  icon: TrendingUp },
              { id: 'analysis',     label: 'Coin Analysis', icon: BarChart2 },
              { id: 'portfolio',    label: 'Portfolio',     icon: Wallet },
              { id: 'trades',       label: 'My Trades',     icon: Target },
              { id: 'ai',           label: 'AI Lab',        icon: Brain },
              { id: 'bot',          label: 'Trading Bot',   icon: Bot },
              { id: 'sniper',       label: 'Sniper Bot',    icon: Target },
              { id: 'strategy-lab', label: 'Strategy Lab',  icon: FlaskConical },
            ].map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                onClick={() => setActiveTab(id as any)}
                className={`w-full flex items-center gap-3 px-4 py-3 rounded-2xl text-left transition-all ${activeTab === id
                  ? 'bg-white text-zinc-900 shadow-lg'
                  : 'hover:bg-zinc-800 text-zinc-400 hover:text-white'}`}
              >
                <Icon className="w-4 h-4" />
                <span className="font-medium">{label}</span>
              </button>
            ))}
          </div>

          <div className="mt-10 px-4">
            <div className="text-xs uppercase tracking-widest text-zinc-500 mb-3">CONNECTED WALLET</div>

            {/* NEW COMPONENT REPLACES OLD BUTTON/MOCK ADDRESS */}
            <HeaderWallet />
          </div>
          <div className="mt-6 px-4">
            <BotControlPanel engine={botEngine} />
          </div>
          <div className="mt-4 px-4 pb-4">
            <RealBalancePanel />
          </div>
        </div>

        <div className="p-4 border-t border-zinc-800 text-xs text-zinc-500 flex items-center justify-between">
          <div>ON • PUMP.FUN + RAYDIUM</div>
          <div className="flex items-center gap-1 text-emerald-400">
            <div className="w-2 h-2 bg-emerald-400 rounded-full animate-pulse"></div>
            LIVE
          </div>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 flex flex-col">
        {/* Top Bar */}
        <div className="h-14 border-b border-zinc-800 bg-zinc-900 px-8 flex items-center justify-between">
          <div className="flex items-center gap-8">
            <div className="flex items-center gap-2 text-sm">
              <div className={`px-3 py-1 rounded-full ${isScanning ? 'bg-emerald-500/10 text-emerald-400' : 'bg-zinc-800'}`}>
                {isScanning ? 'SCANNING NEW LAUNCHES' : 'PAUSED'}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-4">
            <div className="flex items-center bg-zinc-800 rounded-3xl text-sm">
              <button
                onClick={() => setIsScanning(!isScanning)}
                className="px-5 py-1.5 flex items-center gap-2 hover:bg-zinc-700 rounded-3xl transition"
              >
                {isScanning ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                <span>{isScanning ? "Pause Scan" : "Start Scan"}</span>
              </button>
            </div>

            <div className="bg-zinc-800 text-xs px-4 py-2 rounded-3xl font-mono text-zinc-400">
              {format(new Date(), 'HH:mm:ss')}
            </div>

            <button className="p-3 hover:bg-zinc-800 rounded-2xl">
              <Settings className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Content Area */}
        <div className="flex-1 overflow-auto p-8">
          {activeTab === 'scanner' && (
            <div>
              <div className="flex justify-between items-end mb-8">
                <div>
                  <h1 className="text-4xl font-semibold tracking-tighter">Live Crypto Coin Scanner</h1>
                  <p className="text-zinc-400 mt-1">Real-time Solana launches • pump.fun only</p>
                </div>

                <div className="flex flex-col gap-1">
                  <div className="flex gap-2">
                    <input
                      id="ca-input"
                      type="text"
                      placeholder="Paste any pump.fun contract address…"
                      onKeyDown={async (e) => {
                        if (e.key === 'Enter') {
                          const val = (e.target as HTMLInputElement).value.trim();
                          if (!val) return;
                          setLookupError(null);
                          // Check live feed first (pump.fun + DexScreener)
                          const found = allCoins.find(c => c.address === val || c.address.startsWith(val));
                          if (found) {
                            setSelectedCoin(found);
                            setActiveTab('analysis');
                            (e.target as HTMLInputElement).value = '';
                            return;
                          }
                          // Not in feed — look up from Solana mainnet
                          setIsLookingUp(true);
                          try {
                            const coin = await lookupTokenByMint(val);
                            if (coin) {
                              setSelectedCoin(coin);
                              setActiveTab('analysis');
                              (e.target as HTMLInputElement).value = '';
                            }
                          } catch (err: any) {
                            setLookupError(err?.message ?? 'Lookup failed');
                          } finally {
                            setIsLookingUp(false);
                          }
                        }
                      }}
                      className="bg-zinc-900 border border-zinc-700 focus:border-purple-500 w-80 px-5 py-3 rounded-3xl text-sm placeholder:text-zinc-500 outline-none"
                    />
                    {isLookingUp && (
                      <div className="flex items-center gap-2 text-xs text-zinc-400 px-2">
                        <div className="w-3 h-3 border-2 border-purple-400 border-t-transparent rounded-full animate-spin" />
                        Looking up…
                      </div>
                    )}
                  </div>
                  {lookupError && (
                    <div className="text-[11px] text-red-400 px-2">{lookupError}</div>
                  )}
                </div>
              </div>

              <div className="bg-zinc-900 rounded-3xl overflow-hidden border border-zinc-800">
                  <div className="px-8 py-5 border-b border-zinc-800 flex justify-between items-center bg-zinc-950">
                    <div className="flex items-center gap-3">
                      <div className="font-semibold">PUMP.FUN LAUNCHES</div>
                      <div className="flex bg-zinc-800 rounded-full text-[10px] overflow-hidden">
                        <button
                          onClick={() => setShowAllCoins(false)}
                          className={`px-3 py-1 transition ${!showAllCoins ? 'bg-purple-600 text-white' : 'text-zinc-400 hover:text-white'}`}
                        >
                          HIGH CONFIDENCE
                        </button>
                        <button
                          onClick={() => setShowAllCoins(true)}
                          className={`px-3 py-1 transition ${showAllCoins ? 'bg-zinc-600 text-white' : 'text-zinc-400 hover:text-white'}`}
                        >
                          ALL COINS
                        </button>
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      {!coinsLoading && !coinsError && (
                        <button
                          onClick={() => { forceRefresh(); dexForceRefresh(); }}
                          title="Refresh market cap data from DexScreener"
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-zinc-800 hover:bg-zinc-700 transition text-[10px] text-zinc-400 hover:text-white"
                        >
                          <svg className="w-3 h-3" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M13.5 2.5A6.5 6.5 0 1 1 2 9" />
                            <polyline points="1 3 2 9 8 8" />
                          </svg>
                          {refreshCountdown}s
                        </button>
                      )}
                      <div className="text-xs text-zinc-400">
                        {coinsLoading
                          ? <span className="animate-pulse">CONNECTING…</span>
                          : coinsError
                          ? '⚠ STREAM ERROR'
                          : `LIVE • ${displayedCoins.length}/${allCoins.length} coins`}
                      </div>
                    </div>
                  </div>

                  {coinsError && (
                    <div className="px-8 py-3 text-xs text-red-400 bg-red-500/5">{coinsError}</div>
                  )}

                  <div className="divide-y divide-zinc-800">
                    {coins.length === 0 && !coinsLoading && (
                      <div className="px-8 py-16 text-center text-zinc-500 text-sm">
                        <div className="text-zinc-400 font-medium mb-2">
                          {wsConnected ? '⚡ Scanning for new launches…' : '⏳ Connecting to live stream…'}
                        </div>
                        <div className="text-xs text-zinc-600">
                          New pump.fun tokens appear here the moment they are created on-chain.
                        </div>
                      </div>
                    )}
                    {displayedCoins.map(coin => {
                      const borderColor = coin.quickRiskScore !== undefined
                        ? coin.quickRiskScore >= 70 ? 'border-l-4 border-l-red-600'
                        : coin.quickRiskScore >= 50 ? 'border-l-4 border-l-amber-500'
                        : 'border-l-4 border-l-emerald-500'
                        : 'border-l-4 border-l-transparent';
                      return (
                      <div
                        key={coin.id}
                        onClick={() => analyzeCoin(coin)}
                        className={`px-8 py-5 hover:bg-zinc-800/70 transition flex items-center gap-6 cursor-pointer group ${borderColor}`}
                      >
                        <img src={coin.image} alt="" className="w-9 h-9 rounded-2xl object-cover ring-1 ring-offset-2 ring-offset-zinc-900 ring-zinc-700" />

                        <div className="flex-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <div className="font-semibold">{coin.name}</div>
                            <div className="text-xs font-mono text-zinc-500">{coin.symbol}</div>
                            {coin.age < 2 && !coin.fromDexFeed && <div className="px-2 py-px text-[10px] bg-orange-500 text-black rounded font-bold">NEW</div>}
                            {coin.fromDexFeed && <div className="px-2 py-px text-[10px] bg-sky-900 text-sky-300 rounded font-mono">DEX</div>}
                            {coin.isGraduated && <div className="px-2 py-px text-[10px] bg-purple-600 text-white rounded">GRAD</div>}
                            {coin.isKingOfHill && <div className="px-2 py-px text-[10px] bg-yellow-500 text-black rounded">KING</div>}
                            {coin.quickRiskScore !== undefined && (
                              <div className={`px-2 py-px text-[10px] rounded font-mono ${coin.quickRiskScore >= 60 ? 'bg-red-900 text-red-300' : coin.quickRiskScore >= 40 ? 'bg-amber-900 text-amber-300' : 'bg-emerald-900 text-emerald-300'}`}>
                                R{coin.quickRiskScore}
                              </div>
                            )}
                            <HypeScoreBadge grade={coin.hypeGrade} score={coin.hypeScore} />
                            {coin.volume5m > 0 && (
                              <div className="px-2 py-px text-[10px] bg-zinc-800 text-zinc-400 rounded font-mono">
                                V:${coin.volume5m >= 1000 ? `${(coin.volume5m / 1000).toFixed(0)}k` : coin.volume5m.toFixed(0)}
                              </div>
                            )}
                            {/* Social presence dots */}
                            <div className="flex items-center gap-1">
                              <div className={`w-1.5 h-1.5 rounded-full ${coin.twitter ? 'bg-sky-400' : 'bg-zinc-700'}`} title={coin.twitter ? 'Twitter' : 'No Twitter'} />
                              <div className={`w-1.5 h-1.5 rounded-full ${coin.telegram ? 'bg-blue-400' : 'bg-zinc-700'}`} title={coin.telegram ? 'Telegram' : 'No Telegram'} />
                              <div className={`w-1.5 h-1.5 rounded-full ${coin.website ? 'bg-emerald-400' : 'bg-zinc-700'}`} title={coin.website ? 'Website' : 'No Website'} />
                            </div>
                          </div>
                          <div className="text-xs text-zinc-500 font-mono">{coin.address.slice(0, 11)}...</div>
                        </div>

                        <div className="text-right w-20">
                          <div className="text-xs text-zinc-400">AGE</div>
                          <div className={`font-mono text-sm ${coin.age < 5 ? 'text-orange-400' : 'text-zinc-300'}`}>
                            {formatAge(coin.age)}
                          </div>
                        </div>

                        <div className="text-right w-24">
                          <div className="text-xs text-zinc-400">MCAP</div>
                          <div className="font-medium text-emerald-400">${(coin.mc / 1000).toFixed(0)}k</div>
                        </div>

                        <div className="text-right w-24">
                          <div className="text-xs text-zinc-400">5M VOL</div>
                          <div className="font-medium">${(coin.volume5m / 1000).toFixed(0)}k</div>
                        </div>

                        <div className="text-right w-20">
                          <div className="text-xs text-zinc-400">HOLDERS</div>
                          <div>{coin.holders}</div>
                        </div>

                        <div className="text-right w-16">
                          <div className="text-xs text-zinc-400">DEV</div>
                          <div className={coin.devHold === -1 ? 'text-zinc-600' : coin.devHold > 25 ? 'text-red-400' : coin.devHold > 10 ? 'text-amber-400' : 'text-emerald-400'}>
                            {coin.devHold === -1 ? '—' : `${coin.devHold.toFixed(0)}%`}
                          </div>
                        </div>

                        <button
                          onClick={(e) => { e.stopPropagation(); copyAddress(coin.address); }}
                          className="ml-auto opacity-40 group-hover:opacity-100 bg-zinc-800 hover:bg-white hover:text-zinc-900 px-4 py-2 rounded-2xl text-xs transition flex items-center gap-1"
                        >
                          <Copy className="w-3 h-3" /> ANALYZE
                        </button>
                      </div>
                    ); })}
                  </div>
                </div>

            </div>
          )}

          {activeTab === 'analysis' && (
            <div>
              {/* Search bar — always visible */}
              <div className="mb-6 flex flex-col gap-1">
                <div className="flex gap-3 items-center">
                  <input
                    type="text"
                    placeholder="Paste any pump.fun contract address to analyze…"
                    onKeyDown={async (e) => {
                      if (e.key !== 'Enter') return;
                      const val = (e.target as HTMLInputElement).value.trim();
                      if (!val) return;
                      setLookupError(null);
                      const found = allCoins.find(c => c.address === val || c.address.startsWith(val));
                      if (found) {
                        setSelectedCoin(found);
                        (e.target as HTMLInputElement).value = '';
                        return;
                      }
                      setIsLookingUp(true);
                      try {
                        const coin = await lookupTokenByMint(val);
                        if (coin) {
                          setSelectedCoin(coin);
                          (e.target as HTMLInputElement).value = '';
                        }
                      } catch (err: any) {
                        setLookupError(err?.message ?? 'Lookup failed');
                      } finally {
                        setIsLookingUp(false);
                      }
                    }}
                    className="bg-zinc-900 border border-zinc-700 focus:border-purple-500 flex-1 px-5 py-3 rounded-3xl text-sm placeholder:text-zinc-500 outline-none"
                  />
                  {isLookingUp && (
                    <div className="flex items-center gap-2 text-xs text-zinc-400">
                      <div className="w-3 h-3 border-2 border-purple-400 border-t-transparent rounded-full animate-spin" />
                      Looking up…
                    </div>
                  )}
                </div>
                {lookupError && (
                  <div className="text-[11px] text-red-400 px-2">{lookupError}</div>
                )}
              </div>

              {!selectedCoin ? (
                <div className="flex flex-col items-center justify-center h-72 text-center">
                  <BarChart2 className="w-12 h-12 text-zinc-700 mb-4" />
                  <div className="text-zinc-400 text-lg font-medium">No coin selected</div>
                  <div className="text-zinc-600 text-sm mt-2">Paste a contract address above or pick a coin from the Live Scanner.</div>
                  <button
                    onClick={() => setActiveTab('scanner')}
                    className="mt-6 px-6 py-2.5 bg-zinc-800 hover:bg-zinc-700 rounded-2xl text-sm transition"
                  >
                    Go to Scanner
                  </button>
                </div>
              ) : (
                <div>
                  {/* Coin header */}
                  <div className="flex items-center gap-5 mb-8">
                    <img src={selectedCoin.image} alt="" className="w-16 h-16 rounded-2xl ring-1 ring-zinc-700" />
                    <div className="flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h1 className="text-3xl font-bold tracking-tighter">{selectedCoin.name}</h1>
                        <span className="text-zinc-500 font-mono text-sm">{selectedCoin.symbol}</span>
                        {selectedCoin.isManualLookup && (
                          <span className="text-[10px] px-2 py-px bg-cyan-900 text-cyan-300 rounded font-mono">LOOKUP</span>
                        )}
                        {selectedCoin.isGraduated && <span className="text-[10px] px-2 py-px bg-purple-700 text-white rounded">GRAD</span>}
                        {selectedCoin.isKingOfHill && <span className="text-[10px] px-2 py-px bg-yellow-500 text-black rounded">👑 KING</span>}
                      </div>
                      <div className="font-mono text-xs text-zinc-500 mt-1">{selectedCoin.address}</div>
                    </div>
                    <div className="text-right">
                      <div className="text-2xl font-semibold text-emerald-400">{fmtPrice(selectedCoin.price)}</div>
                      <div className="text-[10px] text-zinc-500 uppercase tracking-widest">Current Price</div>
                    </div>
                  </div>

                  {/* Two-column layout */}
                  <div className="grid grid-cols-12 gap-6">

                    {/* Left: stats, chart, actions */}
                    <div className="col-span-5 space-y-5">

                      {/* Key metrics */}
                      <div className="bg-zinc-900 rounded-3xl p-5 border border-zinc-800">
                        <div className="text-xs uppercase tracking-widest text-zinc-500 mb-3">Key Metrics</div>
                        <div className="grid grid-cols-2 gap-3 text-center">
                          <div className="bg-zinc-950 rounded-2xl py-4">
                            <div className="text-xs text-zinc-400">MCAP</div>
                            <div className="text-xl font-semibold text-white mt-1">${(selectedCoin.mc / 1000).toFixed(0)}k</div>
                          </div>
                          <div className="bg-zinc-950 rounded-2xl py-4">
                            <div className="text-xs text-zinc-400">AGE</div>
                            <div className={`text-xl font-semibold mt-1 ${selectedCoin.age < 5 ? 'text-orange-400' : 'text-zinc-300'}`}>
                              {selectedCoin.age < 1 ? selectedCoin.age.toFixed(1) : Math.floor(selectedCoin.age)}m
                            </div>
                          </div>
                          <div className="bg-zinc-950 rounded-2xl py-4">
                            <div className="text-xs text-zinc-400">BOT RISK</div>
                            {riskLoading && !riskFeatures ? (
                              <div className="text-xl font-semibold mt-1 text-zinc-600 animate-pulse">…</div>
                            ) : (
                              <div className={`text-xl font-semibold mt-1 ${
                                riskFeatures?.botVolumeRatio == null ? 'text-zinc-600'
                                : riskFeatures.botVolumeRatio > 0.7 ? 'text-red-400'
                                : riskFeatures.botVolumeRatio > 0.4 ? 'text-amber-400'
                                : 'text-emerald-400'
                              }`}>
                                {riskFeatures?.botVolumeRatio != null
                                  ? `${(riskFeatures.botVolumeRatio * 100).toFixed(0)}%`
                                  : '—'}
                              </div>
                            )}
                          </div>
                          <div className="bg-zinc-950 rounded-2xl py-4">
                            <div className="text-xs text-zinc-400">DEV HOLD</div>
                            {riskLoading && !riskFeatures ? (
                              <div className="text-xl font-semibold mt-1 text-zinc-600 animate-pulse">…</div>
                            ) : (
                              <div className={`text-xl font-semibold mt-1 ${riskFeatures?.devHoldPct == null ? 'text-zinc-600' : riskFeatures.devHoldPct > 10 ? 'text-amber-400' : 'text-emerald-400'}`}>
                                {riskFeatures?.devHoldPct != null ? `${riskFeatures.devHoldPct.toFixed(1)}%` : '—'}
                              </div>
                            )}
                          </div>
                          <div className="bg-zinc-950 rounded-2xl py-4">
                            <div className="text-xs text-zinc-400">TOP 10</div>
                            {riskLoading && !riskFeatures ? (
                              <div className="text-xl font-semibold mt-1 text-zinc-600 animate-pulse">…</div>
                            ) : (
                              <div className={`text-xl font-semibold mt-1 ${riskFeatures?.top10HolderPct == null ? 'text-zinc-600' : riskFeatures.top10HolderPct > 50 ? 'text-red-400' : riskFeatures.top10HolderPct > 30 ? 'text-amber-400' : 'text-emerald-400'}`}>
                                {riskFeatures?.top10HolderPct != null ? `${riskFeatures.top10HolderPct.toFixed(1)}%` : '—'}
                              </div>
                            )}
                          </div>
                          <div className="bg-zinc-950 rounded-2xl py-4">
                            <div className="text-xs text-zinc-400">HOLDERS</div>
                            {riskLoading && !riskFeatures ? (
                              <div className="text-xl font-semibold mt-1 text-zinc-600 animate-pulse">…</div>
                            ) : (
                              <div className="text-xl font-semibold mt-1 text-white">
                                {riskFeatures?.holderCount != null
                                  ? riskFeatures.holderCount.toLocaleString()
                                  : selectedCoin.holders > 0
                                  ? selectedCoin.holders.toLocaleString()
                                  : '—'}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Price chart */}
                      <div className="bg-zinc-900 rounded-3xl p-5 border border-zinc-800">
                        <div className="text-xs uppercase tracking-widest text-zinc-500 mb-3">Price History</div>
                        <div className="h-44">
                          <ResponsiveContainer width="100%" height="100%" debounce={50}>
                            <LineChart data={selectedCoin.priceHistory}>
                              <CartesianGrid strokeDasharray="2 2" stroke="#27272a" />
                              <XAxis dataKey="time" stroke="#3f3f46" tick={{ fontSize: 10 }} />
                              <YAxis stroke="#3f3f46" domain={['dataMin', 'dataMax']} tick={{ fontSize: 10 }} />
                              <Tooltip />
                              <Line type="natural" dataKey="price" stroke="#22d3ee" strokeWidth={2.5} dot={false} />
                            </LineChart>
                          </ResponsiveContainer>
                        </div>
                      </div>

                      {/* Social links */}
                      <div className="bg-zinc-900 rounded-3xl p-5 border border-zinc-800">
                        <div className="text-xs uppercase tracking-widest text-zinc-500 mb-3">Links</div>
                        <div className="flex flex-wrap gap-2">
                          <a href={`https://pump.fun/${selectedCoin.address}`} target="_blank" rel="noopener noreferrer"
                            className="text-xs px-3 py-1.5 rounded-full bg-zinc-800 hover:bg-zinc-700 text-zinc-300 hover:text-white transition">
                            pump.fun ↗
                          </a>
                          {selectedCoin.twitter && (
                            <a href={selectedCoin.twitter.startsWith('http') ? selectedCoin.twitter : `https://x.com/${selectedCoin.twitter}`}
                              target="_blank" rel="noopener noreferrer"
                              className="text-xs px-3 py-1.5 rounded-full bg-zinc-800 hover:bg-zinc-700 text-zinc-300 hover:text-white transition">
                              Twitter ↗
                            </a>
                          )}
                          {selectedCoin.telegram && (
                            <a href={selectedCoin.telegram.startsWith('http') ? selectedCoin.telegram : `https://t.me/${selectedCoin.telegram}`}
                              target="_blank" rel="noopener noreferrer"
                              className="text-xs px-3 py-1.5 rounded-full bg-zinc-800 hover:bg-zinc-700 text-zinc-300 hover:text-white transition">
                              Telegram ↗
                            </a>
                          )}
                          {selectedCoin.website && (
                            <a href={selectedCoin.website} target="_blank" rel="noopener noreferrer"
                              className="text-xs px-3 py-1.5 rounded-full bg-zinc-800 hover:bg-zinc-700 text-zinc-300 hover:text-white transition">
                              Website ↗
                            </a>
                          )}
                        </div>
                      </div>

                      {/* Actions */}
                      <div className="flex gap-3">
                        <button
                          onClick={() => buyCoin(selectedCoin)}
                          disabled={isBuying}
                          className="flex-1 bg-white text-zinc-950 py-4 rounded-2xl font-semibold flex items-center justify-center gap-2 hover:scale-[1.02] transition disabled:opacity-70"
                        >
                          {isBuying ? 'TRANSACTING…' : 'BUY 0.1 SOL'}
                        </button>
                        <button
                          onClick={() => { setModalMessage('Stoploss and Take Profit order placed.\nSL @ -25% | TP @ 120%'); setShowModal(true); }}
                          className="flex-1 border border-zinc-700 hover:bg-zinc-800 py-4 rounded-2xl font-medium transition"
                        >
                          SET SL/TP
                        </button>
                      </div>
                    </div>

                    {/* Right: full AI analysis */}
                    <div className="col-span-7">
                      <div className="bg-zinc-900 rounded-3xl p-6 border border-zinc-700">
                        <div className="uppercase text-xs tracking-[1px] text-purple-400 mb-5 flex items-center gap-2">
                          <Brain className="w-4 h-4" /> AI VERDICT
                          <div className="flex-1 h-px bg-gradient-to-r from-purple-500/30" />
                        </div>
                        <RiskAnalysisPanel
                          result={riskResult}
                          loading={riskLoading}
                          error={riskError}
                          mintAddress={selectedCoin.address}
                          coinName={selectedCoin.name}
                        />
                      </div>
                      {riskResult && riskFeatures && !riskLoading && (
                        <TradeSuggestionPanel
                          result={riskResult}
                          features={riskFeatures}
                          currentPrice={selectedCoin.price}
                          currentMcap={selectedCoin.mc}
                          priceHistory={selectedCoin.priceHistory}
                        />
                      )}
                      {selectedCoin.hypeResult && (
                        <HypeDetailPanel result={selectedCoin.hypeResult} />
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {activeTab === 'portfolio' && (() => {
            const openTrades = trades.filter(t => !t.status || t.status === 'open');

            const importedOpen   = importedTrades.filter(t => t.type === 'buy');
            const importedClosed = importedTrades.filter(t => t.type === 'closed' || t.type === 'sell');
            const syncedCount    = importedTrades.filter(t => t.learningSynced).length;

            // Bot wallet totals
            const botTotalPnlSol = sniperPositions.reduce((s, p) => s + (p.pnl_sol ?? 0), 0);
            const botTotalInvested = sniperPositions.reduce((s, p) => s + p.entry_sol, 0);
            const botClosedPnlSol = sniperTrades.reduce((s, t) => s + t.pnl_sol, 0);

            return (
              <div>
                {/* Header row with Import button */}
                <div className="flex items-end justify-between mb-2">
                  <div>
                    <h1 className="text-4xl font-semibold tracking-tighter">Portfolio</h1>
                    <p className="text-zinc-400">Bot wallet positions, trade history, and imported trades</p>
                  </div>
                  <button
                    onClick={() => setShowImportModal(true)}
                    className="flex items-center gap-2 px-4 py-2.5 bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 rounded-2xl text-sm transition"
                  >
                    <Upload className="w-4 h-4" />
                    Import Trades
                  </button>
                </div>

                {/* ── Bot Wallet Summary ──────────────────────────────────── */}
                <div className="grid grid-cols-4 gap-4 mb-6">
                  <div className="bg-zinc-900 rounded-2xl p-5 border border-zinc-800">
                    <div className="text-xs text-zinc-500 uppercase tracking-widest mb-1">Bot Open Positions</div>
                    <div className="text-2xl font-semibold">{sniperPositions.length}</div>
                    {sniperRunning && <div className="text-xs text-emerald-400 mt-1">Bot running</div>}
                  </div>
                  <div className="bg-zinc-900 rounded-2xl p-5 border border-zinc-800">
                    <div className="text-xs text-zinc-500 uppercase tracking-widest mb-1">Open Invested</div>
                    <div className="text-2xl font-semibold">{botTotalInvested.toFixed(3)} SOL</div>
                  </div>
                  <div className="bg-zinc-900 rounded-2xl p-5 border border-zinc-800">
                    <div className="text-xs text-zinc-500 uppercase tracking-widest mb-1">Unrealised P&L</div>
                    <div className={`text-2xl font-semibold ${botTotalPnlSol >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                      {botTotalPnlSol >= 0 ? '+' : ''}{botTotalPnlSol.toFixed(4)} SOL
                    </div>
                  </div>
                  <div className="bg-zinc-900 rounded-2xl p-5 border border-zinc-800">
                    <div className="text-xs text-zinc-500 uppercase tracking-widest mb-1">Realised P&L</div>
                    <div className={`text-2xl font-semibold ${botClosedPnlSol >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                      {botClosedPnlSol >= 0 ? '+' : ''}{botClosedPnlSol.toFixed(4)} SOL
                    </div>
                    <div className="text-xs text-zinc-500 mt-1">{sniperTrades.length} trades</div>
                  </div>
                </div>

                {/* ── Bot Open Positions ──────────────────────────────────── */}
                <div className="bg-zinc-900 rounded-3xl p-6 border border-zinc-800 mb-6">
                  <div className="flex items-center justify-between mb-4">
                    <div className="text-xs text-zinc-500 uppercase tracking-widest">Bot Wallet — Open Positions</div>
                    {sniperPositions.length > 0 && (
                      <button
                        onClick={async () => {
                          setSniperClosingAll(true);
                          await closeAllPositions();
                          const s = await getSniperStatus();
                          if (s) { setSniperPositions(s.open_positions); setSniperTrades(s.closed_trades); }
                          setSniperClosingAll(false);
                        }}
                        disabled={sniperClosingAll}
                        className="flex items-center gap-1.5 px-4 py-2 text-xs bg-red-900/60 hover:bg-red-800 text-red-300 border border-red-800 rounded-xl transition disabled:opacity-50"
                      >
                        {sniperClosingAll ? 'Selling…' : `Sell All (${sniperPositions.length})`}
                      </button>
                    )}
                  </div>
                  {sniperPositions.length > 0 ? (
                    <div className="space-y-3">
                      {sniperPositions.map(pos => {
                        const holdMs  = Date.now() - pos.entry_ts;
                        const holdMin = Math.floor(holdMs / 60000);
                        const pnlPct  = pos.pnl_pct ?? 0;
                        const pnlSol  = pos.pnl_sol ?? 0;
                        const pnlColor = pnlPct >= 0 ? 'text-emerald-400' : 'text-red-400';
                        return (
                          <div key={pos.id} className="bg-zinc-950 rounded-2xl px-6 py-4">
                            <div className="flex items-center gap-4">
                              <div className="flex-1">
                                <div className="flex items-center gap-2">
                                  <span className="font-medium text-white">{pos.symbol}</span>
                                  <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-zinc-800 text-zinc-400">{pos.strategy}</span>
                                  {pos.tp_hit && (
                                    <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-yellow-900/40 text-yellow-300">MOONBAG</span>
                                  )}
                                </div>
                                <div className="text-xs text-zinc-500 font-mono mt-1">
                                  Entry: ${pos.entry_price_usd.toFixed(8)} · Now: ${pos.current_price_usd.toFixed(8)} · MC: ${pos.entry_mc_usd >= 1000 ? `${(pos.entry_mc_usd / 1000).toFixed(1)}K` : pos.entry_mc_usd.toFixed(0)} · {holdMin}min
                                </div>
                              </div>
                              <div className="text-right min-w-[120px]">
                                <div className={`font-mono text-lg font-bold ${pnlColor}`}>
                                  {pnlPct >= 0 ? '+' : ''}{pnlPct.toFixed(1)}%
                                </div>
                                <div className={`text-xs font-mono ${pnlColor}`}>
                                  {pnlSol >= 0 ? '+' : ''}{pnlSol.toFixed(4)} SOL
                                </div>
                              </div>
                              <div className="text-right text-xs text-zinc-500">
                                <div>{pos.entry_sol.toFixed(3)} SOL</div>
                                <div>{pos.tokens_held.toLocaleString(undefined, { maximumFractionDigits: 0 })} tkns</div>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="h-24 flex items-center justify-center text-sm text-zinc-500">
                      No open bot positions.
                    </div>
                  )}
                </div>

                {/* ── Bot Trade History ───────────────────────────────────── */}
                <div className="bg-zinc-900 rounded-3xl p-6 border border-zinc-800 mb-6">
                  <div className="text-xs text-zinc-500 uppercase tracking-widest mb-4">
                    Bot Trade History ({sniperTrades.length})
                  </div>
                  {sniperTrades.length > 0 ? (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="text-zinc-500 border-b border-zinc-800">
                            <th className="text-left pb-2 pr-3">Token</th>
                            <th className="text-left pb-2 pr-3">Strategy</th>
                            <th className="text-right pb-2 pr-3">Entry MC</th>
                            <th className="text-right pb-2 pr-3">Exit MC</th>
                            <th className="text-right pb-2 pr-3">SOL In</th>
                            <th className="text-right pb-2 pr-3">SOL Out</th>
                            <th className="text-right pb-2 pr-3">P&L SOL</th>
                            <th className="text-right pb-2 pr-3">P&L %</th>
                            <th className="text-left pb-2 pr-3">Exit</th>
                            <th className="text-left pb-2 pr-3">Mode</th>
                            <th className="text-right pb-2">Time</th>
                          </tr>
                        </thead>
                        <tbody>
                          {[...sniperTrades].reverse().slice(0, 100).map(t => {
                            const pnlColor = t.pnl_sol >= 0 ? 'text-emerald-400' : 'text-red-400';
                            return (
                              <tr key={t.id} className="border-b border-zinc-800/40 hover:bg-zinc-800/20">
                                <td className="py-2 pr-3 text-white font-medium">{t.symbol}</td>
                                <td className="py-2 pr-3">
                                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400">{t.strategy}</span>
                                </td>
                                <td className="py-2 pr-3 text-right text-zinc-300 font-mono">
                                  {t.entry_mc_usd >= 1_000_000 ? `$${(t.entry_mc_usd/1e6).toFixed(2)}M` :
                                   t.entry_mc_usd >= 1_000     ? `$${(t.entry_mc_usd/1e3).toFixed(1)}K` :
                                   `$${t.entry_mc_usd.toFixed(0)}`}
                                </td>
                                <td className="py-2 pr-3 text-right text-zinc-300 font-mono">
                                  {t.exit_mc_usd >= 1_000_000 ? `$${(t.exit_mc_usd/1e6).toFixed(2)}M` :
                                   t.exit_mc_usd >= 1_000     ? `$${(t.exit_mc_usd/1e3).toFixed(1)}K` :
                                   `$${t.exit_mc_usd.toFixed(0)}`}
                                </td>
                                <td className="py-2 pr-3 text-right text-zinc-400 font-mono">{t.entry_sol.toFixed(3)}</td>
                                <td className="py-2 pr-3 text-right text-zinc-400 font-mono">{t.exit_sol.toFixed(3)}</td>
                                <td className={`py-2 pr-3 text-right font-mono font-semibold ${pnlColor}`}>
                                  {t.pnl_sol >= 0 ? '+' : ''}{t.pnl_sol.toFixed(4)}
                                </td>
                                <td className={`py-2 pr-3 text-right font-mono font-semibold ${pnlColor}`}>
                                  {t.pnl_pct >= 0 ? '+' : ''}{t.pnl_pct.toFixed(1)}%
                                </td>
                                <td className="py-2 pr-3 capitalize text-zinc-400">{t.exit_reason.replace(/_/g, ' ')}</td>
                                <td className="py-2 pr-3">
                                  <span className={`text-[10px] px-1.5 py-0.5 rounded ${t.simulated ? 'bg-yellow-900/30 text-yellow-400' : 'bg-emerald-900/30 text-emerald-400'}`}>
                                    {t.simulated ? 'PAPER' : 'LIVE'}
                                  </span>
                                </td>
                                <td className="py-2 text-right text-zinc-500 font-mono">
                                  {new Date(t.exit_ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                      {sniperTrades.length > 100 && (
                        <p className="text-xs text-zinc-600 text-center pt-2">Showing 100 of {sniperTrades.length}</p>
                      )}
                    </div>
                  ) : (
                    <div className="h-24 flex items-center justify-center text-sm text-zinc-500">
                      No bot trades yet. Start the sniper to begin trading.
                    </div>
                  )}
                </div>

                {/* ── Bot Wallet On-Chain History (Helius) ────────────────── */}
                <div className="bg-zinc-900 rounded-3xl p-6 border border-zinc-800 mb-6">
                  <div className="flex items-center justify-between mb-4">
                    <div>
                      <div className="text-xs text-zinc-500 uppercase tracking-widest">
                        On-Chain Wallet History
                      </div>
                      <div className="text-[10px] text-zinc-600 font-mono mt-0.5">
                        {BOT_WALLET.slice(0, 8)}…{BOT_WALLET.slice(-4)}
                      </div>
                    </div>
                    <button
                      onClick={async () => {
                        setBotWalletLoading(true);
                        setBotWalletError(null);
                        try {
                          const trades = await fetchWalletTrades(BOT_WALLET);
                          setBotWalletTrades(trades);
                        } catch (e: unknown) {
                          setBotWalletError(e instanceof Error ? e.message : String(e));
                        } finally {
                          setBotWalletLoading(false);
                        }
                      }}
                      disabled={botWalletLoading}
                      className="text-xs px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 rounded-xl transition disabled:opacity-50"
                    >
                      {botWalletLoading ? 'Loading…' : 'Refresh'}
                    </button>
                  </div>

                  {botWalletError && (
                    <div className="text-xs text-red-400 bg-red-900/20 border border-red-800 rounded-xl px-3 py-2 mb-3">
                      {botWalletError}
                    </div>
                  )}

                  {botWalletLoading && botWalletTrades.length === 0 && (
                    <div className="h-24 flex items-center justify-center text-sm text-zinc-500">
                      Fetching wallet history from Helius…
                    </div>
                  )}

                  {/* Sell result banners */}
                  {sellResults.map((r, i) => (
                    <div key={i} className={`flex items-center gap-2 px-3 py-2 rounded text-xs mb-2 ${
                      r.ok ? 'bg-emerald-900/30 border border-emerald-700 text-emerald-300'
                           : 'bg-red-900/30 border border-red-700 text-red-300'
                    }`}>
                      {r.ok ? (
                        <>Sold {r.mint?.slice(0, 8)}… → {r.sol_received} SOL
                          {r.tx_sig && (
                            <a href={`https://solscan.io/tx/${r.tx_sig}`} target="_blank" rel="noopener noreferrer"
                               className="underline ml-1">Solscan</a>
                          )}
                        </>
                      ) : (
                        <>Sell failed for {r.mint?.slice(0, 8)}…: {r.error}</>
                      )}
                      <button onClick={() => setSellResults(prev => prev.filter((_, j) => j !== i))}
                              className="ml-auto hover:text-white">✕</button>
                    </div>
                  ))}

                  {botWalletTrades.length > 0 ? (() => {
                    const openBuys = botWalletTrades.filter(t => t.type === 'buy');
                    const sells    = botWalletTrades.filter(t => t.type === 'sell' || t.type === 'closed');
                    const totalPnl = sells.reduce((s, t) => s + (t.pnlSol ?? 0), 0);
                    // Unique open mints (buys not matched with a sell)
                    const openMints = [...new Set(openBuys.map(t => t.mintAddress))];

                    const refreshWalletHistory = async () => {
                      // Helius needs a few seconds to index new transactions
                      setBotWalletLoading(true);
                      await new Promise(r => setTimeout(r, 4000));
                      try {
                        const trades = await fetchWalletTrades(BOT_WALLET);
                        setBotWalletTrades(trades);
                      } catch { /* ignore */ }
                      setBotWalletLoading(false);
                    };

                    const handleSellOne = async (mint: string, skipRefresh = false) => {
                      setSellingMints(prev => new Set(prev).add(mint));
                      const res = await sellTokenByMint(mint);
                      setSellingMints(prev => { const s = new Set(prev); s.delete(mint); return s; });
                      if (res) setSellResults(prev => [...prev, res]);
                      if (!skipRefresh) await refreshWalletHistory();
                    };

                    const handleSellAllOpen = async () => {
                      for (const mint of openMints) {
                        await handleSellOne(mint, true); // skip per-sell refresh
                      }
                      await refreshWalletHistory(); // single refresh after all sells
                    };

                    return (
                      <>
                        <div className="grid grid-cols-5 gap-3 mb-3 text-xs">
                          <div className="bg-zinc-950 rounded-xl p-3">
                            <span className="text-zinc-500">Total Txns</span>
                            <div className="text-white font-semibold">{botWalletTrades.length}</div>
                          </div>
                          <div className="bg-zinc-950 rounded-xl p-3">
                            <span className="text-zinc-500">Buys</span>
                            <div className="text-emerald-400 font-semibold">{openBuys.length + sells.filter(t => t.type === 'closed').length}</div>
                          </div>
                          <div className="bg-zinc-950 rounded-xl p-3">
                            <span className="text-zinc-500">Sells</span>
                            <div className="text-orange-400 font-semibold">{sells.length}</div>
                          </div>
                          <div className="bg-zinc-950 rounded-xl p-3">
                            <span className="text-zinc-500">Open</span>
                            <div className={`font-semibold ${openMints.length > 0 ? 'text-yellow-400' : 'text-zinc-400'}`}>
                              {openMints.length}
                            </div>
                          </div>
                          <div className="bg-zinc-950 rounded-xl p-3">
                            <span className="text-zinc-500">Realised P&L</span>
                            <div className={`font-semibold ${totalPnl >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                              {totalPnl >= 0 ? '+' : ''}{totalPnl.toFixed(4)} SOL
                            </div>
                          </div>
                        </div>

                        {/* Sell All Open button */}
                        {openMints.length > 0 && (
                          <div className="flex items-center gap-2 mb-3">
                            <button
                              onClick={handleSellAllOpen}
                              disabled={sellingMints.size > 0}
                              className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-red-900/60 hover:bg-red-800 text-red-300 border border-red-800 rounded-xl transition disabled:opacity-50"
                            >
                              {sellingMints.size > 0 ? `Selling ${sellingMints.size}…` : `Sell All Open (${openMints.length})`}
                            </button>
                            <span className="text-[10px] text-zinc-500">
                              {openMints.length} token{openMints.length !== 1 ? 's' : ''} with unmatched buys — may still have balance in wallet
                            </span>
                          </div>
                        )}

                        <div className="overflow-x-auto">
                          <table className="w-full text-xs">
                            <thead>
                              <tr className="text-zinc-500 border-b border-zinc-800">
                                <th className="text-left pb-2 pr-3">Type</th>
                                <th className="text-left pb-2 pr-3">Token</th>
                                <th className="text-right pb-2 pr-3">SOL</th>
                                <th className="text-right pb-2 pr-3">Tokens</th>
                                <th className="text-right pb-2 pr-3">P&L SOL</th>
                                <th className="text-right pb-2 pr-3">P&L %</th>
                                <th className="text-right pb-2 pr-3">Time</th>
                                <th className="text-left pb-2 pr-3">Tx</th>
                                <th className="text-left pb-2">Action</th>
                              </tr>
                            </thead>
                            <tbody>
                              {[...botWalletTrades].sort((a, b) => b.timestamp - a.timestamp).map(t => {
                                const isOpen = t.type === 'buy';
                                const isSelling = sellingMints.has(t.mintAddress);
                                return (
                                  <tr key={t.id} className={`border-b border-zinc-800/40 hover:bg-zinc-800/20 ${
                                    isOpen ? 'bg-yellow-900/10' : ''
                                  }`}>
                                    <td className="py-1.5 pr-3">
                                      <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                                        isOpen          ? 'bg-yellow-900/40 text-yellow-300' :
                                        t.type === 'closed' ? 'bg-blue-900/40 text-blue-400' :
                                        'bg-orange-900/40 text-orange-400'
                                      }`}>
                                        {isOpen ? 'OPEN' : t.type.toUpperCase()}
                                      </span>
                                    </td>
                                    <td className="py-1.5 pr-3 text-white font-medium">
                                      {t.tokenSymbol && t.tokenSymbol !== '???' ? t.tokenSymbol : t.tokenName}
                                    </td>
                                    <td className="py-1.5 pr-3 text-right text-zinc-300 font-mono">{t.amountSol.toFixed(4)}</td>
                                    <td className="py-1.5 pr-3 text-right text-zinc-400 font-mono">
                                      {t.tokenAmount ? t.tokenAmount.toLocaleString(undefined, { maximumFractionDigits: 0 }) : '—'}
                                    </td>
                                    <td className={`py-1.5 pr-3 text-right font-mono ${
                                      t.pnlSol !== undefined ? (t.pnlSol >= 0 ? 'text-emerald-400' : 'text-red-400') : 'text-zinc-600'
                                    }`}>
                                      {t.pnlSol !== undefined ? `${t.pnlSol >= 0 ? '+' : ''}${t.pnlSol.toFixed(4)}` : '—'}
                                    </td>
                                    <td className={`py-1.5 pr-3 text-right font-mono ${
                                      t.pnlPct !== undefined ? (t.pnlPct >= 0 ? 'text-emerald-400' : 'text-red-400') : 'text-zinc-600'
                                    }`}>
                                      {t.pnlPct !== undefined ? `${t.pnlPct >= 0 ? '+' : ''}${t.pnlPct.toFixed(1)}%` : '—'}
                                    </td>
                                    <td className="py-1.5 pr-3 text-right text-zinc-500 font-mono">
                                      {new Date(t.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                      {' '}
                                      <span className="text-zinc-600">{new Date(t.timestamp).toLocaleDateString([], { month: 'short', day: 'numeric' })}</span>
                                    </td>
                                    <td className="py-1.5 pr-3">
                                      {t.signature && (
                                        <a href={`https://solscan.io/tx/${t.signature}`}
                                           target="_blank" rel="noopener noreferrer"
                                           className="text-[10px] text-zinc-500 hover:text-zinc-300 underline">
                                          {t.signature.slice(0, 8)}…
                                        </a>
                                      )}
                                    </td>
                                    <td className="py-1.5">
                                      {isOpen && (
                                        <button
                                          onClick={() => handleSellOne(t.mintAddress)}
                                          disabled={isSelling}
                                          className="text-[10px] px-2 py-1 bg-red-900/50 hover:bg-red-800 text-red-300 border border-red-800 rounded transition disabled:opacity-50"
                                        >
                                          {isSelling ? 'Selling…' : 'Sell'}
                                        </button>
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      </>
                    );
                  })() : !botWalletLoading && (
                    <div className="h-24 flex items-center justify-center text-sm text-zinc-500">
                      No on-chain trades found for this wallet.
                    </div>
                  )}
                </div>

                {/* AI learning banner */}
                {importedTrades.length > 0 && (
                  <div className="flex items-center gap-3 bg-purple-950/40 border border-purple-800/40 rounded-2xl px-5 py-3 mb-5 text-sm">
                    <Brain className="w-4 h-4 text-purple-400 shrink-0" />
                    <span className="text-purple-300">
                      {importedTrades.length} imported trades ·{' '}
                      <span className="text-emerald-400">{syncedCount} outcomes fed to AI</span>
                      {importedOpen.length > 0 && <span className="text-zinc-400"> · {importedOpen.length} open</span>}
                      {importedClosed.length > 0 && <span className="text-zinc-400"> · {importedClosed.length} closed</span>}
                    </span>
                  </div>
                )}

                {/* Simulated open positions */}
                {openTrades.length > 0 && (
                  <div className="bg-zinc-900 rounded-3xl p-6 border border-zinc-800 mb-6">
                    <div className="text-xs text-zinc-500 uppercase tracking-widest mb-4">Simulated Positions</div>
                    <div className="space-y-3">
                      {openTrades.map(trade => {
                        const currentValue = trade.amountSol * (1 + trade.pnl / 100);
                        return (
                          <div key={trade.id} className="bg-zinc-950 rounded-2xl px-6 py-5">
                            <div className="flex items-center gap-4">
                              <div className="flex-1">
                                <div className="font-medium">{trade.coinName}</div>
                                <div className="text-xs text-zinc-500 font-mono mt-0.5">
                                  Entry: ${trade.entryPrice < 0.001 ? trade.entryPrice.toExponential(2) : trade.entryPrice.toFixed(6)}
                                  {' · '}
                                  Current: ${trade.currentPrice < 0.001 ? trade.currentPrice.toExponential(2) : trade.currentPrice.toFixed(6)}
                                </div>
                              </div>
                              <div className="text-right">
                                <div className={`font-mono text-lg font-semibold ${trade.pnl >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                                  {trade.pnl >= 0 ? '+' : ''}{trade.pnl.toFixed(1)}%
                                </div>
                                <div className="text-xs text-zinc-500">{currentValue.toFixed(3)} SOL</div>
                              </div>
                              <button
                                onClick={() => closePosition(trade.id)}
                                className="ml-2 px-4 py-2 text-xs bg-zinc-800 hover:bg-red-900 hover:text-red-300 rounded-xl transition"
                              >
                                Close
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Imported trades */}
                {importedTrades.length > 0 && (
                  <div className="bg-zinc-900 rounded-3xl p-6 border border-zinc-800">
                    <div className="flex items-center justify-between mb-4">
                      <div className="text-xs text-zinc-500 uppercase tracking-widest">Imported Trades</div>
                      <button
                        onClick={() => {
                          if (confirm(`Remove all ${importedTrades.length} imported trades?`)) {
                            setImportedTrades([]);
                            saveImportedTrades([]);
                          }
                        }}
                        className="text-xs text-zinc-600 hover:text-red-400 transition"
                      >
                        Clear all
                      </button>
                    </div>
                    <div className="space-y-2">
                      {importedTrades.slice().reverse().slice(0, 50).map(t => (
                        <div key={t.id} className="bg-zinc-950 rounded-2xl px-5 py-3.5 flex items-center gap-4">
                          <span className={`text-[10px] font-mono px-2 py-0.5 rounded-full ${
                            t.type === 'buy'    ? 'bg-emerald-900/50 text-emerald-400' :
                            t.type === 'sell'   ? 'bg-orange-900/50 text-orange-400'  :
                            t.type === 'closed' ? 'bg-blue-900/50 text-blue-400'      :
                            'bg-zinc-800 text-zinc-400'
                          }`}>
                            {t.type.toUpperCase()}
                          </span>
                          <div className="flex-1 min-w-0">
                            <div className="font-medium text-sm truncate">{t.tokenName}</div>
                            <div className="text-[10px] text-zinc-600 font-mono">{new Date(t.timestamp).toLocaleDateString()}</div>
                          </div>
                          <div className="text-sm font-mono text-zinc-400">{t.amountSol.toFixed(3)} SOL</div>
                          {t.pnlPct !== undefined ? (
                            <div className={`text-sm font-mono font-semibold ${t.pnlPct >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                              {t.pnlPct >= 0 ? '+' : ''}{t.pnlPct.toFixed(1)}%
                            </div>
                          ) : (
                            <div className="text-sm text-zinc-600">—</div>
                          )}
                          {t.learningSynced && (
                            <div className="text-[10px] text-purple-400 bg-purple-900/30 px-2 py-0.5 rounded-full">AI ✓</div>
                          )}
                        </div>
                      ))}
                      {importedTrades.length > 50 && (
                        <p className="text-xs text-zinc-600 text-center pt-2">
                          Showing 50 of {importedTrades.length} imported trades
                        </p>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })()}

          {activeTab === 'trades' && (
            <div className="space-y-6">
              {/* Sub-tab toggle */}
              <div className="flex gap-2 max-w-4xl mx-auto">
                <button
                  onClick={() => setTradesSubTab('analytics')}
                  className={`px-4 py-2 rounded-xl text-sm font-medium transition-colors ${
                    tradesSubTab === 'analytics'
                      ? 'bg-zinc-700 text-white'
                      : 'bg-zinc-900 text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  Analytics
                </button>
                <button
                  onClick={() => setTradesSubTab('coach')}
                  className={`px-4 py-2 rounded-xl text-sm font-medium transition-colors flex items-center gap-1.5 ${
                    tradesSubTab === 'coach'
                      ? 'bg-purple-600/30 text-purple-200 border border-purple-700'
                      : 'bg-zinc-900 text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  <Brain size={14} />
                  Trade Coach
                </button>
              </div>

              {tradesSubTab === 'analytics' && <TradeAnalyticsPanel />}
              {tradesSubTab === 'coach' && (
                <TradeCoachPanel
                  trades={importedTrades}
                  backendOnline={backendOnline === true}
                />
              )}
            </div>
          )}

          {activeTab === 'ai' && (() => {
            const activeVersion = getModelVersion();
            const isTrained = learnedModel && learnedModel.totalLabeled >= 5;
            const flagEntries = learnedModel
              ? Object.values(learnedModel.flagStats).sort((a, b) => b.total - a.total)
              : [];
            const trainableFlagEntries = flagEntries.filter(f => f.total >= 5);

            return (
              <div className="max-w-3xl mx-auto">
                <div className="mb-8 flex items-end justify-between">
                  <div>
                    <h1 className="text-4xl font-semibold tracking-tighter">AI Decision Engine</h1>
                    <p className="text-zinc-400">Self-improving model trained on recorded outcomes</p>
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={async () => {
                        if (autoTraining) return;
                        setAutoTraining(true);
                        setAutoTrainResult(null);
                        setAutoTrainProgress({ done: 0, total: queueStats.reviewable });
                        const result = await processReviewQueue((done, total) => {
                          setAutoTrainProgress({ done, total });
                        });
                        setAutoTrainResult(result);
                        setAutoTraining(false);
                        setQueueStats(getQueueStats());
                        setLearnedModel(trainModel());
                      }}
                      disabled={autoTraining || queueStats.reviewable === 0}
                      className={`px-5 py-2.5 rounded-2xl text-sm font-medium transition ${
                        autoTraining
                          ? 'bg-cyan-900 text-cyan-400 cursor-wait'
                          : queueStats.reviewable === 0
                          ? 'bg-zinc-800 text-zinc-600 cursor-not-allowed'
                          : 'bg-cyan-700 hover:bg-cyan-600 text-white'
                      }`}
                    >
                      {autoTraining
                        ? `Reviewing… ${autoTrainProgress?.done ?? 0}/${autoTrainProgress?.total ?? 0}`
                        : `Auto-Train (${queueStats.reviewable} ready)`}
                    </button>
                    <button
                      onClick={() => {
                        const model = trainModel();
                        setLearnedModel(model);
                      }}
                      className="px-5 py-2.5 bg-purple-700 hover:bg-purple-600 rounded-2xl text-sm font-medium transition"
                    >
                      Retrain Model
                    </button>
                    <button
                      onClick={() => {
                        const entries = loadFeedback();
                        if (entries.length === 0) return;
                        const payload = {
                          exportedAt: new Date().toISOString(),
                          version: getModelVersion(),
                          totalEntries: entries.length,
                          labeledEntries: entries.filter((e) => e.outcome !== 'unknown').length,
                          entries,
                        };
                        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
                        const url = URL.createObjectURL(blob);
                        const a = document.createElement('a');
                        a.href = url;
                        a.download = `desktopcoin-training-${new Date().toISOString().slice(0, 10)}.json`;
                        a.click();
                        URL.revokeObjectURL(url);
                      }}
                      className="px-5 py-2.5 bg-zinc-700 hover:bg-zinc-600 rounded-2xl text-sm font-medium transition"
                    >
                      Export Training Data
                    </button>
                  </div>
                </div>

                {/* Auto-train result banner */}
                {autoTrainResult && (
                  <div className="mb-4 px-5 py-3 bg-cyan-950 border border-cyan-800 rounded-2xl text-sm text-cyan-300 flex items-center justify-between">
                    <span>
                      Auto-train complete — <strong>{autoTrainResult.newLabels}</strong> new labels added
                      {autoTrainResult.skipped > 0 && `, ${autoTrainResult.skipped} already labeled`}
                      {autoTrainResult.errors > 0 && `, ${autoTrainResult.errors} errors`}
                    </span>
                    <button onClick={() => setAutoTrainResult(null)} className="text-cyan-600 hover:text-cyan-400 ml-4">✕</button>
                  </div>
                )}

                {/* Status card */}
                <div className="bg-zinc-900 border border-zinc-700 rounded-3xl p-8 mb-6">
                  <div className="flex justify-between items-start">
                    <div>
                      <div className="uppercase text-xs mb-1 tracking-widest text-zinc-500">MODEL VERSION</div>
                      <div className="text-4xl font-bold text-white font-mono">{activeVersion}</div>
                      <div className={`text-xs mt-1 ${isTrained ? 'text-purple-400' : 'text-zinc-500'}`}>
                        {isTrained
                          ? `Adaptive weights active • trained on ${learnedModel!.totalLabeled} outcomes`
                          : `Rule-based only • record ${Math.max(0, 5 - engineStats.withOutcomes)} more outcomes to activate adaptive weights`}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-emerald-400 text-sm">HIGH-RISK ACCURACY</div>
                      <div className="text-6xl font-light text-white -mt-1">
                        {engineStats.highRiskAccuracy !== null ? `${engineStats.highRiskAccuracy}%` : '—'}
                      </div>
                      <div className="text-xs text-zinc-500">{engineStats.withOutcomes} outcomes recorded</div>
                    </div>
                  </div>

                  {/* Progress bar toward adaptive mode */}
                  {!isTrained && (
                    <div className="mt-6">
                      <div className="flex justify-between text-[10px] text-zinc-500 mb-1">
                        <span>OUTCOMES TOWARD ADAPTIVE WEIGHTS</span>
                        <span>{engineStats.withOutcomes} / 5</span>
                      </div>
                      <div className="h-1.5 bg-zinc-800 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-purple-600 rounded-full transition-all"
                          style={{ width: `${Math.min(100, (engineStats.withOutcomes / 5) * 100)}%` }}
                        />
                      </div>
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-6 mb-6">
                  {/* Per-flag reliability */}
                  <div className="bg-zinc-900 border border-zinc-800 rounded-3xl p-6">
                    <div className="text-xs uppercase tracking-widest text-zinc-500 mb-4">Flag Reliability</div>
                    {trainableFlagEntries.length === 0 ? (
                      <div className="text-sm text-zinc-600 text-center py-6">
                        Flag stats appear here after 5+ samples per flag.
                      </div>
                    ) : (
                      <div className="space-y-3">
                        {trainableFlagEntries.map(stat => {
                          const pct = Math.round(stat.rugRate * 100);
                          const reliability = pct >= 70 ? 'high' : pct >= 40 ? 'medium' : 'low';
                          const barColor = reliability === 'high' ? 'bg-red-500' : reliability === 'medium' ? 'bg-amber-400' : 'bg-zinc-500';
                          const textColor = reliability === 'high' ? 'text-red-400' : reliability === 'medium' ? 'text-amber-400' : 'text-zinc-500';
                          return (
                            <div key={stat.code}>
                              <div className="flex justify-between text-[10px] mb-1">
                                <span className="text-zinc-400 truncate pr-2">{stat.code.replace(/_/g, ' ')}</span>
                                <span className={`font-mono flex-none ${textColor}`}>{pct}% rug ({stat.total})</span>
                              </div>
                              <div className="h-1 bg-zinc-800 rounded-full overflow-hidden">
                                <div className={`h-full ${barColor} rounded-full`} style={{ width: `${pct}%` }} />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Recent outcomes */}
                  <div className="bg-zinc-900 border border-zinc-800 rounded-3xl p-6">
                    <div className="text-xs uppercase tracking-widest text-zinc-500 mb-4">Recent Outcomes</div>
                    {(() => {
                      const recent = getRecentOutcomes(6);
                      if (recent.length === 0) {
                        return (
                          <div className="text-sm text-zinc-600 text-center py-6">
                            No outcomes yet. Select a coin, analyze it, then mark what happened.
                          </div>
                        );
                      }
                      return (
                        <div className="space-y-2.5">
                          {recent.map((entry, i) => {
                            const correct = wasModelCorrect(entry);
                            return (
                              <div key={entry.mintAddress + i} className="flex items-center gap-2.5 text-xs">
                                <div className={`w-4 h-4 flex-none rounded-full flex items-center justify-center text-[9px] font-bold ${
                                  correct === true  ? 'bg-emerald-900 text-emerald-400' :
                                  correct === false ? 'bg-red-900 text-red-400' :
                                  'bg-zinc-800 text-zinc-500'
                                }`}>
                                  {correct === true ? '✓' : correct === false ? '✗' : '?'}
                                </div>
                                <span className="text-zinc-300 truncate flex-1">{entry.coinName || entry.mintAddress.slice(0, 10) + '…'}</span>
                                <span className="text-zinc-600 flex-none">R{entry.riskScore > 0 ? entry.riskScore : '—'}</span>
                                <span className={`flex-none font-mono ${
                                  entry.outcome === 'rugged' || entry.outcome === 'collapsed' ? 'text-red-400' :
                                  entry.outcome === 'pumped' ? 'text-emerald-400' : 'text-blue-400'
                                }`}>{entry.outcome.toUpperCase()}</span>
                              </div>
                            );
                          })}
                        </div>
                      );
                    })()}
                  </div>
                </div>

                {/* ML Backend panel */}
                <div className="bg-zinc-900 border border-zinc-800 rounded-3xl p-6 mb-6">
                  <div className="flex items-center justify-between mb-4">
                    <div>
                      <div className="text-xs uppercase tracking-widest text-zinc-500">ML Backend</div>
                      <div className="flex items-center gap-2 mt-1">
                        <div className={`w-2 h-2 rounded-full ${backendOnline === null ? 'bg-zinc-600 animate-pulse' : backendOnline ? 'bg-emerald-400' : 'bg-zinc-600'}`} />
                        <span className="text-sm text-zinc-300">
                          {backendOnline === null ? 'Checking…' : backendOnline ? 'Connected' : 'Offline — run uvicorn backend.main:app'}
                        </span>
                      </div>
                    </div>
                    {backendOnline && (
                      <button
                        onClick={async () => {
                          if (mlTraining) return;
                          setMlTraining(true);
                          const status = await triggerBackendTrain();
                          setBackendStatus(status);
                          setMlTraining(false);
                        }}
                        disabled={mlTraining}
                        className={`px-5 py-2.5 rounded-2xl text-sm font-medium transition ${mlTraining ? 'bg-indigo-900 text-indigo-400 cursor-wait' : 'bg-indigo-700 hover:bg-indigo-600 text-white'}`}
                      >
                        {mlTraining ? 'Training…' : 'Train ML Model'}
                      </button>
                    )}
                  </div>

                  {backendOnline && backendStatus && (
                    <div className="grid grid-cols-4 gap-4 text-center text-sm mt-2">
                      <div>
                        <div className={`text-xl font-semibold ${backendStatus.isTrained ? 'text-emerald-400' : 'text-zinc-500'}`}>
                          {backendStatus.isTrained ? 'Active' : 'Untrained'}
                        </div>
                        <div className="text-xs text-zinc-500 mt-0.5">XGBoost model</div>
                      </div>
                      <div>
                        <div className="text-xl font-semibold text-white">{backendStatus.trainingSamples}</div>
                        <div className="text-xs text-zinc-500 mt-0.5">Training samples</div>
                      </div>
                      <div>
                        <div className="text-xl font-semibold text-white">
                          {backendStatus.accuracyEstimate != null ? `${(backendStatus.accuracyEstimate * 100).toFixed(0)}%` : '—'}
                        </div>
                        <div className="text-xs text-zinc-500 mt-0.5">ROC-AUC (CV)</div>
                      </div>
                      <div>
                        <div className="text-xl font-semibold text-white">
                          {backendStatus.isTrained ? `${(backendStatus.badOutcomeRate * 100).toFixed(0)}%` : '—'}
                        </div>
                        <div className="text-xs text-zinc-500 mt-0.5">Bad outcome rate</div>
                      </div>
                    </div>
                  )}

                  {backendOnline && backendStatus?.isTrained && backendStatus.featureImportance && (
                    <div className="mt-4 pt-4 border-t border-zinc-800">
                      <div className="text-[10px] uppercase tracking-widest text-zinc-500 mb-2">Top Feature Importances</div>
                      <div className="space-y-1.5">
                        {Object.entries(backendStatus.featureImportance).slice(0, 6).map(([name, imp]) => (
                          <div key={name}>
                            <div className="flex justify-between text-[10px] mb-0.5">
                              <span className="text-zinc-400">{name.replace(/_/g, ' ')}</span>
                              <span className="text-zinc-500 font-mono">{(imp * 100).toFixed(1)}%</span>
                            </div>
                            <div className="h-1 bg-zinc-800 rounded-full overflow-hidden">
                              <div className="h-full bg-indigo-500 rounded-full" style={{ width: `${imp * 100}%` }} />
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {!backendOnline && backendOnline !== null && (
                    <div className="text-xs text-zinc-600 mt-2">
                      Start the backend to enable XGBoost ML predictions blended with rule-based scores.
                      Needs ≥20 labeled outcomes to train.
                    </div>
                  )}
                </div>

                {/* Stats row */}
                <div className="bg-zinc-900 border border-zinc-800 rounded-3xl p-6">
                  <div className="grid grid-cols-4 gap-4 text-center text-sm">
                    <div>
                      <div className="text-2xl font-semibold text-white">{engineStats.totalAnalyzed}</div>
                      <div className="text-xs text-zinc-500 mt-0.5">Coins analyzed</div>
                    </div>
                    <div>
                      <div className="text-2xl font-semibold text-white">{engineStats.withOutcomes}</div>
                      <div className="text-xs text-zinc-500 mt-0.5">Outcomes labeled</div>
                    </div>
                    <div>
                      <div className="text-2xl font-semibold text-white">{learnedModel?.trainableCount ?? 0}</div>
                      <div className="text-xs text-zinc-500 mt-0.5">Training samples</div>
                    </div>
                    <div>
                      <div className="text-2xl font-semibold text-white">{coins.length}</div>
                      <div className="text-xs text-zinc-500 mt-0.5">Live this session</div>
                    </div>
                  </div>
                </div>

                {/* Research Import */}
                <div className="bg-zinc-900 border border-zinc-800 rounded-3xl p-6 mt-6">
                  <div className="flex items-center justify-between mb-1">
                    <div className="text-xs uppercase tracking-widest text-zinc-500">Research Import</div>
                    {researchConfig && (
                      <button
                        onClick={() => {
                          clearResearchConfig();
                          setResearchConfig(null);
                          setResearchPreview(null);
                          setResearchInput('');
                        }}
                        className="text-xs text-zinc-600 hover:text-zinc-400 transition"
                      >
                        Reset to defaults
                      </button>
                    )}
                  </div>
                  <p className="text-xs text-zinc-500 mb-3">
                    Paste your AI agent's JSON output. Accepts flat threshold objects or experiment result arrays.
                  </p>

                  {researchConfig && (
                    <div className="mb-3 px-4 py-2.5 bg-emerald-950 border border-emerald-800 rounded-2xl text-xs text-emerald-400 flex items-center justify-between">
                      <span>Active: <span className="font-mono">{researchConfig.version}</span> — applied {new Date(researchConfig.importedAt).toLocaleDateString()}</span>
                    </div>
                  )}

                  <textarea
                    value={researchInput}
                    onChange={e => {
                      setResearchInput(e.target.value);
                      setResearchPreview(null);
                      setResearchMeta(null);
                      setResearchError(null);
                    }}
                    placeholder={'Paste agent JSON here — flat object or experiment results array:\n[{ "experiment": "gradient_boosting_launch_velocity", "launch_velocity_p99": 84254033932.7, ... }]'}
                    className="w-full h-32 bg-zinc-800 border border-zinc-700 rounded-2xl px-4 py-3 text-xs font-mono text-zinc-300 placeholder-zinc-600 resize-none focus:outline-none focus:border-zinc-500"
                  />

                  {researchError && (
                    <div className="mt-2 text-xs text-red-400">{researchError}</div>
                  )}

                  {/* Experiment summary block */}
                  {researchMeta && (
                    <div className="mt-3 bg-zinc-800 rounded-2xl p-4 space-y-2">
                      <div className="text-[10px] uppercase tracking-widest text-zinc-500 mb-2">Experiment Summary</div>
                      <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-xs">
                        <div className="text-zinc-500">Experiment</div>
                        <div className="text-zinc-300 font-mono truncate">{researchMeta.experimentName}</div>
                        <div className="text-zinc-500">Dataset size</div>
                        <div className="text-zinc-300 font-mono">{researchMeta.datasetSize.toLocaleString()} rows</div>
                        <div className="text-zinc-500">Entries in file</div>
                        <div className="text-zinc-300 font-mono">{researchMeta.totalEntries}</div>
                        {researchMeta.valPrecision !== null && (
                          <>
                            <div className="text-zinc-500">Val precision</div>
                            <div className="text-emerald-400 font-mono">{(researchMeta.valPrecision * 100).toFixed(1)}%</div>
                          </>
                        )}
                        {researchMeta.profitFactor !== null && (
                          <>
                            <div className="text-zinc-500">Profit factor</div>
                            <div className="text-emerald-400 font-mono">{researchMeta.profitFactor.toFixed(2)}×</div>
                          </>
                        )}
                        {researchMeta.rugRate !== null && (
                          <>
                            <div className="text-zinc-500">Rug rate</div>
                            <div className="text-amber-400 font-mono">{(researchMeta.rugRate * 100).toFixed(1)}%</div>
                          </>
                        )}
                        {researchMeta.selectedTimestamp && (
                          <>
                            <div className="text-zinc-500">Best run</div>
                            <div className="text-zinc-400 font-mono">{researchMeta.selectedTimestamp.slice(0, 10)}</div>
                          </>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Threshold diff preview */}
                  {researchPreview && researchPreview.length > 0 && (
                    <div className="mt-3 space-y-1.5">
                      <div className="text-[10px] uppercase tracking-widest text-zinc-500 mb-1">Threshold Changes</div>
                      {researchPreview.map(({ key, from, to }) => {
                        const bigDiff = from > 0 && Math.abs(to / from) > 1000;
                        return (
                          <div key={key}>
                            <div className="flex items-center justify-between text-xs bg-zinc-800 rounded-xl px-3 py-2">
                              <span className="text-zinc-400 font-mono">{key.replace(/_/g, ' ')}</span>
                              <span className="font-mono">
                                <span className="text-zinc-500">{from.toLocaleString()}</span>
                                <span className="text-zinc-600 mx-2">→</span>
                                <span className="text-amber-400">{to.toLocaleString()}</span>
                              </span>
                            </div>
                            {bigDiff && (
                              <div className="mt-1 px-3 py-1.5 bg-amber-950 border border-amber-800 rounded-xl text-[10px] text-amber-400">
                                ⚠ This value is {Math.round(to / from).toLocaleString()}× larger than the default. Verify units match the app's $USD/min formula before applying.
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {researchPreview && researchPreview.length === 0 && (
                    <div className="mt-2 text-xs text-zinc-500">
                      No threshold keys extracted. Supported fields: {Object.keys(THRESHOLD_DEFAULTS).join(', ')}. Mapped experiment fields: {Object.keys(EXPERIMENT_FIELD_MAP).join(', ')}.
                    </div>
                  )}

                  <div className="flex gap-2 mt-3">
                    <button
                      onClick={() => {
                        setResearchError(null);
                        try {
                          const parsed = JSON.parse(researchInput.trim());
                          if (parsed === null || typeof parsed !== 'object') {
                            setResearchError('Invalid JSON — expected an object or array.');
                            return;
                          }
                          const { thresholds, meta } = extractThresholdsFromExperiment(parsed);
                          const preview = Object.entries(thresholds).map(([key, to]) => ({
                            key,
                            from: researchConfig?.raw[key] ?? THRESHOLD_DEFAULTS[key] ?? 0,
                            to,
                          }));
                          setResearchMeta(meta);
                          setResearchPreview(preview);
                        } catch {
                          setResearchError('Invalid JSON — check for missing commas or quotes.');
                        }
                      }}
                      disabled={!researchInput.trim()}
                      className="px-4 py-2 bg-zinc-700 hover:bg-zinc-600 disabled:bg-zinc-800 disabled:text-zinc-600 rounded-xl text-xs font-medium transition"
                    >
                      Preview Changes
                    </button>
                    <button
                      onClick={() => {
                        setResearchError(null);
                        try {
                          const parsed = JSON.parse(researchInput.trim());
                          if (parsed === null || typeof parsed !== 'object') {
                            setResearchError('Invalid JSON — expected an object or array.');
                            return;
                          }
                          const { thresholds, meta } = extractThresholdsFromExperiment(parsed);
                          const version = meta?.experimentName
                            ? `${meta.experimentName}-${new Date().toISOString().slice(0, 10)}`
                            : `imported-${new Date().toISOString().slice(0, 10)}`;
                          saveResearchConfig(thresholds, version);
                          setResearchConfig(loadResearchConfig());
                          setResearchPreview(null);
                          setResearchMeta(null);
                          setResearchInput('');
                        } catch {
                          setResearchError('Invalid JSON — check for missing commas or quotes.');
                        }
                      }}
                      disabled={!researchInput.trim()}
                      className="px-4 py-2 bg-amber-700 hover:bg-amber-600 disabled:bg-zinc-800 disabled:text-zinc-600 rounded-xl text-xs font-medium transition"
                    >
                      Apply &amp; Save
                    </button>
                  </div>
                </div>

                {/* Dev Tools */}
                <div className="mt-6">
                  <div className="text-xs uppercase tracking-widest text-zinc-500 mb-3">DEV TOOLS</div>
                  <TestTransactionButton />
                </div>
              </div>
            );
          })()}

          {activeTab === 'bot' && (
            <div className="max-w-5xl mx-auto">
              <JupiterBotPage coins={coins} />
            </div>
          )}

          {activeTab === 'sniper' && (
            <div className="max-w-5xl mx-auto">
              <SniperBotPage coins={allCoins} />
            </div>
          )}

          {activeTab === 'strategy-lab' && (
            <div className="max-w-4xl mx-auto h-full">
              <div className="mb-6">
                <h1 className="text-3xl font-semibold tracking-tighter">Strategy Lab</h1>
                <p className="text-zinc-400 mt-1 text-sm">
                  Paper backtest · AI strategy optimizer · Second-layer rug gate
                </p>
              </div>
              <StrategyLabPage
                selectedCoin={selectedCoin}
                backendOnline={backendOnline}
                importedTrades={importedTrades}
              />
            </div>
          )}
        </div>

        {/* Status Footer */}
        <div className="h-11 bg-zinc-900 border-t border-zinc-800 text-xs text-zinc-500 flex items-center px-8 justify-between font-mono">
          <div>SCANNER • {coins.length} pump.fun + {dexCoins.length} dex • {allCoins.length} total</div>
          <div className="flex items-center gap-2">
            <div className={`w-1.5 h-1.5 rounded-full ${wsConnected ? 'bg-emerald-400 animate-pulse' : 'bg-red-500'}`} />
            {wsConnected ? 'WS LIVE' : 'WS RECONNECTING…'}
          </div>
          <div>POWERED BY PUMP.FUN + PUMPPORTAL + PHANTOM</div>
        </div>
      </div>

      {/* Trade Import Modal */}
      {showImportModal && (
        <TradeImportModal
          onClose={() => setShowImportModal(false)}
          onImport={handleImportTrades}
        />
      )}

      {/* Detail Modal */}
      {showModal && (
        <div className="fixed inset-0 bg-black/80 flex items-center justify-center z-50" onClick={() => setShowModal(false)}>
          <div
            onClick={e => e.stopPropagation()}
            className="bg-zinc-900 rounded-3xl max-w-md w-full mx-4 overflow-hidden"
          >
            <div className="px-8 py-9 text-center">
              <div className="mx-auto w-16 h-16 rounded-full bg-emerald-500/10 flex items-center justify-center mb-6">
                <AlertTriangle className="w-8 h-8 text-emerald-400" />
              </div>
              <div className="text-xl leading-tight whitespace-pre-line font-light">
                {modalMessage}
              </div>
            </div>

            <div className="border-t border-zinc-700 bg-black/30 px-8 py-5 flex justify-center">
              <button
                onClick={() => setShowModal(false)}
                className="uppercase text-xs tracking-widest px-10 py-3.5 hover:bg-white/5 rounded-2xl"
              >
                CLOSE
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Stage 3 — live trade confirmation modal */}
      {botEngine.pendingTrade && (
        <TradeConfirmModal
          trade={botEngine.pendingTrade}
          onConfirm={botEngine.confirmLiveTrade}
          onCancel={botEngine.cancelLiveTrade}
        />
      )}
    </div>
  );
}
