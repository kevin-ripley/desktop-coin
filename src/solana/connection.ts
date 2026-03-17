import { Connection, clusterApiUrl } from '@solana/web3.js';

// Reads your .env.local file — defaults to 'devnet' for safe testing
const cluster = import.meta.env.VITE_SOLANA_CLUSTER || 'devnet';
const rpcEndpoint = import.meta.env.VITE_RPC_ENDPOINT || clusterApiUrl(cluster as any);

// 'confirmed' means we wait until the network has confirmed the transaction
export const connection = new Connection(rpcEndpoint, 'confirmed');
export const clusterName = cluster;