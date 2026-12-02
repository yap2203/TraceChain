import type { Eip1193Provider } from 'ethers';

import { targetChainId } from '../../config/chain';
import { readableError } from '../../components/ui/feedback';
import { invalidateNavigationActions } from '../workspaces/action-counts';
import type { PreparedTransaction } from './blockchain.api';
import { beginTransaction } from './transaction-progress';

/** EIP-5792: several calls from the user's own address behind one wallet confirmation. */
export const CAPABILITY_TIMEOUT_MS = 8_000;
export const POLL_MS = 3_000;
export const CONFIRM_TIMEOUT_MS = 180_000;
/** Codes that mean the batch was refused as a whole, so nothing was sent. */
const UNSUPPORTED_CODES = [-32601, 4200, 5700, 5710, 5740, 5750];
const UNKNOWN =
  'The approval was sent, but its confirmation is unknown. Check MetaMask activity and refresh before doing anything again.';

const hex = (chainId: number) => `0x${chainId.toString(16)}`;

/** Any doubt counts as unsupported; the caller then sends the transactions one at a time. */
export async function canSendBatch(provider: Eip1193Provider, from: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const capabilities = (await Promise.race([
      provider.request({
        method: 'wallet_getCapabilities',
        params: [from, [hex(Number(targetChainId))]],
      }),
      // The mobile relay can leave a request unanswered.
      new Promise((resolve) => (timer = setTimeout(resolve, CAPABILITY_TIMEOUT_MS))),
    ])) as Record<string, { atomic?: { status?: string } }> | undefined;
    const entry = Object.entries(capabilities ?? {}).find(
      ([chain]) => Number(chain) === Number(targetChainId),
    )?.[1];
    return ['supported', 'ready'].includes(entry?.atomic?.status ?? '');
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends the calls as one atomic batch. `confirmed` reads the chain for wallets that cannot report
 * the batch status. Never resends: once the wallet accepts a batch, it is only watched.
 */
export async function sendPreparedBatch(
  provider: Eip1193Provider,
  from: string,
  calls: PreparedTransaction[],
  confirmed: () => Promise<boolean>,
): Promise<'confirmed' | 'unsupported'> {
  const chainId = Number(targetChainId);
  if (
    calls.some((call) => call.chainId !== chainId) ||
    Number(await provider.request({ method: 'eth_chainId' })) !== chainId
  )
    throw new Error('Switch MetaMask to the configured network, then try again.');
  const accounts = (await provider.request({ method: 'eth_accounts' })) as string[];
  if (accounts[0]?.toLowerCase() !== from.toLowerCase())
    throw new Error('Select the wallet used for the authenticated TraceChain session.');
  const progress = beginTransaction();
  let batchId: string | undefined;
  try {
    const sent = (await provider.request({
      method: 'wallet_sendCalls',
      params: [
        {
          version: '2.0.0',
          from,
          chainId: hex(chainId),
          atomicRequired: true,
          calls: calls.map(({ to, data, value }) => ({ to, data, value })),
        },
      ],
    })) as string | { id?: string; batchId?: string };
    batchId = typeof sent === 'string' ? sent : (sent?.id ?? sent?.batchId);
    if (!batchId) throw new Error(UNKNOWN);
  } catch (error) {
    const failure = error as { code?: number; error?: { code?: number } };
    if (UNSUPPORTED_CODES.includes(Number(failure.code ?? failure.error?.code))) {
      progress.finish();
      return 'unsupported';
    }
    progress.fail(readableError(error, 'The transaction was not sent.'));
    throw error;
  }
  progress.confirming();
  try {
    const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const report = (await provider
        .request({ method: 'wallet_getCallsStatus', params: [batchId] })
        .catch(() => undefined)) as
        { status?: number; receipts?: { status?: string }[] } | undefined;
      const status = Number(report?.status);
      if (
        status >= 400 ||
        (status === 200 && report?.receipts?.some((receipt) => Number(receipt.status) !== 1))
      ) {
        const reason = 'The transaction failed, so nothing was approved or released.';
        progress.fail(reason);
        throw new Error(reason);
      }
      if (status === 200 || (!report && (await confirmed().catch(() => false)))) {
        progress.succeed();
        invalidateNavigationActions();
        return 'confirmed';
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    throw new Error(UNKNOWN);
  } finally {
    progress.finish();
  }
}
