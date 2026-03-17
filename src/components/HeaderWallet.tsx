import React, { useCallback } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import { useWalletModal } from '@solana/wallet-adapter-react-ui';
import { Wallet } from 'lucide-react';

const truncate = (addr: string, len = 4) =>
  addr ? `${addr.slice(0, len)}...${addr.slice(-len)}` : '';

export const HeaderWallet: React.FC = () => {
  const { connected, publicKey, disconnect } = useWallet();
  const { setVisible: setModalVisible } = useWalletModal();

  const handleClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    
    if (connected) {
        setModalVisible(false); // Ensure modal is closed when disconnecting
      disconnect();
    } else {
      setModalVisible(true);
    }
  }, [connected, disconnect, setModalVisible]);

  const label = connected && publicKey 
    ? truncate(publicKey.toBase58()) 
    : 'Connect Wallet';

  return (
    <button 
      onClick={handleClick}
      className={`w-full transition py-3.5 rounded-2xl font-semibold flex items-center justify-center gap-2 
        ${connected 
          ? "bg-zinc-800 text-zinc-400 hover:bg-zinc-700 cursor-pointer" 
          : "bg-white text-zinc-900 hover:bg-zinc-100 cursor-pointer"
        }`}
    >
      <Wallet className={`w-4 h-4 ${connected ? "text-emerald-400" : ""}`} />
      {label}
    </button>
  );
};