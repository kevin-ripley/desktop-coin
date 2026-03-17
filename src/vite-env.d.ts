/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_RPC_ENDPOINT: string;

//   #=https://rpc.hellomoon.io/your-free-key-here
// # or Helius: https://mainnet.helius-rpc.com/?api-key=...
// # or QuickNode, Triton, etc.

}

interface ImportMeta {
    readonly env: ImportMetaEnv;
}