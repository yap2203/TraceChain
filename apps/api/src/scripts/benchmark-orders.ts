/** Run in the API host's shell. Public eth_call/eth_getLogs only; no session or signer. */
import '../config/load-env.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  FetchRequest,
  Interface,
  JsonRpcProvider,
  ZeroAddress,
  getAddress,
  keccak256,
} from 'ethers';
import {
  ApiRpcProvider,
  getRpcPerformanceMetrics,
  rpcConfiguration,
} from '../modules/blockchain/rpc-provider.js';
import { countRead, measureRead, timeOrderRead } from '../modules/blockchain/read-timing.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
class BenchmarkInputError extends Error {}

export function percentile(values: number[], fraction: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length
    ? Math.round(sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] * 10) / 10
    : null;
}
function failureCode(error: unknown) {
  const code = (error as { code?: unknown })?.code;
  return typeof code === 'number' && Number.isSafeInteger(code)
    ? code
    : typeof code === 'string' &&
        [
          'CALL_EXCEPTION',
          'NETWORK_ERROR',
          'SERVER_ERROR',
          'TIMEOUT',
          'BAD_DATA',
          'UNKNOWN_ERROR',
        ].includes(code)
      ? code
      : 'BENCHMARK_FAILED';
}

export function benchmarkEndpoints(environment: NodeJS.ProcessEnv) {
  const found = new Map<string, { provider: string; source: string; url: string }>();
  for (const source of [
    'CHAIN_RPC_PRIMARY_URL',
    'CHAIN_RPC_URL',
    'CHAIN_RPC_SECONDARY_URL',
    'CHAIN_LOG_RPC_URL',
    'CHAIN_LOG_FALLBACK_URL',
    'CHAIN_RPC_EMERGENCY_URL',
  ]) {
    const url = environment[source]?.trim();
    if (!url) continue;
    const host = new URL(url).hostname;
    const provider =
      host === 'alchemy.com' || host.endsWith('.alchemy.com')
        ? 'alchemy'
        : host === 'infura.io' || host.endsWith('.infura.io')
          ? 'infura'
          : undefined;
    if (provider && !found.has(provider)) found.set(provider, { provider, source, url });
  }
  return [...found.values()];
}

export async function runOrderWorkload(
  provider: Pick<JsonRpcProvider, 'send'>,
  address: string,
  calls: { method: string; data: string; expected: string }[],
  blockTag: string,
) {
  return Promise.all(
    calls.map(async (call) => {
      try {
        const result = await provider.send('eth_call', [
          { to: address, data: call.data },
          blockTag,
        ]);
        return { method: call.method, ok: result === call.expected };
      } catch (error) {
        return { method: call.method, ok: false, code: failureCode(error) };
      }
    }),
  );
}

async function main() {
  const option = (name: string) => {
    const index = process.argv.indexOf(name);
    return index < 0 ? undefined : process.argv[index + 1];
  };
  const orderId = option('--order-id');
  const samples = Number(option('--samples') ?? 3);
  if (
    !orderId ||
    !/^0x[0-9a-f]{64}$/i.test(orderId) ||
    !Number.isInteger(samples) ||
    samples < 1 ||
    samples > 10
  )
    throw new BenchmarkInputError('Use --order-id <existing bytes32 order ID> --samples <1..10>.');
  const chainId = Number(process.env.CHAIN_ID);
  if (!Number.isSafeInteger(chainId) || chainId <= 0)
    throw new BenchmarkInputError('Configure CHAIN_ID.');
  const address = getAddress(process.env.SUPPLY_ORDERS_ADDRESS ?? '');
  const endpoints = benchmarkEndpoints(process.env);
  if (endpoints.length !== 2)
    throw new BenchmarkInputError(
      'Configure both Alchemy and Infura before comparing them. No settings were changed.',
    );
  const configuration = rpcConfiguration(chainId);
  const artifact = JSON.parse(
    readFileSync(
      new URL(
        '../../../../packages/contracts/artifacts/contracts/traceability/SupplyChainOrders.sol/SupplyChainOrders.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const abi = new Interface(artifact.abi);
  const direct = endpoints.map((entry) => {
    const request = new FetchRequest(entry.url);
    request.retryFunc = async () => false; // Raw latency must not include hidden ethers retries.
    request.timeout = configuration.requestTimeoutMs ?? 15_000;
    return new JsonRpcProvider(request, chainId, {
      staticNetwork: true,
      cacheTimeout: -1,
      batchMaxCount: 1,
    });
  });
  const report: unknown[] = [];
  try {
    // Fixed common block avoids comparing different chain states/provider heads.
    const heads: number[] = [];
    const usable = new Set<number>();
    for (let index = 0; index < direct.length; index++) {
      const provider = direct[index];
      try {
        if (BigInt(await provider.send('eth_chainId', [])) !== BigInt(chainId))
          throw new BenchmarkInputError('A benchmark endpoint is on the wrong chain.');
        await sleep(configuration.minRequestIntervalMs);
        const head = Number(BigInt(await provider.send('eth_blockNumber', [])));
        await sleep(configuration.minRequestIntervalMs);
        if ((await provider.getCode(address)) === '0x')
          throw new BenchmarkInputError('No code at the configured order registry.');
        heads.push(head);
        usable.add(index);
      } catch (error) {
        report.push({
          provider: endpoints[index].provider,
          source: endpoints[index].source,
          phase: 'setup',
          ok: false,
          code: failureCode(error),
          ...(error instanceof BenchmarkInputError ? { message: error.message } : {}),
        });
      }
    }
    if (!usable.size) {
      console.log(JSON.stringify({ benchmark: 'unavailable', providers: report }, null, 2));
      process.exitCode = 1;
      return;
    }
    const baseline = direct[[...usable][0]];
    const confirmations = Number(process.env.CHAIN_EVENT_CONFIRMATIONS ?? 2);
    if (!Number.isInteger(confirmations) || confirmations < 0 || confirmations > 1000)
      throw new BenchmarkInputError('CHAIN_EVENT_CONFIRMATIONS must be an integer from 0 to 1000.');
    const block = Math.max(0, Math.min(...heads) - confirmations);
    const blockTag = `0x${block.toString(16)}`;
    const orderData = abi.encodeFunctionData('getOrder', [orderId]);
    const baselineOrder = await baseline.send('eth_call', [
      { to: address, data: orderData },
      blockTag,
    ]);
    const order = abi.decodeFunctionResult('getOrder', baselineOrder)[0];
    if (getAddress(order.seller) === ZeroAddress)
      throw new BenchmarkInputError('Order does not exist at the benchmark block.');
    const definitions = [
      ['getOrder', [orderId]],
      ['getItem', [order.itemId]],
      ['requestDecision', [orderId]],
      ['approvedReceivedQuantity', [orderId]],
    ] as const;
    const calls: { method: string; data: string; expected: string }[] = [];
    for (const [method, args] of definitions) {
      await sleep(configuration.minRequestIntervalMs);
      const data = abi.encodeFunctionData(method, args);
      const expected = await baseline.send('eth_call', [{ to: address, data }, blockTag]);
      abi.decodeFunctionResult(method, expected); // Validate actual ABI responses without printing records.
      calls.push({ method, data, expected });
    }
    if (keccak256(calls[0].expected) !== keccak256(baselineOrder))
      throw new BenchmarkInputError('Benchmark state changed unexpectedly.');
    for (let index = 0; index < endpoints.length; index++) {
      if (!usable.has(index)) continue;
      const endpoint = endpoints[index];
      const latency: number[] = [];
      const rawFailures: (string | number)[] = [];
      raw: for (let sample = 0; sample < samples; sample++)
        for (const call of calls) {
          await sleep(configuration.minRequestIntervalMs);
          const started = performance.now();
          try {
            const result = await direct[index].send('eth_call', [
              { to: address, data: call.data },
              blockTag,
            ]);
            if (result !== call.expected) {
              rawFailures.push('RESPONSE_MISMATCH');
              break raw;
            }
          } catch (error) {
            rawFailures.push(failureCode(error));
            break raw; // Do not keep probing an unavailable or quota-exhausted endpoint.
          } finally {
            latency.push(performance.now() - started);
          }
        }
      const provider = new ApiRpcProvider(
        endpoint.url,
        chainId,
        {
          staticNetwork: true,
          cacheTimeout: -1,
          batchMaxCount: configuration.batchMaxCount,
          batchStallTime: configuration.batchStallTimeMs,
        },
        configuration,
      );
      provider.registerMulticallTarget(address);
      try {
        let stopProbing = rawFailures.length > 0;
        const rounds = [];
        for (let sample = 0; sample < samples && !stopProbing; sample++) {
          const before = getRpcPerformanceMetrics();
          const measured = await timeOrderRead(
            () => runOrderWorkload(provider, address, calls, blockTag),
            false,
          );
          const after = getRpcPerformanceMetrics();
          rounds.push({
            phase: sample === 0 ? 'first' : 'repeat',
            ...measured.measurements,
            results: measured.result,
            transports: after.transports - before.transports,
            rateLimitErrors: after.rateLimitErrors - before.rateLimitErrors,
            retries: after.retries - before.retries,
            multicallBatches: after.multicallBatches - before.multicallBatches,
            multicallReads: after.multicallReads - before.multicallReads,
            aggregationConfirmed:
              after.multicallBatches > before.multicallBatches &&
              after.multicallReads - before.multicallReads >= 2,
            deduplicated: after.deduplicatedRequests - before.deduplicatedRequests,
          });
          if (
            measured.result.some((result) => !result.ok) ||
            after.rateLimitErrors > before.rateLimitErrors
          ) {
            stopProbing = true;
            break;
          }
        }
        // Deliberately bounded 10-block scan; not deployment-to-head or the API event index.
        const event = abi.getEvent('OrderRequested')!;
        const scans = [];
        for (let sample = 0; sample < samples && !stopProbing; sample++) {
          const measured = await timeOrderRead(async () => {
            try {
              await measureRead('scans', async () => {
                countRead('scans');
                await provider.send('eth_getLogs', [
                  {
                    address,
                    topics: [event.topicHash],
                    fromBlock: `0x${Math.max(0, block - 9).toString(16)}`,
                    toBlock: blockTag,
                  },
                ]);
              });
              return { ok: true };
            } catch (error) {
              return { ok: false, code: failureCode(error) };
            }
          }, false);
          scans.push({ ...measured.measurements, ...measured.result });
          if (!measured.result.ok) break;
        }
        report.push({
          provider: endpoint.provider,
          source: endpoint.source,
          rawUnbatched: {
            requests: latency.length,
            medianMs: percentile(latency, 0.5),
            p95Ms: percentile(latency, 0.95),
            failures: rawFailures,
          },
          configuredOrderReads: rounds,
          tenBlockLogScans: scans,
        });
      } finally {
        provider.destroy();
      }
    }
    console.log(
      JSON.stringify(
        {
          benchmark: 'read-only-order-contracts',
          chainId,
          block,
          samples,
          configuration,
          note: 'Run in the deployed API shell. Queue includes configured pacing and concurrency waits; backoff is retry delay. RPC and scan durations overlap and must not be added. This is not authenticated HTTP API latency or a full historical event scan.',
          providers: report,
        },
        null,
        2,
      ),
    );
  } finally {
    direct.forEach((provider) => provider.destroy());
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.includes('--help')) {
    console.log(
      'Run in the deployed API shell: npm run benchmark:orders -- --order-id <existing bytes32 order ID> --samples 3. Requires configured Alchemy and Infura URLs. Public read-only contract calls; no sessions or keys in output.',
    );
  } else
    void main().catch((error: unknown) => {
      // Never print provider errors, URLs, environment values or decoded order data.
      console.error(
        JSON.stringify({
          benchmark: 'failed',
          code: failureCode(error),
          ...(error instanceof BenchmarkInputError ? { message: error.message } : {}),
          instruction:
            'Check both provider configurations, chain/deployment and an existing order ID; no settings changed.',
        }),
      );
      process.exitCode = 1;
    });
}
