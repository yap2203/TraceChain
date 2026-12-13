import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JsonRpcProvider, type JsonRpcPayload } from 'ethers';
import { readsCurrentState, runTipRead, timeOrderRead } from './read-timing.js';
import {
  ApiRpcProvider,
  MultiRpcProvider,
  getRpcPerformanceMetrics,
  resetRpcPerformanceMetrics,
  isRpcRateLimitError,
  isRpcUnavailableError,
  blockchainProvider,
  validateBlockchainRpcStartup,
  type RpcTransportConfiguration,
} from './rpc-provider.js';

describe('Shared API RPC transport', () => {
  it('separates failed-attempt transport time from retry backoff', async () => {
    vi.spyOn(JsonRpcProvider.prototype, '_send')
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        throw Object.assign(new Error('rate limited'), { code: 429 });
      })
      .mockImplementation(async (input) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return [{ jsonrpc: '2.0', id: (input as JsonRpcPayload).id, result: '0x1' }];
      });
    const p = provider({ maxRetries: 1, retryBaseDelayMs: 1000 });
    const pending = timeOrderRead(() => p._send(payload(1)), false);
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.measurements.rpc).toBe(150);
    expect(result.measurements.backoff).toBeGreaterThanOrEqual(1000);
    expect(result.measurements.rpcTransports).toBe(2);
    expect(getRpcPerformanceMetrics().rateLimitErrors).toBe(1);
  });

  it('logs safe single-provider startup diagnostics and preserves the internal cause', async () => {
    for (const name of [
      'CHAIN_RPC_PRIMARY_URL',
      'CHAIN_RPC_SECONDARY_URL',
      'CHAIN_RPC_EMERGENCY_URL',
      'CHAIN_LOG_RPC_URL',
      'CHAIN_LOG_FALLBACK_URL',
    ])
      vi.stubEnv(name, undefined);
    const url = 'https://single-startup.invalid/private-key';
    const failure = Object.assign(new Error(`Unauthorized ${url}`), {
      code: 'SERVER_ERROR',
      response: { statusCode: 403, headers: { authorization: 'private-token' } },
    });
    const output = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(ApiRpcProvider.prototype, 'send').mockRejectedValue(failure);
    try {
      await expect(validateBlockchainRpcStartup(url, 11155111, [])).rejects.toMatchObject({
        cause: failure,
      });
      expect(output).toHaveBeenCalledWith(
        '[rpc-startup-validation]',
        expect.objectContaining({
          endpoint: 'primary',
          operation: 'chain-id',
          category: 'authentication',
          errorCode: 'SERVER_ERROR',
          httpStatus: 403,
        }),
      );
      expect(JSON.stringify(output.mock.calls)).not.toContain('private');
    } finally {
      blockchainProvider(url, 11155111).destroy();
      vi.unstubAllEnvs();
    }
  });

  it('classifies wrapped provider outages without treating contract reverts as outages', () => {
    expect(
      isRpcUnavailableError({
        code: 'UNKNOWN_ERROR',
        error: {
          code: -32000,
          message: 'All configured RPC providers are temporarily unavailable.',
        },
      }),
    ).toBe(true);
    expect(isRpcUnavailableError({ code: 3, message: 'execution reverted' })).toBe(false);
    expect(isRpcUnavailableError({ code: -32005, message: 'block range exceeds limit' })).toBe(
      false,
    );
  });
  it('recognizes nested provider rate limits without confusing ordinary reverts', () => {
    expect(
      isRpcRateLimitError({
        code: 'SERVER_ERROR',
        error: { code: 429, message: 'The RPC provider is rate limited.' },
      }),
    ).toBe(true);
    expect(isRpcRateLimitError({ code: 3, message: 'execution reverted' })).toBe(false);
  });
  const providers: ApiRpcProvider[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    resetRpcPerformanceMetrics();
  });
  afterEach(() => {
    providers.forEach((provider) => provider.destroy());
    providers.length = 0;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  function provider(configuration?: Partial<RpcTransportConfiguration>) {
    const p = new ApiRpcProvider(
      'http://127.0.0.1:1',
      11155111,
      {
        staticNetwork: true,
        batchMaxCount: 1,
      },
      {
        batchMaxCount: 20,
        batchStallTimeMs: 10,
        bulkConcurrency: 6,
        concurrency: 8,
        maxRetries: 2,
        minRequestIntervalMs: 10,
        retryBaseDelayMs: 1_000,
        ...configuration,
      },
    );
    providers.push(p);
    return p;
  }
  const payload = (id: number, method = 'eth_call'): JsonRpcPayload => ({
    jsonrpc: '2.0',
    id,
    method,
    params: ['same-call'],
  });
  it('shares identical pending reads and preserves each request ID', async () => {
    const send = vi
      .spyOn(JsonRpcProvider.prototype, '_send')
      .mockImplementation(async (p) => [
        { jsonrpc: '2.0', id: (p as JsonRpcPayload).id, result: '0x1' },
      ]);
    const p = provider();
    const first = p._send(payload(1));
    const second = p._send(payload(2));
    await vi.runAllTimersAsync();
    expect((await first)[0].id).toBe(1);
    expect((await second)[0].id).toBe(2);
    expect(send).toHaveBeenCalledTimes(1);
    const next = p._send(payload(3));
    await vi.runAllTimersAsync();
    await next;
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('retries throttled reads with bounded backoff and spaces requests', async () => {
    const times: number[] = [];
    const send = vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (p) => {
      times.push(Date.now());
      return times.length < 3
        ? ([
            {
              jsonrpc: '2.0',
              id: (p as JsonRpcPayload).id,
              error: { code: -32005, message: 'Too Many Requests' },
            },
          ] as any)
        : [{ jsonrpc: '2.0', id: (p as JsonRpcPayload).id, result: 'ok' }];
    });
    const result = provider()._send(payload(1));
    await vi.runAllTimersAsync();
    expect((await result)[0]).toMatchObject({ result: 'ok' });
    expect(send).toHaveBeenCalledTimes(3);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(1000);
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(2000);
  });
  it('never automatically retries or deduplicates transaction submissions', async () => {
    const send = vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(
      async (entry) =>
        [
          {
            id: (entry as JsonRpcPayload).id,
            error: { code: -32005, message: 'Too Many Requests' },
          },
        ] as any,
    );
    const p = provider();
    const results = [
      p._send(payload(1, 'eth_sendRawTransaction')),
      p._send(payload(2, 'eth_sendRawTransaction')),
    ];
    await vi.runAllTimersAsync();
    await Promise.all(results);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('honors Retry-After for a rate-limited read without retrying the whole batch', async () => {
    const times: number[] = [];
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (entry) => {
      times.push(Date.now());
      if (times.length === 1) throw { info: { error: { code: 429, retryAfterMs: 5000 } } };
      return [{ jsonrpc: '2.0', id: (entry as JsonRpcPayload).id, result: 'ok' }];
    });
    const result = provider()._send(payload(1));
    await vi.runAllTimersAsync();
    expect((await result)[0].result).toBe('ok');
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(5000);
  });
  it.each([
    { code: -32000, message: 'RPC busy' },
    { info: { responseStatus: '503 Service Unavailable' } },
    { cause: { code: 'ECONNRESET' } },
    { code: 'TIMEOUT', message: 'request timeout' },
  ])('recovers temporary read failures with bounded backoff: %j', async (failure) => {
    const send = vi
      .spyOn(JsonRpcProvider.prototype, '_send')
      .mockRejectedValueOnce(failure)
      .mockImplementation(async (entry) => [
        { jsonrpc: '2.0', id: (entry as JsonRpcPayload).id, result: 'ok' },
      ]);
    const result = provider()._send(payload(1));
    await vi.runAllTimersAsync();
    expect((await result)[0].result).toBe('ok');
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('retries only busy entries in a partially successful batch and preserves result IDs', async () => {
    const send = vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (entry) => {
      if (Array.isArray(entry))
        return [
          { jsonrpc: '2.0', id: entry[0].id, result: 'first-result' },
          { jsonrpc: '2.0', id: entry[1].id, error: { code: -32000, message: 'Server busy' } },
        ] as any;
      return [{ jsonrpc: '2.0', id: entry.id, result: 'second-result' }];
    });
    const result = provider()._send([payload(1), { ...payload(2), params: ['different-read'] }]);
    await vi.runAllTimersAsync();
    expect((await result).map((entry) => [entry.id, entry.result])).toEqual([
      [1, 'first-result'],
      [2, 'second-result'],
    ]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toMatchObject({ id: 2 });
  });
  it('pauses other queued reads during a provider cooldown', async () => {
    const calls: Array<{ id: number | string; at: number }> = [];
    const send = vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (input) => {
      const entry = input as JsonRpcPayload;
      calls.push({ id: entry.id, at: Date.now() });
      return calls.length === 1
        ? ([{ jsonrpc: '2.0', id: entry.id, error: { code: -32000, message: 'RPC busy' } }] as any)
        : [{ jsonrpc: '2.0', id: entry.id, result: 'ok' }];
    });
    const p = provider({ concurrency: 1, bulkConcurrency: 1, minRequestIntervalMs: 0 });
    const first = p._send(payload(1));
    await vi.advanceTimersByTimeAsync(0);
    const second = p._send({ ...payload(2), params: ['other-read'] });
    await vi.advanceTimersByTimeAsync(999);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    await Promise.all([first, second]);
    expect(calls[1].at - calls[0].at).toBeGreaterThanOrEqual(1000);
  });
  it('returns busy failures after the retry budget and never retries contract reverts', async () => {
    const send = vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(
      async (entry) =>
        [
          {
            jsonrpc: '2.0',
            id: (entry as JsonRpcPayload).id,
            error: { code: -32000, message: 'RPC busy' },
          },
        ] as any,
    );
    const result = provider()._send(payload(1));
    await vi.runAllTimersAsync();
    expect((await result)[0]).toHaveProperty('error');
    expect(send).toHaveBeenCalledTimes(3);
    send.mockClear().mockImplementation(
      async (entry) =>
        [
          {
            jsonrpc: '2.0',
            id: (entry as JsonRpcPayload).id,
            error: { code: 3, message: 'execution reverted: permission denied' },
          },
        ] as any,
    );
    const denied = provider()._send(payload(2));
    await vi.runAllTimersAsync();
    expect((await denied)[0]).toHaveProperty('error');
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('returns non-throttling errors without retry and keeps different calls distinct', async () => {
    const send = vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(
      async (entry) =>
        [
          {
            id: (entry as JsonRpcPayload).id,
            error: { code: -32602, message: 'Invalid params' },
          },
        ] as any,
    );
    const p = provider();
    const results = [p._send(payload(1)), p._send({ ...payload(2), params: ['other-wallet'] })];
    await vi.runAllTimersAsync();
    await Promise.all(results);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('stops retrying after three throttled attempts', async () => {
    const send = vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(
      async (entry) =>
        [
          {
            id: (entry as JsonRpcPayload).id,
            error: { code: -32005, message: 'Too Many Requests' },
          },
        ] as any,
    );
    const result = provider()._send(payload(1));
    await vi.runAllTimersAsync();
    await result;
    expect(send).toHaveBeenCalledTimes(3);
  });
  it('sends safe read batches in one transport and records measured counters', async () => {
    const send = vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (p) => {
      const entries = Array.isArray(p) ? p : [p];
      return entries.map((entry) => ({ jsonrpc: '2.0', id: entry.id, result: 'ok' }));
    });
    const result = provider({ minRequestIntervalMs: 0 })._send([
      payload(1),
      { ...payload(2), params: ['other'] },
    ]);
    await vi.runAllTimersAsync();
    expect(await result).toHaveLength(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(getRpcPerformanceMetrics()).toMatchObject({
      batches: 1,
      logicalRequests: 2,
      transports: 1,
    });
  });
  it('benchmarks a twenty-read provider batch without serialized queue delay', async () => {
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (p) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const entries = Array.isArray(p) ? p : [p];
      return entries.map((entry) => ({ jsonrpc: '2.0', id: entry.id, result: 'ok' }));
    });
    const entries = Array.from({ length: 20 }, (_, index) => ({
      ...payload(index + 1),
      params: [`call-${index}`],
    }));
    const startedAt = Date.now();
    const result = provider({ minRequestIntervalMs: 0 })._send(entries);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toHaveLength(20);
    expect(Date.now() - startedAt).toBe(25);
    expect(getRpcPerformanceMetrics()).toMatchObject({
      logicalRequests: 20,
      maxQueueWaitMs: 0,
      requestDurationMs: 25,
      transports: 1,
    });
  });
  it('falls back to individual reads when an RPC endpoint rejects batches', async () => {
    const send = vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (p) => {
      if (Array.isArray(p)) throw { code: -32600, message: 'Batch requests are not supported' };
      return [{ jsonrpc: '2.0', id: p.id, result: 'ok' }];
    });
    const result = provider({ minRequestIntervalMs: 0 })._send([
      payload(1),
      { ...payload(2), params: ['other'] },
    ]);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toHaveLength(2);
    expect(send).toHaveBeenCalledTimes(3);
  });
  it.each([
    { code: -32005, message: 'Too Many Requests' },
    { jsonrpc: '2.0', id: null, error: { code: -32005, message: 'Too Many Requests' } },
  ])('recovers uncorrelated batch errors using individual reads: %j', async (failure) => {
    const send = vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (input) => {
      if (Array.isArray(input)) return [failure] as any;
      return [{ jsonrpc: '2.0', id: input.id, result: `value-${input.id}` }];
    });
    const p = provider();
    const first = p._send([payload(1), { ...payload(2), params: ['other'] }]);
    await vi.runAllTimersAsync();
    expect((await first).map((r) => [r.id, r.result])).toEqual([
      [1, 'value-1'],
      [2, 'value-2'],
    ]);
    const next = p._send([payload(3), { ...payload(4), params: ['next'] }]);
    await vi.runAllTimersAsync();
    await next;
    expect(send.mock.calls.filter(([input]) => Array.isArray(input))).toHaveLength(1);
    expect(send.mock.calls.some(([input]) => Array.isArray(input) && !input.length)).toBe(false);
    expect(getRpcPerformanceMetrics().batchFallbacks).toBe(1);
  });
  it('normalizes and retries a bare single-request rate limit error', async () => {
    const send = vi
      .spyOn(JsonRpcProvider.prototype, '_send')
      .mockResolvedValueOnce([{ code: -32005, message: 'Too Many Requests' }] as any)
      .mockResolvedValueOnce([{ jsonrpc: '2.0', id: 1, result: 'ok' }]);
    const result = provider()._send(payload(1));
    await vi.runAllTimersAsync();
    expect(await result).toEqual([{ jsonrpc: '2.0', id: 1, result: 'ok' }]);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('recovers only omitted batch results without assigning values by position', async () => {
    const send = vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (input) => {
      if (Array.isArray(input)) return [{ jsonrpc: '2.0', id: 2, result: 'second' }];
      return [{ jsonrpc: '2.0', id: input.id, result: 'first' }];
    });
    const result = provider()._send([payload(1), { ...payload(2), params: ['other'] }]);
    await vi.runAllTimersAsync();
    expect((await result).map((r) => r.result)).toEqual(['first', 'second']);
    expect(send.mock.calls[1][0]).toMatchObject({ id: 1 });
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('never retries malformed transaction responses', async () => {
    const send = vi
      .spyOn(JsonRpcProvider.prototype, '_send')
      .mockResolvedValue([{ code: -32005, message: 'Too Many Requests' }] as any);
    const result = provider()._send(payload(1, 'eth_sendRawTransaction'));
    await vi.runAllTimersAsync();
    await result;
    expect(send).toHaveBeenCalledTimes(1);
    expect(getRpcPerformanceMetrics().batchFallbacks).toBe(0);
  });
  it('reserves capacity for normal reads while bulk log reads are queued', async () => {
    let releaseLog!: () => void;
    const firstLog = new Promise<void>((resolve) => {
      releaseLog = resolve;
    });
    const methods: string[] = [];
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (p) => {
      const entry = p as JsonRpcPayload;
      methods.push(entry.method);
      if (
        entry.method === 'eth_getLogs' &&
        methods.filter((method) => method === entry.method).length === 1
      )
        await firstLog;
      return [{ jsonrpc: '2.0', id: entry.id, result: 'ok' }];
    });
    const p = provider({ bulkConcurrency: 1, concurrency: 2, minRequestIntervalMs: 0 });
    const first = p._send({ ...payload(1, 'eth_getLogs'), params: ['first'] });
    const second = p._send({ ...payload(2, 'eth_getLogs'), params: ['second'] });
    const auth = p._send({ ...payload(3), params: ['authorization'] });
    await vi.advanceTimersByTimeAsync(0);
    expect(methods).toEqual(['eth_getLogs', 'eth_call']);
    releaseLog();
    await vi.runAllTimersAsync();
    await Promise.all([first, second, auth]);
  });
  it('paces costly log queries separately from ordinary reads', async () => {
    const times: number[] = [];
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (input) => {
      const entry = input as JsonRpcPayload;
      times.push(Date.now());
      return [{ jsonrpc: '2.0', id: entry.id, result: [] }];
    });
    const p = provider({
      concurrency: 1,
      bulkConcurrency: 1,
      minRequestIntervalMs: 10,
      bulkMinRequestIntervalMs: 1000,
    });
    const reads = [
      p._send({ ...payload(1, 'eth_getLogs'), params: ['first'] }),
      p._send({ ...payload(2, 'eth_getLogs'), params: ['second'] }),
    ];
    await vi.runAllTimersAsync();
    await Promise.all(reads);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(1000);
  });

  it('does not retry -32603 internal errors or -32603 reverts inside a single endpoint', async () => {
    const spy = vi
      .spyOn(JsonRpcProvider.prototype, '_send')
      .mockResolvedValueOnce([
        { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Internal error' } } as any,
      ])
      .mockResolvedValueOnce([
        {
          jsonrpc: '2.0',
          id: 2,
          error: { code: -32603, message: 'execution reverted', data: '0x08c379a0deadbeef' },
        } as any,
      ]);
    const p = provider({ maxRetries: 1, retryBaseDelayMs: 100 });
    const internal = p._send(payload(1));
    await vi.runAllTimersAsync();
    expect(await internal).toEqual([
      { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Internal error' } },
    ]);

    const reverted = p._send(payload(2));
    await vi.runAllTimersAsync();
    expect(await reverted).toEqual([
      {
        jsonrpc: '2.0',
        id: 2,
        error: { code: -32603, message: 'execution reverted', data: '0x08c379a0deadbeef' },
      },
    ]);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('disables batching and falls back to individual reads when a batch returns -32603', async () => {
    const sent: Array<JsonRpcPayload | JsonRpcPayload[]> = [];
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (input) => {
      sent.push(input);
      if (Array.isArray(input)) {
        return input.map((entry) => ({
          jsonrpc: '2.0',
          id: entry.id,
          error: { code: -32603, message: 'Internal error' },
        })) as any;
      }
      return [{ jsonrpc: '2.0', id: input.id, result: '0x7' }];
    });
    const p = provider({ batchMaxCount: 10, maxRetries: 0 });
    const reads = p._send([
      { ...payload(1), params: ['a'] },
      { ...payload(2), params: ['b'] },
    ]);
    await vi.runAllTimersAsync();
    expect(await reads).toEqual([
      { jsonrpc: '2.0', id: 1, result: '0x7' },
      { jsonrpc: '2.0', id: 2, result: '0x7' },
    ]);
    expect(sent.filter(Array.isArray)).toHaveLength(1);
    expect(sent.filter((item) => !Array.isArray(item))).toHaveLength(2);
    expect(getRpcPerformanceMetrics().batchFallbacks).toBe(1);
  });
});

describe('Multi-RPC routing', () => {
  const created: MultiRpcProvider[] = [];
  const configuration: RpcTransportConfiguration = {
    batchMaxCount: 10,
    batchStallTimeMs: 0,
    bulkConcurrency: 1,
    concurrency: 4,
    maxRetries: 1,
    minRequestIntervalMs: 0,
    bulkMinRequestIntervalMs: 0,
    retryBaseDelayMs: 1,
    requestTimeoutMs: 1_000,
  };
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    resetRpcPerformanceMetrics();
    vi.stubEnv('CHAIN_EVENT_CONFIRMATIONS', '0');
    vi.stubEnv('RPC_ENDPOINT_COOLDOWN_MS', '1000');
  });
  afterEach(() => {
    created.forEach((provider) => provider.destroy());
    created.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });
  function pool(logs = false) {
    const provider = new MultiRpcProvider(
      {
        primary: 'http://primary.invalid',
        secondary: 'http://secondary.invalid',
        logsPrimary: logs ? 'http://logs.invalid' : undefined,
        logsFallback: logs ? 'http://logs-fallback.invalid' : undefined,
        multi: true,
      },
      11155111,
      configuration,
    );
    created.push(provider);
    return provider;
  }
  const startupAddress = '0x1000000000000000000000000000000000000001';
  function startupMocks(failure?: (label: string, method: string) => unknown) {
    const send = vi
      .spyOn(ApiRpcProvider.prototype, 'send')
      .mockImplementation(async function (method) {
        const error = failure?.(this.endpointLabel, method);
        if (error) throw error;
        return method === 'eth_chainId' ? '0xaa36a7' : method === 'eth_blockNumber' ? '0x64' : [];
      });
    vi.spyOn(ApiRpcProvider.prototype, 'getCode').mockResolvedValue('0x1234');
    return send;
  }

  it('reports log authentication and fallback rate limits without leaking nested secrets', async () => {
    const secret = 'DO_NOT_LOG_THIS_KEY';
    startupMocks((label, method) =>
      method === 'eth_getLogs'
        ? {
            code: 'SERVER_ERROR',
            message: `https://rpc.example/${secret}`,
            request: { headers: { Authorization: `Bearer ${secret}` } },
            info: {
              responseStatus:
                label === 'logs-primary' ? '401 Unauthorized' : '429 Too Many Requests',
              error: { code: label === 'logs-primary' ? -32600 : -32005, message: secret },
            },
          }
        : undefined,
    );
    await expect(pool(true).validate([startupAddress])).rejects.toThrow('RPC_LOG_STARTUP_FAILED');
    expect(console.error).toHaveBeenCalledWith(
      '[rpc-startup-validation]',
      expect.objectContaining({
        endpoint: 'logs-primary',
        operation: 'eth_getLogs',
        category: 'authentication',
        errorCode: 'SERVER_ERROR',
        rpcCode: -32600,
        httpStatus: 401,
      }),
    );
    expect(console.error).toHaveBeenCalledWith(
      '[rpc-startup-validation]',
      expect.objectContaining({
        endpoint: 'logs-fallback',
        operation: 'eth_getLogs',
        category: 'rate-limit',
        httpStatus: 429,
      }),
    );
    const output = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(output).not.toContain(secret);
    expect(output).not.toContain('https://');
    expect(output).not.toContain('Authorization');
  });

  it('reports a log range limit separately from rate limiting, including RPC code -32005', async () => {
    startupMocks((_label, method) =>
      method === 'eth_getLogs' ? { code: -32005, message: 'block range exceeds limit' } : undefined,
    );
    await expect(pool(true).validate([startupAddress])).rejects.toThrow('RPC_LOG_STARTUP_FAILED');
    expect(console.error).toHaveBeenCalledWith(
      '[rpc-startup-validation]',
      expect.objectContaining({
        endpoint: 'logs-primary',
        operation: 'eth_getLogs',
        category: 'range-limit',
        rpcCode: -32005,
      }),
    );
  });

  it('omits arbitrary error codes, private messages and raw nested objects', async () => {
    const error: Record<string, unknown> = {
      code: 'PRIVATE_KEY_DO_NOT_LOG',
      message: 'private information',
      error: { code: 'BAD_DATA' },
    };
    startupMocks((_label, method) => (method === 'eth_chainId' ? error : undefined));
    await expect(pool().validate()).rejects.toThrow('RPC_STARTUP_FAILED');
    expect(console.error).toHaveBeenCalledWith(
      '[rpc-startup-validation]',
      expect.objectContaining({
        endpoint: 'primary',
        operation: 'chain-id',
        category: 'invalid-response',
        errorCode: 'BAD_DATA',
      }),
    );
    const output = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(output).not.toContain('PRIVATE_KEY');
    expect(output).not.toContain('private information');
  });

  it('starts with a valid dedicated log fallback even if logs-primary fails', async () => {
    const send = startupMocks((label, method) =>
      label === 'logs-primary' && method === 'eth_getLogs' ? { code: 'TIMEOUT' } : undefined,
    );
    await pool(true).validate([startupAddress]);
    expect(
      send.mock.contexts.filter(
        (endpoint, index) =>
          endpoint.endpointLabel === 'logs-fallback' && send.mock.calls[index][0] === 'eth_getLogs',
      ),
    ).toHaveLength(1);
    expect(console.error).toHaveBeenCalledWith(
      '[rpc-startup-validation]',
      expect.objectContaining({
        endpoint: 'logs-primary',
        operation: 'eth_getLogs',
        category: 'timeout',
      }),
    );
  });

  it('does not silently use ordinary providers when both dedicated log endpoints fail', async () => {
    const send = startupMocks((_label, method) =>
      method === 'eth_getLogs' ? { code: 'ECONNRESET' } : undefined,
    );
    await expect(pool(true).validate([startupAddress])).rejects.toThrow('RPC_LOG_STARTUP_FAILED');
    const logLabels = send.mock.contexts
      .filter((_endpoint, index) => send.mock.calls[index][0] === 'eth_getLogs')
      .map((endpoint) => endpoint.endpointLabel);
    expect(logLabels.sort()).toEqual(['logs-fallback', 'logs-primary']);
  });

  it('validates ordinary endpoints for logs when no dedicated log endpoint is configured', async () => {
    const send = startupMocks();
    await pool().validate([startupAddress]);
    const logLabels = send.mock.contexts
      .filter((_endpoint, index) => send.mock.calls[index][0] === 'eth_getLogs')
      .map((endpoint) => endpoint.endpointLabel);
    expect(logLabels.sort()).toEqual(['primary', 'secondary']);
  });

  it('identifies missing contract bytecode with its public address', async () => {
    startupMocks();
    vi.mocked(ApiRpcProvider.prototype.getCode).mockResolvedValue('0x');
    await expect(pool(true).validate([startupAddress])).rejects.toThrow('RPC_STARTUP_FAILED');
    expect(console.error).toHaveBeenCalledWith(
      '[rpc-startup-validation]',
      expect.objectContaining({
        endpoint: 'logs-primary',
        operation: 'contract-bytecode',
        category: 'missing-bytecode',
        contractAddress: startupAddress,
      }),
    );
  });

  it('distinguishes a failed block-number request from a failed chain-ID request', async () => {
    startupMocks((_label, method) =>
      method === 'eth_blockNumber'
        ? { cause: { code: 'ENOTFOUND', message: 'hidden private host' } }
        : undefined,
    );
    await expect(pool().validate()).rejects.toThrow('RPC_STARTUP_FAILED');
    expect(console.error).toHaveBeenCalledWith(
      '[rpc-startup-validation]',
      expect.objectContaining({
        endpoint: 'primary',
        operation: 'block-number',
        category: 'network',
        errorCode: 'ENOTFOUND',
      }),
    );
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('private host');
  });

  it('identifies a stale log provider without bypassing the five-block check', async () => {
    startupMocks();
    vi.mocked(ApiRpcProvider.prototype.send).mockImplementation(async function (method) {
      return method === 'eth_chainId'
        ? '0xaa36a7'
        : method === 'eth_blockNumber'
          ? this.endpointLabel.startsWith('logs-')
            ? '0x5e'
            : '0x64'
          : [];
    });
    await expect(pool(true).validate([startupAddress])).rejects.toThrow('RPC_LOG_STARTUP_FAILED');
    expect(console.error).toHaveBeenCalledWith(
      '[rpc-startup-validation]',
      expect.objectContaining({
        endpoint: 'logs-fallback',
        operation: 'stale-block',
        category: 'stale-block',
      }),
    );
  });
  const call = (id = 1, method = 'eth_getBalance'): JsonRpcPayload => ({
    jsonrpc: '2.0',
    id,
    method,
    params: ['0x0000000000000000000000000000000000000001', 'latest'],
  });
  it('uses the primary only when it succeeds', async () => {
    const labels: string[] = [];
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async function (input) {
      labels.push((this as ApiRpcProvider).endpointLabel);
      const entry = input as JsonRpcPayload;
      return [{ jsonrpc: '2.0', id: entry.id, result: '0x1' }];
    });
    const result = pool()._send(call());
    await vi.runAllTimersAsync();
    expect((await result)[0].result).toBe('0x1');
    expect(labels).toEqual(['primary']);
  });
  it('pins latest eth_call to a confirmed block only for page-load requests', async () => {
    vi.stubEnv('CHAIN_EVENT_CONFIRMATIONS', '2');
    const tags: unknown[] = [];
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async function (input) {
      const entries = (Array.isArray(input) ? input : [input]) as JsonRpcPayload[];
      return entries.map((entry) => {
        if (entry.method === 'eth_call') tags.push((entry.params as unknown[])[1]);
        return {
          jsonrpc: '2.0',
          id: entry.id,
          result: entry.method === 'eth_blockNumber' ? '0x64' : '0x01',
        };
      });
    });
    const provider = pool();
    const eth = () => [{ to: '0x0000000000000000000000000000000000000001', data: '0x' }, 'latest'];
    // Workflow read (no request context): must see the real latest state.
    const outside = provider.send('eth_call', eth());
    await vi.runAllTimersAsync();
    await outside;
    // Orders read: pinned to head (100) minus 2 confirmations.
    const inside = timeOrderRead(() => provider.send('eth_call', eth()));
    await vi.runAllTimersAsync();
    await inside;
    // Action request (POST): checks the newest state, so it is not pinned.
    const action = timeOrderRead(() => provider.send('eth_call', eth()), false);
    await vi.runAllTimersAsync();
    await action;
    expect(tags).toEqual(['latest', '0x62', 'latest']);
  });
  it('decides pinning per caller, not for whoever shares its queue or cache', async () => {
    vi.stubEnv('CHAIN_EVENT_CONFIRMATIONS', '2');
    const tags: unknown[] = [];
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async function (input) {
      const entries = (Array.isArray(input) ? input : [input]) as JsonRpcPayload[];
      return entries.map((entry) => {
        const [call, tag] = entry.params as [{ data?: string }, unknown];
        if (entry.method === 'eth_call') tags.push(`${call.data}@${tag}`);
        return {
          jsonrpc: '2.0',
          id: entry.id,
          result: entry.method === 'eth_blockNumber' ? '0x64' : '0x01',
        };
      });
    });
    const provider = pool();
    const call = (data: string) =>
      provider.call({ to: '0x0000000000000000000000000000000000000001', data });
    // Same tick: a page load and a role check inside the same request.
    const page = timeOrderRead(() =>
      Promise.all([call('0x01'), readsCurrentState(() => call('0x02'))]),
    );
    await vi.runAllTimersAsync();
    await page;
    // A role check inside a tip read, then the very call the page load made a moment ago.
    const tip = runTipRead(98, () => timeOrderRead(() => readsCurrentState(() => call('0x01'))));
    await vi.runAllTimersAsync();
    await tip;
    expect(tags.sort()).toEqual(['0x01@0x62', '0x01@latest', '0x02@latest']);
  });
  it('fails over immediately from a primary rate limit to the secondary', async () => {
    const labels: string[] = [];
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async function (input) {
      const label = (this as ApiRpcProvider).endpointLabel;
      labels.push(label);
      const entry = input as JsonRpcPayload;
      return label === 'primary'
        ? ([{ jsonrpc: '2.0', id: entry.id, error: { code: -32005, message: 'limit' } }] as any)
        : [{ jsonrpc: '2.0', id: entry.id, result: '0x2' }];
    });
    const result = pool()._send(call());
    await vi.runAllTimersAsync();
    expect((await result)[0].result).toBe('0x2');
    expect(labels).toEqual(['primary', 'secondary']);
    expect(getRpcPerformanceMetrics()).toMatchObject({ failovers: 1, circuitOpens: 1 });
  });
  it('restores an open circuit after one successful cooldown probe', async () => {
    let primaryBusinessCalls = 0;
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async function (input) {
      const label = (this as ApiRpcProvider).endpointLabel;
      const entries = Array.isArray(input) ? input : [input];
      return entries.map((entry) => {
        if (entry.method === 'eth_chainId')
          return { jsonrpc: '2.0', id: entry.id, result: '0xaa36a7' };
        if (entry.method === 'eth_blockNumber')
          return { jsonrpc: '2.0', id: entry.id, result: '0x64' };
        if (label === 'primary' && primaryBusinessCalls++ === 0)
          return { jsonrpc: '2.0', id: entry.id, error: { code: -32005, message: 'limit' } };
        return { jsonrpc: '2.0', id: entry.id, result: label === 'primary' ? '0x1' : '0x2' };
      }) as any;
    });
    const provider = pool();
    const first = provider._send(call(1));
    await vi.runAllTimersAsync();
    expect((await first)[0].result).toBe('0x2');
    await vi.advanceTimersByTimeAsync(1_000);
    const recovered = provider._send(call(2));
    await vi.runAllTimersAsync();
    expect((await recovered)[0].result).toBe('0x1');
    expect(getRpcPerformanceMetrics().endpoints.primary.health).toBe('healthy');
  });
  it('probes a primary that keeps rate-limiting less and less often', async () => {
    let primaryProbes = 0;
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async function (input) {
      const label = (this as ApiRpcProvider).endpointLabel;
      const entries = Array.isArray(input) ? input : [input];
      return entries.map((entry) => {
        if (label === 'primary') {
          if (entry.method === 'eth_blockNumber') primaryProbes += 1;
          return { jsonrpc: '2.0', id: entry.id, error: { code: 429, message: 'rate limit' } };
        }
        if (entry.method === 'eth_chainId')
          return { jsonrpc: '2.0', id: entry.id, result: '0xaa36a7' };
        if (entry.method === 'eth_blockNumber')
          return { jsonrpc: '2.0', id: entry.id, result: '0x64' };
        return { jsonrpc: '2.0', id: entry.id, result: '0x2' };
      }) as any;
    });
    const provider = pool();
    const read = async (id: number) => {
      const reply = provider._send(call(id));
      await vi.runAllTimersAsync();
      await reply;
    };
    await read(1);
    const afterFirst = primaryProbes;
    // Cooldown 1 s, then 2 s, then 4 s: after 7 s there must be far fewer probes than one per second.
    for (let second = 0; second < 7; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      await read(second + 2);
    }
    expect(primaryProbes - afterFirst).toBeLessThanOrEqual(3);
  });
  it('keeps backing off a primary whose probes pass but whose live reads are still rate limited', async () => {
    let primaryLiveReads = 0;
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async function (input) {
      const label = (this as ApiRpcProvider).endpointLabel;
      const entries = Array.isArray(input) ? input : [input];
      return entries.map((entry) => {
        if (entry.method === 'eth_chainId')
          return { jsonrpc: '2.0', id: entry.id, result: '0xaa36a7' };
        if (entry.method === 'eth_blockNumber')
          return { jsonrpc: '2.0', id: entry.id, result: '0x64' };
        if (label === 'primary') {
          primaryLiveReads += 1;
          return { jsonrpc: '2.0', id: entry.id, error: { code: 429, message: 'rate limit' } };
        }
        return { jsonrpc: '2.0', id: entry.id, result: '0x2' };
      }) as any;
    });
    const provider = pool();
    for (let second = 0; second < 8; second += 1) {
      const reply = provider._send(call(second + 1));
      await vi.runAllTimersAsync();
      expect((await reply)[0].result).toBe('0x2');
      await vi.advanceTimersByTimeAsync(1_000);
    }
    // Cooldown 1 s, 2 s, 4 s: a cheap passing probe must not reset the backoff to one live retry per second.
    expect(primaryLiveReads).toBeLessThanOrEqual(4);
  });
  it('does not fail over a valid Solidity revert', async () => {
    const labels: string[] = [];
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async function (input) {
      labels.push((this as ApiRpcProvider).endpointLabel);
      const entry = input as JsonRpcPayload;
      return [
        { jsonrpc: '2.0', id: entry.id, error: { code: 3, message: 'execution reverted' } },
      ] as any;
    });
    const result = pool()._send(call());
    await vi.runAllTimersAsync();
    expect((await result)[0]).toHaveProperty('error');
    expect(labels).toEqual(['primary']);
  });
  it('routes logs to the dedicated endpoint without ordinary-provider traffic', async () => {
    const labels: string[] = [];
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async function (input) {
      labels.push((this as ApiRpcProvider).endpointLabel);
      const entry = input as JsonRpcPayload;
      return [{ jsonrpc: '2.0', id: entry.id, result: [] }];
    });
    const result = pool(true)._send({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getLogs',
      params: [{ fromBlock: '0x1', toBlock: '0x2' }],
    });
    await vi.runAllTimersAsync();
    await result;
    expect(labels).toEqual(['logs-primary']);
  });
  it('returns log range limits for adaptive splitting without opening the provider circuit', async () => {
    const labels: string[] = [];
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async function (input) {
      labels.push((this as ApiRpcProvider).endpointLabel);
      const entry = input as JsonRpcPayload;
      const filter = (entry.params as any[])[0];
      return filter.toBlock === '0x1388'
        ? ([
            {
              jsonrpc: '2.0',
              id: entry.id,
              error: { code: -32005, message: 'block range exceeds limit' },
            },
          ] as any)
        : [{ jsonrpc: '2.0', id: entry.id, result: [] }];
    });
    const provider = pool(true);
    const request = (toBlock: string): JsonRpcPayload => ({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getLogs',
      params: [{ fromBlock: '0x1', toBlock }],
    });
    const large = provider._send(request('0x1388'));
    await vi.runAllTimersAsync();
    expect((await large)[0]).toHaveProperty('error');
    const small = provider._send(request('0xa'));
    await vi.runAllTimersAsync();
    expect((await small)[0].result).toEqual([]);
    expect(labels).toEqual(['logs-primary', 'logs-primary']);
    expect(getRpcPerformanceMetrics().circuitOpens).toBe(0);
  });
  it('splits the exact remaining log range for a smaller fallback and orders results', async () => {
    vi.stubEnv('CHAIN_EVENT_FALLBACK_PAGE_SIZE', '10');
    const ranges: Array<[string, string]> = [];
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async function (input) {
      const label = (this as ApiRpcProvider).endpointLabel;
      const entry = input as JsonRpcPayload;
      if (label === 'logs-primary')
        return [{ jsonrpc: '2.0', id: entry.id, error: { code: -32005, message: 'limit' } }] as any;
      const filter = (entry.params as any[])[0];
      ranges.push([filter.fromBlock, filter.toBlock]);
      return [
        {
          jsonrpc: '2.0',
          id: entry.id,
          result: [
            {
              blockNumber: filter.fromBlock,
              logIndex: '0x0',
              blockHash: `hash-${filter.fromBlock}`,
              transactionHash: `tx-${filter.fromBlock}`,
            },
          ],
        },
      ];
    });
    const result = pool(true)._send({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getLogs',
      params: [{ fromBlock: '0x1', toBlock: '0x19' }],
    });
    await vi.runAllTimersAsync();
    expect((await result)[0].result).toHaveLength(3);
    expect(ranges).toEqual([
      ['0x1', '0xa'],
      ['0xb', '0x14'],
      ['0x15', '0x19'],
    ]);
  });
  it('never fails over a transaction broadcast', async () => {
    const labels: string[] = [];
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async function (input) {
      labels.push((this as ApiRpcProvider).endpointLabel);
      const entry = input as JsonRpcPayload;
      return [{ jsonrpc: '2.0', id: entry.id, error: { code: -32005, message: 'limit' } }] as any;
    });
    const result = pool()._send(call(1, 'eth_sendRawTransaction'));
    await vi.runAllTimersAsync();
    await result;
    expect(labels).toEqual(['primary']);
  });
  it('rejects wrong-chain endpoints during startup validation without leaking URLs', async () => {
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async function (input) {
      const entries = Array.isArray(input) ? input : [input];
      return entries.map((entry) => ({
        jsonrpc: '2.0',
        id: entry.id,
        result:
          entry.method === 'eth_chainId'
            ? '0x1'
            : entry.method === 'eth_blockNumber'
              ? '0x64'
              : '0x1234',
      })) as any;
    });
    const validation = pool().validate();
    const rejected = expect(validation).rejects.toThrow('No usable ordinary-read provider');
    await vi.runAllTimersAsync();
    await rejected;
    expect(JSON.stringify(getRpcPerformanceMetrics())).not.toContain('primary.invalid');
    expect(console.error).toHaveBeenCalledWith(
      '[rpc-startup-validation]',
      expect.objectContaining({
        endpoint: 'primary',
        operation: 'chain-id',
        category: 'wrong-chain',
        errorCode: 'RPC_CHAIN_MISMATCH',
      }),
    );
  });

  it('fails over to the secondary endpoint on -32603 internal error', async () => {
    const labels: string[] = [];
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async function (input) {
      const label = (this as ApiRpcProvider).endpointLabel;
      labels.push(label);
      const entry = input as JsonRpcPayload;
      if (label === 'primary') {
        return [
          {
            jsonrpc: '2.0',
            id: entry.id,
            error: { code: -32603, message: 'Internal error' },
          } as any,
        ];
      }
      return [{ jsonrpc: '2.0', id: entry.id, result: '0x99' }];
    });
    const result = pool()._send(call(1));
    await vi.runAllTimersAsync();
    expect(await result).toEqual([{ jsonrpc: '2.0', id: 1, result: '0x99' }]);
    expect(labels).toEqual(['primary', 'secondary']);
    expect(getRpcPerformanceMetrics().circuitOpens).toBe(0);
  });

  it('falls back from a pinned confirmed-block eth_call to latest on -32603', async () => {
    const blockTags: string[] = [];
    const blockNumberIds: unknown[] = [];
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (input) => {
      const entry = input as JsonRpcPayload;
      if (entry.method === 'eth_blockNumber') {
        blockNumberIds.push(entry.id);
        return [{ jsonrpc: '2.0', id: entry.id, result: '0x64' }];
      }
      const tag = String((entry.params as unknown[])[1]);
      blockTags.push(tag);
      if (tag !== 'latest') {
        return [
          {
            jsonrpc: '2.0',
            id: entry.id,
            error: { code: -32603, message: 'Internal error' },
          } as any,
        ];
      }
      return [{ jsonrpc: '2.0', id: entry.id, result: '0xabc' }];
    });
    const result = timeOrderRead(() => pool().send('eth_call', call(1, 'eth_call').params!), true);
    await vi.runAllTimersAsync();
    expect((await result).result).toBe('0xabc');
    expect(blockTags).toEqual(['0x64', '0x64', 'latest']);
    expect(blockNumberIds.length).toBeGreaterThan(0);
    expect(
      blockNumberIds.every((id) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0),
    ).toBe(true);
  });

  it('shares one eth_blockNumber lookup inside the head cache window and retries after an empty reply', async () => {
    let lookups = 0;
    let empty = true;
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (input) => {
      const entry = input as JsonRpcPayload;
      lookups++;
      return empty
        ? [{ jsonrpc: '2.0', id: entry.id, error: { code: -32000, message: 'no head' } } as any]
        : [{ jsonrpc: '2.0', id: entry.id, result: '0x64' }];
    });
    const provider = pool() as unknown as { headBlock(): Promise<string | undefined> };
    const first = provider.headBlock();
    await vi.runAllTimersAsync();
    expect(await first).toBeUndefined();
    empty = false;
    const second = Promise.all([provider.headBlock(), provider.headBlock()]);
    await vi.runAllTimersAsync();
    expect(await second).toEqual(['0x64', '0x64']);
    const before = lookups;
    const third = provider.headBlock();
    await vi.runAllTimersAsync();
    expect(await third).toBe('0x64');
    expect(lookups).toBe(before); // served from the shared lookup
  });

  it('does not open a circuit lockout when only a single ordinary endpoint is configured', async () => {
    const single = new MultiRpcProvider(
      { primary: 'https://primary.invalid', logsPrimary: 'https://logs.invalid', multi: true },
      31337,
      { ...configuration, maxRetries: 0 },
    );
    created.push(single);
    let attempts = 0;
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (input) => {
      attempts++;
      const entry = input as JsonRpcPayload;
      if (attempts === 1) {
        return [
          {
            jsonrpc: '2.0',
            id: entry.id,
            error: { code: -32603, message: 'Internal error' },
          } as any,
        ];
      }
      return [{ jsonrpc: '2.0', id: entry.id, result: '0x55' }];
    });
    const first = single._send(call(1));
    await vi.runAllTimersAsync();
    expect((await first)[0]).toHaveProperty('error');
    const second = single._send(call(2));
    await vi.runAllTimersAsync();
    expect(await second).toEqual([{ jsonrpc: '2.0', id: 2, result: '0x55' }]);
    expect(getRpcPerformanceMetrics().circuitOpens).toBe(0);
  });

  it('probes the earliest-expiring endpoint when all ordinary circuits are open', async () => {
    const p = pool();
    let recover = false;
    vi.spyOn(JsonRpcProvider.prototype, '_send').mockImplementation(async (input) => {
      const entry = input as JsonRpcPayload;
      if (!recover) {
        return [{ jsonrpc: '2.0', id: entry.id, error: { code: 429, message: 'limit' } }] as any;
      }
      return [{ jsonrpc: '2.0', id: entry.id, result: '0x77' }];
    });
    const first = p._send(call(1));
    await vi.runAllTimersAsync();
    expect((await first)[0]).toHaveProperty('error');
    expect(getRpcPerformanceMetrics().circuitOpens).toBe(2);

    recover = true;
    const second = p._send(call(2));
    await vi.runAllTimersAsync();
    expect(await second).toEqual([{ jsonrpc: '2.0', id: 2, result: '0x77' }]);
    expect(getRpcPerformanceMetrics().endpoints.primary?.health).toBe('healthy');
  });
});
