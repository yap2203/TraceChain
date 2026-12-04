import { chainConfig } from '../../config/network';

const TX_HASH = /^0x[\da-f]{64}$/i;

export function shortTxHash(hash?: string) {
  if (!hash || !TX_HASH.test(hash)) return undefined;
  return `${hash.slice(0, 10)}…${hash.slice(-6)}`;
}

export function transactionExplorerUrl(hash?: string, chainId = chainConfig.chainId) {
  if (!hash || !TX_HASH.test(hash)) return undefined;
  if (Number(chainId) === 11155111) return `https://sepolia.etherscan.io/tx/${hash}`;
  return undefined;
}
