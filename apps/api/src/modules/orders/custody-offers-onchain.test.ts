import { CompanyRole } from '@tracechain/shared';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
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

      // Tampered IPFS detailsHash fails integrity check instead of returning forged data.
      const existing = chainOffers.get(created.offer.offerId.toLowerCase())!;
      chainOffers.set(created.offer.offerId.toLowerCase(), {
        ...existing,
        detailsHash: `0x${createHash('sha256').update('tampered').digest('hex')}`,
      });
      currentSession = { address: distributor, role: CompanyRole.DISTRIBUTOR };
      await expect(offers2.list('s2')).rejects.toThrow(
        'Custody request data failed its integrity check.',
      );

      // Conflicting fixed on-chain fields (e.g. quantity) are rejected even if hash matches.
      chainOffers.set(created.offer.offerId.toLowerCase(), {
        ...existing,
        quantity: '999',
      });
      await expect(offers2.list('s2')).rejects.toThrow(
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

  it('rejects Direct Delivery (mode === 1) for new product delivery arrangements', async () => {
    const gateway = {
      chainId: 31337,
      address: ordersAddress,
      read: vi.fn(async (contract: string, method: string) => {
        if (contract === 'custody' && method === 'productDeliveryPolicy') return '1';
        if (contract === 'identity' && method === 'isAuthorized') return true;
        if (contract === 'identity' && method === 'roleOf') return CompanyRole.MANUFACTURER;
        if (contract === 'orders' && method === 'getOrder')
          return {
            seller: sender,
            buyer: stranger,
            proposedBatch: batchId,
            requested: '5',
            status: '1',
          };
        if (contract === 'orders' && method === 'getItem') return { kind: '2' };
        if (contract === 'productDelivery' && method === 'get')
          return { stage: '0', distributor: ZeroHash };
        return {};
      }),
    };
    const service = new OrdersService(
      {
        getSession: async () => ({
          authenticated: true,
          authorizationReady: true,
          address: sender,
          role: CompanyRole.MANUFACTURER,
        }),
      } as any,
      gateway as any,
      {} as any,
      {} as any,
    );
    await expect(
      service.prepareLogistics('s1', {
        operationId: '00000000-0000-4000-8000-000000000099',
        action: 'product-order-select',
        orderId: id('order-1'),
        mode: 1,
        distributor,
        fromLocation: fromLoc,
        toLocation: toLoc,
      }),
    ).rejects.toThrow('Direct delivery is no longer supported for new orders.');
  });
});
