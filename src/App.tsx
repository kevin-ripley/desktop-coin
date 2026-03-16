import { useState, useEffect } from 'react';
import { Wallet, TrendingUp, AlertTriangle, Zap, Brain, Target, Copy, Play, Pause, Settings } from 'lucide-react';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { format } from 'date-fns';

interface Coin {
  id: number;
  address: string;
  name: string;
  symbol: string;
  age: number; // in minutes
  mc: number; // market cap in USD
  volume5m: number;
  price: number;
  holders: number;
  devHold: number; // %
  top10: number; // %
  bundlePct: number;
  sniperHold: number;
  isBundled: boolean;
  image: string;
  priceHistory: { time: string; price: number }[];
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
}

const mockCoins: Coin[] = [
  {
    id: 1,
    address: "8xY...pump123",
    name: "DOGE2.0",
    symbol: "D2O",
    age: 0.8,
    mc: 245000,
    volume5m: 185000,
    price: 0.000245,
    holders: 1243,
    devHold: 3,
    top10: 18,
    bundlePct: 12,
    sniperHold: 8,
    isBundled: false,
    image: "https://picsum.photos/id/237/200/200",
    priceHistory: Array.from({ length: 20 }, (_, i) => ({
      time: `${i}m`,
      price: 0.0002 + Math.random() * 0.0001
    }))
  },
  {
    id: 2,
    address: "9zK...raydium456",
    name: "CATNIP",
    symbol: "NIP",
    age: 4,
    mc: 890000,
    volume5m: 67000,
    price: 0.00089,
    holders: 3421,
    devHold: 12,
    top10: 45,
    bundlePct: 67,
    sniperHold: 22,
    isBundled: true,
    image: "https://picsum.photos/id/1015/200/200",
    priceHistory: Array.from({ length: 20 }, (_, i) => ({
      time: `${i}m`,
      price: 0.0007 + (i > 10 ? Math.random() * 0.0004 : 0)
    }))
  },
  {
    id: 3,
    address: "3pQ...pump789",
    name: "PEPEKING",
    symbol: "PKING",
    age: 0.3,
    mc: 67000,
    volume5m: 245000,
    price: 0.000067,
    holders: 567,
    devHold: 2,
    top10: 14,
    bundlePct: 8,
    sniperHold: 5,
    isBundled: false,
    image: "https://picsum.photos/id/160/200/200",
    priceHistory: Array.from({ length: 20 }, (_, i) => ({
      time: `${i}m`,
      price: 0.00005 + Math.sin(i / 3) * 0.00002
    }))
  },
  {
    id: 4,
    address: "4mL...solana001",
    name: "BULLRUN",
    symbol: "BULL",
    age: 23,
    mc: 1250000,
    volume5m: 89000,
    price: 0.00125,
    holders: 8754,
    devHold: 5,
    top10: 27,
    bundlePct: 19,
    sniperHold: 11,
    isBundled: false,
    image: "https://picsum.photos/id/201/200/200",
    priceHistory: Array.from({ length: 20 }, (_, i) => ({
      time: `${i}m`,
      price: 0.0011 + Math.random() * 0.0003
    }))
  },
];

export function App() {
  const [walletAddress, setWalletAddress] = useState<string>("");
  const [isConnected, setIsConnected] = useState(false);
  const [selectedCoin, setSelectedCoin] = useState<Coin | null>(null);
  const [coins, setCoins] = useState<Coin[]>(mockCoins);
  const [activeTab, setActiveTab] = useState<'scanner' | 'trades' | 'ai' | 'portfolio'>('scanner');
  const [trades, setTrades] = useState<Trade[]>([]);
  const [isBuying, setIsBuying] = useState(false);
  const [showModal, setShowModal] = useState(false);
  const [modalMessage, setModalMessage] = useState("");
  const [isScanning, setIsScanning] = useState(true);
  const [analysis, setAnalysis] = useState("");
  const [confidence, setConfidence] = useState(0);

  // Simulate live updates
  useEffect(() => {
    const interval = setInterval(() => {
      setCoins(prev => prev.map(coin => {
        const newAge = Math.min(coin.age + 0.1, 60);
        const volatility = coin.age < 2 ? 0.15 : 0.04;
        const newPrice = Math.max(0.00001, coin.price * (1 + (Math.random() - 0.5) * volatility));
        
        return {
          ...coin,
          age: newAge,
          price: parseFloat(newPrice.toFixed(8)),
          mc: Math.floor(coin.mc * (newPrice / coin.price)),
          volume5m: Math.floor(coin.volume5m * (0.7 + Math.random() * 0.6)),
          priceHistory: [...coin.priceHistory.slice(1), {
            time: `${Math.floor(newAge)}m`,
            price: parseFloat(newPrice.toFixed(8))
          }]
        };
      }));
    }, 2500);

    return () => clearInterval(interval);
  }, []);

  const connectWallet = () => {
    const fakeAddress = "7xK9pQ2mN8vL3xR5tY7uI9oP0qW2eR4tY6uI8oP";
    setWalletAddress(fakeAddress);
    setIsConnected(true);
    setModalMessage("Phantom Wallet Connected Successfully");
    setShowModal(true);
  };

  const copyAddress = (address: string) => {
    navigator.clipboard.writeText(address);
    setModalMessage("Coin address copied! Monitoring triggered.");
    setShowModal(true);
    
    const coin = coins.find(c => c.address === address);
    if (coin && coin.age < 1.5) {
      handleQuickBuy(coin);
    } else if (coin) {
      setSelectedCoin(coin);
      setActiveTab('scanner');
      generateAIAnalysis(coin);
    }
  };

  const handleQuickBuy = (coin: Coin) => {
    setIsBuying(true);
    setTimeout(() => {
      const newTrade: Trade = {
        id: Date.now(),
        coinName: coin.name,
        type: 'buy',
        amountSol: 0.1,
        entryPrice: coin.price,
        currentPrice: coin.price,
        pnl: 0,
        timestamp: new Date()
      };
      setTrades(prev => [newTrade, ...prev]);
      
      setModalMessage(`Auto-bought 0.1 SOL of ${coin.name}!\nSL: 25% | TP: 100%`);
      setShowModal(true);
      setIsBuying(false);
      
      // Simulate SL/TP
      setTimeout(() => {
        const updatedTrade = {...newTrade, currentPrice: coin.price * 1.6, pnl: 60 };
        setTrades(prev => prev.map(t => t.id === newTrade.id ? updatedTrade : t));
      }, 8000);
    }, 1200);
  };

  const generateAIAnalysis = (coin: Coin) => {
    let score = 65;
    let text = "";
    
    if (coin.age < 2) {
      score += 25;
      text += "EXTREMELY FRESH LAUNCH. High volatility expected. ";
    } else if (coin.age > 30) {
      score -= 15;
      text += "Mature coin with established holders. ";
    }
    
    if (coin.devHold < 5) {
      score += 18;
      text += "Low dev holdings reduces rug risk. ";
    } else {
      score -= 22;
      text += "High dev holdings - potential exit scam risk. ";
    }
    
    if (coin.bundlePct < 20) {
      score += 20;
      text += "No significant bundling detected via SOLSCAN. ";
    } else {
      score -= 30;
      text += "High bundler percentage - likely sniped by insiders. ";
    }
    
    if (coin.top10 < 35) {
      score += 12;
      text += "Healthy distribution among holders. ";
    }
    
    if (coin.volume5m > 100000) {
      score += 15;
      text += "Strong early volume indicates good interest. ";
    }
    
    const finalScore = Math.min(98, Math.max(22, score));
    setConfidence(finalScore);
    
    const verdict = finalScore > 75 ? "STRONG BUY" : finalScore > 55 ? "CAUTIOUS BUY" : "AVOID - HIGH RISK";
    
    const aiText = `${verdict}\n\n${text}\n\nAI Model v0.8.2 trained on 12,459 previous launches.\nSentiment from Twitter/X: Positive (+12%)\nRecommendation: Enter at current MC if score >65. Target 3-8x. Stop loss at -28%.`;
    
    setAnalysis(aiText);
  };

  const buyCoin = (coin: Coin) => {
    if (!isConnected) {
      setModalMessage("Please connect wallet first");
      setShowModal(true);
      return;
    }
    handleQuickBuy(coin);
  };

  const analyzeCoin = (coin: Coin) => {
    setSelectedCoin(coin);
    generateAIAnalysis(coin);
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
              <div className="font-bold text-2xl tracking-tighter">MEMESNIPER</div>
              <div className="text-[10px] text-zinc-500 -mt-1">AI POWERED</div>
            </div>
          </div>
        </div>

        <div className="px-3 py-6 flex-1">
          <div className="space-y-1">
            {[
              { id: 'scanner', label: 'Live Scanner', icon: TrendingUp },
              { id: 'portfolio', label: 'Portfolio', icon: Wallet },
              { id: 'trades', label: 'My Trades', icon: Target },
              { id: 'ai', label: 'AI Lab', icon: Brain },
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
            {isConnected ? (
              <div className="bg-zinc-800 rounded-2xl p-4 text-sm font-mono break-all">
                {walletAddress.slice(0, 12)}...{walletAddress.slice(-8)}
              </div>
            ) : (
              <button 
                onClick={connectWallet}
                className="w-full bg-white hover:bg-zinc-100 transition text-zinc-900 py-3.5 rounded-2xl font-semibold flex items-center justify-center gap-2"
              >
                <Wallet className="w-4 h-4" />
                CONNECT PHANTOM
              </button>
            )}
          </div>

          <div className="mt-auto px-4 pt-8">
            <div className="bg-zinc-950 border border-zinc-800 rounded-3xl p-5 text-xs">
              <div className="flex justify-between items-center mb-2">
                <div>SOL BALANCE</div>
                <div className="text-emerald-400 font-medium">14.83 SOL</div>
              </div>
              <div className="h-1.5 bg-zinc-800 rounded-full overflow-hidden">
                <div className="h-1.5 w-[65%] bg-gradient-to-r from-emerald-400 to-cyan-400"></div>
              </div>
            </div>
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
                {isScanning ? <Pause className="w-3.5 h-3.5"/> : <Play className="w-3.5 h-3.5" />}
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
                  <h1 className="text-4xl font-semibold tracking-tighter">Live Memecoin Scanner</h1>
                  <p className="text-zinc-400 mt-1">Real-time Solana launches • Pump.fun + Raydium</p>
                </div>
                
                <div className="flex gap-3">
                  <input 
                    type="text" 
                    placeholder="Paste coin address to analyze..."
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        const val = (e.target as HTMLInputElement).value.trim();
                        const found = coins.find(c => c.address.includes(val) || val.includes(c.address));
                        if (found) {
                          copyAddress(found.address);
                        } else {
                          setModalMessage("Coin not found in live feed");
                          setShowModal(true);
                        }
                        (e.target as HTMLInputElement).value = '';
                      }
                    }}
                    className="bg-zinc-900 border border-zinc-700 focus:border-purple-500 w-80 px-5 py-3 rounded-3xl text-sm placeholder:text-zinc-500 outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-12 gap-6">
                {/* Coin List */}
                <div className="col-span-7 bg-zinc-900 rounded-3xl overflow-hidden border border-zinc-800">
                  <div className="px-8 py-5 border-b border-zinc-800 flex justify-between items-center bg-zinc-950">
                    <div className="font-semibold">TRENDING LAUNCHES</div>
                    <div className="text-xs text-zinc-400">UPDATED LIVE • {coins.length} coins</div>
                  </div>
                  
                  <div className="divide-y divide-zinc-800">
                    {coins.map(coin => (
                      <div 
                        key={coin.id}
                        onClick={() => analyzeCoin(coin)}
                        className="px-8 py-5 hover:bg-zinc-800/70 transition flex items-center gap-6 cursor-pointer group"
                      >
                        <img src={coin.image} alt="" className="w-9 h-9 rounded-2xl object-cover ring-1 ring-offset-2 ring-offset-zinc-900 ring-zinc-700" />
                        
                        <div className="flex-1">
                          <div className="flex items-center gap-3">
                            <div className="font-semibold">{coin.name}</div>
                            <div className="text-xs font-mono text-zinc-500">{coin.symbol}</div>
                            {coin.age < 2 && <div className="px-2 py-px text-[10px] bg-orange-500 text-black rounded">NEW</div>}
                          </div>
                          <div className="text-xs text-zinc-500 font-mono">{coin.address.slice(0,11)}...</div>
                        </div>
                        
                        <div className="text-right w-20">
                          <div className="text-xs text-zinc-400">AGE</div>
                          <div className={`font-mono text-sm ${coin.age < 5 ? 'text-orange-400' : 'text-zinc-300'}`}>
                            {coin.age < 1 ? coin.age.toFixed(1) : Math.floor(coin.age)}m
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
                        
                        <button 
                          onClick={(e) => { e.stopPropagation(); copyAddress(coin.address); }}
                          className="ml-auto opacity-40 group-hover:opacity-100 bg-zinc-800 hover:bg-white hover:text-zinc-900 px-4 py-2 rounded-2xl text-xs transition flex items-center gap-1"
                        >
                          <Copy className="w-3 h-3" /> ANALYZE
                        </button>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Side Metrics / Selected Preview */}
                <div className="col-span-5 space-y-6">
                  {selectedCoin ? (
                    <div className="bg-zinc-900 rounded-3xl p-6 border border-zinc-800">
                      <div className="flex gap-4">
                        <img src={selectedCoin.image} alt="" className="w-14 h-14 rounded-2xl" />
                        <div className="flex-1">
                          <div className="flex justify-between">
                            <div>
                              <div className="font-bold text-2xl">{selectedCoin.name}</div>
                              <div className="font-mono text-xs text-purple-400">{selectedCoin.address}</div>
                            </div>
                            <div className="text-right">
                              <div className="text-emerald-400 text-xl font-medium">${selectedCoin.price}</div>
                              <div className="text-[10px] text-zinc-500">CURRENT</div>
                            </div>
                          </div>
                        </div>
                      </div>

                      <div className="mt-8 grid grid-cols-3 gap-3 text-center">
                        <div className="bg-zinc-950 rounded-2xl py-4">
                          <div className="text-xs text-zinc-400">BUNDLE RISK</div>
                          <div className={`text-3xl font-semibold mt-1 ${selectedCoin.bundlePct > 30 ? 'text-red-400' : 'text-emerald-400'}`}>
                            {selectedCoin.bundlePct}%
                          </div>
                        </div>
                        <div className="bg-zinc-950 rounded-2xl py-4">
                          <div className="text-xs text-zinc-400">DEV %</div>
                          <div className="text-3xl font-semibold mt-1 text-amber-400">{selectedCoin.devHold}%</div>
                        </div>
                        <div className="bg-zinc-950 rounded-2xl py-4">
                          <div className="text-xs text-zinc-400">TOP 10</div>
                          <div className="text-3xl font-semibold mt-1">{selectedCoin.top10}%</div>
                        </div>
                      </div>

                      <div className="mt-6">
                        <div className="text-xs uppercase tracking-widest mb-3 text-zinc-400">PRICE HISTORY (LAST 20m)</div>
                        <div className="h-40 -mx-2">
                          <ResponsiveContainer width="100%" height="100%">
                            <LineChart data={selectedCoin.priceHistory}>
                              <CartesianGrid strokeDasharray="2 2" stroke="#27272a" />
                              <XAxis dataKey="time" stroke="#3f3f46" />
                              <YAxis stroke="#3f3f46" domain={['dataMin', 'dataMax']} />
                              <Tooltip />
                              <Line 
                                type="natural" 
                                dataKey="price" 
                                stroke="#22d3ee" 
                                strokeWidth={2.5} 
                                dot={false} 
                              />
                            </LineChart>
                          </ResponsiveContainer>
                        </div>
                      </div>

                      <div className="flex gap-3 mt-8">
                        <button 
                          onClick={() => buyCoin(selectedCoin)}
                          disabled={isBuying}
                          className="flex-1 bg-white text-zinc-950 py-4 rounded-2xl font-semibold flex items-center justify-center gap-2 hover:scale-[1.03] transition disabled:opacity-70"
                        >
                          {isBuying ? "TRANSACTING ON SOLANA..." : "BUY 0.1 SOL"}
                        </button>
                        
                        <button 
                          onClick={() => {
                            setModalMessage("Stoploss and Take Profit order placed.\nSL @ -25% | TP @ 120%");
                            setShowModal(true);
                          }}
                          className="flex-1 border border-zinc-700 hover:bg-zinc-800 py-4 rounded-2xl font-medium transition"
                        >
                          SET SL/TP
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="bg-zinc-900/60 border border-dashed border-zinc-700 rounded-3xl h-96 flex flex-col items-center justify-center text-center p-8">
                      <Brain className="w-10 h-10 text-zinc-600 mb-4" />
                      <div className="text-zinc-400">Select a coin from the list to get AI analysis</div>
                      <div className="text-xs mt-6 max-w-[190px] text-zinc-500">Our model has been trained on rug patterns from over 14k launches using SOLSCAN, Dexscreener and social sentiment data.</div>
                    </div>
                  )}

                  {selectedCoin && analysis && (
                    <div className="bg-zinc-900 rounded-3xl p-6 border border-zinc-700">
                      <div className="uppercase text-xs tracking-[1px] text-purple-400 mb-4 flex items-center gap-2">
                        <Brain className="w-4 h-4" /> AI VERDICT
                        <div className="flex-1 h-px bg-gradient-to-r from-purple-500/30"></div>
                        <span className="text-xl font-semibold text-white">{confidence}</span>
                      </div>
                      
                      <div className="text-sm whitespace-pre-line leading-relaxed text-zinc-300 font-light">
                        {analysis}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {activeTab === 'portfolio' && (
            <div>
              <h1 className="text-4xl font-semibold tracking-tighter mb-2">Portfolio</h1>
              <p className="text-zinc-400 mb-8">Your active Solana positions</p>
              
              <div className="bg-zinc-900 rounded-3xl p-8">
                {trades.length > 0 ? (
                  <div className="space-y-4">
                    {trades.map(trade => (
                      <div key={trade.id} className="flex items-center justify-between bg-zinc-950 px-7 py-6 rounded-2xl">
                        <div className="flex items-center gap-5">
                          <div className="text-2xl">🪙</div>
                          <div>
                            <div>{trade.coinName}</div>
                            <div className="text-xs text-zinc-500">0.1 SOL • {trade.timestamp.toLocaleTimeString()}</div>
                          </div>
                        </div>
                        
                        <div className="text-right">
                          <div className={`font-mono text-xl ${trade.pnl >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                            {trade.pnl >= 0 ? '+' : ''}{trade.pnl}%
                          </div>
                          <div className="text-xs text-zinc-400">PNL</div>
                        </div>
                        
                        <div>
                          <div className="text-xs bg-zinc-800 px-6 py-3 rounded-3xl">0.1 SOL</div>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="h-96 flex flex-col items-center justify-center text-center">
                    <Target className="mx-auto text-zinc-600 w-16 h-16 mb-6" />
                    <p className="text-xl text-zinc-400">No active positions</p>
                    <p className="text-sm text-zinc-500 mt-3 max-w-xs">Your quick buys and limit orders will appear here</p>
                  </div>
                )}
              </div>
            </div>
          )}

          {activeTab === 'trades' && (
            <div>
              <div className="max-w-3xl mx-auto">
                <h1 className="text-4xl font-semibold tracking-tighter mb-6">Trade History</h1>
                
                <div className="space-y-3">
                  {[...trades, {
                    id: 98123,
                    coinName: "GROKCAT",
                    type: 'buy' as const,
                    amountSol: 0.25,
                    entryPrice: 0.00032,
                    currentPrice: 0.00102,
                    pnl: 218,
                    timestamp: new Date(Date.now() - 1000000)
                  }].map((trade, index) => (
                    <div key={index} className="flex bg-zinc-900 rounded-3xl px-8 py-6 items-center">
                      <div className="flex-1">
                        <div className="flex items-center gap-4">
                          <div className={`uppercase text-xs font-mono tracking-widest px-4 py-1 rounded-3xl ${trade.type === 'buy' ? 'bg-emerald-900 text-emerald-400' : 'bg-orange-900 text-orange-400'}`}>
                            {trade.type.toUpperCase()}
                          </div>
                          <div className="font-medium text-xl">{trade.coinName}</div>
                        </div>
                      </div>
                      <div className="font-mono text-right">
                        <div className="text-emerald-400">+{trade.pnl}%</div>
                        <div className="text-xs text-zinc-500">0.1 SOL @ {(trade.entryPrice * 1000000).toFixed(0)} sats</div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {activeTab === 'ai' && (
            <div className="max-w-2xl mx-auto">
              <div className="mb-8">
                <h1 className="text-4xl font-semibold tracking-tighter">AI Decision Engine</h1>
                <p className="text-zinc-400">Self improving model trained on memecoin behavior</p>
              </div>
              
              <div className="bg-zinc-900 border border-zinc-700 rounded-3xl p-8">
                <div className="flex justify-between">
                  <div>
                    <div className="uppercase text-xs mb-1 tracking-widest">MODEL STATUS</div>
                    <div className="text-5xl font-bold text-white">v0.8.2</div>
                  </div>
                  <div className="text-right">
                    <div className="text-emerald-400 text-sm">ACCURACY</div>
                    <div className="text-6xl font-light text-white -mt-2">81.4%</div>
                    <div className="text-xs text-zinc-500">on last 421 trades</div>
                  </div>
                </div>
                
                <div className="my-10 border border-dashed border-zinc-700 rounded-3xl p-7 bg-black/30">
                  <div className="text-xs uppercase mb-6 text-zinc-400">RECENT AI LEARNINGS</div>
                  <div className="space-y-6 text-sm">
                    <div className="flex gap-4">
                      <div className="w-6 h-6 flex-none bg-purple-900 rounded-full flex items-center justify-center text-xs">01</div>
                      <div>
                        High bundlePct &gt; 55% almost always leads to -65% within 40 minutes
                      </div>
                    </div>
                    <div className="flex gap-4">
                      <div className="w-6 h-6 flex-none bg-purple-900 rounded-full flex items-center justify-center text-xs">02</div>
                      <div>
                        Coins with devHold &lt; 4% and volume5m &gt; 140k have 4.2x higher success rate
                      </div>
                    </div>
                    <div className="flex gap-4">
                      <div className="w-6 h-6 flex-none bg-purple-900 rounded-full flex items-center justify-center text-xs">03</div>
                      <div>
                        Early Twitter sentiment has a 0.81 correlation with 6hr performance
                      </div>
                    </div>
                  </div>
                </div>
                
                <button 
                  onClick={() => {
                    setModalMessage("AI has been retrained with latest 184 launches.\nNew accuracy improved by 3.4%");
                    setShowModal(true);
                  }}
                  className="w-full py-6 border border-white/5 hover:border-purple-400 transition text-sm tracking-widest rounded-3xl"
                >
                  RETRAIN ON NEW DATASET
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Status Footer */}
        <div className="h-11 bg-zinc-900 border-t border-zinc-800 text-xs text-zinc-500 flex items-center px-8 justify-between font-mono">
          <div>SOLANA MAINNET • 231ms</div>
          <div>4.2k coins scanned today • 19 buys executed</div>
          <div>POWERED BY PHANTOM + JUPITER + CUSTOM BUNDLER</div>
        </div>
      </div>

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
    </div>
  );
}
