import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { Wallet, id, encodeBytes32String } from 'ethers';
import { CompanyRole } from '@tracechain/shared';
import { createTraceChainAgent, type TraceChainAgent } from '@tracechain/ssi';
import { BatchRuntime, BATCH_ORDER_PROOF } from './batch-runtime.js';
import { JsonProductionFlowRepository } from '../production-flow/production-flow.repository.js';
import { ProductionFlowService } from '../production-flow/production-flow.service.js';
import { RepositoryTraceabilityMetadataReader } from '../product-traceability/product-traceability.metadata.js';
import type { ProductProofRequest } from '../product-credentials/product-presentation.request.js';
import {
  fixture,
  maker,
  buyer,
  buyer2,
  carrier,
  other,
  registry,
  creds,
  ordersAddress,
  batchId,
  source,
  location,
  now,
  hash,
  agent,
  secondAgent,
  setWebWalletProvider,
} from './batch-runtime.fixture.js';

it('attaches the original batch VC to two processes without issuing another credential', async () => {
  const f = fixture();
  await f.create();
  const a = f.order('A'),
    b = f.order('B', buyer2.address);
  const writes = f.content.encryptAndStore.mock.calls.filter(
    ([body]) => JSON.parse(body).model === 'batch-v1',
  ).length;
  expect(writes).toBe(1);
  expect(f.flowGateway.prepareProduct).toHaveBeenCalledTimes(1);
  const first = await f.runtime.approval('session', a),
    second = await f.runtime.approval('session', b);
  expect(first.credentialId).toBe(second.credentialId);
  f.decisions.set(a, { status: 1 });
  f.decisions.set(b, { status: 1 });
  const da = await f.runtime.detail('session', a),
    db = await f.runtime.detail('session', b);
  expect(da.attached && db.attached).toBe(true);
  expect(da.credentialId).toBe(db.credentialId);
  expect(da.orderedQuantity).toBe('2');
  expect(da.credential?.claims.totalRegisteredQuantity).toBe('123');
  f.records.get(a).status = 3;
  expect(await f.runtime.dispatch(a, f.records.get(a))).toBe('REQUIRED');
  expect(await f.runtime.dispatch(b, f.records.get(b))).toBe('ALLOWED');
  expect(
    f.gateway.prepare.mock.calls.every(([, , method]: any[]) => method === 'registerCredential'),
  ).toBe(true);
  expect(
    f.content.encryptAndStore.mock.calls.filter(([body]) => JSON.parse(body).model === 'batch-v1'),
  ).toHaveLength(1);
});
it('saves nothing before the product transaction, so a cancelled one retries with new values', async () => {
  const f = fixture();
  const confirm = f.flowGateway.prepareProduct.getMockImplementation()!;
  f.flowGateway.prepareProduct.mockImplementation(() => ({
    chainId: 11155111,
    to: registry,
    data: '0x02',
    value: '0x0',
  }));
  // Journals left by the earlier save-before-transaction behaviour are ignored, not deleted.
  const context = await f.runtime.context('product');
  const draftId = id(
    `batch-v1:${context.ecosystemId}:${context.chainId}:${context.batchRegistry}:${batchId}`,
  );
  const stale = {
    owner: other.address,
    operationHash: 'stale',
    cid: 'cid-stale',
    contentHash: hash('stale'),
    payload: {
      algorithm: 'aes-256-gcm' as const,
      version: 1 as const,
      iv: 'stale',
      authTag: 'test',
      ciphertext: JSON.stringify({ batchReference: 'CHOC-1', productName: 'Stale' }),
    },
  };
  await f.repo.savePrivate('products', { ...stale, id: draftId });
  await f.repo.savePrivate('products', { ...stale, id: batchId });
  const before = await f.repo.listPrivate('products');
  await f.flow.prepareProduct('session', f.input);
  f.input.productName = 'Dark chocolate';
  await expect(f.flow.prepareProduct('session', f.input)).resolves.toMatchObject({
    state: 'TRANSACTION_REQUIRED',
  });
  expect(await f.repo.listPrivate('products')).toEqual(before);
  // Confirmed: the chain wins over both the stale journal and the cancelled values.
  f.flowGateway.prepareProduct.mockImplementation(confirm);
  await f.flow.prepareProduct('session', f.input);
  await expect(f.flow.prepareProduct('session', f.input)).resolves.toMatchObject({
    state: 'COMPLETE',
  });
  await expect(f.runtime.registerProduct('session', batchId)).resolves.toMatchObject({
    state: 'REGISTRATION_REQUIRED',
  });
  await expect((f.flow as any).productPresentation(batchId)).resolves.toMatchObject({
    productName: 'Dark chocolate',
  });
  const chain = await f.flowGateway.getProduct(batchId);
  const reader = new RepositoryTraceabilityMetadataReader(f.content, {
    ingredient: async () => undefined,
    product: async () => ({ cid: chain.publicCid, contentHash: chain.metadataHash }),
  });
  await expect(reader.product(batchId)).resolves.toMatchObject({ name: 'Dark chocolate' });
  f.input.productName = 'Another';
  await expect(f.flow.prepareProduct('session', f.input)).rejects.toMatchObject({
    code: 'ON_CHAIN_RECORD_MISMATCH',
  });
  expect(await f.repo.listPrivate('products')).toEqual(before);
});
it('waits for the confirmed approval event and never substitutes another issuance', async () => {
  const f = fixture();
  await f.create();
  const a = f.order('index-delay');
  f.decisions.set(a, { status: 1 });
  const events = f.gateway.events.getMockImplementation();
  f.gateway.events.mockImplementation(async (...args: any[]) =>
    args[1] === 'RequestDecided' ? [] : events!(...args),
  );
  expect((await f.runtime.detail('session', a)).attachmentPending).toBe(true);
  expect(await f.runtime.dispatch(a, f.records.get(a))).toBe('REQUIRED');
  f.gateway.events.mockImplementation(events!);
  expect((await f.runtime.detail('session', a)).attached).toBe(true);
  expect(f.gateway.prepare).toHaveBeenCalledTimes(1);
});
it('retains received order evidence after request expiry but ends cancelled carrier access', async () => {
  const f = fixture();
  await f.create();
  const a = f.order('completed');
  f.decisions.set(a, { status: 1 });
  f.records.get(a).expiresAt = now - 1;
  f.delivery.stage = 5;
  expect((await f.runtime.detail('session', a)).orderDead).toBe(false);
  f.delivery.stage = 6;
  expect((await f.runtime.detail('session', a)).orderDead).toBe(true);
});
it.each(['unavailable', 'tampered'])(
  'fails closed on %s shared content instead of legacy fallback',
  async (mode) => {
    const f = fixture();
    await f.create();
    const a = f.order('bad-content');
    const [cid, body] = [...f.remote.entries()].find(
      ([, body]) => JSON.parse(body).batchCredential,
    )!;
    if (mode === 'unavailable') f.remote.delete(cid);
    else f.remote.set(cid, body + ' ');
    await expect(f.runtime.approval('session', a)).rejects.toMatchObject({
      code: mode === 'unavailable' ? 'BATCH_EVIDENCE_UNAVAILABLE' : 'BATCH_METADATA_INVALID',
    });
    await expect(f.runtime.ready('product', batchId, maker.address, true)).rejects.toMatchObject({
      status: mode === 'unavailable' ? 503 : 409,
    });
    expect(f.gateway.prepare).toHaveBeenCalledTimes(1);
  },
);
it('recovers approved evidence and batch registration on an isolated API without copied business records', async () => {
  const f = fixture();
  await f.create();
  const order = f.order('recover');
  f.decisions.set(order, { status: 1 });
  vi.spyOn(secondAgent, 'resolveDid').mockImplementation(async ({ didUrl }: any) => {
    const managed = await agent.didManagerGet({ did: didUrl });
    return {
      didResolutionMetadata: {},
      didDocumentMetadata: {},
      didDocument: {
        id: didUrl,
        verificationMethod: managed.keys.map((k) => ({
          id: k.kid,
          controller: didUrl,
          type: 'EcdsaSecp256k1VerificationKey2019',
          publicKeyHex: k.publicKeyHex,
        })),
      },
    };
  });
  const b = f.second();
  expect((await b.detail('session', order)).verification.verified).toBe(true);
  expect((await b.registerProduct('session', batchId)).state).toBe('COMPLETE');
  expect(f.gateway.prepare).toHaveBeenCalledTimes(1); // no new registration/issuance on B
});
it.each([2, 3])(
  'blocks dispatch for credential status %s without confusing it with order receipt',
  async (status) => {
    const f = fixture();
    await f.create();
    const order = f.order('lifecycle');
    f.decisions.set(order, { status: 1 });
    f.setCredentialStatus(status);
    expect((await f.runtime.detail('session', order)).verification.verified).toBe(false);
    expect(await f.runtime.dispatch(order, f.records.get(order))).not.toBe('ALLOWED');
  },
);
it('rejects unauthorized evidence reads and a recalled product', async () => {
  const f = fixture();
  await f.create();
  const order = f.order('security');
  f.setActor(other.address);
  await expect(f.runtime.detail('session', order)).rejects.toMatchObject({ status: 404 });
  f.setActor(maker.address);
  f.setProductStatus(3);
  await expect(f.runtime.approval('session', order)).rejects.toMatchObject({
    code: 'BATCH_EVIDENCE_REQUIRED',
  });
});
it('does not give a carrier access to the holder credential outside a requested presentation', async () => {
  const f = fixture();
  await f.create();
  const order = f.order('carrier-privacy');
  f.decisions.set(order, { status: 1 });
  f.setActor(carrier.address);
  await expect(f.runtime.detail('session', order)).rejects.toMatchObject({ status: 404 });
  await expect(f.runtime.isBatchOrder(order, 'session')).rejects.toMatchObject({ status: 404 });
});
it('authorizes a process-bound selective presentation while preserving the original holder', async () => {
  const f = fixture();
  await f.create();
  const a = f.order('present-A');
  f.decisions.set(a, { status: 1 });
  const request: ProductProofRequest = {
    version: 1,
    kind: 'product-credential',
    chainId: 11155111,
    registry: creds,
    requestId: id('proof'),
    presenter: buyer.address,
    verifier: other.address,
    productBatchId: batchId,
    ecosystemId: 'test-food',
    purpose: 'Evidence',
    challenge: 'test-challenge',
    expiresAt: now + 2000,
    requiredClaims: ['productName'],
    optionalClaims: [],
  };
  const domain = { chainId: 11155111, verifyingContract: creds };
  expect(await f.runtime.presentationCandidates(buyer.address, request, domain)).toEqual([]);
  request.presenter = maker.address;
  const material = (await f.runtime.presentationCandidates(maker.address, request, domain))[0];
  expect(material.claims).toEqual({ productName: 'Chocolate' });
  const { createOrderBatchPresentation } = await import(
    new URL('../../../../web/src/features/production-flow/wallet-presentation.ts', import.meta.url)
      .href
  );
  setWebWalletProvider({
    request: async ({ method, params }: { method: string; params?: string[] }) => {
      if (method === 'eth_chainId') return '0xaa36a7';
      if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [maker.address];
      if (method === 'eth_signTypedData_v4') {
        const { domain, types, message } = JSON.parse(params![1]);
        delete types.EIP712Domain;
        return maker.signTypedData(domain, types, message);
      }
      throw new Error('Unexpected wallet request');
    },
  });
  const encoded = await createOrderBatchPresentation(
    material.sdJwt,
    ['productName'],
    material.walletContext,
    batchId,
  );
  const inner = JSON.parse(encoded).presentation;
  expect((await f.runtime.checkPresentation(request, encoded, domain, now)).verified).toBe(true);
  const b = f.order('present-B');
  f.decisions.set(b, { status: 1 });
  await expect(
    f.runtime.checkPresentation(
      request,
      JSON.stringify({ format: BATCH_ORDER_PROOF, orderId: b, presentation: inner }),
      domain,
      now,
    ),
  ).rejects.toMatchObject({ code: 'BATCH_PRESENTATION_INVALID' });
});
it('reports expiry without erasing historical receipt or revoking the shared credential', async () => {
  const f = fixture();
  await f.create();
  const a = f.order('expired');
  f.decisions.set(a, { status: 1 });
  f.delivery.stage = 5;
  f.setTime(now + 3601);
  const detail = await f.runtime.detail('session', a);
  expect(detail.expired).toBe(true);
  expect(detail.orderDead).toBe(false);
  expect(detail.verification.verified).toBe(false);
  expect(await f.runtime.dispatch(a, f.records.get(a))).toBe('REQUIRED');
  expect(f.gateway.prepare).toHaveBeenCalledTimes(1);
});
it('refuses a changed registry binding and distinguishes DID outages from invalid evidence', async () => {
  const f = fixture();
  await f.create();
  const a = f.order('deployment');
  const original = f.gateway.read.getMockImplementation();
  f.gateway.read.mockImplementation(async (...args: any[]) =>
    args[0] === 'orders' && args[1] === 'products'
      ? Wallet.createRandom().address
      : original!(...args),
  );
  await expect(f.runtime.approval('session', a)).rejects.toMatchObject({
    code: 'BATCH_CREDENTIAL_INVALID',
  });
  f.gateway.read.mockImplementation(original!);
  vi.spyOn(secondAgent, 'resolveDid').mockRejectedValueOnce(new Error('unavailable'));
  await expect(f.second().detail('session', a)).rejects.toMatchObject({
    code: 'ISSUER_DID_UNAVAILABLE',
    status: 503,
  });
});
it('resolves batch context once per detail call and never falls back to legacy on invalid batch evidence', async () => {
  const f = fixture();
  await f.create();
  const a = f.order('single-pass');
  f.decisions.set(a, { status: 1 });
  const { ProductCredentialService } =
    await import('../product-credentials/product-credential.service.js');
  const service = new ProductCredentialService(f.runtime);

  f.gateway.read.mockClear();
  const detail = await service.detail('session', a);
  expect(detail.model).toBe('batch-v1');
  expect(f.gateway.read.mock.calls.filter(([, m]) => m === 'getOrder')).toHaveLength(1);
  expect(f.gateway.read.mock.calls.filter(([, m]) => m === 'getProduct')).toHaveLength(1);

  // Tampered metadata hash must fail closed, never fall back to legacy.
  const origRead = f.gateway.read.getMockImplementation()!;
  f.gateway.read.mockImplementation(async (c: string, m: string, args: any[]) => {
    const res = await origRead(c, m, args);
    if (c === 'products' && m === 'getProduct')
      return { ...res, metadataHash: '0x' + 'ff'.repeat(32) };
    return res;
  });
  await expect(service.detail('session', a)).rejects.toMatchObject({
    code: 'BATCH_METADATA_INVALID',
  });
});

it('reuses the prepared product batch credential on identical unchanged draft retries without re-uploading to IPFS', async () => {
  const f = fixture();
  const draftInput = {
    batchId,
    batchReference: 'PROD-RETRY-001',
    productName: 'Chocolate',
    quantity: '123',
    unit: 'each',
    producedAt: now - 10,
    expiresAt: now + 1000,
    ingredientLinks: [{ batchId: id('ing'), quantity: '10' }],
    presentation: { category: 'Snacks' },
  };
  const first = await f.runtime.prepareProductDraft(maker.address, draftInput);
  const second = await f.runtime.prepareProductDraft(maker.address, draftInput);
  expect(second).toEqual(first);
  expect(f.content.encryptAndStore).toHaveBeenCalledTimes(1);
});

it('deduplicates simultaneous identical prepareProductDraft calls to a single signing and upload', async () => {
  const f = fixture();
  const draftInput = {
    batchId,
    batchReference: 'PROD-CONCURRENT-001',
    productName: 'Chocolate',
    quantity: '123',
    unit: 'each',
    producedAt: now - 10,
    expiresAt: now + 1000,
    ingredientLinks: [{ batchId: id('ing'), quantity: '10' }],
    presentation: { category: 'Snacks' },
  };
  const [first, second] = await Promise.all([
    f.runtime.prepareProductDraft(maker.address, draftInput),
    f.runtime.prepareProductDraft(maker.address, draftInput),
  ]);
  expect(second).toEqual(first);
  expect(f.content.encryptAndStore).toHaveBeenCalledTimes(1);
});
