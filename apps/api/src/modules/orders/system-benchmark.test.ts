import { CompanyRole } from '@tracechain/shared';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZeroAddress, ZeroHash, encodeBytes32String, id } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { OrdersService } from './orders.service.js';
import { clearReadModel, ReadModelGateway } from './read-model.js';
import { JsonProductionFlowRepository } from '../production-flow/production-flow.repository.js';
import type {
  CredentialContentStore,
  EncryptedCredentialPayload,
} from '../ssi/encrypted-credential.store.js';

function percentile(values: number[], fraction: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length
    ? Math.round(sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] * 10) / 10
    : 0;
}

async function setupBenchmarkFixture(orderCount: number) {
  const dir = await mkdtemp(join(tmpdir(), `tc-bench-${orderCount}-`));
  const key = randomBytes(32);
  const blobs = new Map<string, EncryptedCredentialPayload>();
  const envelopeCache = new Map<string, EncryptedCredentialPayload>();
  let ipfsDownloads = 0;
  let ipfsHits = 0;
  let decryptCount = 0;
  let seq = 0;

  const store: CredentialContentStore = {
    async encryptAndStore(serialized: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(serialized, 'utf8'), cipher.final()]);
      const payload: EncryptedCredentialPayload = {
        version: 1,
        algorithm: 'aes-256-gcm',
        iv: iv.toString('base64'),
        authTag: cipher.getAuthTag().toString('base64'),
        ciphertext: ciphertext.toString('base64'),
      };
      const cid = `QmBench${String(++seq).padStart(4, '0')}${'b'.repeat(35)}`.slice(0, 46);
      blobs.set(cid, payload);
      return { cid, payload };
    },
    async decrypt(payload: EncryptedCredentialPayload) {
      decryptCount++;
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(payload.authTag, 'base64'));
      return Buffer.concat([
        decipher.update(Buffer.from(payload.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    },
    async retrieveEnvelope(cid: string) {
      const clean = cid.replace(/^ipfs:\/\//, '');
      const cached = envelopeCache.get(clean);
      if (cached) {
        ipfsHits++;
        return cached;
      }
      ipfsDownloads++;
      const found = blobs.get(clean);
      if (!found) throw new Error(`Missing CID ${clean}`);
      envelopeCache.set(clean, found);
      return found;
    },
    async retrieveAndDecrypt(cid: string) {
      return this.decrypt(await this.retrieveEnvelope!(cid));
    },
  };

  const seller = '0x1000000000000000000000000000000000000001';
  const buyer = '0x2000000000000000000000000000000000000002';
  const distributor = '0x3000000000000000000000000000000000000003';
  const ordersAddress = '0x4000000000000000000000000000000000000004';
  const now = Math.floor(Date.now() / 1000);
  const batchId = id('bench-batch-1');
  const itemId = id('bench-item-1');

  const metaObj = {
    batchId: 'bench-batch-1',
    supplierWallet: seller,
    ingredientName: 'Benchmark Cocoa',
    category: 'Cocoa',
  };
  const metaCid = (await store.encryptAndStore(JSON.stringify({ metadata: metaObj }), batchId)).cid;
  const metaHash = `0x${createHash('sha256').update(JSON.stringify(metaObj)).digest('hex')}`;

  const detailsObj = { note: 'Bench order', requestOnly: true };
  const detailsStr = JSON.stringify(detailsObj);
  const detailsCid = (await store.encryptAndStore(detailsStr, 'details')).cid;
  const detailsHash = `0x${createHash('sha256').update(detailsStr).digest('hex')}`;

  let contractReads = 0;
  let eventQueries = 0;
  const resetMetrics = () => {
    contractReads = 0;
    eventQueries = 0;
    ipfsDownloads = 0;
    ipfsHits = 0;
    decryptCount = 0;
  };
  const readMetrics = () => ({
    contractReads,
    eventQueries,
    ipfsDownloads,
    ipfsHits,
    decryptCount,
  });

  resetMetrics();
  clearReadModel();

  const orderIds = Array.from({ length: orderCount }, (_, idx) => id(`bench-order-${idx}`));

  const gateway = {
    chainId: 31337,
    address: ordersAddress,
    events: vi.fn(async (contract: string, event: string) => {
      eventQueries++;
      if (contract === 'orders' && event === 'ItemListed') {
        return [{ itemId, seller, batchId, blockNumber: 1 }];
      }
      if (contract === 'orders' && event === 'OrderRequested') {
        return orderIds.map((orderId, idx) => ({
          orderId,
          buyer,
          seller,
          blockNumber: 10 + idx,
        }));
      }
      if (contract === 'ingredients' && event === 'IngredientBatchRegistered') {
        return [{ batchId, supplier: seller, blockHash: id('reg-block') }];
      }
      return [];
    }),
    read: vi.fn(async (contract: string, method: string, args: unknown[] = []): Promise<any> => {
      contractReads++;
      if (method === 'approvedReceiptPolicy') return 1;
      if (method === 'ingredientDeliveryPolicy') return 1;
      if (method === 'custodyPolicy') return 1;
      if (method === 'reviewPolicy') return 1;
      if (method === 'fulfilmentPolicy') return 2;
      if (method === 'productDeliveryPolicy') return 0;
      if (contract === 'orders' && method === 'getItem') {
        return {
          seller,
          kind: 1,
          unit: encodeBytes32String('kg'),
          active: true,
          metadataHash: metaHash,
          encryptedCid: metaCid,
        };
      }
      if (contract === 'orders' && method === 'getListing') {
        return { metadataHash: metaHash, encryptedCid: metaCid, archived: false };
      }
      if (contract === 'orders' && method === 'getOrder') {
        return {
          orderId: args[0],
          itemId,
          buyer,
          seller,
          requested: '10',
          allocated: '0',
          dispatched: '0',
          delivered: '0',
          unit: encodeBytes32String('kg'),
          receivingLocation: ZeroHash,
          proposedBatch: batchId,
          requestedAt: now - 600,
          expiresAt: now + 86400,
          status: 1,
          evidenceRequired: false,
          detailsHash,
          detailsCid,
        };
      }
      if (contract === 'orders' && method === 'requestedBatch') return batchId;
      if (contract === 'orders' && method === 'requestOnly') return true;
      if (contract === 'orders' && method === 'requestDecision') {
        return { status: 0, reasonHash: ZeroHash, decidedAt: 0, approvedAt: 0 };
      }
      if (contract === 'orders' && method === 'approvedReceivedQuantity') return '0';
      if (contract === 'orders' && method === 'getOrderEvidence') return [];
      if (contract === 'orders' && method === 'getOrderShipments') return [];
      if (contract === 'orders' && method === 'attachedCredentials') return ZeroHash;
      if (contract === 'ingredients' && method === 'getBatch') {
        return {
          supplier: seller,
          metadataHash: metaHash,
          encryptedCid: metaCid,
          credentialId: ZeroHash,
          totalQuantity: '1000',
          availableQuantity: '1000',
          unit: encodeBytes32String('kg'),
          producedAt: now - 3600,
          expiresAt: now + 86400 * 30,
          status: 1,
        };
      }
      if (contract === 'delivery' && method === 'custodyOrders') {
        return {
          positionId: ZeroHash,
          receivingLocation: ZeroHash,
          quantity: '0',
          dispatched: '0',
          received: '0',
        };
      }
      if (contract === 'delivery' && method === 'get') {
        return { stage: 0, distributor: ZeroAddress, arrangedAt: 0 };
      }
      if (contract === 'stakeholders' && method === 'getCompanyBranding') {
        return { contentHash: ZeroHash, encryptedCid: '', version: 0 };
      }
      return ZeroHash;
    }),
  };

  const repo = new JsonProductionFlowRepository(join(dir, 'production-flow.json'));
  // Seed 25 unrelated custody-offer records in the local transfer journal to test scan avoidance.
  for (let i = 0; i < 25; i++) {
    await repo.savePrivate('transfers', {
      id: id(`unrelated-${i}`),
      owner: '0x9999999999999999999999999999999999999999',
      recordType: 'custody-offer',
      participants: ['0x9999999999999999999999999999999999999999', distributor],
      cid: `QmUnrel${i}`,
      contentHash: id(`unrel-hash-${i}`),
      payload: {
        version: 1,
        algorithm: 'aes-256-gcm',
        iv: 'iv',
        authTag: 'tag',
        ciphertext: 'ct',
      },
    });
  }

  const service = new OrdersService(
    {
      getSession: async () => ({
        authenticated: true,
        authorizationReady: true,
        walletAddress: buyer,
        address: buyer,
        role: CompanyRole.MANUFACTURER,
        sessionId: 's',
      }),
    } as any,
    new ReadModelGateway({ ...(gateway as any), syncEvents: async () => undefined }),
    store,
    repo,
    undefined,
    undefined,
    {
      resolveMany: async () => [],
      list: async () => [],
    } as any,
  );

  return { dir, service, orderIds, resetMetrics, readMetrics };
}

describe('Whole-system cold/warm and growing-history API benchmark', () => {
  it.each([20, 100, 1000])(
    'measures cold/warm latency, RPC reads, IPFS cache hits, and memory for %i orders',
    async (orderCount) => {
      const { dir, service, resetMetrics, readMetrics } = await setupBenchmarkFixture(orderCount);
      try {
        const coldStart = performance.now();
        await service.state('s');
        const coldMs = Math.round((performance.now() - coldStart) * 10) / 10;
        const coldMetrics = readMetrics();

        const warmSamples: number[] = [];
        for (let i = 0; i < 5; i++) {
          resetMetrics();
          const t0 = performance.now();
          await service.state('s');
          warmSamples.push(performance.now() - t0);
        }
        const warmMetrics = readMetrics();

        const mem = process.memoryUsage();
        console.info(
          JSON.stringify({
            benchmark: 'system-orders-state',
            orderCount,
            coldMs,
            coldMetrics,
            warmP50Ms: percentile(warmSamples, 0.5),
            warmP95Ms: percentile(warmSamples, 0.95),
            warmMetrics,
            heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
            rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
          }),
        );

        expect(coldMetrics.ipfsDownloads).toBeLessThanOrEqual(2);
        expect(warmMetrics.contractReads).toBe(0);
        expect(warmMetrics.ipfsDownloads).toBe(0);
        // A repeat read inside the snapshot window decrypts and downloads nothing.
        expect(warmMetrics.ipfsHits).toBe(0);
        expect(warmMetrics.decryptCount).toBe(0);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it('measures cold/warm latency, RPC reads, IPFS cache hits, and memory across dashboard, browse, shipments, and order-detail endpoints for 40 orders', async () => {
    const orderCount = 40;
    const { dir, service, orderIds, resetMetrics, readMetrics } =
      await setupBenchmarkFixture(orderCount);
    try {
      const endpoints: Array<{ name: string; run: () => Promise<unknown> }> = [
        { name: 'actionCounts', run: () => service.actionCounts('s') },
        { name: 'browse', run: () => service.state('s', 'browse') },
        { name: 'shipment-workspace', run: () => service.state('s', 'shipment-workspace') },
        { name: 'order-detail', run: () => service.state('s', undefined, orderIds[0]) },
      ];

      for (const endpoint of endpoints) {
        resetMetrics();
        const coldStart = performance.now();
        await endpoint.run();
        const coldMs = Math.round((performance.now() - coldStart) * 10) / 10;
        const coldMetrics = readMetrics();

        const warmSamples: number[] = [];
        for (let i = 0; i < 5; i++) {
          resetMetrics();
          const t0 = performance.now();
          await endpoint.run();
          warmSamples.push(performance.now() - t0);
        }
        const warmMetrics = readMetrics();
        const mem = process.memoryUsage();

        console.info(
          JSON.stringify({
            benchmark: 'system-endpoint-breakdown',
            endpoint: endpoint.name,
            orderCount,
            coldMs,
            coldMetrics,
            warmP50Ms: percentile(warmSamples, 0.5),
            warmP95Ms: percentile(warmSamples, 0.95),
            warmMetrics,
            heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
            rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
          }),
        );

        expect(warmMetrics.ipfsDownloads).toBe(0);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
