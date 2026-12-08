import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonRpcProvider, id, type JsonRpcPayload } from 'ethers';

const TARGET = '0x1111111111111111111111111111111111111111';
const SECRET_ARG = 'deadbeefcafebabe0000000000000000000000000000000000000000000000aa';

async function load(flag: '1' | undefined) {
  vi.resetModules();
  vi.stubEnv('RPC_TRANSPORT_LOG', flag);
  const [{ timeOrderRead }, { ApiRpcProvider }, { multicallInterface, MULTICALL_ADDRESS }] =
    await Promise.all([
      import('./read-timing.js'),
      import('./rpc-provider.js'),
      import('./multicall-reads.js'),
    ]);
  return { timeOrderRead, ApiRpcProvider, multicallInterface, MULTICALL_ADDRESS };
}

function aggregatePayload(
  multicallInterface: import('ethers').Interface,
  address: string,
): JsonRpcPayload {
  const known = id('getOffer(bytes32)').slice(0, 10) + SECRET_ARG;
  const unlisted = id('notInAllowList(bytes32)').slice(0, 10) + SECRET_ARG;
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'eth_call',
    params: [
      {
        to: address,
        data: multicallInterface.encodeFunctionData('aggregate3', [
          [
            { target: TARGET, allowFailure: true, callData: '0x' + known.slice(2) },
            { target: TARGET, allowFailure: true, callData: '0x' + unlisted.slice(2) },
          ],
        ]),
      },
      '0x10',
    ],
  };
}

describe('per-transport RPC log', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('writes one safe line per transport with decoded aggregate calls', async () => {
    const { timeOrderRead, ApiRpcProvider, multicallInterface, MULTICALL_ADDRESS } =
      await load('1');
    const lines: unknown[][] = [];
    vi.spyOn(console, 'info').mockImplementation((...args) => void lines.push(args));
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (input) => [
      { jsonrpc: '2.0', id: (input as JsonRpcPayload).id, result: '0x1' },
    ]);
    const provider = new ApiRpcProvider(
      'http://secret-host.invalid/api-key-123',
      11155111,
      { staticNetwork: true, batchMaxCount: 1 },
      {
        batchMaxCount: 1,
        batchStallTimeMs: 0,
        bulkConcurrency: 1,
        concurrency: 2,
        maxRetries: 0,
        minRequestIntervalMs: 0,
        retryBaseDelayMs: 1,
      },
    );
    try {
      await timeOrderRead(
        () => provider._send(aggregatePayload(multicallInterface, MULTICALL_ADDRESS)),
        false,
        'GET /custody-offers',
      );
    } finally {
      provider.destroy();
    }
    const transports = lines.filter(([prefix]) => prefix === '[rpc-transport]');
    expect(transports).toHaveLength(1);
    const text = String(transports[0]![1]);
    const entry = JSON.parse(text);
    expect(entry).toMatchObject({
      label: 'GET /custody-offers',
      n: 1,
      outcome: 'ok',
      attempt: 0,
      activeAtStart: 0,
    });
    expect(entry.req).toBeGreaterThan(0);
    expect(typeof entry.durationMs).toBe('number');
    const [call] = entry.calls;
    expect(call.aggregate3.map((inner: { sig: string }) => inner.sig)).toEqual([
      'getOffer(bytes32)',
      id('notInAllowList(bytes32)').slice(0, 10),
    ]);
    expect(call.aggregate3[0].h).toMatch(/^0x[0-9a-f]{8}$/);
    expect(text).not.toContain(SECRET_ARG);
    expect(text).not.toContain('secret-host');
    expect(text).not.toContain('api-key-123');
  });

  it('writes nothing when the flag is off', async () => {
    const { timeOrderRead, ApiRpcProvider, multicallInterface, MULTICALL_ADDRESS } =
      await load(undefined);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (input) => [
      { jsonrpc: '2.0', id: (input as JsonRpcPayload).id, result: '0x1' },
    ]);
    const provider = new ApiRpcProvider(
      'http://127.0.0.1:1',
      11155111,
      { staticNetwork: true, batchMaxCount: 1 },
      {
        batchMaxCount: 1,
        batchStallTimeMs: 0,
        bulkConcurrency: 1,
        concurrency: 2,
        maxRetries: 0,
        minRequestIntervalMs: 0,
        retryBaseDelayMs: 1,
      },
    );
    try {
      await timeOrderRead(
        () => provider._send(aggregatePayload(multicallInterface, MULTICALL_ADDRESS)),
        false,
      );
    } finally {
      provider.destroy();
    }
    expect(info).not.toHaveBeenCalled();
  });
});
