import { id, keccak256, type JsonRpcPayload } from 'ethers';
import { currentReadContext } from './read-timing.js';
import { MULTICALL_ADDRESS, multicallInterface, multicallSignatures } from './multicall-reads.js';

/**
 * Diagnostic only: `RPC_TRANSPORT_LOG=1` prints one `[rpc-transport]` JSON line per RPC transport and
 * one `[rpc-read]` line per logical contract read. Read once at load; when off nothing is built.
 * Never logs URLs, keys, calldata, arguments, results or error text, and never throws.
 */
export const rpcTransportLogEnabled = process.env.RPC_TRANSPORT_LOG === '1';

const signatureBySelector = new Map(
  multicallSignatures.map((signature) => [id(signature).slice(0, 10), signature]),
);
const shortHash = (...parts: string[]) => keccak256(Buffer.from(parts.join('|'))).slice(0, 10);
const signatureOf = (callData: string) =>
  signatureBySelector.get(callData.slice(0, 10)) ?? callData.slice(0, 10);

function describeCall(payload: JsonRpcPayload) {
  const params = Array.isArray(payload.params) ? (payload.params as unknown[]) : [];
  if (payload.method !== 'eth_call') return { method: payload.method };
  const tx = (params[0] ?? {}) as { to?: string; data?: string };
  const to = String(tx.to ?? '');
  const data = String(tx.data ?? '');
  const block = String(params[1] ?? '');
  if (to.toLowerCase() === MULTICALL_ADDRESS.toLowerCase() && data.startsWith('0x82ad56cb')) {
    const calls = multicallInterface.decodeFunctionData('aggregate3', data)[0] as Array<{
      target: string;
      callData: string;
    }>;
    return {
      method: 'eth_call',
      aggregate3: calls.map((call) => ({
        sig: signatureOf(call.callData),
        to: call.target,
        h: shortHash(call.target, call.callData, block),
      })),
      block,
    };
  }
  return { method: 'eth_call', sig: signatureOf(data), to, h: shortHash(to, data, block), block };
}

function emit(prefix: string, fields: Record<string, unknown>) {
  console.info(prefix, JSON.stringify(fields));
}

export function logTransport(input: {
  payload: JsonRpcPayload | JsonRpcPayload[];
  endpoint: string;
  attempt: number;
  ordinal: number;
  issuedOffsetMs: number;
  queueWaitMs: number;
  durationMs: number;
  activeAtStart: number;
  outcome: 'ok' | 'error';
  errorCode?: string;
}) {
  if (!rpcTransportLogEnabled) return;
  try {
    const entries = Array.isArray(input.payload) ? input.payload : [input.payload];
    const context = currentReadContext();
    emit('[rpc-transport]', {
      req: context?.req ?? 0,
      label: context?.label ?? 'background',
      n: input.ordinal,
      startOffsetMs: Math.round(input.issuedOffsetMs + input.queueWaitMs),
      queueWaitMs: Math.round(input.queueWaitMs),
      durationMs: Math.round(input.durationMs),
      activeAtStart: input.activeAtStart,
      attempt: input.attempt,
      endpoint: input.endpoint,
      outcome: input.outcome,
      ...(input.errorCode ? { errorCode: input.errorCode } : {}),
      calls: entries.map(describeCall),
    });
  } catch {
    /* diagnostics must never affect a read */
  }
}

export function logLogicalRead(contract: string, method: string) {
  if (!rpcTransportLogEnabled) return;
  try {
    const context = currentReadContext();
    const frames = (new Error().stack ?? '')
      .split('\n')
      .slice(2)
      .filter((line) => line.includes('/src/') && !line.includes('rpc-transport-log'))
      .map((line) => line.replace(/^\s*at\s+/, '').replace(/\(?(?:file:\/\/)?.*?\/src\//, '('))
      .slice(0, 3);
    emit('[rpc-read]', {
      req: context?.req ?? 0,
      label: context?.label ?? 'background',
      contract,
      method,
      callers: frames,
    });
  } catch {
    /* diagnostics must never affect a read */
  }
}

export function logRpcConfiguration(configuration: Record<string, unknown>) {
  if (!rpcTransportLogEnabled) return;
  try {
    emit('[rpc-config]', configuration);
  } catch {
    /* diagnostics must never affect a read */
  }
}
