import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { JsonRpcPayload, JsonRpcResult } from 'ethers';

// A short stand-in for the independently checked deployment runtime in transport tests.
vi.mock('ethers', async (importOriginal) => {
  const real = await importOriginal<typeof import('ethers')>();
  return {
    ...real,
    keccak256: (code: string) =>
      code === '0x1234'
        ? '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891'
        : real.keccak256(code),
  };
});
import { Interface } from 'ethers';
import { MulticallReads, MULTICALL_ADDRESS, multicallInterface } from './multicall-reads.js';

const address = '0x1000000000000000000000000000000000000001';
const getters = new Interface([
  'function administrator() view returns(address)',
  'function applicationCount() view returns(uint256)',
]);
const payload = (id: number, name = 'applicationCount'): JsonRpcPayload => ({
  jsonrpc: '2.0',
  id,
  method: 'eth_call',
  params: [{ to: address, data: getters.encodeFunctionData(name) }, 'latest'],
});
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fixture(code = '0x1234', failSecond = false) {
  let result = '0x11';
  const send = vi.fn(async (p: JsonRpcPayload): Promise<JsonRpcResult[]> => {
    if (p.method === 'eth_getCode') return [{ id: p.id, result: code }];
    const [tx] = p.params as Array<{ to: string; data: string }>;
    if (tx.to === MULTICALL_ADDRESS) {
      const [calls] = multicallInterface.decodeFunctionData('aggregate3', tx.data);
      return [
        {
          id: p.id,
          result: multicallInterface.encodeFunctionResult('aggregate3', [
            calls.map((_entry: unknown, i: number) => ({
              success: !failSecond || i !== 1,
              returnData: result,
            })),
          ]),
        },
      ];
    }
    return [{ id: p.id, result }];
  });
  const record = vi.fn();
  return {
    reader: new MulticallReads(new Set([address]), send, record),
    send,
    record,
    setResult: (value: string) => {
      result = value;
    },
  };
}

it('combines getters, verifies code once and retains request IDs without caching results', async () => {
  const f = fixture();
  const first = Promise.all([
    f.reader.read(payload(1)),
    f.reader.read(payload(2, 'administrator')),
  ]);
  await vi.runAllTimersAsync();
  expect(await first).toEqual([
    { id: 1, jsonrpc: '2.0', result: '0x11' },
    { id: 2, jsonrpc: '2.0', result: '0x11' },
  ]);
  expect(f.send).toHaveBeenCalledTimes(2); // runtime check + aggregate
  f.setResult('0x22');
  const next = Promise.all([f.reader.read(payload(3)), f.reader.read(payload(4))]);
  await vi.runAllTimersAsync();
  expect((await next)[0].result).toBe('0x22');
  expect(f.send).toHaveBeenCalledTimes(3);
  expect(f.record).toHaveBeenLastCalledWith(2);
});

it('preserves a failed getter as a revert without fabricating a successful authorization result', async () => {
  const f = fixture('0x1234', true);
  const result = Promise.all([f.reader.read(payload(1)), f.reader.read(payload(2))]);
  await vi.runAllTimersAsync();
  const replies = await result;
  expect(replies[0]).toMatchObject({ id: 1, result: '0x11' });
  expect(replies[1]).toMatchObject({ id: 2, error: { code: 3, data: '0x11' } });
});

it('aggregates only calls pinned to the same explicit confirmed block', async () => {
  const f = fixture();
  const at = (id: number, block: string) => ({
    ...payload(id),
    params: [payload(id).params![0], block],
  });
  const result = Promise.all([
    f.reader.read(at(1, '0x64') as JsonRpcPayload),
    f.reader.read(at(2, '0x64') as JsonRpcPayload),
    f.reader.read(at(3, '0x65') as JsonRpcPayload),
  ]);
  await vi.runAllTimersAsync();
  await result;
  const aggregates = f.send.mock.calls
    .map(([entry]) => entry)
    .filter(
      (entry) => entry.method === 'eth_call' && (entry.params as any[])[0].to === MULTICALL_ADDRESS,
    );
  expect(aggregates).toHaveLength(1);
  expect((aggregates[0].params as any[])[1]).toBe('0x64');
});

it('falls back to individual reads if the runtime code does not match the pinned deployment', async () => {
  const f = fixture('0x');
  const result = Promise.all([f.reader.read(payload(1)), f.reader.read(payload(2))]);
  await vi.runAllTimersAsync();
  await result;
  expect(f.record).not.toHaveBeenCalled();
  expect(f.send).toHaveBeenCalledTimes(3);
});

it('does not aggregate caller-dependent simulations, unknown targets/selectors, overrides or writes', async () => {
  const f = fixture();
  const first = payload(1);
  const [tx] = first.params as Array<Record<string, unknown>>;
  const inputs: JsonRpcPayload[] = [
    { ...first, params: [{ ...tx, from: address }, 'latest'] },
    { ...payload(2), params: [{ ...tx, value: '0x1' }, 'latest'] },
    { ...payload(3), params: [tx, 'pending'] },
    { ...payload(4), params: [tx, 'latest', {}] },
    {
      ...payload(5),
      params: [{ ...tx, to: '0x2000000000000000000000000000000000000002' }, 'latest'],
    },
    { ...payload(6), params: [{ ...tx, data: '0x12345678' }, 'latest'] },
    { ...payload(7), method: 'eth_sendRawTransaction' },
  ];
  await Promise.all(inputs.map((p) => f.reader.read(p)));
  expect(f.record).not.toHaveBeenCalled();
  expect(f.send).toHaveBeenCalledTimes(inputs.length);
  expect(f.send.mock.calls.every(([p]) => p.method !== 'eth_getCode')).toBe(true);
});

it('does not retry all individual reads if aggregate transport fails', async () => {
  const f = fixture();
  f.send.mockImplementation(async (p) => {
    if (p.method === 'eth_getCode') return [{ id: p.id, result: '0x1234' }];
    throw new Error('RPC unavailable');
  });
  const result = Promise.allSettled([f.reader.read(payload(1)), f.reader.read(payload(2))]);
  await vi.runAllTimersAsync();
  expect((await result).every((r) => r.status === 'rejected')).toBe(true);
  expect(f.send).toHaveBeenCalledTimes(2);
});

it('batches 80 current location-reference getters in bounded groups instead of 80 RPC transports', async () => {
  const f = fixture();
  const abi = new Interface([
    'function locationDetailsHash(bytes32) view returns(bytes32)',
    'function locationDetailsCid(bytes32) view returns(string)',
  ]);
  const reads = Array.from({ length: 80 }, (_, index) =>
    f.reader.read({
      jsonrpc: '2.0',
      id: index + 1,
      method: 'eth_call',
      params: [
        {
          to: address,
          data: abi.encodeFunctionData(
            index % 2 === 0 ? 'locationDetailsHash' : 'locationDetailsCid',
            [
              '0x' +
                Math.floor(index / 2)
                  .toString(16)
                  .padStart(64, '0'),
            ],
          ),
        },
        'latest',
      ],
    }),
  );
  await vi.runAllTimersAsync();
  expect(await Promise.all(reads)).toHaveLength(80);
  expect(f.send).toHaveBeenCalledTimes(4); // one verified runtime check + three aggregates capped at32
  expect(f.record.mock.calls.map(([count]) => count)).toEqual([32, 32, 16]);
});

it('batches CustodyOfferRegistry and IngredientDelivery selectors in one aggregate3 call', async () => {
  const f = fixture();
  const abi = new Interface([
    'function getOffer(bytes32) view returns(bytes32)',
    'function shipmentToOffer(bytes32) view returns(bytes32)',
    'function getRoadShipment(bytes32) view returns(bytes32)',
  ]);
  const key = '0x' + '11'.repeat(32);
  const reads = ['getOffer', 'shipmentToOffer', 'getRoadShipment'].map((fn, index) =>
    f.reader.read({
      jsonrpc: '2.0',
      id: index + 1,
      method: 'eth_call',
      params: [{ to: address, data: abi.encodeFunctionData(fn, [key]) }, 'latest'],
    }),
  );
  await vi.runAllTimersAsync();
  expect(await Promise.all(reads)).toHaveLength(3);
  expect(f.record).toHaveBeenCalledWith(3);
});

it('falls back to individual eth_calls when aggregate3 returns -32603 internal error', async () => {
  const f = fixture();
  const baseSend = f.send.getMockImplementation()!;
  f.send.mockImplementation(async (p) => {
    if (
      p.method === 'eth_call' &&
      (p.params as Array<{ to: string }>)[0].to === MULTICALL_ADDRESS
    ) {
      return [
        { jsonrpc: '2.0', id: p.id, error: { code: -32603, message: 'Internal error' } },
      ] as any;
    }
    return baseSend(p);
  });

  const first = Promise.all([f.reader.read(payload(1)), f.reader.read(payload(2))]);
  await vi.runAllTimersAsync();
  expect(await first).toEqual([
    { id: 1, result: '0x11' },
    { id: 2, result: '0x11' },
  ]);
  expect(f.record).not.toHaveBeenCalled();

  const second = Promise.all([f.reader.read(payload(3)), f.reader.read(payload(4))]);
  await vi.runAllTimersAsync();
  expect(await second).toEqual([
    { id: 3, result: '0x11' },
    { id: 4, result: '0x11' },
  ]);
  // No aggregate3 call should be attempted while disabled after -32603.
  const aggregateCalls = f.send.mock.calls.filter(
    ([entry]) =>
      entry.method === 'eth_call' &&
      (entry.params as Array<{ to: string }>)[0].to === MULTICALL_ADDRESS,
  );
  expect(aggregateCalls).toHaveLength(1);
});

it('aggregates the credential and authorization views that never depend on the caller', async () => {
  const views = new Interface([
    'function isCredentialValid(bytes32) view returns(bool)',
    'function isValidCompanyRoleCredential(bytes32,address) view returns(bool)',
    'function isAuthorized(address,uint8) view returns(bool)',
    'function credentialHashOf(address) view returns(bytes32)',
  ]);
  const zero = '0x' + '00'.repeat(32);
  const wallet = '0x2000000000000000000000000000000000000002';
  const data = [
    views.encodeFunctionData('isCredentialValid', [zero]),
    views.encodeFunctionData('isValidCompanyRoleCredential', [zero, wallet]),
    views.encodeFunctionData('isAuthorized', [wallet, 1]),
    views.encodeFunctionData('credentialHashOf', [wallet]),
  ];
  const f = fixture();
  const result = Promise.all(
    data.map((d, i) =>
      f.reader.read({
        jsonrpc: '2.0',
        id: i + 1,
        method: 'eth_call',
        params: [{ to: address, data: d }, 'latest'],
      }),
    ),
  );
  await vi.runAllTimersAsync();
  await result;
  expect(f.send).toHaveBeenCalledTimes(2); // runtime check + one aggregate for all four
});
