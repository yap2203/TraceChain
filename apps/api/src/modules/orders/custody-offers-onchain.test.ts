import { logisticsActionSchema } from './logistics.schema.js';
import { CompanyRole } from '@tracechain/shared';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZeroHash, encodeBytes32String, id } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { CustodyOffers } from './custody-offers.js';
import { OrdersService } from './orders.service.js';
import { JsonProductionFlowRepository } from '../production-flow/production-flow.repository.js';
import type {
  CredentialContentStore,
  EncryptedCredentialPayload,
} from '../ssi/encrypted-credential.store.js';

const sender = '0x1000000000000000000000000000000000000001';
const distributor = '0x2000000000000000000000000000000000000002';
const stranger = '0x3000000000000000000000000000000000000003';
const ordersAddress = '0x4000000000000000000000000000000000000004';
const batchId = id('batch-onchain-1');
const fromLoc = id('loc-sender');
const toLoc = id('loc-warehouse');
const metadataHash = id('batch-meta');
const regBlockHash = id('reg-block');

function createIpfsStore(): CredentialContentStore & {
  blobs: Map<string, EncryptedCredentialPayload>;
} {
  const key = randomBytes(32);
  const blobs = new Map<string, EncryptedCredentialPayload>();
  let seq = 0;
  return {
    blobs,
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
      const cid = `QmTestCid${++seq}${'a'.repeat(36)}`.slice(0, 46);
      blobs.set(cid, payload);
      return { cid, payload };
    },
    async decrypt(payload: EncryptedCredentialPayload) {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(payload.authTag, 'base64'));
      return Buffer.concat([
        decipher.update(Buffer.from(payload.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    },
    async retrieveAndDecrypt(cid: string) {
      const payload = blobs.get(cid);
      if (!payload) throw new Error('CID not found');
      return this.decrypt(payload);
    },
  };
}

describe('On-chain CustodyOffers & Direct Delivery removal', () => {
  it('survives wiping local storage and reconstructs offers for both sender and distributor', async () => {
    const dir1 = await mkdtemp(join(tmpdir(), 'tc-offers-1-'));
    const dir2 = await mkdtemp(join(tmpdir(), 'tc-offers-2-'));
    const store = createIpfsStore();
    const chainOffers = new Map<string, Record<string, unknown>>();
    const createdEvents: Array<Record<string, unknown>> = [];
    let currentSession: { address: string; role: string } = {
      address: sender,
      role: CompanyRole.MANUFACTURER,
    };

    const gateway = {
      chainId: 31337,
      address: ordersAddress,
      hasContract: (name: string) => name === 'custodyOffers',
      events: vi.fn(async (contract: string, event: string) => {
        if (contract === 'custodyOffers' && event === 'CustodyOfferCreated') return createdEvents;
        if (contract === 'products' && event === 'ProductCreated')
          return [{ productBatchId: batchId, blockHash: regBlockHash }];
        return [];
      }),
      read: vi.fn(async (contract: string, method: string, args: unknown[] = []) => {
        if (contract === 'custodyOffers' && method === 'getOffer') {
          return (
            chainOffers.get(String(args[0]).toLowerCase()) ?? {
              status: '0',
            }
          );
        }
        if (contract === 'products' && method === 'getProduct') {
          return {
            manufacturer: sender,
            metadataHash,
            totalQuantity: '100',
            unit: encodeBytes32String('each'),
            expiresAt: String(Math.floor(Date.now() / 1000) + 86400),
            status: '1',
          };
        }
        if (contract === 'products' && method === 'productionLocation') return fromLoc;
        if (contract === 'custody') {
          if (method === 'getInventory') return { available: '100', reserved: '0' };
          if (method === 'locationTracked') return false;
          if (method === 'locationStock') return '100';
        }
        if (contract === 'stakeholders' && method === 'isAuthorized') return true;
        if (contract === 'delivery' && method === 'warehouses') return { distributor };
        if (contract === 'orders' && method === 'locationOwner')
          return args[0] === fromLoc ? sender : distributor;
        return {};
      }),
      prepare: vi.fn(async (_actor: string, contract: string, method: string, args: unknown[]) => {
        if (contract === 'custodyOffers' && method === 'createOffer') {
          const [offerId, kind, batch, dist, qty, fLoc, tLoc, exp, detailsHash, cid] = args;
          chainOffers.set(String(offerId).toLowerCase(), {
            sender,
            distributor: dist,
            kind,
            batchId: batch,
            quantity: qty,
            fromLocation: fLoc,
            toLocation: tLoc,
            expiresAt: exp,
            pickupAt: '0',
            expectedAt: '0',
            status: '1',
            shipmentId: ZeroHash,
            detailsHash,
            encryptedCid: cid,
          });
          createdEvents.push({ offerId, sender, distributor: dist });
        } else if (contract === 'custodyOffers' && method === 'scheduleOffer') {
          const [offerId, pickupAt, expectedAt, detailsHash, cid] = args;
          const existing = chainOffers.get(String(offerId).toLowerCase())!;
          chainOffers.set(String(offerId).toLowerCase(), {
            ...existing,
            pickupAt,
            expectedAt,
            status: '3',
            detailsHash,
            encryptedCid: cid,
          });
        }
        return { to: ordersAddress, data: '0x1234', chainId: 31337, value: '0x0' };
      }),
      encode: vi.fn(),
    };

    try {
      const offers1 = new CustodyOffers({
        gateway: gateway as any,
        repository: new JsonProductionFlowRepository(join(dir1, 'production-flow.json')),
        store,
        session: async () => currentSession,
        prepare: vi.fn(),
        proofCheck: vi.fn(),
      });

      const created = await offers1.create('s1', {
        operationId: '00000000-0000-4000-8000-000000000011',
        kind: 2,
        batchId,
        quantity: '20',
        fromLocation: fromLoc,
        toLocation: toLoc,
        distributor,
        expiresAt: Math.floor(Date.now() / 1000) + 7200,
      });
      expect(created.transaction).toBeTruthy();

      currentSession = { address: distributor, role: CompanyRole.DISTRIBUTOR };
      const now = Math.floor(Date.now() / 1000);
      const scheduled = await offers1.act('s2', created.offer.offerId, {
        action: 'accept',
        pickupAt: now + 600,
        expectedAt: now + 1800,
        vehicle: 'TRK-99',
      });
      expect(scheduled.transaction).toBeTruthy();
      await expect(stat(join(dir1, 'production-flow.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });

      // Simulate Render container restart with a completely empty local data directory.
      const offers2 = new CustodyOffers({
        gateway: gateway as any,
        repository: new JsonProductionFlowRepository(join(dir2, 'production-flow.json')),
        store,
        session: async () => currentSession,
        prepare: vi.fn(),
        proofCheck: vi.fn(),
      });

      const distList = await offers2.list('s2');
      expect(distList.offers).toHaveLength(1);
      expect(distList.offers[0].status).toBe('SCHEDULED');
      expect(distList.offers[0].vehicle).toBe('TRK-99');

      currentSession = { address: sender, role: CompanyRole.MANUFACTURER };
      const senderList = await offers2.list('s1');
      expect(senderList.offers).toHaveLength(1);
      expect(senderList.offers[0].status).toBe('SCHEDULED');
      expect(senderList.offers[0].vehicle).toBe('TRK-99');

      // Unauthorized third party sees nothing and cannot get the offer.
      currentSession = { address: stranger, role: CompanyRole.RETAILER };
      expect((await offers2.list('s3')).offers).toHaveLength(0);
      await expect(offers2.get('s3', created.offer.offerId)).rejects.toThrow(
        'This custody request is not available to your company.',
      );

      // Tampered IPFS detailsHash is isolated in list() and fails closed on direct get()/act().
      const existing = chainOffers.get(created.offer.offerId.toLowerCase())!;
      chainOffers.set(created.offer.offerId.toLowerCase(), {
        ...existing,
        detailsHash: `0x${createHash('sha256').update('tampered').digest('hex')}`,
      });
      currentSession = { address: distributor, role: CompanyRole.DISTRIBUTOR };
      const tamperedList = await offers2.list('s2');
      expect(tamperedList.offers).toHaveLength(0);
      expect(tamperedList.unavailableOffers).toEqual([
        {
          offerId: created.offer.offerId,
          code: 'OFFER_UNAVAILABLE',
          reason: 'Custody request data failed its integrity check.',
        },
      ]);
      await expect(offers2.get('s2', created.offer.offerId)).rejects.toThrow(
        'Custody request data failed its integrity check.',
      );

      // Conflicting fixed on-chain fields (e.g. quantity) are isolated in list() and fail closed on get()/act().
      chainOffers.set(created.offer.offerId.toLowerCase(), {
        ...existing,
        quantity: '999',
      });
      const conflictList = await offers2.list('s2');
      expect(conflictList.offers).toHaveLength(0);
      expect(conflictList.unavailableOffers).toEqual([
        {
          offerId: created.offer.offerId,
          code: 'OFFER_UNAVAILABLE',
          reason: 'Custody request data conflicts with on-chain offer terms.',
        },
      ]);
      await expect(offers2.get('s2', created.offer.offerId)).rejects.toThrow(
        'Custody request data conflicts with on-chain offer terms.',
      );
      await expect(offers2.act('s2', created.offer.offerId, { action: 'reject' })).rejects.toThrow(
        'Custody request data conflicts with on-chain offer terms.',
      );

      // prepareLinkShipment prepares linkShipment tx when status is Scheduled and unlinked.
      chainOffers.set(created.offer.offerId.toLowerCase(), existing);
      const linkPrepared = await offers2.prepareLinkShipment(
        's2',
        created.offer.offerId,
        id('shipment-1'),
      );
      expect(linkPrepared.linked).toBe(false);
      expect(linkPrepared.transaction).toBeTruthy();

      // Once linked on-chain, prepareLinkShipment is idempotent.
      chainOffers.set(created.offer.offerId.toLowerCase(), {
        ...existing,
        status: 6,
        shipmentId: id('shipment-1'),
      });
      const alreadyLinked = await offers2.prepareLinkShipment(
        's2',
        created.offer.offerId,
        id('shipment-1'),
      );
      expect(alreadyLinked.linked).toBe(true);
      expect(alreadyLinked.transaction).toBeUndefined();
    } finally {
      await rm(dir1, { recursive: true, force: true });
      await rm(dir2, { recursive: true, force: true });
    }
  });

  it('excludes both retired Product fulfilment actions from the public schema', () => {
    for (const action of ['product-order-select', 'product-order-respond']) {
      expect(
        logisticsActionSchema.safeParse({
          action,
          operationId: '00000000-0000-4000-8000-000000000099',
          orderId: id('order-1'),
          mode: 1,
          distributor,
          fromLocation: fromLoc,
          toLocation: toLoc,
        }).success,
      ).toBe(false);
    }
  });

  it('keeps valid offers visible when other offers have missing pins, invalid hashes, or term conflicts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-offers-isolated-'));
    const store = createIpfsStore();
    const chainOffers = new Map<string, Record<string, unknown>>();
    const createdEvents: Array<Record<string, unknown>> = [];
    const exp = Math.floor(Date.now() / 1000) + 7200;

    const gateway = {
      chainId: 31337,
      address: ordersAddress,
      hasContract: (name: string) => name === 'custodyOffers',
      events: vi.fn(async (contract: string, event: string) => {
        if (contract === 'custodyOffers' && event === 'CustodyOfferCreated') return createdEvents;
        if (contract === 'products' && event === 'ProductCreated')
          return [{ productBatchId: batchId, blockHash: regBlockHash }];
        return [];
      }),
      read: vi.fn(async (contract: string, method: string, args: unknown[] = []) => {
        if (contract === 'custodyOffers' && method === 'getOffer') {
          return chainOffers.get(String(args[0]).toLowerCase()) ?? { status: '0' };
        }
        if (contract === 'products' && method === 'getProduct') {
          return {
            manufacturer: sender,
            metadataHash,
            totalQuantity: '100',
            unit: encodeBytes32String('each'),
            expiresAt: String(exp),
            status: '1',
          };
        }
        if (contract === 'products' && method === 'productionLocation') return fromLoc;
        if (contract === 'custody') {
          if (method === 'getInventory') return { available: '100', reserved: '0' };
          if (method === 'locationTracked') return false;
        }
        if (contract === 'stakeholders' && method === 'isAuthorized') return true;
        if (contract === 'delivery' && method === 'warehouses') return { distributor };
        if (contract === 'orders' && method === 'locationOwner')
          return args[0] === fromLoc ? sender : distributor;
        return {};
      }),
      prepare: vi.fn(async () => ({
        to: ordersAddress,
        data: '0x1234',
        chainId: 31337,
        value: '0x0',
      })),
      encode: vi.fn(),
    };

    try {
      const addOffer = async (
        label: string,
        opts?: { missingPin?: boolean; badHash?: boolean; conflictQty?: boolean },
      ) => {
        const offerId = id(label);
        const payload = {
          offerId,
          kind: 2 as const,
          batchId,
          batchReference: 'PROD-1',
          itemName: 'Secret Private Name',
          quantity: '10',
          unit: 'each',
          sender,
          distributor,
          fromLocation: fromLoc,
          toLocation: toLoc,
          status: 'REQUESTED' as const,
          expiresAt: exp,
          createdAt: new Date().toISOString(),
          metadataHash,
          registrationBlockHash: regBlockHash,
          chainId: 31337,
          ordersAddress,
        };
        const serialized = JSON.stringify(payload);
        const realHash = `0x${createHash('sha256').update(serialized).digest('hex')}`;
        const cid = opts?.missingPin
          ? 'QmMissingPin000000000000000000000000000000001'
          : (await store.encryptAndStore(serialized, offerId)).cid;
        chainOffers.set(offerId.toLowerCase(), {
          sender,
          distributor,
          kind: 2,
          batchId,
          quantity: opts?.conflictQty ? '999' : '10',
          fromLocation: fromLoc,
          toLocation: toLoc,
          expiresAt: exp,
          pickupAt: '0',
          expectedAt: '0',
          status: '1',
          shipmentId: ZeroHash,
          detailsHash: opts?.badHash ? id('wrong-hash') : realHash,
          encryptedCid: cid,
        });
        createdEvents.push({ offerId, sender, distributor });
        return offerId;
      };

      const validId = await addOffer('offer-valid');
      const missingId = await addOffer('offer-missing', { missingPin: true });
      const badHashId = await addOffer('offer-bad-hash', { badHash: true });
      const conflictId = await addOffer('offer-conflict', { conflictQty: true });

      const offers = new CustodyOffers({
        gateway: gateway as any,
        repository: new JsonProductionFlowRepository(join(dir, 'production-flow.json')),
        store,
        session: async () => ({ address: distributor, role: CompanyRole.DISTRIBUTOR }),
        prepare: vi.fn(),
        proofCheck: vi.fn(),
      });

      const list = await offers.list('s');
      expect(list.offers.map((o) => o.offerId)).toEqual([validId]);
      expect(list.unavailableOffers.map((u) => u.offerId).sort()).toEqual(
        [missingId, badHashId, conflictId].sort(),
      );
      expect(JSON.stringify(list.unavailableOffers)).not.toContain('Secret Private Name');
      await expect(offers.get('s', missingId)).rejects.toBeDefined();
      await expect(offers.get('s', badHashId)).rejects.toBeDefined();
      await expect(offers.get('s', conflictId)).rejects.toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('bounds concurrent cold custody-offer lookups past 128 offers without IPFS_BUSY or unrelated downloads', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-offers-140-'));
    const baseStore = createIpfsStore();
    const chainOffers = new Map<string, Record<string, unknown>>();
    const createdEvents: Array<Record<string, unknown>> = [];
    const exp = Math.floor(Date.now() / 1000) + 7200;
    let activeDownloads = 0;
    let peakDownloads = 0;
    let totalDownloads = 0;
    const unrelatedCids = new Set<string>();

    const delayedStore: CredentialContentStore = {
      ...baseStore,
      async retrieveAndDecrypt(cid: string) {
        if (unrelatedCids.has(cid)) throw new Error('Must not download unrelated offer');
        activeDownloads++;
        totalDownloads++;
        peakDownloads = Math.max(peakDownloads, activeDownloads);
        await new Promise((r) => setTimeout(r, 10));
        try {
          return await baseStore.retrieveAndDecrypt!(cid);
        } finally {
          activeDownloads--;
        }
      },
    };

    const gateway = {
      chainId: 31337,
      address: ordersAddress,
      hasContract: (name: string) => name === 'custodyOffers',
      events: vi.fn(async (contract: string, event: string) => {
        if (contract === 'custodyOffers' && event === 'CustodyOfferCreated') return createdEvents;
        if (contract === 'products' && event === 'ProductCreated')
          return [{ productBatchId: batchId, blockHash: regBlockHash }];
        return [];
      }),
      read: vi.fn(async (contract: string, method: string, args: unknown[] = []) => {
        if (contract === 'custodyOffers' && method === 'getOffer') {
          return chainOffers.get(String(args[0]).toLowerCase()) ?? { status: '0' };
        }
        if (contract === 'products' && method === 'getProduct') {
          return {
            manufacturer: sender,
            metadataHash,
            totalQuantity: '100',
            unit: encodeBytes32String('each'),
            expiresAt: String(exp),
            status: '1',
          };
        }
        if (contract === 'orders' && method === 'locationOwner')
          return args[0] === fromLoc ? sender : distributor;
        return {};
      }),
      prepare: vi.fn(),
      encode: vi.fn(),
    };

    try {
      for (let i = 0; i < 140; i++) {
        const offerId = id(`cold-offer-${i}`);
        const payload = {
          offerId,
          kind: 2 as const,
          batchId,
          batchReference: 'PROD-1',
          quantity: '5',
          unit: 'each',
          sender,
          distributor,
          fromLocation: fromLoc,
          toLocation: toLoc,
          status: 'REQUESTED' as const,
          expiresAt: exp,
          createdAt: new Date(Date.now() + i).toISOString(),
          metadataHash,
          registrationBlockHash: regBlockHash,
          chainId: 31337,
          ordersAddress,
        };
        const serialized = JSON.stringify(payload);
        const detailsHash = `0x${createHash('sha256').update(serialized).digest('hex')}`;
        const { cid } = await baseStore.encryptAndStore(serialized, offerId);
        chainOffers.set(offerId.toLowerCase(), {
          sender,
          distributor,
          kind: 2,
          batchId,
          quantity: '5',
          fromLocation: fromLoc,
          toLocation: toLoc,
          expiresAt: exp,
          pickupAt: '0',
          expectedAt: '0',
          status: '1',
          shipmentId: ZeroHash,
          detailsHash,
          encryptedCid: cid,
        });
        createdEvents.push({ offerId, sender, distributor });
      }
      for (let i = 0; i < 10; i++) {
        const offerId = id(`unrelated-offer-${i}`);
        const { cid } = await baseStore.encryptAndStore('{}', offerId);
        unrelatedCids.add(cid);
        createdEvents.push({ offerId, sender: stranger, distributor: stranger });
      }

      const offers = new CustodyOffers({
        gateway: gateway as any,
        repository: new JsonProductionFlowRepository(join(dir, 'production-flow.json')),
        store: delayedStore,
        session: async () => ({ address: distributor, role: CompanyRole.DISTRIBUTOR }),
        prepare: vi.fn(),
        proofCheck: vi.fn(),
      });

      const started = performance.now();
      const result = await offers.list('s');
      const elapsedMs = Math.round((performance.now() - started) * 10) / 10;
      console.info(
        JSON.stringify({
          benchmark: 'custody-offers-cold-140',
          offerCount: result.offers.length,
          totalDownloads,
          peakDownloads,
          elapsedMs,
        }),
      );
      expect(result.offers).toHaveLength(140);
      expect(result.unavailableOffers).toEqual([]);
      expect(totalDownloads).toBe(140);
      expect(peakDownloads).toBeLessThanOrEqual(8);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('isolates malformed encrypted envelope decryption failures into unavailableOffers while get() fails closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tracechain-custody-malformed-'));
    const validId = id('valid-local-offer');
    const malformedId = id('malformed-local-offer');
    const repository = new JsonProductionFlowRepository(join(dir, 'production-flow.json'));
    const store = createIpfsStore();

    try {
      const validPayload = JSON.stringify({
        offerId: validId,
        kind: 2,
        batchId,
        batchReference: 'PROD-1',
        quantity: '5',
        unit: 'each',
        sender,
        distributor,
        fromLocation: fromLoc,
        toLocation: toLoc,
        status: 'REQUESTED',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        createdAt: new Date().toISOString(),
        metadataHash,
        registrationBlockHash: regBlockHash,
        chainId: 31337,
        ordersAddress,
      });
      const { cid: validCid, payload: encryptedValid } = await store.encryptAndStore(validPayload);
      const validHash = `0x${createHash('sha256').update(validPayload).digest('hex')}`;
      await repository.savePrivate('transfers', {
        id: validId,
        cid: validCid,
        recordType: 'custody-offer',
        owner: sender,
        participants: [sender, distributor],
        contentHash: validHash,
        payload: encryptedValid,
      });
      await repository.savePrivate('transfers', {
        id: malformedId,
        cid: 'QmMalformedTestCid1111111111111111111111111111',
        recordType: 'custody-offer',
        owner: sender,
        participants: [sender, distributor],
        contentHash: id('malformed-hash'),
        payload: {
          version: 1,
          algorithm: 'aes-256-gcm',
          iv: 'bad-iv',
          authTag: 'bad-tag',
          ciphertext: 'bad-ciphertext',
        },
      });

      const offers = new CustodyOffers({
        gateway: {
          chainId: 31337,
          address: ordersAddress,
          hasContract: () => false,
          events: vi.fn(async (contract: string, event: string) =>
            contract === 'products' && event === 'ProductCreated'
              ? [{ productBatchId: batchId, blockHash: regBlockHash }]
              : [],
          ),
          read: vi.fn(async (contract: string, method: string, args: unknown[] = []) => {
            if (contract === 'products' && method === 'getProduct') {
              return {
                manufacturer: sender,
                metadataHash,
                totalQuantity: '100',
                unit: encodeBytes32String('each'),
                expiresAt: String(Math.floor(Date.now() / 1000) + 86400),
                status: '1',
              };
            }
            if (contract === 'products' && method === 'productionLocation') return fromLoc;
            if (contract === 'delivery' && method === 'warehouses') return { distributor };
            if (contract === 'orders' && method === 'locationOwner')
              return args[0] === fromLoc ? sender : distributor;
            return {};
          }),
        } as any,
        repository,
        store,
        session: async () => ({ address: distributor, role: CompanyRole.DISTRIBUTOR }),
        prepare: vi.fn(),
        proofCheck: vi.fn(),
      });

      const result = await offers.list('s');
      expect(result.offers.map((item) => item.offerId)).toEqual([validId]);
      expect(result.unavailableOffers).toEqual([
        {
          offerId: malformedId,
          code: 'OFFER_UNAVAILABLE',
          reason: 'Custody request data could not be decrypted or decoded.',
        },
      ]);
      await expect(offers.get('s', malformedId)).rejects.toThrow(
        'Custody request data could not be decrypted or decoded.',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports undeployed CustodyOfferRegistry clearly and isolates malformed IPFS offer payloads', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-custody-undeployed-'));
    try {
      const sender = '0x1000000000000000000000000000000000000001';
      const distributor = '0x2000000000000000000000000000000000000002';
      const badOfferId = id('bad-offer');
      const goodOfferId = id('good-offer');
      const batchId = id('batch');
      const metadataHash = id('meta');
      const fromLoc = id('from-loc');
      const toLoc = id('to-loc');
      const regBlockHash = id('reg-block');

      const repository = new JsonProductionFlowRepository(join(dir, 'production-flow.json'));
      const store = {
        decrypt: vi.fn(),
        encryptAndStore: vi.fn(),
        retrieveAndDecrypt: vi.fn(async (cid: string) => {
          if (cid === 'ipfs://bad-cid') return '{malformed-json';
          return validOfferJson;
        }),
      };
      const validOfferJson = JSON.stringify({
        offerId: goodOfferId,
        operationId: 'op-good',
        chainId: 31337,
        ordersAddress: sender,
        sender,
        distributor,
        kind: 2,
        batchId,
        metadataHash,
        quantity: '10',
        unit: 'each',
        fromLocation: fromLoc,
        toLocation: toLoc,
        expiresAt: Math.floor(Date.now() / 1000) + 86400,
        status: 'REQUESTED',
        createdAt: new Date().toISOString(),
        registrationBlockHash: regBlockHash,
      });
      const detailsHash = `0x${createHash('sha256').update(validOfferJson).digest('hex')}`;

      const offers = new CustodyOffers({
        gateway: {
          chainId: 31337,
          address: sender,
          hasContract: (name: string) => name === 'custodyOffers',
          events: vi.fn(async (contract: string, event: string) => {
            if (contract === 'custodyOffers' && event === 'CustodyOfferCreated') {
              return [
                { offerId: badOfferId, sender, distributor },
                { offerId: goodOfferId, sender, distributor },
              ];
            }
            if (contract === 'products' && event === 'ProductCreated') {
              return [{ productBatchId: batchId, blockHash: regBlockHash }];
            }
            return [];
          }),
          read: vi.fn(async (contract: string, method: string, args: unknown[] = []) => {
            if (contract === 'custodyOffers' && method === 'getOffer') {
              if (args[0] === badOfferId) {
                return {
                  sender,
                  distributor,
                  kind: '2',
                  batchId,
                  quantity: '10',
                  fromLocation: fromLoc,
                  toLocation: toLoc,
                  expiresAt: String(Math.floor(Date.now() / 1000) + 86400),
                  status: '1',
                  detailsHash,
                  encryptedCid: 'ipfs://bad-cid',
                };
              }
              return {
                sender,
                distributor,
                kind: '2',
                batchId,
                quantity: '10',
                fromLocation: fromLoc,
                toLocation: toLoc,
                expiresAt: String(Math.floor(Date.now() / 1000) + 86400),
                status: '1',
                detailsHash,
                encryptedCid: 'ipfs://good-cid',
              };
            }
            if (contract === 'products' && method === 'getProduct') {
              return { manufacturer: sender, metadataHash };
            }
            if (contract === 'orders' && method === 'locationOwner') {
              return args[0] === fromLoc ? sender : distributor;
            }
            return {};
          }),
        } as any,
        repository,
        store,
        session: async () => ({ address: distributor, role: CompanyRole.DISTRIBUTOR }),
        prepare: vi.fn(),
        proofCheck: vi.fn(),
      });

      const listResult = await offers.list('s');
      expect(listResult.offers.map((o) => o.offerId)).toEqual([goodOfferId]);
      expect(listResult.unavailableOffers).toEqual([
        {
          offerId: badOfferId,
          code: 'OFFER_UNAVAILABLE',
          reason: 'Custody request data failed its integrity check.',
        },
      ]);

      const undeployed = new CustodyOffers({
        gateway: {
          chainId: 31337,
          address: sender,
          hasContract: (name: string) => name === 'custodyOffers',
          events: vi.fn(async () => {
            throw new Error('The configured event contract is not deployed on this network.');
          }),
        } as any,
        repository,
        store,
        session: async () => ({ address: distributor, role: CompanyRole.DISTRIBUTOR }),
        prepare: vi.fn(),
        proofCheck: vi.fn(),
      });
      await expect(undeployed.list('s')).rejects.toMatchObject({
        code: 'CUSTODY_OFFER_REGISTRY_NOT_DEPLOYED',
        status: 503,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('maps no-data CALL_EXCEPTION during createOffer simulation to CUSTODY_OFFER_CONTRACT_MISMATCH', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'custody-offer-mismatch-'));
    try {
      const store = createIpfsStore();
      const repository = new JsonProductionFlowRepository(join(dir, 'production-flow.json'));
      const batchId = id('batch-mismatch');
      const fromLoc = id('from-mismatch');
      const toLoc = id('to-mismatch');
      const offers = new CustodyOffers({
        gateway: {
          chainId: 31337,
          address: ordersAddress,
          hasContract: (name: string) => name === 'custodyOffers',
          events: vi.fn(async () => [{ batchId, blockHash: '0x' + 'aa'.repeat(32) }]),
          read: vi.fn(async (contract: string, method: string, args?: unknown[]) => {
            if (contract === 'ingredients' && method === 'getBatch') {
              return {
                supplier: sender,
                status: 1,
                expiresAt: Math.floor(Date.now() / 1000) + 86_400,
                credentialId: id('cred'),
                availableQuantity: '100',
                unit: encodeBytes32String('kg'),
                metadataHash: id('meta'),
              };
            }
            if (contract === 'credentials' && method === 'isCredentialValid') return true;
            if (contract === 'stakeholders' && method === 'isAuthorized') return true;
            if (contract === 'delivery' && method === 'warehouses') return { distributor };
            if (contract === 'orders' && method === 'locationOwner') {
              return args?.[0] === fromLoc ? sender : distributor;
            }
            if (contract === 'custodyOffers' && method === 'getOffer') return { status: 0 };
            return undefined;
          }),
          prepare: vi.fn(async () => {
            throw Object.assign(new Error('execution reverted'), {
              code: 'CALL_EXCEPTION',
              data: '0x',
            });
          }),
        } as any,
        repository,
        store,
        session: async () => ({ address: sender, role: CompanyRole.SUPPLIER }),
        prepare: vi.fn(),
        proofCheck: vi.fn(),
      });
      await expect(
        offers.create('s', {
          operationId: 'op-mismatch',
          kind: 1,
          batchId,
          quantity: '10',
          fromLocation: fromLoc,
          toLocation: toLoc,
          distributor,
          expiresAt: Math.floor(Date.now() / 1000) + 7200,
        }),
      ).rejects.toMatchObject({
        code: 'CUSTODY_OFFER_CONTRACT_MISMATCH',
        status: 503,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
