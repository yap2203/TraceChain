import { expect, it, vi } from 'vitest';
import { benchmarkEndpoints, percentile, runOrderWorkload } from './benchmark-orders.js';

it('selects configured Alchemy/Infura without modifying settings or inventing endpoints', () => {
  const environment = {
    CHAIN_RPC_PRIMARY_URL: 'https://eth-sepolia.g.alchemy.com/v2/private',
    CHAIN_LOG_RPC_URL: 'https://sepolia.infura.io/v3/private',
    CHAIN_RPC_SECONDARY_URL: 'https://sepolia.infura.io/v3/other',
    CHAIN_RPC_URL: 'https://unrelated.example/',
  };
  const original = { ...environment };
  const entries = benchmarkEndpoints(environment);
  expect(entries.map(({ provider, source }) => ({ provider, source }))).toEqual([
    { provider: 'alchemy', source: 'CHAIN_RPC_PRIMARY_URL' },
    { provider: 'infura', source: 'CHAIN_RPC_SECONDARY_URL' },
  ]);
  expect(environment).toEqual(original);
  expect(benchmarkEndpoints({ CHAIN_RPC_URL: 'https://infura.io.attacker.example' })).toEqual([]);
});

it('runs pinned public order calls only and never returns calldata, records or raw errors', async () => {
  const secret = 'PRIVATE_PROVIDER_KEY';
  const provider = {
    send: vi
      .fn()
      .mockResolvedValueOnce('0x1234')
      .mockRejectedValueOnce(Object.assign(new Error(secret), { code: 'SERVER_ERROR' })),
  };
  const calls = [
    { method: 'getOrder', data: '0xaa', expected: '0x1234' },
    { method: 'getItem', data: '0xbb', expected: '0x1' },
  ];
  const result = await runOrderWorkload(provider, '0xregistry', calls, '0x64');
  expect(provider.send.mock.calls.map(([method]) => method)).toEqual(['eth_call', 'eth_call']);
  expect(provider.send.mock.calls.every(([, params]) => params[1] === '0x64')).toBe(true);
  expect(result).toEqual([
    { method: 'getOrder', ok: true },
    { method: 'getItem', ok: false, code: 'SERVER_ERROR' },
  ]);
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(JSON.stringify(result)).not.toContain('0xaa');
});

it('marks mismatched read results as failures rather than proving aggregation', async () => {
  const provider = { send: vi.fn().mockResolvedValue('0xwrong') };
  expect(
    await runOrderWorkload(
      provider,
      '0xregistry',
      [{ method: 'getOrder', data: '0xaa', expected: '0xexpected' }],
      '0x64',
    ),
  ).toEqual([{ method: 'getOrder', ok: false }]);
  expect(percentile([30, 10, 20], 0.5)).toBe(20);
  expect(percentile([30, 10, 20], 0.95)).toBe(30);
  expect(percentile([], 0.95)).toBeNull();
});
