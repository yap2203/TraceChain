import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CompanyRole } from '@tracechain/shared';
import { Interface, id, encodeBytes32String } from 'ethers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ssiMocks = vi.hoisted(() => ({
  parseCredential: vi.fn(),
  safeParseCredential: vi.fn(),
  verifyCredential: vi.fn(),
  verifyPresentation: vi.fn(),
}));
vi.mock('@tracechain/ssi', async (importOriginal) => {
  const original = await importOriginal<typeof import('@tracechain/ssi')>();
  return {
    ...original,
    ingredientCredentialSchema: {
      parse: ssiMocks.parseCredential,
      safeParse: ssiMocks.safeParseCredential,
    },
    verifyIngredientCredential: ssiMocks.verifyCredential,
    verifyIngredientEvidencePresentation: ssiMocks.verifyPresentation,
  };
});

import type { AuthService } from '../auth/auth.service.js';
import type { SessionRecord } from '../auth/auth.types.js';
import type { IngredientBatchWorkflowRepository } from '../ingredient-batches/ingredient-batch.repository.js';
import type { EncryptedCredentialPayload } from '../ssi/encrypted-credential.store.js';
import type { StakeholderDirectory } from '../stakeholder-directory/stakeholder-directory.service.js';
import {
  EthersProductionFlowGateway,
  type ProductionFlowGateway,
} from './production-flow.gateway.js';
import {
  JsonProductionFlowRepository,
  ProductionFlowPersistenceError,
  type EvidenceWorkflowRecord,
  type ProductionFlowRepository,
} from './production-flow.repository.js';
import { ProductionFlowService } from './production-flow.service.js';

const NOW = new Date('2026-11-06T08:00:00.000Z');
const MANUFACTURER = '0x3000000000000000000000000000000000000003';
const SUPPLIER = '0x2000000000000000000000000000000000000002';
const DISTRIBUTOR = '0x4000000000000000000000000000000000000004';
const RETAILER = '0x5000000000000000000000000000000000000005';
const BATCH_ID = `0x${'11'.repeat(32)}`;
const PRODUCT_ID = `0x${'22'.repeat(32)}`;
const CREDENTIAL_ID = `0x${'33'.repeat(32)}`;
const ADDRESSES = {
  stakeholder: '0x1000000000000000000000000000000000000001',
  credential: '0x5000000000000000000000000000000000000005',
  ingredient: '0x6000000000000000000000000000000000000006',
  evidence: '0x7000000000000000000000000000000000000007',
  product: '0x8000000000000000000000000000000000000008',
  custody: '0x9000000000000000000000000000000000000009',
};
const PAYLOAD: EncryptedCredentialPayload = {
  algorithm: 'aes-256-gcm',
  authTag: 'tag',
  ciphertext: 'ciphertext',
  iv: 'iv',
  version: 1,
};

describe('production flow service', () => {
  let evidence = new Map<string, EvidenceWorkflowRecord>();
  let gateway: ProductionFlowGateway;
  let repository: ProductionFlowRepository;
  let service: ProductionFlowService;
  let encryptedWrites: string[];

  beforeEach(() => {
    evidence = new Map();
    encryptedWrites = [];
    ssiMocks.parseCredential.mockImplementation((value) => value);
    ssiMocks.safeParseCredential.mockImplementation((value) => ({ data: value, success: true }));
    ssiMocks.verifyCredential.mockResolvedValue({
      credentialHash: 'aa'.repeat(32),
      reasons: [],
      verified: true,
    });
    ssiMocks.verifyPresentation.mockResolvedValue({
      credential: { credentialSubject: { batchId: 'COCOA-001' }, id: 'urn:credential:1' },
      credentialHash: 'aa'.repeat(32),
      reasons: [],
      verified: true,
    });
    const prepared = {
      chainId: 31_337,
      data: '0x1234',
      to: ADDRESSES.evidence,
      value: '0x0' as const,
    };
    gateway = {
      assertDeployment: vi.fn().mockResolvedValue(undefined),
      getAccess: vi.fn().mockResolvedValue(true),
      getAccepted: vi.fn().mockResolvedValue(false),
      getCredential: vi.fn().mockResolvedValue({
        credentialHash: `0x${'44'.repeat(32)}`,
        credentialType: 2,
        expiresAt: 1_900_000_000,
        issuer: SUPPLIER,
        status: 1,
        subject: SUPPLIER,
      }),
      getEvidenceRequest: vi.fn().mockResolvedValue(null),
      getIngredient: vi.fn().mockResolvedValue({
        availableQuantity: '500',
        credentialId: CREDENTIAL_ID,
        encryptedCid: 'bafy',
        expiresAt: 1_900_000_000,
        metadataHash: `0x${'55'.repeat(32)}`,
        producedAt: 1_790_000_000,
        status: 1,
        supplier: SUPPLIER,
        totalQuantity: '500',
        unit: `0x${'00'.repeat(32)}`,
      }),
      getInventory: vi
        .fn()
        .mockResolvedValue({ available: '0', initialized: false, reserved: '0' }),
      getProduct: vi.fn().mockResolvedValue(null),
      getProductLinks: vi.fn().mockResolvedValue([]),
      getTransfer: vi.fn().mockResolvedValue(null),
      hasPermission: vi.fn().mockResolvedValue(true),
      isRoleAuthorized: vi.fn().mockResolvedValue(true),
      isTransferable: vi.fn().mockResolvedValue(true),
      listActiveDistributors: vi.fn().mockResolvedValue([DISTRIBUTOR]),
      listActiveRetailers: vi.fn().mockResolvedValue([RETAILER]),
      listReceivedProductBatchIds: vi.fn().mockResolvedValue([]),
      listEvidenceRequestIds: vi.fn().mockResolvedValue([]),
      listIngredients: vi.fn().mockResolvedValue([]),
      prepareAccept: vi.fn().mockReturnValue(prepared),
      prepareEvidenceRequest: vi.fn().mockReturnValue(prepared),
      prepareEvidenceResponse: vi.fn().mockReturnValue(prepared),
      prepareProduct: vi.fn().mockReturnValue({ ...prepared, to: ADDRESSES.product }),
      prepareTransfer: vi.fn().mockReturnValue({ ...prepared, to: ADDRESSES.custody }),
    };
    repository = {
      findEvidence: async (requestId) => evidence.get(requestId.toLowerCase()),
      findEvidenceByOperation: async (operationId, requester) =>
        [...evidence.values()].find(
          (record) => record.operationId === operationId && record.requester === requester,
        ),
      findPrivate: vi.fn().mockResolvedValue(undefined),
      saveEvidence: async (record) => {
        evidence.set(record.requestId.toLowerCase(), record);
      },
      savePrivate: vi.fn().mockResolvedValue(undefined),
    };
    service = createService(gateway, repository, manufacturerAuth(), encryptedWrites);
  });

  it('signals that shared request discovery is unavailable without the proof registry', async () => {
    expect(await service.listSharedCompanyRequests('session')).toBeUndefined();
  });

  it('does not use a local Ingredient Credential when its chain record has no CID', async () => {
    const dependencies = (service as any).dependencies;
    dependencies.contentStore.retrieveEnvelope = vi.fn();
    dependencies.ingredientRepository.find = vi.fn().mockResolvedValue({ batchId: BATCH_ID });
    vi.mocked(gateway.getCredential).mockResolvedValue(null);
    expect(await (service as any).ingredientRecord(BATCH_ID)).toBeUndefined();
    expect(dependencies.ingredientRepository.find).not.toHaveBeenCalled();
  });

  it('does not use a local Company Role Credential when its chain content reference is missing', async () => {
    gateway.companyCredential = vi.fn().mockResolvedValue(undefined);
    const dependencies = (service as any).dependencies;
    dependencies.companyRoleRepository = { list: vi.fn().mockResolvedValue([{}]) };
    await expect((service as any).companySource(MANUFACTURER, id('role'))).rejects.toMatchObject({
      code: 'ON_CHAIN_RECORD_MISMATCH',
    });
    expect(dependencies.companyRoleRepository.list).not.toHaveBeenCalled();
  });

  it('reads evidence request and response content from their CIDs instead of local copies', async () => {
    const prepared = await service.prepareEvidenceRequest('session', requestInput());
    const record = evidence.get(prepared.requestId!.toLowerCase())!;
    const dependencies = (service as any).dependencies;
    dependencies.contentStore.decrypt = vi.fn().mockResolvedValue('stale local content');
    expect(await (service as any).requestContent(record)).toBe(encryptedWrites[0]);

    const presentation = 'signed presentation';
    encryptedWrites.push(presentation);
    const responded = {
      ...record,
      response: {
        credentialId: CREDENTIAL_ID,
        presentationCid: `bafy-${encryptedWrites.length}`,
        presentationHash: `0x${createHash('sha256').update(presentation).digest('hex')}`,
        presentationExpiresAt: 1_900_000_000,
        presentationPayload: PAYLOAD,
      },
    };
    expect(await (service as any).responseContent(responded)).toBe(presentation);
    expect(dependencies.contentStore.decrypt).not.toHaveBeenCalled();

    encryptedWrites[0] = '';
    await expect((service as any).requestContent(record)).rejects.toMatchObject({
      code: 'ENCRYPTED_RECORD_UNAVAILABLE',
    });
  });

  it('prepares modern evidence without a local journal and recovers confirmation from the chain CID', async () => {
    const dependencies = (service as any).dependencies;
    dependencies.walletCompanyExchange = true;
    repository.findEvidenceByOperation = vi
      .fn()
      .mockRejectedValue(new Error('local journal unreadable'));
    repository.findEvidence = vi.fn().mockRejectedValue(new Error('local journal unreadable'));
    repository.saveEvidence = vi.fn().mockRejectedValue(new Error('local journal unreadable'));
    const input = requestInput();
    const prepared = await service.prepareEvidenceRequest('session', input);
    expect(prepared.state).toBe('TRANSACTION_REQUIRED');
    expect(repository.findEvidenceByOperation).not.toHaveBeenCalled();
    expect(repository.saveEvidence).not.toHaveBeenCalled();

    const anchored = vi.mocked(gateway.prepareEvidenceRequest).mock.calls.at(-1)![0];
    vi.mocked(gateway.getEvidenceRequest).mockResolvedValue({
      requester: MANUFACTURER,
      supplier: SUPPLIER,
      ingredientBatchId: anchored.batchId,
      challengeHash: anchored.challengeHash,
      claimsHash: anchored.claimsHash,
      requestCid: anchored.requestCid,
      dueAt: anchored.dueAt,
      status: 1,
      updatedAt: 0,
      presentationCid: '',
      presentationHash: id('none'),
      presentationExpiresAt: 0,
    });
    const confirmed = await service.prepareEvidenceRequest('session', input);
    expect(confirmed.state).toBe('COMPLETE');
    expect(confirmed.requestId).toBe(prepared.requestId);
    expect(repository.saveEvidence).not.toHaveBeenCalled();
  });

  it.each(['decryption', 'integrity'])(
    'evicts rejected remote Ingredient Credential ciphertext after %s failure',
    async (failure) => {
      const prepared = await service.prepareEvidenceRequest('session', requestInput());
      const record = evidence.get(prepared.requestId!.toLowerCase())!;
      vi.mocked(gateway.getEvidenceRequest).mockResolvedValue({
        requester: record.requester,
        supplier: record.supplier,
        ingredientBatchId: record.batchId,
        challengeHash: record.challengeHash,
        claimsHash: record.claimsHash,
        requestCid: record.requestCid,
        dueAt: record.dueAt,
        status: 1,
        updatedAt: 0,
        presentationCid: '',
        presentationHash: id('none'),
        presentationExpiresAt: 0,
      });
      const credential = await gateway.getCredential(CREDENTIAL_ID);
      vi.mocked(gateway.getCredential).mockResolvedValue({
        ...credential!,
        encryptedCid: 'bafy-remote-credential',
      });
      const invalidateEnvelope = vi.fn();
      const supplier = new ProductionFlowService({
        agentProvider: vi.fn(),
        authService: supplierAuth(),
        clock: () => NOW,
        gateway,
        repository,
        ingredientRepository: { find: vi.fn(), listForSupplier: vi.fn(), save: vi.fn() },
        contentStore: {
          invalidateEnvelope,
          retrieveEnvelope: vi.fn(async () => ({ ...PAYLOAD, ciphertext: 'remote' })),
          decrypt: vi.fn(async (payload) => {
            if (payload.ciphertext !== 'remote') return encryptedWrites[0]!;
            if (failure === 'decryption') throw new Error('Authentication failed');
            return JSON.stringify({ credential: { credentialSubject: {} }, metadata: {} });
          }),
          retrieveAndDecrypt: vi.fn(async () => encryptedWrites[0]!),
          encryptAndStore: vi.fn(),
        },
      });
      await expect(supplier.getEvidenceDetails('session', record.requestId)).rejects.toThrow();
      expect(invalidateEnvelope).toHaveBeenCalledExactlyOnceWith('bafy-remote-credential');
      expect(gateway.prepareEvidenceResponse).not.toHaveBeenCalled();
    },
  );

  it('recovers a confirmed evidence request from chain and IPFS without API A journal data', async () => {
    const prepared = await service.prepareEvidenceRequest('session', requestInput());
    const record = evidence.get(prepared.requestId!.toLowerCase())!;
    vi.mocked(gateway.getEvidenceRequest).mockResolvedValue({
      requester: record.requester,
      supplier: record.supplier,
      ingredientBatchId: record.batchId,
      challengeHash: record.challengeHash,
      claimsHash: record.claimsHash,
      requestCid: record.requestCid,
      dueAt: record.dueAt,
      status: 1,
      updatedAt: 0,
      presentationCid: '',
      presentationHash: id('none'),
      presentationExpiresAt: 0,
    });
    const deviceBEvidence = new Map<string, EvidenceWorkflowRecord>();
    const deviceBRepository: ProductionFlowRepository = {
      findEvidence: async (requestId) => deviceBEvidence.get(requestId.toLowerCase()),
      findEvidenceByOperation: async () => undefined,
      findPrivate: async () => undefined,
      saveEvidence: async (entry) => {
        deviceBEvidence.set(entry.requestId.toLowerCase(), entry);
      },
      savePrivate: async () => undefined,
    };
    const retrieveAndDecrypt = vi.fn(async (cid: string) => {
      if (cid !== record.requestCid) throw new Error('IPFS object unavailable');
      return encryptedWrites[0]!;
    });
    const deviceB = new ProductionFlowService({
      agentProvider: vi.fn(),
      authService: manufacturerAuth(),
      clock: () => NOW,
      contentStore: {
        decrypt: vi.fn(),
        encryptAndStore: vi.fn(),
        retrieveAndDecrypt,
      },
      gateway,
      ingredientRepository: {
        find: vi.fn(),
        listForSupplier: vi.fn().mockResolvedValue([]),
        save: vi.fn(),
      },
      repository: deviceBRepository,
    });

    await expect(deviceB.getEvidenceDetails('session', record.requestId)).resolves.toMatchObject({
      requestId: record.requestId,
      requester: MANUFACTURER,
      supplier: SUPPLIER,
    });
    expect(retrieveAndDecrypt).toHaveBeenCalledWith(record.requestCid);
    expect(deviceBEvidence.get(record.requestId.toLowerCase())).toMatchObject({
      requestCid: record.requestCid,
      requester: MANUFACTURER,
      supplier: SUPPLIER,
    });
  });
  it('binds delivery identity to a Supplier presenter and authorized Distributor verifier', async () => {
    const deliveryService = createService(
      gateway,
      repository,
      distributorAuth(),
      encryptedWrites,
      undefined,
      async () => true,
    );
    const context = {
      orderId: id('delivery-proof'),
      deliveryOrderId: id('delivery-order'),
      buyer: SUPPLIER,
      seller: DISTRIBUTOR,
      batchId: BATCH_ID,
      purpose: 'Check Supplier before collection',
      expiresAt: Math.floor(NOW.getTime() / 1000) + 600,
      requiredClaims: ['role', 'walletAddress'],
      optionalClaims: ['companyName'],
    };
    await deliveryService.startOrderIdentity('session', context);
    const record = evidence.get(context.orderId)!;
    expect(record.identityProof).toMatchObject({
      presenterRole: CompanyRole.SUPPLIER,
      presenterWallet: SUPPLIER,
      audience: DISTRIBUTOR.toLowerCase(),
      status: 'REQUESTED',
    });
    expect(record.deliveryOrderId).toBe(context.deliveryOrderId);
    const supplier = createService(
      gateway,
      repository,
      supplierAuth(),
      encryptedWrites,
      undefined,
      async () => true,
    );
    await expect(
      supplier.getCompanyIdentityProofStatus('session', context.orderId),
    ).resolves.toMatchObject({ status: 'REQUESTED' });
    const wrong = createService(
      gateway,
      repository,
      manufacturerAuth(),
      encryptedWrites,
      undefined,
      async () => true,
    );
    await expect(
      wrong.getCompanyIdentityProofMaterial('session', context.orderId),
    ).rejects.toMatchObject({ code: 'IDENTITY_PROOF_ACCESS_DENIED' });
    await supplier.declineCompanyIdentityProof('session', context.orderId);
    await expect(
      supplier.declineCompanyIdentityProof('session', context.orderId),
    ).rejects.toMatchObject({ code: 'IDENTITY_PROOF_REPLAY' });
    const stale = createService(
      gateway,
      repository,
      supplierAuth(),
      encryptedWrites,
      undefined,
      async () => false,
    );
    await expect(
      stale.getCompanyIdentityProofStatus('session', context.orderId),
    ).rejects.toMatchObject({ code: 'IDENTITY_PROOF_ACCESS_DENIED' });
  });
  it('does not treat an expired delivery proof as currently verified', async () => {
    const deliveryService = createService(
      gateway,
      repository,
      distributorAuth(),
      encryptedWrites,
      undefined,
      async () => true,
    );
    const context = {
      orderId: id('expired-delivery-proof'),
      deliveryOrderId: id('delivery-order'),
      buyer: SUPPLIER,
      seller: DISTRIBUTOR,
      batchId: BATCH_ID,
      purpose: 'Check Supplier',
      expiresAt: Math.floor(NOW.getTime() / 1000) + 600,
      requiredClaims: ['role'],
    };
    await deliveryService.startOrderIdentity('session', context);
    const proof = evidence.get(context.orderId)!.identityProof!;
    proof.status = 'VERIFIED';
    proof.expiresAt = Math.floor(NOW.getTime() / 1000) - 1;
    await expect(
      deliveryService.getCompanyIdentityProofStatus('session', context.orderId),
    ).resolves.toMatchObject({ status: 'EXPIRED' });
    vi.mocked(gateway.getAccess).mockResolvedValue(false);
    await expect(
      deliveryService.getCompanyIdentityProofStatus('session', context.orderId),
    ).rejects.toMatchObject({ code: 'ROLE_AUTHORIZATION_REQUIRED' });
  });

  it('rejects a wrong Company Role and a wallet that is no longer authorized on chain', async () => {
    const wrongRole = createService(gateway, repository, supplierAuth(), encryptedWrites);
    await expect(wrongRole.prepareEvidenceRequest('session', requestInput())).rejects.toMatchObject(
      { code: 'ROLE_AUTHORIZATION_REQUIRED', status: 403 },
    );
    vi.mocked(gateway.getAccess).mockResolvedValue(false);
    await expect(service.prepareEvidenceRequest('session', requestInput())).rejects.toMatchObject({
      code: 'ROLE_AUTHORIZATION_REQUIRED',
      status: 403,
    });
  });

  it('creates one encrypted, challenge-bound evidence request and reuses it on retry', async () => {
    const first = await service.prepareEvidenceRequest('session', requestInput());
    const second = await service.prepareEvidenceRequest('session', requestInput());
    expect(first.requestId).toBe(second.requestId);
    expect(encryptedWrites).toHaveLength(1);
    expect(gateway.prepareEvidenceRequest).toHaveBeenCalledTimes(2);
    const prepared = vi.mocked(gateway.prepareEvidenceRequest).mock.calls[0]?.[0];
    expect(prepared?.challengeHash).toMatch(/^0x[0-9a-f]{64}$/i);
    expect(prepared?.claimsHash).toMatch(/^0x[0-9a-f]{64}$/i);
  });
  it('reads only the authenticated Manufacturer stock at the selected location and decodes the registered unit', async () => {
    const batch = await gateway.getIngredient(BATCH_ID);
    vi.mocked(gateway.listIngredients).mockResolvedValue([
      { ...batch!, batchId: BATCH_ID, unit: encodeBytes32String('g') },
    ]);
    vi.mocked(gateway.getAccepted).mockResolvedValue(true);
    gateway.getReceivedAvailable = vi.fn().mockResolvedValue('875');
    const location = id('factory');
    const result = await service.listIngredients('session', location);
    expect(gateway.getReceivedAvailable).toHaveBeenCalledWith(BATCH_ID, MANUFACTURER, location);
    expect(result.batches[0]).toMatchObject({
      availableQuantity: '875',
      unit: 'g',
      accepted: true,
    });
  });
  it('lists Retailer source evidence from confirmed Product and Ingredient CIDs', async () => {
    const productBatchId = id('retailer-source-product');
    const ingredientBatchId = id('retailer-source-ingredient');
    const product = JSON.stringify({
      batchReference: 'retailer-source-product',
      productName: 'Bar',
    });
    const ingredientMetadata = { batchId: 'retailer-source-ingredient', ingredientName: 'Cocoa' };
    encryptedWrites.push(product, JSON.stringify({ metadata: ingredientMetadata }));
    vi.mocked(gateway.listReceivedProductBatchIds).mockResolvedValue([productBatchId]);
    vi.mocked(gateway.getProduct).mockResolvedValue({
      expiresAt: 1_900_000_000,
      manufacturer: MANUFACTURER,
      metadataHash: `0x${createHash('sha256').update(product).digest('hex')}`,
      producedAt: 1_790_000_000,
      publicCid: 'bafy-1',
      status: 1,
      totalQuantity: '100',
      unit: encodeBytes32String('each'),
    });
    vi.mocked(gateway.getProductLinks).mockResolvedValue([
      { batchId: ingredientBatchId, quantity: '25' },
    ]);
    vi.mocked(gateway.getIngredient).mockResolvedValue({
      ...(await gateway.getIngredient(BATCH_ID))!,
      encryptedCid: 'bafy-2',
      metadataHash: `0x${createHash('sha256').update(JSON.stringify(ingredientMetadata)).digest('hex')}`,
    });
    const retailer = createService(gateway, repository, retailerAuth(), encryptedWrites);
    expect((await retailer.listRetailerEvidenceOptions('session')).options).toMatchObject([
      {
        ingredientBatchId,
        ingredientBatchReference: 'retailer-source-ingredient',
        ingredientName: 'Cocoa',
        productBatchId,
        productBatchReference: 'retailer-source-product',
        productName: 'Bar',
      },
    ]);
    const registeredIngredient = await gateway.getIngredient(ingredientBatchId);
    let active = 0;
    let peak = 0;
    vi.mocked(gateway.getProductLinks).mockResolvedValue(
      Array.from({ length: 5 }, () => ({ batchId: ingredientBatchId, quantity: '5' })),
    );
    vi.mocked(gateway.getIngredient).mockImplementation(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      return registeredIngredient;
    });
    await retailer.listRetailerEvidenceOptions('session');
    expect(peak).toBe(2);
    vi.mocked(gateway.getProductLinks).mockResolvedValue([
      { batchId: ingredientBatchId, quantity: '25' },
    ]);
    encryptedWrites[1] = JSON.stringify({
      metadata: { ...ingredientMetadata, ingredientName: 'Tampered' },
    });
    await expect(retailer.listRetailerEvidenceOptions('session')).rejects.toMatchObject({
      code: 'ON_CHAIN_RECORD_MISMATCH',
    });
  });
  it('rejects duplicate ingredient IDs and checks each received balance independently', async () => {
    const input = productInput();
    await expect(
      service.prepareProduct('session', {
        ...input,
        ingredientLinks: [...input.ingredientLinks, ...input.ingredientLinks],
      }),
    ).rejects.toMatchObject({ code: 'DUPLICATE_INGREDIENT' });
    vi.mocked(gateway.getAccepted).mockResolvedValue(true);
    gateway.getReceivedAvailable = vi.fn().mockResolvedValue('499');
    await expect(
      service.prepareProduct('session', { ...input, productionLocation: id('factory') }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_INGREDIENT_QUANTITY' });
    expect(gateway.prepareProduct).not.toHaveBeenCalled();
  });
  it('reuses the open company-proof request when the Supplier asks again', async () => {
    const prepared = await service.prepareEvidenceRequest('session', requestInput());
    const workflow = evidence.get(prepared.requestId!.toLowerCase())!;
    vi.mocked(gateway.getEvidenceRequest).mockResolvedValue({
      challengeHash: workflow.challengeHash,
      claimsHash: workflow.claimsHash,
      dueAt: workflow.dueAt,
      ingredientBatchId: workflow.batchId,
      presentationCid: '',
      presentationExpiresAt: 0,
      presentationHash: id('none'),
      requestCid: workflow.requestCid,
      requester: workflow.requester,
      supplier: workflow.supplier,
      status: 1,
      updatedAt: 0,
    });
    workflow.identityProof = {
      audience: workflow.supplier,
      challenge: 'fresh-challenge',
      expiresAt: Math.floor(NOW.getTime() / 1000) + 900,
      presenterRole: 'MANUFACTURER',
      presenterWallet: workflow.requester,
      purpose: 'Company evidence',
      status: 'REQUESTED',
    };
    const supplierService = createService(gateway, repository, supplierAuth(), encryptedWrites);
    await supplierService.requestCompanyIdentityProof('session', prepared.requestId!);
    await supplierService.requestCompanyIdentityProof('session', prepared.requestId!);
    expect(workflow.identityProof.challenge).toBe('fresh-challenge');
    expect(workflow.identityProof.expiresAt).toBe(Math.floor(NOW.getTime() / 1000) + 900);
  });

  it('lets a Retailer request details of an active registered product before ordering without returning private claims', async () => {
    const retailer = createService(gateway, repository, retailerAuth(), encryptedWrites);
    vi.mocked(gateway.listReceivedProductBatchIds).mockResolvedValue([]);
    vi.mocked(gateway.getProduct).mockResolvedValue({
      manufacturer: MANUFACTURER,
      status: 1,
      expiresAt: Math.floor(NOW.getTime() / 1000) + 86400,
    } as any);
    vi.mocked(gateway.getProductLinks).mockResolvedValue([{ batchId: BATCH_ID, quantity: '1' }]);
    vi.mocked(gateway.isRoleAuthorized).mockResolvedValue(true);
    const input = { ...requestInput(), productBatchId: id('browse-product') };
    const result = await retailer.prepareEvidenceRequest('session', input);
    expect(result.requestId).toBeTruthy();
    expect(result).not.toHaveProperty('credential');
    expect(result).not.toHaveProperty('presentation');
    vi.mocked(gateway.getProductLinks).mockResolvedValue([]);
    await expect(
      retailer.prepareEvidenceRequest('session', {
        ...input,
        operationId: '88888888-8888-4888-8888-888888888888',
      }),
    ).rejects.toMatchObject({ code: 'INGREDIENT_NOT_LINKED' });
  });

  it('rejects an expired evidence request before preparing a Supplier response', async () => {
    const input = requestInput();
    const result = await service.prepareEvidenceRequest('session', input);
    const saved = evidence.get(result.requestId!)!;
    evidence.set(result.requestId!, { ...saved, dueAt: Math.floor(NOW.getTime() / 1000) - 1 });
    vi.mocked(gateway.getEvidenceRequest).mockResolvedValue({
      challengeHash: saved.challengeHash,
      claimsHash: saved.claimsHash,
      dueAt: Math.floor(NOW.getTime() / 1000) - 1,
      ingredientBatchId: BATCH_ID,
      presentationCid: '',
      presentationExpiresAt: 0,
      presentationHash: `0x${'00'.repeat(32)}`,
      requestCid: saved.requestCid,
      requester: MANUFACTURER,
      status: 1,
      supplier: SUPPLIER,
      updatedAt: 0,
    });
    const supplierService = createService(gateway, repository, supplierAuth(), encryptedWrites);
    await expect(
      supplierService.prepareEvidenceResponse('session', result.requestId!),
    ).rejects.toMatchObject({ code: 'REQUEST_NOT_RESPONDABLE', status: 409 });
  });

  it('never signs a presentation itself, and accepts a stored one only with a matching credential', async () => {
    const operationId = '22222222-2222-4222-8222-222222222222';
    const requestId = id(`${operationId}:${MANUFACTURER}`);
    const ingredientBatchId = id('COCOA-001');
    const dueAt = Math.floor(new Date('2026-11-10').getTime() / 1000);
    const issuedAt = Math.floor(NOW.getTime() / 1000);
    const challenge = boundChallenge({
      batchId: ingredientBatchId,
      dueAt,
      issuedAt,
      purpose: 'Product traceability',
      requestId,
      requesterWallet: MANUFACTURER,
      supplierWallet: SUPPLIER,
      verifierWallet: MANUFACTURER,
    });
    const ingredientRecord = {
      batchId: ingredientBatchId,
      credentialHash: `0x${'aa'.repeat(32)}`,
      credentialId: id('urn:credential:1'),
      encryptedCid: 'bafy-ingredient',
      encryptedPayload: { ...PAYLOAD, ciphertext: 'ingredient' },
      expiresAt: 1_900_000_000,
      issuerDid: 'did:example:supplier',
      metadataHash: `0x${'bb'.repeat(32)}`,
      producedAt: 1_790_000_000,
      quantity: '500',
      supplierWallet: SUPPLIER,
      unit: 'kg',
    };
    const workflow: EvidenceWorkflowRecord = {
      batchId: ingredientBatchId,
      challengeHash: id(challenge),
      claimsHash: `0x${'cc'.repeat(32)}`,
      dueAt,
      operationId,
      requestCid: 'bafy-request',
      requestId,
      requestPayload: { ...PAYLOAD, ciphertext: 'request' },
      requester: MANUFACTURER,
      supplier: SUPPLIER,
    };
    evidence.set(requestId.toLowerCase(), workflow);
    vi.mocked(gateway.getIngredient).mockResolvedValue({
      availableQuantity: '500',
      credentialId: ingredientRecord.credentialId,
      encryptedCid: 'bafy-ingredient',
      expiresAt: 1_900_000_000,
      metadataHash: ingredientRecord.metadataHash,
      producedAt: 1_790_000_000,
      status: 1,
      supplier: SUPPLIER,
      totalQuantity: '500',
      unit: `0x${'00'.repeat(32)}`,
    });
    vi.mocked(gateway.getEvidenceRequest).mockResolvedValue({
      challengeHash: workflow.challengeHash,
      claimsHash: workflow.claimsHash,
      dueAt: workflow.dueAt,
      ingredientBatchId,
      presentationCid: '',
      presentationExpiresAt: 0,
      presentationHash: `0x${'00'.repeat(32)}`,
      requestCid: workflow.requestCid,
      requester: MANUFACTURER,
      status: 1,
      supplier: SUPPLIER,
      updatedAt: 0,
    });
    const serializedByPayload = new Map<string, string>([
      [
        'ingredient',
        JSON.stringify({
          credential: { credentialSubject: { batchId: 'COCOA-001' }, id: 'urn:credential:1' },
        }),
      ],
      [
        'request',
        JSON.stringify({
          batchId: ingredientBatchId,
          challenge,
          dueAt,
          issuedAt,
          reason: 'Product traceability',
          requestId,
          requester: MANUFACTURER,
          requesterRole: CompanyRole.MANUFACTURER,
          supplier: SUPPLIER,
        }),
      ],
    ]);
    const contentStore = {
      decrypt: async (payload: EncryptedCredentialPayload) =>
        serializedByPayload.get(payload.ciphertext) ?? JSON.stringify({ proof: { jwt: 'vp' } }),
      encryptAndStore: async (value: string) => {
        serializedByPayload.set('presentation', value);
        return { cid: 'bafy-presentation', payload: { ...PAYLOAD, ciphertext: 'presentation' } };
      },
    };
    const ingredientRepository: IngredientBatchWorkflowRepository = {
      find: vi.fn().mockResolvedValue(ingredientRecord),
      listForSupplier: vi.fn().mockResolvedValue([ingredientRecord]),
      save: vi.fn(),
    };
    const supplierService = new ProductionFlowService({
      agentProvider: vi.fn().mockResolvedValue({}),
      authService: supplierAuth(),
      clock: () => NOW,
      contentStore,
      gateway,
      ingredientRepository,
      repository,
    });
    await expect(
      supplierService.prepareEvidenceResponse('session', requestId),
    ).rejects.toMatchObject({ code: 'PRESENTATION_DOMAIN_UNAVAILABLE', status: 503 });
    expect(gateway.prepareEvidenceResponse).not.toHaveBeenCalled();

    // A response recorded before backend signing was removed.
    const historical = JSON.stringify({
      expirationDate: '2026-11-08T00:00:00.000Z',
      holder: ingredientRecord.issuerDid,
      proof: { jwt: 'presentation.jwt.value' },
      verifiableCredential: [
        {
          credentialSubject: {
            allergenInformation: 'May contain soy',
            batchId: 'COCOA-001',
            category: 'Cocoa',
            certifications: ['Organic'],
            expiryDate: '2027-01-01T00:00:00.000Z',
            ingredientName: 'Cocoa powder',
            origin: 'Malaysia',
            productionDate: '2026-10-01T00:00:00.000Z',
            quantity: '500',
            unit: 'kg',
          },
          expirationDate: '2027-01-01T00:00:00.000Z',
          id: 'urn:credential:1',
        },
      ],
    });
    serializedByPayload.set('presentation', historical);
    const saved: EvidenceWorkflowRecord = {
      ...workflow,
      response: {
        credentialId: ingredientRecord.credentialId,
        presentationCid: 'bafy-presentation',
        presentationExpiresAt: ingredientRecord.expiresAt,
        presentationHash: `0x${createHash('sha256').update(historical).digest('hex')}`,
        presentationPayload: { ...PAYLOAD, ciphertext: 'presentation' },
      },
    };
    evidence.set(requestId.toLowerCase(), saved);

    vi.mocked(gateway.getEvidenceRequest).mockResolvedValue({
      challengeHash: workflow.challengeHash,
      claimsHash: workflow.claimsHash,
      dueAt: workflow.dueAt,
      ingredientBatchId,
      presentationCid: saved.response!.presentationCid,
      presentationExpiresAt: saved.response!.presentationExpiresAt,
      presentationHash: saved.response!.presentationHash,
      requestCid: workflow.requestCid,
      requester: MANUFACTURER,
      status: 2,
      supplier: SUPPLIER,
      updatedAt: 0,
    });
    vi.mocked(gateway.getCredential).mockResolvedValue({
      credentialHash: ingredientRecord.credentialHash,
      credentialType: 2,
      expiresAt: ingredientRecord.expiresAt,
      issuer: SUPPLIER,
      status: 1,
      subject: SUPPLIER,
    });
    const manufacturerService = new ProductionFlowService({
      agentProvider: vi.fn().mockResolvedValue({}),
      authService: manufacturerAuth(),
      clock: () => NOW,
      contentStore,
      gateway,
      ingredientRepository,
      repository,
    });
    const review = await manufacturerService.reviewEvidence('session', requestId);
    expect(review).toMatchObject({
      disclosure: 'FULL_INGREDIENT_CREDENTIAL',
      sharedClaims: { ingredientName: 'Cocoa powder', origin: 'Malaysia' },
      verification: { state: 'NOT_VERIFIED' },
    });
    const verification = await manufacturerService.verifyEvidence('session', requestId);
    expect(verification.checks.every((check) => check.passed)).toBe(true);
    await expect(manufacturerService.reviewEvidence('session', requestId)).resolves.toMatchObject({
      verification: { state: 'PASSED', verifiedAt: NOW.toISOString() },
    });
    const acceptance = await manufacturerService.prepareEvidenceAcceptance('session', requestId);
    expect(acceptance.state).toBe('TRANSACTION_REQUIRED');
    expect(gateway.prepareAccept).toHaveBeenCalledWith(requestId, ingredientRecord.credentialId);

    ssiMocks.verifyPresentation.mockResolvedValueOnce({
      credential: { credentialSubject: { batchId: 'OTHER-BATCH' }, id: 'urn:credential:1' },
      credentialHash: 'aa'.repeat(32),
      reasons: [],
      verified: true,
    });
    await expect(
      manufacturerService.prepareEvidenceAcceptance('session', requestId),
    ).rejects.toMatchObject({ code: 'ON_CHAIN_RECORD_MISMATCH', status: 409 });
    vi.mocked(gateway.getCredential).mockResolvedValueOnce({
      credentialHash: ingredientRecord.credentialHash,
      credentialType: 2,
      expiresAt: ingredientRecord.expiresAt,
      issuer: SUPPLIER,
      status: 2,
      subject: SUPPLIER,
    });
    await expect(
      manufacturerService.prepareEvidenceAcceptance('session', requestId),
    ).rejects.toMatchObject({ code: 'INGREDIENT_CREDENTIAL_INACTIVE', status: 409 });

    for (const invalidCredential of [
      { status: 3 },
      { credentialType: 1 },
      { subject: RETAILER },
      { issuer: RETAILER },
      { credentialHash: `0x${'99'.repeat(32)}` },
      { expiresAt: Math.floor(NOW.getTime() / 1_000) },
    ]) {
      vi.mocked(gateway.getCredential).mockResolvedValueOnce({
        credentialHash: ingredientRecord.credentialHash,
        credentialType: 2,
        expiresAt: ingredientRecord.expiresAt,
        issuer: SUPPLIER,
        status: 1,
        subject: SUPPLIER,
        ...invalidCredential,
      });
      await expect(
        manufacturerService.prepareEvidenceAcceptance('session', requestId),
      ).rejects.toMatchObject({ code: 'INGREDIENT_CREDENTIAL_INACTIVE', status: 409 });
    }

    vi.mocked(gateway.getAccepted).mockResolvedValue(true);
    vi.mocked(gateway.getEvidenceRequest).mockResolvedValue({
      ...(await gateway.getEvidenceRequest(requestId))!,
      status: 3,
    });
    const complete = await manufacturerService.prepareEvidenceAcceptance('session', requestId);
    expect(complete.state).toBe('COMPLETE');
  });

  it('treats completed Retailer acceptance as idempotent across an API restart', async () => {
    const requestId = id('retailer-accepted-request');
    evidence.set(requestId.toLowerCase(), {
      batchId: BATCH_ID,
      challengeHash: id('retailer-challenge'),
      claimsHash: id('retailer-claims'),
      dueAt: 1_900_000_000,
      operationId: '77777777-7777-4777-8777-777777777777',
      requestCid: 'bafy-retailer-request',
      requestId,
      requestPayload: PAYLOAD,
      requester: RETAILER,
      supplier: SUPPLIER,
    });
    vi.mocked(gateway.getEvidenceRequest).mockResolvedValue({
      challengeHash: id('retailer-challenge'),
      claimsHash: id('retailer-claims'),
      dueAt: 1_900_000_000,
      ingredientBatchId: BATCH_ID,
      presentationCid: 'bafy-retailer-presentation',
      presentationExpiresAt: 1_900_000_000,
      presentationHash: id('retailer-presentation'),
      requestCid: 'bafy-retailer-request',
      requester: RETAILER,
      status: 3,
      supplier: SUPPLIER,
      updatedAt: 1,
    });
    const contentStore = {
      decrypt: vi.fn().mockResolvedValue(JSON.stringify({ requesterRole: CompanyRole.RETAILER })),
      encryptAndStore: vi.fn(),
    };
    const dependencies = {
      agentProvider: vi.fn(),
      authService: retailerAuth(),
      clock: () => NOW,
      contentStore,
      gateway,
      ingredientRepository: {
        find: vi.fn(),
        listForSupplier: vi.fn().mockResolvedValue([]),
        save: vi.fn(),
      },
      repository,
    };

    await expect(
      new ProductionFlowService(dependencies).prepareEvidenceAcceptance('session', requestId),
    ).resolves.toMatchObject({ state: 'COMPLETE', status: 3 });
    await expect(
      new ProductionFlowService(dependencies).prepareEvidenceAcceptance('session', requestId),
    ).resolves.toMatchObject({ state: 'COMPLETE', status: 3 });
    expect(gateway.getAccepted).not.toHaveBeenCalled();
    expect(gateway.prepareAccept).not.toHaveBeenCalled();
  });

  it('conceals private evidence records from unrelated companies', async () => {
    const requestId = id('private-evidence-request');
    evidence.set(requestId.toLowerCase(), {
      batchId: BATCH_ID,
      challengeHash: id('private-challenge'),
      claimsHash: id('private-claims'),
      dueAt: 1_900_000_000,
      operationId: '88888888-8888-4888-8888-888888888888',
      requestCid: 'bafy-private-request',
      requestId,
      requestPayload: PAYLOAD,
      requester: MANUFACTURER,
      supplier: SUPPLIER,
    });
    const unrelated = createService(
      gateway,
      repository,
      {
        requireSession: vi
          .fn()
          .mockResolvedValue(
            session(CompanyRole.MANUFACTURER, '0x7000000000000000000000000000000000000007'),
          ),
      } as unknown as AuthService,
      encryptedWrites,
    );
    await expect(unrelated.getEvidenceDetails('session', requestId)).rejects.toMatchObject({
      code: 'REQUEST_NOT_FOUND',
      status: 404,
    });
    await expect(unrelated.reviewEvidence('session', requestId)).rejects.toMatchObject({
      code: 'REQUEST_NOT_FOUND',
      status: 404,
    });
    await expect(
      unrelated.certificationDocument('session', requestId, 'known-document-id'),
    ).rejects.toMatchObject({ code: 'REQUEST_NOT_FOUND', status: 404 });
  });

  it('shows source credential claims only to their Supplier, never to a requester before sharing', async () => {
    const prepared = await service.prepareEvidenceRequest('session', requestInput());
    const record = evidence.get(prepared.requestId!.toLowerCase())!;
    vi.mocked(gateway.getEvidenceRequest).mockResolvedValue({
      requester: record.requester,
      supplier: record.supplier,
      ingredientBatchId: record.batchId,
      challengeHash: record.challengeHash,
      claimsHash: record.claimsHash,
      requestCid: record.requestCid,
      dueAt: record.dueAt,
      status: 1,
      updatedAt: 0,
      presentationCid: '',
      presentationHash: id('none'),
      presentationExpiresAt: 0,
    });
    const sourcePayload = { ...PAYLOAD, ciphertext: 'supplier-only-credential' };
    const decrypt = vi.fn(async (payload: typeof PAYLOAD) =>
      payload.ciphertext === sourcePayload.ciphertext
        ? JSON.stringify({
            credential: { credentialSubject: { privateOriginAddress: 'Supplier secret' } },
          })
        : JSON.stringify({ claims: ['countryOfOrigin'] }),
    );
    const find = vi.fn().mockResolvedValue({
      supplierWallet: SUPPLIER,
      encryptedPayload: sourcePayload,
      credentialFormat: 'JWT_VC',
    });
    const dependencies = {
      agentProvider: vi.fn(),
      authService: manufacturerAuth(),
      clock: () => NOW,
      gateway,
      repository,
      contentStore: {
        decrypt,
        retrieveAndDecrypt: vi.fn(async () => JSON.stringify({ claims: ['countryOfOrigin'] })),
        encryptAndStore: vi.fn(),
      },
      ingredientRepository: { find, listForSupplier: vi.fn(), save: vi.fn() },
    };
    const requesterDetails = await new ProductionFlowService(dependencies).getEvidenceDetails(
      'session',
      record.requestId,
    );
    expect(requesterDetails).not.toHaveProperty('legacyClaims');
    expect(find).not.toHaveBeenCalled();
    expect(decrypt.mock.calls.some(([payload]) => payload === sourcePayload)).toBe(false);
    const supplier = {
      requireSession: vi.fn().mockResolvedValue(session(CompanyRole.SUPPLIER, SUPPLIER)),
    } as unknown as AuthService;
    const supplierDetails = await new ProductionFlowService({
      ...dependencies,
      authService: supplier,
    }).getEvidenceDetails('session', record.requestId);
    expect(supplierDetails.legacyClaims).toEqual({ privateOriginAddress: 'Supplier secret' });
  });

  it('rechecks live evidence participants and binding before any private read and whitelists inbox context', async () => {
    const prepared = await service.prepareEvidenceRequest('session', requestInput());
    const record = evidence.get(prepared.requestId!.toLowerCase())!;
    const chain = {
      requester: record.requester,
      supplier: record.supplier,
      ingredientBatchId: record.batchId,
      challengeHash: record.challengeHash,
      claimsHash: record.claimsHash,
      requestCid: record.requestCid,
      dueAt: record.dueAt,
      status: 1,
      updatedAt: 0,
      presentationCid: '',
      presentationHash: id('none'),
      presentationExpiresAt: 0,
    };
    const decrypt = vi.fn().mockResolvedValue(
      JSON.stringify({
        requesterRole: CompanyRole.MANUFACTURER,
        productBatchId: PRODUCT_ID,
        challenge: 'private-challenge',
        secret: 'not-for-inbox',
      }),
    );
    const reader = new ProductionFlowService({
      agentProvider: vi.fn(),
      authService: manufacturerAuth(),
      clock: () => NOW,
      gateway,
      repository,
      contentStore: {
        decrypt,
        retrieveAndDecrypt: vi.fn(async () => decrypt(undefined as never)),
        encryptAndStore: vi.fn(),
      },
      ingredientRepository: { find: vi.fn(), listForSupplier: vi.fn(), save: vi.fn() },
    });
    vi.mocked(gateway.listEvidenceRequestIds).mockResolvedValue([record.requestId]);
    vi.mocked(gateway.getEvidenceRequest).mockResolvedValue({ ...chain, requester: RETAILER });
    expect((await reader.listEvidence('session')).requests).toEqual([]);
    expect(decrypt).not.toHaveBeenCalled();
    await expect(reader.getEvidenceDetails('session', record.requestId)).rejects.toMatchObject({
      code: 'ON_CHAIN_RECORD_MISMATCH',
    });
    await expect(reader.reviewEvidence('session', record.requestId)).rejects.toMatchObject({
      code: 'ON_CHAIN_RECORD_MISMATCH',
    });
    expect(decrypt).not.toHaveBeenCalled();
    vi.mocked(gateway.getEvidenceRequest).mockResolvedValue(chain);
    const result = await reader.listEvidence('session');
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]).toMatchObject({
      productBatchId: PRODUCT_ID,
      requesterRole: CompanyRole.MANUFACTURER,
    });
    expect(JSON.stringify(result)).not.toContain('private-challenge');
    expect(JSON.stringify(result)).not.toContain('not-for-inbox');
  });

  it('keeps the legacy no-receipt-ledger evidence gate for older integrations', async () => {
    await expect(service.prepareProduct('session', productInput())).rejects.toMatchObject({
      code: 'EVIDENCE_NOT_ACCEPTED',
      status: 409,
    });
    vi.mocked(gateway.getAccepted).mockResolvedValue(true);
    const result = await service.prepareProduct('session', productInput());
    expect(result.state).toBe('TRANSACTION_REQUIRED');
    expect(gateway.prepareProduct).toHaveBeenCalledWith(
      expect.objectContaining({ ingredients: [{ batchId: BATCH_ID, quantity: '500' }] }),
    );
  });
  it('checks ingredient links concurrently but reports the first failing link in input order', async () => {
    const [second, third] = [id('link-2'), id('link-3')];
    const base = (await gateway.getIngredient(BATCH_ID))!;
    let inFlight = 0,
      peak = 0;
    vi.mocked(gateway.getIngredient).mockImplementation(async (batchId: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      if (batchId === third) throw new Error('rpc down');
      return base;
    });
    vi.mocked(gateway.getAccepted).mockImplementation(async () => true);
    const input = {
      ...productInput(),
      ingredientLinks: [BATCH_ID, second, third].map((batchId) => ({ batchId, quantity: '1' })),
    };
    await expect(service.prepareProduct('session', input)).rejects.toThrow(
      'The blockchain service is unavailable.',
    );
    expect(peak).toBeGreaterThan(1);
    // An earlier link's validation error wins over a later link's rejection.
    vi.mocked(gateway.getAccepted).mockImplementation(
      async (batchId: string) => batchId !== second,
    );
    await expect(service.prepareProduct('session', input)).rejects.toMatchObject({
      code: 'EVIDENCE_NOT_ACCEPTED',
    });
  });
  it('allows partial and exact received-stock consumption but rejects an excess', async () => {
    const location = id('exact-balance-factory');
    gateway.getReceivedAvailable = vi.fn().mockResolvedValue('4');

    await expect(
      service.prepareProduct('session', {
        ...productInput(),
        batchReference: 'PRODUCT-PARTIAL',
        ingredientLinks: [{ batchId: BATCH_ID, quantity: '3' }],
        productionLocation: location,
      }),
    ).resolves.toMatchObject({ state: 'TRANSACTION_REQUIRED' });
    await expect(
      service.prepareProduct('session', {
        ...productInput(),
        batchReference: 'PRODUCT-EXACT',
        ingredientLinks: [{ batchId: BATCH_ID, quantity: '4' }],
        productionLocation: location,
      }),
    ).resolves.toMatchObject({ state: 'TRANSACTION_REQUIRED' });
    await expect(
      service.prepareProduct('session', {
        ...productInput(),
        batchReference: 'PRODUCT-EXCESS',
        ingredientLinks: [{ batchId: BATCH_ID, quantity: '5' }],
        productionLocation: location,
      }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_INGREDIENT_QUANTITY' });

    expect(gateway.prepareProduct).toHaveBeenCalledTimes(2);
    expect(vi.mocked(gateway.prepareProduct).mock.calls[0]?.[0].ingredients).toEqual([
      { batchId: BATCH_ID, quantity: '3' },
    ]);
    expect(vi.mocked(gateway.prepareProduct).mock.calls[1]?.[0].ingredients).toEqual([
      { batchId: BATCH_ID, quantity: '4' },
    ]);
  });
  it('encrypts product presentation metadata and uses the same stable production location for consumption and calldata', async () => {
    const location = id('presentation-factory');
    gateway.getReceivedAvailable = vi.fn().mockResolvedValue('500');
    await service.prepareProduct('session', {
      ...productInput(),
      category: 'Confectionery',
      origin: 'Malaysia',
      description: 'Manufacturer-provided catalogue description.',
      price: '12.00',
      currency: 'MYR',
      productionLocation: location,
      productionLocationName: 'Shah Alam Chocolate Plant',
    });

    expect(gateway.getReceivedAvailable).toHaveBeenCalledWith(BATCH_ID, MANUFACTURER, location);
    expect(gateway.prepareProduct).toHaveBeenCalledWith(
      expect.objectContaining({ productionLocation: location }),
    );
    expect(JSON.parse(encryptedWrites.at(-1)!)).toMatchObject({
      batchReference: 'PRODUCT-001',
      category: 'Confectionery',
      origin: 'Malaysia',
      description: 'Manufacturer-provided catalogue description.',
      price: '12.00',
      currency: 'MYR',
      productionLocation: location,
      productionLocationName: 'Shah Alam Chocolate Plant',
      productName: 'Chocolate',
    });
  });
  it('records product quality in the hashed metadata only when it is given', async () => {
    gateway.getReceivedAvailable = vi.fn().mockResolvedValue('500');
    await service.prepareProduct('session', {
      ...productInput(),
      productionLocation: id('factory'),
    });
    expect(JSON.parse(encryptedWrites.at(-1)!)).not.toHaveProperty('quality');
    const quality = { status: 'Released', tests: [] };
    await service.prepareProduct('session', {
      ...productInput(),
      batchReference: 'PRODUCT-QUALITY',
      productionLocation: id('factory'),
      quality,
    });
    const stored = encryptedWrites.at(-1)!;
    expect(JSON.parse(stored).quality).toEqual(quality);
    expect(vi.mocked(gateway.prepareProduct).mock.calls.at(-1)![0].metadataHash).toBe(
      `0x${createHash('sha256').update(stored).digest('hex')}`,
    );
  });
  it('reads back an exactly consumed product without requiring positive ingredient stock', async () => {
    const privateRecords = new Map<
      string,
      Awaited<ReturnType<ProductionFlowRepository['findPrivate']>>
    >();
    repository.findPrivate = vi.fn(async (_kind, key) => privateRecords.get(key.toLowerCase()));
    repository.savePrivate = vi.fn(async (_kind, record) => {
      privateRecords.set(record.id.toLowerCase(), record);
    });
    const location = id('exact-balance-factory');
    const input = {
      ...productInput(),
      batchReference: 'PRODUCT-EXACT-READBACK',
      ingredientLinks: [{ batchId: BATCH_ID, quantity: '4' }],
      productionLocation: location,
    };
    gateway.getReceivedAvailable = vi.fn().mockResolvedValue('4');

    const prepared = await service.prepareProduct('session', input);
    expect(prepared).toMatchObject({ state: 'TRANSACTION_REQUIRED' });
    const transactionInput = vi.mocked(gateway.prepareProduct).mock.calls.at(-1)![0];
    vi.mocked(gateway.getProduct).mockResolvedValue({
      expiresAt: transactionInput.expiresAt,
      manufacturer: MANUFACTURER,
      metadataHash: transactionInput.metadataHash,
      producedAt: transactionInput.producedAt,
      publicCid: transactionInput.publicCid,
      status: 1,
      totalQuantity: transactionInput.quantity,
      unit: encodeBytes32String(transactionInput.unit),
    });
    vi.mocked(gateway.getProductLinks).mockResolvedValue(input.ingredientLinks);
    gateway.getProductionRecord = vi.fn().mockResolvedValue({
      location,
      recordedAt: Math.floor(NOW.getTime() / 1_000),
    });
    vi.mocked(gateway.getReceivedAvailable).mockClear();
    vi.mocked(gateway.getReceivedAvailable).mockResolvedValue('0');
    vi.mocked(gateway.getIngredient).mockClear();

    await expect(service.prepareProduct('session', input)).resolves.toMatchObject({
      batchId: transactionInput.batchId,
      links: input.ingredientLinks,
      state: 'COMPLETE',
    });
    expect(gateway.getReceivedAvailable).not.toHaveBeenCalled();
    expect(gateway.getIngredient).not.toHaveBeenCalled();
    expect(gateway.prepareProduct).toHaveBeenCalledOnce();
  });
  it('lists and produces from received stock without evidence queries or evidence permission', async () => {
    vi.mocked(gateway.getAccess).mockImplementation(
      async (_wallet, _hash, _role, permission) => permission === 'REGISTER_PRODUCT',
    );
    const batch = await gateway.getIngredient(BATCH_ID);
    vi.mocked(gateway.listIngredients).mockResolvedValue([
      { ...batch!, batchId: BATCH_ID, unit: encodeBytes32String('g') },
    ]);
    gateway.getReceivedAvailable = vi.fn().mockResolvedValue('500');
    gateway.supportsOptionalProductionEvidence = vi.fn().mockResolvedValue(true);
    vi.mocked(gateway.getAccepted).mockRejectedValue(
      new Error('Evidence is optional and not loaded'),
    );
    const location = id('factory');
    const result = await service.listIngredients('session', location, 'production');
    expect(result.batches[0].availableQuantity).toBe('500');
    expect(result.batches[0].accepted).toBeUndefined();
    await service.prepareProduct('session', { ...productInput(), productionLocation: location });
    expect(gateway.getAccepted).not.toHaveBeenCalled();
    expect(gateway.prepareProduct).toHaveBeenCalled();
    gateway.supportsOptionalProductionEvidence = vi.fn().mockResolvedValue(false);
    await expect(
      service.prepareProduct('session', { ...productInput(), productionLocation: location }),
    ).rejects.toMatchObject({ code: 'OPTIONAL_EVIDENCE_DEPLOYMENT_REQUIRED' });
  });

  it('returns only positive Distributor inventory and resolves active Retailer company names', async () => {
    const reference = 'DISTRIBUTOR-INVENTORY-PRODUCT';
    const productId = id(reference);
    const metadata = JSON.stringify({ batchReference: reference, productName: 'Cocoa bar' });
    vi.mocked(gateway.listReceivedProductBatchIds).mockResolvedValue([productId, BATCH_ID]);
    vi.mocked(gateway.getProduct).mockResolvedValue({
      expiresAt: 1_900_000_000,
      manufacturer: MANUFACTURER,
      metadataHash: `0x${createHash('sha256').update(metadata).digest('hex')}`,
      producedAt: 1_790_000_000,
      publicCid: 'bafy-product',
      status: 1,
      totalQuantity: '500',
      unit: `0x${'00'.repeat(32)}`,
    });
    vi.mocked(gateway.getInventory).mockImplementation(async (batchId) => ({
      available: batchId === productId ? '25' : '0',
      initialized: true,
      reserved: '5',
    }));
    const distributorService = createService(
      gateway,
      repository,
      distributorAuth(),
      encryptedWrites,
      retailerDirectory(),
    );
    Object.assign((distributorService as any).dependencies.contentStore, {
      retrieveAndDecrypt: async () => metadata,
    });
    await expect(distributorService.listDistributorInventory('session')).resolves.toMatchObject({
      products: [{ availableQuantity: '25', productBatchId: productId }],
    });
    await expect(distributorService.listRetailers('session')).resolves.toEqual({
      retailers: [
        {
          active: true,
          companyName: 'FreshMart Retail Sdn. Bhd.',
          role: CompanyRole.RETAILER,
          walletAddress: RETAILER,
        },
      ],
    });
  });

  it('does not mount retired standalone transfer preparation routes', async () => {
    const { createProductionFlowRouter } = await import('./production-flow.routes.js');
    const { ProductionFlowController } = await import('./production-flow.controller.js');
    const router = createProductionFlowRouter(new ProductionFlowController(service));
    const paths = router.stack
      .map((layer: { route?: { path?: string } }) => layer.route?.path)
      .filter(Boolean);
    expect(paths).not.toContain('/transfers/prepare');
    expect(paths).not.toContain('/distributor/transfers/prepare');
  });
});

describe('production calldata', () => {
  const gateway = new EthersProductionFlowGateway(31_337, 'http://127.0.0.1:8545', ADDRESSES);
  it('encodes exact ProductRegistry.createProduct calldata', () => {
    const transaction = gateway.prepareProduct({
      batchId: PRODUCT_ID,
      metadataHash: `0x${'aa'.repeat(32)}`,
      publicCid: 'bafy-product',
      quantity: '100',
      unit: 'units',
      producedAt: 1_790_000_000,
      expiresAt: 1_900_000_000,
      ingredients: [{ batchId: BATCH_ID, quantity: '500' }],
    });
    const parsed = new Interface([
      'function createProduct(bytes32,bytes32,string,uint256,bytes32,uint64,uint64,bytes32[],uint256[])',
    ]).parseTransaction({ data: transaction.data });
    expect(parsed?.name).toBe('createProduct');
    expect(parsed?.args[0]).toBe(PRODUCT_ID);
    expect(parsed?.args[7]).toEqual([BATCH_ID]);
    expect(parsed?.args[8][0]).toBe(500n);
  });
  it('encodes exact CustodyTransfer.createTransfer calldata', () => {
    const transferId = id('shipment');
    const transaction = gateway.prepareTransfer({
      transferId,
      productBatchId: PRODUCT_ID,
      recipient: DISTRIBUTOR,
      quantity: '25',
      expectedAt: 1_800_000_000,
      shipmentHash: `0x${'bb'.repeat(32)}`,
      shipmentCid: 'bafy-shipment',
    });
    const parsed = new Interface([
      'function createTransfer(bytes32,bytes32,address,uint256,uint64,bytes32,string)',
    ]).parseTransaction({ data: transaction.data });
    expect(parsed?.name).toBe('createTransfer');
    expect(parsed?.args[0]).toBe(transferId);
    expect(parsed?.args[1]).toBe(PRODUCT_ID);
    expect(parsed?.args[2]).toBe(DISTRIBUTOR);
    expect(parsed?.args[3]).toBe(25n);
  });

  it('restores persisted workflows after restart and fails closed on corrupted JSON', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tracechain-production-flow-'));
    const filePath = join(directory, 'workflow.json');
    const record: EvidenceWorkflowRecord = {
      batchId: BATCH_ID,
      challengeHash: id('persisted-challenge'),
      claimsHash: id('persisted-claims'),
      dueAt: 1_900_000_000,
      operationId: '99999999-9999-4999-8999-999999999999',
      requestCid: 'bafy-persisted-request',
      requestId: id('persisted-request'),
      requestPayload: PAYLOAD,
      requester: MANUFACTURER,
      supplier: SUPPLIER,
    };
    try {
      await new JsonProductionFlowRepository(filePath).saveEvidence(record);
      await expect(
        new JsonProductionFlowRepository(filePath).findEvidence(record.requestId),
      ).resolves.toEqual(record);

      await writeFile(filePath, '{corrupted-json', 'utf8');
      const restarted = new JsonProductionFlowRepository(filePath);
      const error = await restarted.findEvidence(record.requestId).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(ProductionFlowPersistenceError);
      const corruption = (error as Error & { cause?: { backupPath?: string } }).cause;
      expect(corruption?.backupPath).toBeDefined();
      await expect(readFile(corruption!.backupPath!, 'utf8')).resolves.toBe('{corrupted-json');
      expect(await readFile(filePath, 'utf8')).toBe('{corrupted-json');
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it('keeps every record when separate repository instances write one file at once', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tracechain-flow-shared-'));
    const filePath = join(directory, 'production-flow.json');
    const record = (id: string) => ({
      id,
      owner: MANUFACTURER,
      recordType: 'custody-offer' as const,
      participants: [MANUFACTURER],
      contentHash: id,
      cid: 'bafy-shared',
      payload: PAYLOAD,
    });
    try {
      const ids = Array.from({ length: 12 }, (_, index) => `0x${String(index).padStart(64, '0')}`);
      await Promise.all(
        ids.map((id) =>
          new JsonProductionFlowRepository(filePath).savePrivate('transfers', record(id)),
        ),
      );
      const saved = await new JsonProductionFlowRepository(filePath).listPrivate('transfers');
      expect(saved.map((entry) => entry.id).sort()).toEqual(ids);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });
});

function createService(
  gateway: ProductionFlowGateway,
  repository: ProductionFlowRepository,
  authService: AuthService,
  encryptedWrites: string[],
  stakeholderDirectory?: StakeholderDirectory,
  validateDeliveryIdentity?: (record: EvidenceWorkflowRecord) => Promise<boolean>,
) {
  const ingredientRepository: IngredientBatchWorkflowRepository = {
    find: vi.fn().mockResolvedValue(undefined),
    listForSupplier: vi.fn().mockResolvedValue([]),
    save: vi.fn(),
  };
  return new ProductionFlowService({
    validateDeliveryIdentity,
    agentProvider: vi.fn(),
    authService,
    clock: () => NOW,
    contentStore: {
      decrypt: vi.fn(),
      retrieveAndDecrypt: async (cid: string) => {
        const value = encryptedWrites[Number(cid.slice('bafy-'.length)) - 1];
        if (!value) throw new Error('Encrypted transfer unavailable');
        return value;
      },
      encryptAndStore: async (value) => {
        encryptedWrites.push(value);
        return { cid: `bafy-${encryptedWrites.length}`, payload: PAYLOAD };
      },
    },
    gateway,
    ingredientRepository,
    repository,
    stakeholderDirectory,
  });
}
function session(role: CompanyRole, address: string): SessionRecord {
  return {
    address,
    createdAt: NOW,
    expiresAt: new Date('2027-01-01'),
    id: 'session',
    onChainAuthorization: {
      checkedAt: NOW,
      credentialHash: 'cc'.repeat(32),
      credentialId: CREDENTIAL_ID,
      role,
      status: 'AUTHORIZED',
    },
    credentialVerification: {
      authorizationReady: true,
      credentialHash: 'cc'.repeat(32),
      credentialId: CREDENTIAL_ID,
      issuerDid: 'did:example:issuer',
      locallyVerified: true,
      onChainStatusChecked: true,
      role,
      subjectDid: 'did:example:subject',
      verifiedAt: NOW,
    },
  };
}
function manufacturerAuth() {
  return {
    requireSession: vi.fn().mockResolvedValue(session(CompanyRole.MANUFACTURER, MANUFACTURER)),
  } as unknown as AuthService;
}
function supplierAuth() {
  return {
    requireSession: vi.fn().mockResolvedValue(session(CompanyRole.SUPPLIER, SUPPLIER)),
  } as unknown as AuthService;
}
function distributorAuth() {
  return {
    requireSession: vi.fn().mockResolvedValue(session(CompanyRole.DISTRIBUTOR, DISTRIBUTOR)),
  } as unknown as AuthService;
}
function retailerAuth() {
  return {
    requireSession: vi.fn().mockResolvedValue(session(CompanyRole.RETAILER, RETAILER)),
  } as unknown as AuthService;
}
function retailerDirectory() {
  const identity = {
    active: true as const,
    companyName: 'FreshMart Retail Sdn. Bhd.',
    role: CompanyRole.RETAILER,
    walletAddress: RETAILER,
  };
  return {
    list: vi.fn().mockResolvedValue([identity]),
    resolve: vi.fn().mockResolvedValue(identity),
    resolveMany: vi.fn().mockResolvedValue([identity]),
  } satisfies StakeholderDirectory;
}
function requestInput() {
  return {
    batchId: BATCH_ID,
    claims: ['Full Ingredient Credential'],
    dueAt: new Date('2026-11-10'),
    operationId: '11111111-1111-4111-8111-111111111111',
    reason: 'Product traceability',
  };
}
function productInput() {
  return {
    batchReference: 'PRODUCT-001',
    category: 'food',
    description: '',
    expiresAt: new Date('2027-05-01'),
    ingredientLinks: [{ batchId: BATCH_ID, quantity: '500' }],
    privateMetadata: { name: 'Chocolate' },
    producedAt: new Date('2026-11-01'),
    productName: 'Chocolate',
    quantity: '100',
    unit: 'units',
  };
}
function transferInput() {
  return {
    expectedAt: new Date('2026-11-10'),
    productBatchId: PRODUCT_ID,
    quantity: '25',
    recipient: DISTRIBUTOR,
    shipmentReference: 'SHIP-001',
  };
}
function distributorTransferInput() {
  return {
    expectedAt: new Date('2026-11-10'),
    handlingNotes: 'Keep chilled',
    operationId: '33333333-3333-4333-8333-333333333333',
    productBatchId: PRODUCT_ID,
    quantity: '25',
    recipient: RETAILER,
    shipmentReference: 'DIST-RETAIL-001',
  };
}

function boundChallenge(context: Record<string, unknown>) {
  const canonical = JSON.stringify(sortForTest(context));
  const binding = createHash('sha256').update(canonical, 'utf8').digest('base64url');
  return `server-generated-challenge.${binding}`;
}

function sortForTest(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortForTest);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => [key, sortForTest(nested)]),
  );
}
