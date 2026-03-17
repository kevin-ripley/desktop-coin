import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import "./index.css";
import { SolanaWalletContext } from './solana/WalletContext';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <SolanaWalletContext>
    <App />
  </SolanaWalletContext>
);