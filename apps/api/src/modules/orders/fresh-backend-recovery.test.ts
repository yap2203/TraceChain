import { CompanyRole, companyApplicationContentAuthorizationMessage } from '@tracechain/shared';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Wallet,
  ZeroAddress,
  ZeroHash,
  encodeBytes32String,
  id,
  sha256,
  toUtf8Bytes,
} from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { ApplicationManifestService } from '../blockchain/application-manifest.js';
import { CustodyTransferService } from '../custody-transfers/custody-transfer.service.js';
import { JsonIngredientBatchWorkflowRepository } from '../ingredient-batches/ingredient-batch.repository.js';
import { IngredientBatchService } from '../ingredient-batches/ingredient-batch.service.js';
import { CustodyOffers } from './custody-offers.js';
import { IpfsEncryptedCredentialStore } from '../ssi/encrypted-credential.store.js';
import { OrdersService } from './orders.service.js';
import {
  JsonProductionFlowRepository,
  ProductionFlowPersistenceError,
} from '../production-flow/production-flow.repository.js';
import {
  JsonReceiptWorkflowRepository,
  ReceiptWorkflowPersistenceError,
} from '../custody-transfers/custody-transfer.repository.js';
import { JsonApplicationMetadataRepository } from '../blockchain/application-metadata.repository.js';
import { ApplicationDocuments } from '../blockchain/application-documents.js';
import { JsonDidCommRepository } from '../didcomm/didcomm.repository.js';
import { BackendDidCommAgentService } from '../didcomm/backend-agent.service.js';
import { JsonCacheCorruptionError } from '../storage/json-cache.js';
import { JsonCompanyRoleIssuanceRepository } from '../ssi/issuance.repository.js';
import { clearReadModel, ReadModelGateway } from './read-model.js';
import type {
  CredentialContentStore,
  EncryptedCredentialPayload,
} from '../ssi/encrypted-credential.store.js';

const supplier = '0x1000000000000000000000000000000000000001';
const manufacturer = '0x2000000000000000000000000000000000000002';
const distributor = '0x3000000000000000000000000000000000000003';
const retailer = '0x4000000000000000000000000000000000000004';
const ordersAddress = '0x5000000000000000000000000000000000000005';

function createSharedEncryptedIpfsStore(): CredentialContentStore & {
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
      const cid =
        `QmRecover${String(++seq).replace(/0/g, 'A').padStart(4, 'A')}${'x'.repeat(35)}`.slice(
          0,
          46,
        );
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
    async retrieveEnvelope(cid: string) {
      const payload = blobs.get(cid.replace(/^ipfs:\/\//, ''));
      if (!payload) throw new Error(`IPFS envelope missing: ${cid}`);
      return payload;
    },
    async retrieveAndDecrypt(cid: string) {
      return this.decrypt(await this.retrieveEnvelope!(cid));
    },
  };
}

function sha256Hex(value: string) {
  return `0x${createHash('sha256').update(value).digest('hex')}`;
}

describe('Fresh-backend recovery and reliability matrix', () => {
  it('reconstructs confirmed Ingredient and Product orders + attachments on a fresh backend without copied business JSON', async () => {
    const dirA = await mkdtemp(join(tmpdir(), 'tc-fresh-a-'));
    const dirB = await mkdtemp(join(tmpdir(), 'tc-fresh-b-'));
    try {
      const store = createSharedEncryptedIpfsStore();
      const now = Math.floor(Date.now() / 1000);

      const ingBatchId = id('ing-batch-1');
      const ingItemId = id('ing-item-1');
      const ingOrderId = id('ing-order-1');
      const ingPositionId = id('ing-position-1');
      const ingShipmentId = id('ing-shipment-1');
      const ingCredId = id('ing-vc-1');

      const prodBatchId = id('prod-batch-1');
      const prodItemId = id('prod-item-1');
      const prodOrderId = id('prod-order-1');
      const prodTransferId = id('prod-transfer-1');
      const prodCredId = id('prod-vc-1');

      const supplierCompanyVcId = id('supplier-co-vc');
      const manufacturerCompanyVcId = id('manufacturer-co-vc');
      const retailerCompanyVcId = id('retailer-co-vc');

      const supplierLoc = id('loc-supplier');
      const warehouseLoc = id('loc-warehouse');
      const factoryLoc = id('loc-factory');
      const shopLoc = id('loc-shop');

      const ingMetadata = {
        batchId: 'ing-batch-1',
        supplierWallet: supplier,
        ingredientName: 'Single Origin Cocoa',
        category: 'Cocoa',
        description: 'Fermented beans',
        countryOfOrigin: 'Malaysia',
        batchReference: 'COCOA-001',
      };
      const ingBatchPayload = JSON.stringify({ metadata: ingMetadata });
      const ingBatchCid = (await store.encryptAndStore(ingBatchPayload, ingBatchId)).cid;
      const ingBatchHash = sha256Hex(JSON.stringify(ingMetadata));

      const prodPayload = JSON.stringify({
        productName: 'Dark Chocolate Bar',
        category: 'Confectionery',
        description: '70% dark',
        countryOfOrigin: 'Malaysia',
        batchReference: 'prod-batch-1',
      });
      const prodCid = (await store.encryptAndStore(prodPayload, prodBatchId)).cid;
      const prodHash = sha256Hex(prodPayload);

      const ingOrderDetails = JSON.stringify({
        note: 'Need 25 kg cocoa',
        positionId: ingPositionId,
        requestOnly: true,
        receivingLocation: factoryLoc,
        tracechainBinding: {
          chainId: 31337,
          contractAddress: ordersAddress.toLowerCase(),
          owner: manufacturer,
          recordId: ingOrderId.toLowerCase(),
          version: 1,
        },
      });
      const ingOrderCid = (await store.encryptAndStore(ingOrderDetails, ingOrderId)).cid;
      const ingOrderHash = sha256Hex(ingOrderDetails);

      const prodOrderDetails = JSON.stringify({
        note: 'Retailer order for 10 bars',
        custodySource: { distributor, location: warehouseLoc },
        requestOnly: true,
        receivingLocation: shopLoc,
        tracechainBinding: {
          chainId: 31337,
          contractAddress: ordersAddress.toLowerCase(),
          owner: retailer,
          recordId: prodOrderId.toLowerCase(),
          version: 1,
        },
      });
      const prodOrderCid = (await store.encryptAndStore(prodOrderDetails, prodOrderId)).cid;
      const prodOrderHash = sha256Hex(prodOrderDetails);

      let actor = manufacturer;
      let actorRole: CompanyRole = CompanyRole.MANUFACTURER;

      const gateway = {
        chainId: 31337,
        address: ordersAddress,
        events: vi.fn(async (contract: string, event: string) => {
          if (contract === 'orders' && event === 'ItemListed') {
            return [
              { itemId: ingItemId, seller: supplier, batchId: ingBatchId, blockNumber: 1 },
              { itemId: prodItemId, seller: manufacturer, batchId: prodBatchId, blockNumber: 2 },
            ];
          }
          if (contract === 'orders' && event === 'OrderRequested') {
            return [
              { orderId: ingOrderId, buyer: manufacturer, seller: supplier, blockNumber: 3 },
              { orderId: prodOrderId, buyer: retailer, seller: manufacturer, blockNumber: 4 },
            ];
          }
          if (contract === 'orders' && event === 'LocationRegistered') {
            return [
              { location: supplierLoc, company: supplier },
              { location: warehouseLoc, company: distributor },
              { location: factoryLoc, company: manufacturer },
              { location: shopLoc, company: retailer },
            ];
          }
          if (contract === 'ingredients' && event === 'IngredientBatchRegistered') {
            return [{ batchId: ingBatchId, supplier, blockHash: id('ing-reg-block') }];
          }
          if (contract === 'products' && event === 'ProductCreated') {
            return [{ productBatchId: prodBatchId, manufacturer, blockHash: id('prod-reg-block') }];
          }
          if (contract === 'delivery' && event === 'CustodyPositionCreated') {
            return [{ positionId: ingPositionId, batchId: ingBatchId, distributor }];
          }
          if (contract === 'delivery' && event === 'RoadShipmentDispatched') {
            return [{ shipmentId: ingShipmentId, orderId: ingOrderId, leg: 2 }];
          }
          if (contract === 'custody' && event === 'TransferCreated') {
            return [{ transferId: prodTransferId, productBatchId: prodBatchId }];
          }
          if (contract === 'custody' && event === 'OrderTransferLinked') {
            return [{ orderId: prodOrderId, transferId: prodTransferId }];
          }
          return [];
        }),
        read: vi.fn(
          async (contract: string, method: string, args: unknown[] = []): Promise<any> => {
            const idArg = String(args[0] ?? '').toLowerCase();
            if (method === 'approvedReceiptPolicy') return 1;
            if (method === 'ingredientDeliveryPolicy') return 1;
            if (method === 'custodyPolicy') return 1;
            if (method === 'reviewPolicy') return 1;
            if (method === 'fulfilmentPolicy') return 2;
            if (method === 'productDeliveryPolicy') return 1;
            if (method === 'productDeliveryCarrier') return ZeroAddress;
            if (contract === 'orders' && method === 'getItem') {
              if (idArg === ingItemId.toLowerCase()) {
                return {
                  seller: supplier,
                  kind: 1,
                  unit: encodeBytes32String('kg'),
                  active: true,
                  metadataHash: ingBatchHash,
                  encryptedCid: ingBatchCid,
                };
              }
              return {
                seller: manufacturer,
                kind: 2,
                unit: encodeBytes32String('each'),
                active: true,
                metadataHash: prodHash,
                encryptedCid: prodCid,
              };
            }
            if (contract === 'orders' && method === 'getListing') {
              return idArg === ingItemId.toLowerCase()
                ? { metadataHash: ingBatchHash, encryptedCid: ingBatchCid, archived: false }
                : { metadataHash: prodHash, encryptedCid: prodCid, archived: false };
            }
            if (contract === 'orders' && method === 'getOrder') {
              if (idArg === ingOrderId.toLowerCase()) {
                return {
                  orderId: ingOrderId,
                  itemId: ingItemId,
                  buyer: manufacturer,
                  seller: supplier,
                  requested: '25',
                  allocated: '25',
                  dispatched: '25',
                  delivered: '25',
                  unit: encodeBytes32String('kg'),
                  receivingLocation: factoryLoc,
                  proposedBatch: ingBatchId,
                  requestedAt: now - 3600,
                  expiresAt: now + 86400,
                  status: 3,
                  evidenceRequired: false,
                  detailsHash: ingOrderHash,
                  detailsCid: ingOrderCid,
                };
              }
              return {
                orderId: prodOrderId,
                itemId: prodItemId,
                buyer: retailer,
                seller: manufacturer,
                requested: '10',
                allocated: '10',
                dispatched: '10',
                delivered: '10',
                unit: encodeBytes32String('each'),
                receivingLocation: shopLoc,
                proposedBatch: prodBatchId,
                requestedAt: now - 3600,
                expiresAt: now + 86400,
                status: 3,
                evidenceRequired: false,
                detailsHash: prodOrderHash,
                detailsCid: prodOrderCid,
              };
            }
            if (contract === 'orders' && method === 'requestedBatch') {
              return idArg === ingOrderId.toLowerCase() ? ingBatchId : prodBatchId;
            }
            if (contract === 'orders' && method === 'requestOnly') return true;
            if (contract === 'orders' && method === 'requestDecision') {
              return {
                status: 1,
                reasonHash: ZeroHash,
                decidedAt: now - 1800,
                approvedAt: now - 1800,
              };
            }
            if (contract === 'orders' && method === 'approvedReceivedQuantity') {
              return idArg === ingOrderId.toLowerCase() ? '25' : '10';
            }
            if (contract === 'orders' && method === 'getOrderEvidence') return [];
            if (contract === 'orders' && method === 'getOrderShipments') return [];
            if (contract === 'orders' && method === 'locationOwner') {
              if (idArg === supplierLoc.toLowerCase()) return supplier;
              if (idArg === warehouseLoc.toLowerCase()) return distributor;
              if (idArg === factoryLoc.toLowerCase()) return manufacturer;
              if (idArg === shopLoc.toLowerCase()) return retailer;
              return ZeroAddress;
            }
            if (contract === 'orders' && method === 'locationMetadata') {
              return { metadataHash: ZeroHash, encryptedCid: '', version: 0 };
            }
            if (contract === 'orders' && method === 'attachedCredentials') {
              const walletArg = String(args[1] ?? '').toLowerCase();
              if (idArg === ingOrderId.toLowerCase()) {
                if (walletArg === supplier.toLowerCase()) return supplierCompanyVcId;
                if (walletArg === manufacturer.toLowerCase()) return manufacturerCompanyVcId;
              }
              if (idArg === prodOrderId.toLowerCase()) {
                if (walletArg === manufacturer.toLowerCase()) return manufacturerCompanyVcId;
                if (walletArg === retailer.toLowerCase()) return retailerCompanyVcId;
              }
              return ZeroHash;
            }
            if (contract === 'ingredients' && method === 'getBatch') {
              return {
                supplier,
                metadataHash: ingBatchHash,
                encryptedCid: ingBatchCid,
                credentialId: ingCredId,
                totalQuantity: '100',
                availableQuantity: '75',
                unit: encodeBytes32String('kg'),
                producedAt: now - 7200,
                expiresAt: now + 86400 * 30,
                status: 1,
              };
            }
            if (contract === 'products' && method === 'getProduct') {
              return {
                manufacturer,
                metadataHash: prodHash,
                publicCid: prodCid,
                totalQuantity: '50',
                unit: encodeBytes32String('each'),
                producedAt: now - 7200,
                expiresAt: now + 86400 * 30,
                status: 1,
              };
            }
            if (contract === 'products' && method === 'productionRecordedAt') return now - 7200;
            if (contract === 'products' && method === 'productionLocation') return factoryLoc;
            if (contract === 'products' && method === 'getIngredientLinks') {
              return [{ ingredientBatchId: ingBatchId, quantityUsed: '25' }];
            }
            if (contract === 'products' && method === 'batchCredentialId') return prodCredId;
            if (contract === 'credentials' && method === 'getCredential') {
              return { status: 1, expiresAt: now + 86400 * 365, revoked: false };
            }
            if (contract === 'credentials' && method === 'isCredentialValid') return true;
            if (contract === 'credentials' && method === 'isValidCompanyRoleCredential')
              return true;
            if (contract === 'delivery' && method === 'getPosition') {
              return {
                position: {
                  batchId: ingBatchId,
                  supplier,
                  distributor,
                  location: warehouseLoc,
                  unit: encodeBytes32String('kg'),
                  quantity: '50',
                },
                reserved: '0',
                available: '50',
              };
            }
            if (contract === 'delivery' && method === 'custodyOrders') {
              return idArg === ingOrderId.toLowerCase()
                ? {
                    positionId: ingPositionId,
                    receivingLocation: factoryLoc,
                    quantity: '25',
                    dispatched: '25',
                    received: '25',
                  }
                : {
                    positionId: ZeroHash,
                    receivingLocation: ZeroHash,
                    quantity: '0',
                    dispatched: '0',
                    received: '0',
                  };
            }
            if (contract === 'delivery' && method === 'deliveryArranged')
              return idArg === ingOrderId.toLowerCase();
            if (contract === 'delivery' && method === 'get') {
              return { stage: 0, distributor: ZeroAddress, arrangedAt: 0 };
            }
            if (contract === 'delivery' && method === 'getRoadShipment') {
              return {
                orderId: ingOrderId,
                batchId: ingBatchId,
                positionId: ingPositionId,
                sender: distributor,
                recipient: manufacturer,
                quantity: '25',
                received: '25',
                unit: encodeBytes32String('kg'),
                fromLocation: warehouseLoc,
                toLocation: factoryLoc,
                vehicle: 'TRK-101',
                dispatchedAt: now - 900,
                expectedAt: now + 900,
                recordedAt: now - 900,
                receivedAt: now - 300,
                confirmedBy: distributor,
                leg: 2,
                status: 3,
              };
            }
            if (contract === 'productDelivery' && method === 'get') {
              return idArg === prodOrderId.toLowerCase()
                ? {
                    mode: 2,
                    stage: 5,
                    distributor,
                    fromLocation: warehouseLoc,
                    toLocation: shopLoc,
                    transferId: prodTransferId,
                  }
                : { mode: 0, stage: 0, distributor: ZeroAddress };
            }
            if (contract === 'custody' && method === 'getTransfer') {
              return {
                productBatchId: prodBatchId,
                sender: distributor,
                recipient: retailer,
                quantity: '10',
                usable: '10',
                damaged: '0',
                rejected: '0',
                dispatchedAt: now - 900,
                expectedAt: now + 900,
                status: 2,
                senderCredentialId: ZeroHash,
                recipientCredentialId: retailerCompanyVcId,
              };
            }
            if (contract === 'custody' && method === 'getInventory')
              return { available: '40', reserved: '0' };
            if (contract === 'custody' && method === 'locationTracked') return true;
            if (contract === 'custody' && method === 'locationStock') return '40';
            if (contract === 'custody' && method === 'transferOrder') return prodOrderId;
            if (contract === 'custody' && method === 'vehicleRegistration') return 'TRK-202';
            if (contract === 'custody' && method === 'dispatchLocation') return warehouseLoc;
            if (contract === 'custody' && method === 'receivingLocation') return shopLoc;
            if (contract === 'custody' && method === 'dispatchConfirmedBy') return distributor;
            if (contract === 'custody' && method === 'reportedDispatchAt') return now - 900;
            if (contract === 'stakeholders' && method === 'isAuthorized') return true;
            if (contract === 'stakeholders' && method === 'getCompanyBranding') {
              return { contentHash: ZeroHash, encryptedCid: '', version: 0 };
            }
            if (method === 'companyBrandingPolicy') return 0;
            return ZeroHash;
          },
        ),
        prepare: vi.fn(),
        receiptEvent: vi.fn(),
        syncEvents: vi.fn(),
      };

      const makeService = (dataDir: string) =>
        new OrdersService(
          {
            getSession: async () => ({
              authenticated: true,
              authorizationReady: true,
              walletAddress: actor,
              address: actor,
              role: actorRole,
              sessionId: 's',
            }),
          } as any,
          gateway as any,
          store,
          new JsonProductionFlowRepository(join(dataDir, 'production-flow.json')),
          undefined,
          undefined,
          {
            resolveMany: async () => [
              {
                walletAddress: supplier,
                companyName: 'Sabah Cocoa',
                role: CompanyRole.SUPPLIER,
                active: true,
              },
              {
                walletAddress: manufacturer,
                companyName: 'KL Chocolate',
                role: CompanyRole.MANUFACTURER,
                active: true,
              },
              {
                walletAddress: distributor,
                companyName: 'Bayu Logistics',
                role: CompanyRole.DISTRIBUTOR,
                active: true,
              },
              {
                walletAddress: retailer,
                companyName: 'City Grocer',
                role: CompanyRole.RETAILER,
                active: true,
              },
            ],
            list: async () => [],
          } as any,
        );

      const serviceA = makeService(dirA);
      actor = manufacturer;
      actorRole = CompanyRole.MANUFACTURER;
      const stateA = await serviceA.state('s');

      // Boot a completely fresh Backend B with an empty business data directory (no JSON copied from A).
      const serviceB = makeService(dirB);
      const stateBMfg = await serviceB.state('s');
      expect(stateBMfg.orders.find((o: any) => o.orderId === ingOrderId)).toMatchObject({
        orderId: ingOrderId,
        status: 3,
        details: { note: 'Need 25 kg cocoa' },
      });
      const ingOrderB = stateBMfg.orders.find((o: any) => o.orderId === ingOrderId);
      expect(
        ingOrderB.companyCredentials.find((c: any) => c.roleLabel === 'Supplier'),
      ).toMatchObject({ attached: true, credentialId: supplierCompanyVcId });
      expect(
        ingOrderB.companyCredentials.find((c: any) => c.roleLabel === 'Manufacturer'),
      ).toMatchObject({ attached: true, credentialId: manufacturerCompanyVcId });
      expect(stateBMfg.catalogue.find((c: any) => c.itemId === ingItemId)?.name).toBe(
        'Single Origin Cocoa',
      );
      expect(stateA.orders.length).toBe(stateBMfg.orders.length);

      // Verify Product order & attachments reconstruct identically on fresh Backend B for Retailer.
      actor = retailer;
      actorRole = CompanyRole.RETAILER;
      const stateBRetailer = await serviceB.state('s');
      const prodOrderB = stateBRetailer.orders.find((o: any) => o.orderId === prodOrderId);
      expect(prodOrderB).toMatchObject({
        orderId: prodOrderId,
        status: 3,
        details: { note: 'Retailer order for 10 bars' },
      });
      expect(
        prodOrderB.companyCredentials.find((c: any) => c.roleLabel === 'Manufacturer'),
      ).toMatchObject({ attached: true, credentialId: manufacturerCompanyVcId });
      expect(
        prodOrderB.companyCredentials.find((c: any) => c.roleLabel === 'Retailer'),
      ).toMatchObject({ attached: true, credentialId: retailerCompanyVcId });
      expect(stateBRetailer.catalogue.find((c: any) => c.itemId === prodItemId)?.name).toBe(
        'Dark Chocolate Bar',
      );
      await expect(stat(join(dirB, 'production-flow.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await rm(dirA, { recursive: true, force: true });
      await rm(dirB, { recursive: true, force: true });
    }
  });

  it('serializes concurrent writes across repository instances and fails explicitly on corrupt journal without overwriting it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-fail-repo-'));
    try {
      const filePath = join(dir, 'production-flow.json');
      const repoA = new JsonProductionFlowRepository(filePath);
      const repoB = new JsonProductionFlowRepository(filePath);

      await Promise.all(
        Array.from({ length: 16 }, (_, idx) =>
          (idx % 2 === 0 ? repoA : repoB).savePrivate('transfers', {
            id: `offer-${idx}`,
            owner: supplier,
            recordType: 'custody-offer',
            participants: [supplier, distributor],
            cid: `QmCid${idx}`,
            contentHash: id(`hash-${idx}`),
            payload: {
              version: 1,
              algorithm: 'aes-256-gcm',
              iv: 'iv',
              authTag: 'tag',
              ciphertext: 'ct',
            },
          }),
        ),
      );
      const saved = await repoA.listPrivate('transfers');
      expect(saved).toHaveLength(16);

      // Corrupt the journal and verify explicit failure without silent reset.
      await writeFile(filePath, '{corrupt-json', 'utf8');
      await expect(repoB.listPrivate('transfers')).rejects.toBeInstanceOf(
        ProductionFlowPersistenceError,
      );
      expect(await readFile(filePath, 'utf8')).toBe('{corrupt-json');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('writes no local custody-offer record when IPFS upload succeeds but wallet preparation fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-interrupted-'));
    try {
      const store = createSharedEncryptedIpfsStore();
      const repo = new JsonProductionFlowRepository(join(dir, 'production-flow.json'));
      const batchId = id('batch-int');
      const fromLocation = id('loc-a');
      const toLocation = id('loc-b');
      const offers = new CustodyOffers({
        gateway: {
          chainId: 31337,
          address: ordersAddress,
          hasContract: (name: string) => name === 'custodyOffers',
          events: vi.fn(async () => [{ batchId, blockHash: id('reg-block') }]),
          read: vi.fn(async (contract: string, method: string, args: unknown[] = []) => {
            if (contract === 'custodyOffers' && method === 'getOffer') return { status: '0' };
            if (method === 'getBatch') {
              return {
                supplier,
                metadataHash: id('meta'),
                availableQuantity: '50',
                expiresAt: Math.floor(Date.now() / 1000) + 86400,
                status: 1,
                unit: encodeBytes32String('kg'),
                credentialId: id('cred'),
              };
            }
            if (method === 'isCredentialValid') return true;
            if (method === 'isAuthorized') return true;
            if (method === 'warehouses') return { distributor };
            if (method === 'locationOwner')
              return args[0] === fromLocation ? supplier : distributor;
            return {};
          }),
          prepare: vi.fn(async () => {
            throw new Error('MetaMask rejected signature');
          }),
        } as any,
        repository: repo,
        store,
        session: async () => ({ address: supplier, role: CompanyRole.SUPPLIER }),
        prepare: vi.fn(),
        proofCheck: vi.fn(),
      });

      await expect(
        offers.create('s', {
          operationId: '00000000-0000-4000-8000-000000000099',
          kind: 1,
          batchId,
          quantity: '10',
          fromLocation,
          toLocation,
          distributor,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        }),
      ).rejects.toThrow('MetaMask rejected signature');

      expect(store.blobs.size).toBe(1);
      await expect(stat(join(dir, 'production-flow.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('recovers offer-linked shipment credentials from chain/IPFS without local production-flow.json and tolerates an unavailable offer CID', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-fresh-shipment-'));
    try {
      const store = createSharedEncryptedIpfsStore();
      const emptyRepo = new JsonProductionFlowRepository(join(dir, 'production-flow.json'));
      const shipmentA = id('ship-available');
      const shipmentB = id('ship-missing-offer-cid');
      const offerA = id('offer-available');
      const offerB = id('offer-missing-cid');
      const positionId = id('pos-1');
      const batchId = id('batch-1');
      const supplierCredId = id('supplier-cred-1');
      const fromLocation = id('loc-sup');
      const toLocation = id('loc-dist');

      const offerPayloadA = JSON.stringify({
        offerId: offerA,
        sender: supplier,
        distributor,
        supplierCredentialId: supplierCredId,
      });
      const storedA = await store.encryptAndStore(offerPayloadA, 'offer-a');
      const hashA = `0x${createHash('sha256').update(offerPayloadA).digest('hex')}`;

      const gateway = {
        chainId: 31337,
        address: ordersAddress,
        hasContract: (name: string) => name === 'custodyOffers',
        events: vi.fn(async (_contract: string, event: string) => {
          if (event === 'RoadShipmentDispatched') {
            return [{ shipmentId: shipmentA }, { shipmentId: shipmentB }];
          }
          if (event === 'CustodyPositionCreated') {
            return [{ positionId }];
          }
          if (event === 'WarehouseRegistered') {
            return [{ location: toLocation }];
          }
          return [];
        }),
        read: vi.fn(async (contract: string, method: string, args: unknown[] = []) => {
          if (method === 'custodyPolicy' || method === 'ingredientDeliveryPolicy') return 1;
          if (
            method === 'reviewPolicy' ||
            method === 'fulfilmentPolicy' ||
            method === 'productDeliveryPolicy'
          )
            return 0;
          if (contract === 'delivery' && method === 'warehouses') return { distributor };
          if (contract === 'delivery' && method === 'getPosition') {
            return {
              position: {
                batchId,
                supplier,
                distributor,
                location: toLocation,
                unit: encodeBytes32String('kg'),
                quantity: '40',
              },
              reserved: '0',
              available: '40',
            };
          }
          if (contract === 'delivery' && method === 'getRoadShipment') {
            return {
              shipmentId: args[0],
              positionId,
              orderId: ZeroHash,
              batchId,
              sender: supplier,
              recipient: distributor,
              fromLocation,
              toLocation,
              quantity: '20',
              status: 1,
              leg: 1,
            };
          }
          if (contract === 'custodyOffers' && method === 'shipmentToOffer') {
            return args[0] === shipmentA ? offerA : offerB;
          }
          if (contract === 'custodyOffers' && method === 'getOffer') {
            if (args[0] === offerA) {
              return {
                offerId: offerA,
                sender: supplier,
                distributor,
                detailsHash: hashA,
                encryptedCid: storedA.cid,
              };
            }
            return {
              offerId: offerB,
              sender: supplier,
              distributor,
              detailsHash: id('missing-hash'),
              encryptedCid: 'QmMissingOfferPin111111111111111111111111111111',
            };
          }
          if (contract === 'evidence' && method === 'attachedCredentials') return ZeroHash;
          if (contract === 'credentials' && method === 'getCredential') {
            return {
              status: 1,
              issuedAt: 1700000000,
              expiresAt: Math.floor(Date.now() / 1000) + 86400,
              issuer: supplier,
            };
          }
          if (contract === 'credentials' && method === 'isCredentialValid') return true;
          if (method === 'isAuthorized' || method === 'isValidTraceabilitySource') return true;
          if (method === 'getCompanyBranding') {
            return { contentHash: ZeroHash, encryptedCid: '', version: 0 };
          }
          if (method === 'getBatch') {
            return {
              supplier,
              metadataHash: ZeroHash,
              encryptedCid: '',
              availableQuantity: '40',
              expiresAt: Math.floor(Date.now() / 1000) + 86400,
              status: 1,
              unit: encodeBytes32String('kg'),
              credentialId: ZeroHash,
            };
          }
          return ZeroHash;
        }),
      };

      const { OrdersService } = await import('./orders.service.js');
      const service = new OrdersService(
        {
          getSession: async () => ({
            authenticated: true,
            authorizationReady: true,
            address: distributor,
            walletAddress: distributor,
            role: CompanyRole.DISTRIBUTOR,
            sessionId: 's',
          }),
        } as any,
        gateway as any,
        store,
        emptyRepo,
        undefined,
        undefined,
        { resolveMany: async () => [], list: async () => [] } as any,
      );

      const state = await service.state('s');
      const recoveredA = state.logistics?.shipments.find((s: any) => s.shipmentId === shipmentA);
      const recoveredB = state.logistics?.shipments.find((s: any) => s.shipmentId === shipmentB);
      expect(recoveredA).toBeDefined();
      expect(recoveredB).toBeDefined();
      expect(recoveredA.companyCredentials).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            wallet: supplier,
            credentialId: supplierCredId,
            attached: true,
          }),
        ]),
      );
      // Unavailable offer CID degrades cleanly without breaking the current shipment view.
      expect(recoveredB.companyCredentials).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            wallet: supplier,
            attached: false,
            credentialId: null,
          }),
        ]),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('recovers company manifest, ingredient batch certification, and physical custody receipt on a fresh backend without local business JSON', async () => {
    const dirA = await mkdtemp(join(tmpdir(), 'tc-recover-int-a-'));
    const dirB = await mkdtemp(join(tmpdir(), 'tc-recover-int-b-'));
    try {
      const store = createSharedEncryptedIpfsStore();

      // 1. Company registration manifest prepared on Backend A, recovered on fresh Backend B
      const applicant = Wallet.createRandom();
      const registryAddress = '0x6000000000000000000000000000000000000006';
      const applicationId = id('int-app-1');
      const submissionTime = '2026-12-07T08:00:00.000Z';
      const declarationAcceptedAt = '2026-12-07T08:00:00.000Z';
      const docs = [
        {
          kind: 'registrationProof',
          fileName: 'reg.pdf',
          mimeType: 'application/pdf',
          data: Buffer.from('%PDF-reg').toString('base64'),
        },
        {
          kind: 'businessProof',
          fileName: 'biz.pdf',
          mimeType: 'application/pdf',
          data: Buffer.from('%PDF-biz').toString('base64'),
        },
        {
          kind: 'authorisationProof',
          fileName: 'auth.pdf',
          mimeType: 'application/pdf',
          data: Buffer.from('%PDF-auth').toString('base64'),
        },
      ];
      const authorization = {
        applicationId,
        applicantWallet: applicant.address,
        businessAddress: '10 Recovery Way',
        chainId: 31337,
        companyEmail: 'ops@recovered.test',
        companyName: 'Recovered Foods Sdn Bhd',
        companyRegistrationNumber: 'MY-REC-001',
        contactNumber: '+60120001111',
        declarationAcceptedAt,
        declarationVersion: 'tracechain-company-registration-v1' as const,
        documents: docs.map((d) => {
          const bytes = Buffer.from(d.data, 'base64');
          return {
            kind: d.kind,
            fileName: d.fileName,
            mimeType: d.mimeType,
            size: bytes.length,
            contentHash: sha256(bytes),
          };
        }),
        previousApplicationId: ZeroHash,
        registrationCountry: 'MY',
        registryAddress,
        representativeName: 'R. Operator',
        representativePosition: 'Director',
        requestedRole: 2,
        submissionTime,
      };
      const contentAuthorizationSignature = await applicant.signMessage(
        companyApplicationContentAuthorizationMessage(authorization),
      );
      const { chainId: _cid, registryAddress: _reg, ...manifestInput } = authorization;
      const manifestApplications: any[] = [];
      const manifestServiceA = new ApplicationManifestService(
        { chainId: 31337, registryAddress },
        store,
        {
          listApplications: async () => manifestApplications,
          listApplicationsForApplicant: async () => manifestApplications,
        },
      );
      const preparedManifest = await manifestServiceA.create({
        ...manifestInput,
        documents: docs,
        initialLocationName: 'Recovered Warehouse',
        initialLocationAddress: 'Lot 88, Port Klang',
        contentAuthorizationSignature,
      });
      manifestApplications.push({
        id: applicationId,
        applicant: applicant.address,
        requestedRole: 'Supplier',
        status: 'approved',
        profileHash: preparedManifest.profileHash,
        encryptedProfileCid: preparedManifest.encryptedProfileCid,
        previousApplicationId: ZeroHash,
        submittedAt: Math.floor(Date.now() / 1000),
        updatedAt: Math.floor(Date.now() / 1000),
      });

      const manifestServiceB = new ApplicationManifestService(
        { chainId: 31337, registryAddress },
        store,
        {
          listApplications: async () => manifestApplications,
          listApplicationsForApplicant: async () => manifestApplications,
        },
      );
      const resolvedManifest = await manifestServiceB.resolve(manifestApplications[0]);
      expect(resolvedManifest.manifest.company.companyName).toBe('Recovered Foods Sdn Bhd');
      expect(await manifestServiceB.readInitialLocation(applicant.address)).toEqual({
        name: 'Recovered Warehouse',
        address: 'Lot 88, Port Klang',
      });
      expect(await manifestServiceB.readDocuments(manifestApplications[0])).toHaveLength(3);

      // 2. Ingredient batch certification stored on Backend A, recovered on fresh Backend B without .attachments
      const repoA = new JsonIngredientBatchWorkflowRepository(
        join(dirA, 'issuance/ingredient-batches.json'),
      );
      const repoB = new JsonIngredientBatchWorkflowRepository(
        join(dirB, 'issuance/ingredient-batches.json'),
      );
      const supplierSession = {
        authenticated: true,
        authorizationReady: true,
        address: supplier,
        walletAddress: supplier,
        role: CompanyRole.SUPPLIER,
        sessionId: 's',
        onChainAuthorization: {
          role: CompanyRole.SUPPLIER,
          status: 'AUTHORIZED',
          authorized: true,
          credentialHash: id('sup-role-cred'),
        },
      };
      const batchAuth = {
        getSession: async () => supplierSession,
        requireSession: async () => supplierSession,
      } as any;
      const batchGateway = {
        assertDeployment: async () => undefined,
        getSupplierAccess: async () => ({
          role: 2,
          status: 1,
          credentialAuthorized: true,
          issuePermission: true,
          registerPermission: true,
        }),
        hasPermission: async () => true,
        isCredentialValid: async () => true,
        getStakeholderCredential: async () => ({
          role: 2,
          status: 1,
          credentialHash: id('sup-role-cred'),
        }),
        getBatch: async () => undefined,
        listBatches: async () => [],
      } as any;
      const batchServiceA = new IngredientBatchService({
        agentProvider: { getAgent: async () => ({}) } as any,
        authService: batchAuth,
        contentStore: store,
        gateway: batchGateway,
        repository: repoA,
      });
      const png1x1 = Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
        'hex',
      );
      const certDocId = '11111111-1111-4111-8111-111111111111';
      const certOpId = '22222222-2222-4222-8222-222222222222';
      const certEntryId = '33333333-3333-4333-8333-333333333333';
      const storedCert = await batchServiceA.uploadCertificationDocument('s', {
        id: certDocId,
        operationId: certOpId,
        certificationId: certEntryId,
        fileName: 'halal-cert.png',
        mimeType: 'image/png',
        data: png1x1.toString('base64'),
      });
      // Backend B has an empty repository (no ingredient-batches.json or .attachments) and must recover via IPFS CID
      const batchServiceB = new IngredientBatchService({
        agentProvider: { getAgent: async () => ({}) } as any,
        authService: batchAuth,
        contentStore: store,
        gateway: batchGateway,
        repository: repoB,
      });
      await expect(
        (batchServiceB as any).verifyAttachments(
          {
            operationId: certOpId,
            certificationEntries: [{ id: certEntryId, documents: [storedCert] }],
          },
          supplier,
        ),
      ).resolves.toBeUndefined();

      // 3. Physical custody receipt anchored on-chain and recovered on fresh Backend B without custody-receipts.json
      const transferId = id('int-custody-transfer-1');
      const productBatchId = id('int-product-batch-1');
      const actualArrivalAt = '2026-12-07T09:15:00.000Z';
      const receiptJson = JSON.stringify({
        transferId,
        actualArrivalAt,
        actualQuantity: '10',
        damagedQuantity: '0',
        rejectedQuantity: '0',
      });
      const receiptHash = sha256(toUtf8Bytes(receiptJson));
      const storedReceipt = await store.encryptAndStore(receiptJson, transferId);
      const retailerSession = {
        authenticated: true,
        authorizationReady: true,
        address: retailer,
        walletAddress: retailer,
        role: CompanyRole.RETAILER,
        sessionId: 's',
        onChainAuthorization: {
          role: CompanyRole.RETAILER,
          status: 'AUTHORIZED',
          authorized: true,
        },
      };
      const custodyTransferB = new CustodyTransferService({
        authService: {
          getSession: async () => retailerSession,
          requireSession: async () => retailerSession,
        } as any,
        configuration: () => ({
          chainId: 31337,
          contractAddress: '0x7000000000000000000000000000000000000007',
          publicAppUrl: 'http://localhost:5173',
        }),
        contentStore: store,
        gateway: {
          getReceiptEvidenceReference: async () => ({
            cid: storedReceipt.cid,
            contentHash: receiptHash,
          }),
          getTransfer: async () => ({
            transferId,
            productBatchId,
            sender: distributor,
            recipient: retailer,
            quantity: 10n,
            expectedAt: Math.floor(Date.now() / 1000) + 3600,
            dispatchedAt: Math.floor(Date.now() / 1000) - 600,
            status: 2,
            shipmentHash: id('ship-hash'),
            shipmentCid: '',
            receiptHash,
            receiptCid: storedReceipt.cid,
            receivedAt: Math.floor(Date.now() / 1000),
            usable: 10n,
            damaged: 0n,
            rejected: 0n,
            missing: 0n,
            senderCredentialId: ZeroHash,
            recipientCredentialId: ZeroHash,
          }),
        } as any,
        hasReceiptPermission: async () => true,
        receiptRepository: undefined,
      });
      const recoveredTransfer = await custodyTransferB.getTransfer('s', { transferId });
      expect(recoveredTransfer.actualArrivalAt).toBe(actualArrivalAt);

      for (const localFile of [
        'applications/company-metadata.json',
        'applications/documents.encrypted.json',
        'issuance/ingredient-batches.json',
        'issuance/ingredient-batches.json.attachments',
        'issuance/custody-receipts.json',
        'issuance/production-flow.json',
      ]) {
        await expect(stat(join(dirB, localFile))).rejects.toMatchObject({ code: 'ENOENT' });
      }
    } finally {
      await rm(dirA, { recursive: true, force: true });
      await rm(dirB, { recursive: true, force: true });
    }
  });

  it('recovers encrypted business records via a real HTTP IPFS pinning/gateway server without local business JSON', async () => {
    const pinned = new Map<string, string>();
    const server = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/pinning/pinFileToIPFS') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks).toString('utf8');
        const payloadJson = body
          .split(/\r?\n\r?\n/)[1]
          ?.split(/\r?\n--/)[0]
          ?.trim();
        if (!payloadJson) {
          res.writeHead(400).end('Missing encrypted envelope');
          return;
        }
        const cid = `bafkrei${'a'.repeat(53)}`;
        pinned.set(cid, payloadJson);
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ IpfsHash: cid }));
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/ipfs/')) {
        const cid = req.url.slice('/ipfs/'.length);
        const envelope = pinned.get(cid);
        if (!envelope) {
          res.writeHead(404).end('Not found');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(envelope);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const key = randomBytes(32);
    const dirB = await mkdtemp(join(tmpdir(), 'tc-http-ipfs-recover-'));
    try {
      const storeA = new IpfsEncryptedCredentialStore(
        key,
        `${baseUrl}/pinning/pinFileToIPFS`,
        'test-token',
        `${baseUrl}/ipfs`,
      );
      const receiptBody = {
        notes: 'Recovered over real localhost HTTP IPFS',
        usableQuantity: '10',
      };
      const uploaded = await storeA.encryptAndStore(
        JSON.stringify(receiptBody),
        id('http-receipt'),
      );
      expect(pinned.has(uploaded.cid)).toBe(true);
      expect(pinned.get(uploaded.cid)).not.toContain('Recovered over real localhost HTTP IPFS');

      const storeB = new IpfsEncryptedCredentialStore(
        key,
        `${baseUrl}/pinning/pinFileToIPFS`,
        'test-token',
        `${baseUrl}/ipfs`,
      );
      const recoveredRaw = await storeB.retrieveAndDecrypt(uploaded.cid);
      expect(JSON.parse(recoveredRaw)).toEqual(receiptBody);
      await expect(stat(join(dirB, 'issuance/custody-receipts.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dirB, { recursive: true, force: true });
    }
  });

  it('recovers encrypted business records via a real HTTP IPFS pinning/gateway server without local business JSON', async () => {
    const pinned = new Map<string, string>();
    const server = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/pinning/pinFileToIPFS') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks).toString('utf8');
        const payloadJson = body
          .split(/\r?\n\r?\n/)[1]
          ?.split(/\r?\n--/)[0]
          ?.trim();
        if (!payloadJson) {
          res.writeHead(400).end('Missing encrypted envelope');
          return;
        }
        const cid = `bafkrei${'a'.repeat(53)}`;
        pinned.set(cid, payloadJson);
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ IpfsHash: cid }));
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/ipfs/')) {
        const cid = req.url.slice('/ipfs/'.length);
        const envelope = pinned.get(cid);
        if (!envelope) {
          res.writeHead(404).end('Not found');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(envelope);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const key = randomBytes(32);
    const dirB = await mkdtemp(join(tmpdir(), 'tc-http-ipfs-recover-'));
    try {
      const storeA = new IpfsEncryptedCredentialStore(
        key,
        `${baseUrl}/pinning/pinFileToIPFS`,
        'test-token',
        `${baseUrl}/ipfs`,
      );
      const receiptBody = {
        notes: 'Recovered over real localhost HTTP IPFS',
        usableQuantity: '10',
      };
      const uploaded = await storeA.encryptAndStore(
        JSON.stringify(receiptBody),
        id('http-receipt'),
      );
      expect(pinned.has(uploaded.cid)).toBe(true);
      expect(pinned.get(uploaded.cid)).not.toContain('Recovered over real localhost HTTP IPFS');

      const storeB = new IpfsEncryptedCredentialStore(
        key,
        `${baseUrl}/pinning/pinFileToIPFS`,
        'test-token',
        `${baseUrl}/ipfs`,
      );
      const recoveredRaw = await storeB.retrieveAndDecrypt(uploaded.cid);
      expect(JSON.parse(recoveredRaw)).toEqual(receiptBody);
      await expect(stat(join(dirB, 'issuance/custody-receipts.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dirB, { recursive: true, force: true });
    }
  });

  it('handles deleted, empty, and corrupted local JSON stores across repositories without losing data or misclassifying errors', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-local-fault-matrix-'));
    const store = createSharedEncryptedIpfsStore();
    try {
      const corruptBytes = Buffer.from('{truncated-json');
      const sub = join(dir, 'corrupted');
      await mkdir(sub, { recursive: true });

      // 1. IngredientBatchWorkflowRepository & .attachments: corrupt bytes preserved, never overwritten with {}
      const batchPath = join(sub, 'ingredient-batches.json');
      await writeFile(batchPath, corruptBytes);
      await writeFile(`${batchPath}.attachments`, corruptBytes);
      const batchRepo = new JsonIngredientBatchWorkflowRepository(batchPath);
      await expect(batchRepo.listForSupplier(supplier)).rejects.toBeInstanceOf(
        JsonCacheCorruptionError,
      );
      await expect(
        batchRepo.save({
          batchId: id('b-1'),
          credentialHash: id('h-1'),
          credentialId: id('c-1'),
          encryptedCid: 'bafy-1',
          encryptedPayload: (await store.encryptAndStore('{"ok":true}')).payload,
          expiresAt: 2_000_000_000,
          issuerDid: 'did:key:z1',
          metadataHash: id('m-1'),
          producedAt: 1_700_000_000,
          quantity: '10',
          supplierWallet: supplier,
          unit: 'kg',
        }),
      ).rejects.toBeInstanceOf(JsonCacheCorruptionError);
      await expect(batchRepo.findAttachment('att-1')).rejects.toBeInstanceOf(
        JsonCacheCorruptionError,
      );
      expect(await readFile(batchPath)).toEqual(corruptBytes);
      expect(await readFile(`${batchPath}.attachments`)).toEqual(corruptBytes);

      // 2. JsonProductionFlowRepository: preserves corrupt bytes, throws ProductionFlowPersistenceError
      const flowPath = join(sub, 'production-flow.json');
      await writeFile(flowPath, corruptBytes);
      const flowRepo = new JsonProductionFlowRepository(flowPath);
      await expect(flowRepo.findEvidence(id('req-1'))).rejects.toBeInstanceOf(
        ProductionFlowPersistenceError,
      );
      expect(await readFile(flowPath)).toEqual(corruptBytes);

      // 3. JsonReceiptWorkflowRepository: preserves corrupt bytes, throws ReceiptWorkflowPersistenceError
      const receiptPath = join(sub, 'custody-receipts.json');
      await writeFile(receiptPath, corruptBytes);
      const receiptRepo = new JsonReceiptWorkflowRepository(receiptPath);
      await expect(receiptRepo.list()).rejects.toBeInstanceOf(ReceiptWorkflowPersistenceError);
      expect(await readFile(receiptPath)).toEqual(corruptBytes);

      // 4. JsonApplicationMetadataRepository & ApplicationDocuments: preserves corrupt bytes, throws JsonCacheCorruptionError
      const metaPath = join(sub, 'company-metadata.json');
      await writeFile(metaPath, corruptBytes);
      const metaRepo = new JsonApplicationMetadataRepository(metaPath);
      await expect(metaRepo.find(id('app-1'))).rejects.toBeInstanceOf(JsonCacheCorruptionError);
      expect(await readFile(metaPath)).toEqual(corruptBytes);

      const docsPath = join(sub, 'documents.encrypted.json');
      await writeFile(docsPath, corruptBytes);
      const appDocs = new ApplicationDocuments(docsPath, () => store);
      await expect(appDocs.read(id('app-1'), supplier)).rejects.toBeInstanceOf(
        JsonCacheCorruptionError,
      );
      expect(await readFile(docsPath)).toEqual(corruptBytes);

      // 5. JsonDidCommRepository & BackendDidCommAgentService: preserves corrupt bytes, throws JsonCacheCorruptionError
      const didcommPath = join(sub, 'didcomm-state.json');
      await writeFile(didcommPath, corruptBytes);
      const didcommRepo = new JsonDidCommRepository(didcommPath);
      await expect(didcommRepo.listIdentities()).rejects.toBeInstanceOf(JsonCacheCorruptionError);
      expect(await readFile(didcommPath)).toEqual(corruptBytes);

      const agentPath = join(sub, 'backend-agents.json');
      await writeFile(agentPath, corruptBytes);
      const agentService = new BackendDidCommAgentService(agentPath, randomBytes(32));
      await expect(agentService.list()).rejects.toBeInstanceOf(JsonCacheCorruptionError);
      expect(await readFile(agentPath)).toEqual(corruptBytes);

      // Every corrupt file had a .bak backup created.
      const files = await readdir(sub);
      expect(files.filter((name) => name.endsWith('.bak')).length).toBeGreaterThanOrEqual(8);

      // Empty (0-byte) files initialize cleanly without creating .bak backups.
      const emptySub = join(dir, 'empty');
      await mkdir(emptySub, { recursive: true });
      const emptyBatchPath = join(emptySub, 'ingredient-batches.json');
      await writeFile(emptyBatchPath, Buffer.alloc(0));
      const emptyBatchRepo = new JsonIngredientBatchWorkflowRepository(emptyBatchPath);
      await expect(emptyBatchRepo.listForSupplier(supplier)).resolves.toEqual([]);
      await emptyBatchRepo.save({
        batchId: id('b-empty'),
        credentialHash: id('h-empty'),
        credentialId: id('c-empty'),
        encryptedCid: 'bafy-empty',
        encryptedPayload: (await store.encryptAndStore('{"ok":true}')).payload,
        expiresAt: 2_000_000_000,
        issuerDid: 'did:key:z1',
        metadataHash: id('m-empty'),
        producedAt: 1_700_000_000,
        quantity: '10',
        supplierWallet: supplier,
        unit: 'kg',
      });
      await expect(emptyBatchRepo.listForSupplier(supplier)).resolves.toHaveLength(1);
      expect((await readdir(emptySub)).some((name) => name.endsWith('.bak'))).toBe(false);

      // Deleted (missing) files initialize cleanly and serialize concurrent atomic writes across instances.
      const cleanSub = join(dir, 'deleted');
      const metaA = new JsonApplicationMetadataRepository(join(cleanSub, 'company-metadata.json'));
      const metaB = new JsonApplicationMetadataRepository(join(cleanSub, 'company-metadata.json'));
      await Promise.all([
        metaA.save({
          applicationId: id('app-a'),
          companyName: 'Company A',
          companyRegistrationNumber: 'REG-A',
          profileHash: id('p-a'),
        }),
        metaB.save({
          applicationId: id('app-b'),
          companyName: 'Company B',
          companyRegistrationNumber: 'REG-B',
          profileHash: id('p-b'),
        }),
      ]);
      expect(await metaA.find(id('app-a'))).toMatchObject({ companyName: 'Company A' });
      expect(await metaA.find(id('app-b'))).toMatchObject({ companyName: 'Company B' });

      const didA = new JsonDidCommRepository(join(cleanSub, 'didcomm-state.json'));
      const didB = new JsonDidCommRepository(join(cleanSub, 'didcomm-state.json'));
      await Promise.all([
        didA.saveIdentity({
          companyName: 'A',
          did: 'did:key:zA',
          registeredAt: new Date().toISOString(),
          role: 'SUPPLIER',
          wallet: supplier,
        }),
        didB.saveIdentity({
          companyName: 'B',
          did: 'did:key:zB',
          registeredAt: new Date().toISOString(),
          role: 'DISTRIBUTOR',
          wallet: distributor,
        }),
      ]);
      expect(await didA.listIdentities()).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('persists minimal reference-only JSON caches without duplicated payloads and isolates deployments', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-minimal-cache-'));
    try {
      const batchId = id('minimal-batch');
      const credentialId = id('minimal-cred');
      const credentialHash = id('minimal-cred-hash');
      const metadataHash = id('minimal-meta-hash');
      const batchPath = join(dir, 'ingredient-batches.json');
      const batchRepo = new JsonIngredientBatchWorkflowRepository(batchPath);
      await batchRepo.save({
        batchId,
        credentialId,
        credentialHash,
        encryptedCid: 'QmMinimalBatchCid111111111111111111111111111111',
        metadataHash,
        quantity: '100',
        unit: 'kg',
        supplierWallet: supplier,
      });
      await batchRepo.saveAttachment!({
        id: 'att-1',
        operationId: 'op-1',
        certificationId: 'cert-1',
        supplierWallet: supplier,
        sha256: 'a'.repeat(64),
        cid: 'QmMinimalAttachmentCid11111111111111111111111111',
      });
      const savedBatches = JSON.parse(await readFile(batchPath, 'utf8'));
      expect(savedBatches[batchId.toLowerCase()]).toEqual({
        batchId,
        credentialId,
        credentialHash,
        encryptedCid: 'QmMinimalBatchCid111111111111111111111111111111',
        metadataHash,
      });
      const savedAttachments = JSON.parse(await readFile(`${batchPath}.attachments`, 'utf8'));
      expect(savedAttachments['att-1']).not.toHaveProperty('payload');

      const rolePath = join(dir, 'company-role.json');
      const roleRepo = new JsonCompanyRoleIssuanceRepository(rolePath);
      const appId = id('minimal-app');
      await roleRepo.save({
        applicationId: appId,
        applicantWallet: supplier,
        credentialId,
        credentialHash,
        encryptedCredentialCid: 'QmMinimalRoleCid1111111111111111111111111111111',
      });
      const savedRoles = JSON.parse(await readFile(rolePath, 'utf8'));
      expect(savedRoles[appId.toLowerCase()]).toEqual({
        applicationId: appId,
        credentialId,
        credentialHash,
        encryptedCid: 'QmMinimalRoleCid1111111111111111111111111111111',
        walletAddress: supplier,
      });

      const receiptPath = join(dir, 'custody-receipts.json');
      const receiptRepo = new JsonReceiptWorkflowRepository(receiptPath);
      const transferId = id('minimal-transfer');
      await receiptRepo.save({
        actor: distributor,
        cid: 'QmMinimalReceiptCid1111111111111111111111111111',
        contentHash: id('receipt-hash'),
        createdAt: '2026-12-07T00:00:00.000Z',
        kind: 'RECEIPT',
        schemaVersion: 2,
        transferId,
      });
      const savedReceipts = JSON.parse(await readFile(receiptPath, 'utf8'));
      expect(Object.values(savedReceipts)[0]).not.toHaveProperty('payload');

      const flowPath = join(dir, 'production-flow.json');
      const flowRepo = new JsonProductionFlowRepository(flowPath);
      const offerId = id('minimal-offer');
      await flowRepo.savePrivate('transfers', {
        id: offerId,
        owner: supplier,
        recordType: 'custody-offer',
        participants: [supplier, distributor],
        contentHash: id('offer-hash'),
        cid: 'QmMinimalOfferCid111111111111111111111111111111',
      });
      const savedFlow = JSON.parse(await readFile(flowPath, 'utf8'));
      expect(savedFlow.transfers[offerId.toLowerCase()]).not.toHaveProperty('payload');

      // Cross-deployment ReadModelGateway isolation: switching chainId or ordersAddress clears cached entries.
      clearReadModel();
      const readA = vi.fn(async () => ({ status: '1' }));
      const gwA = new ReadModelGateway({
        chainId: 11155111,
        address: ordersAddress,
        read: readA,
        events: vi.fn(async () => []),
        prepare: vi.fn(),
        syncEvents: vi.fn(async () => {}),
      });
      await gwA.display(() => gwA.read('orders', 'getOrder', [id('ord-1')]));
      expect(readA).toHaveBeenCalledTimes(1);

      const readB = vi.fn(async () => ({ status: '2' }));
      const gwB = new ReadModelGateway({
        chainId: 11155111,
        address: `0x${'6'.repeat(40)}`,
        read: readB,
        events: vi.fn(async () => []),
        prepare: vi.fn(),
        syncEvents: vi.fn(async () => {}),
      });
      await expect(
        gwB.display(() => gwB.read('orders', 'getOrder', [id('ord-1')])),
      ).resolves.toEqual({
        status: '2',
      });
      expect(readB).toHaveBeenCalledTimes(1);
      clearReadModel();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
