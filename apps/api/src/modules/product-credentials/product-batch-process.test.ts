import { expect, it, vi } from 'vitest';
import { id, type Wallet } from 'ethers';
import { walletProofData } from '@tracechain/shared';
import { productQualitySchema } from '@tracechain/ssi';
import {
  fixture,
  maker,
  buyer,
  carrier,
  other,
  agent,
  batchId,
  creds,
  now,
  hash,
  setWebWalletProvider,
} from '../order-credentials/batch-runtime.fixture.js';
import type {
  CompanyProofReference,
  CompanyProofReferences,
} from '../production-flow/company-proof.gateway.js';
import { ProductCredentialGateway } from './product-credential.gateway.js';
import { ProductPresentationService } from './product-presentation.service.js';

async function setup(extra: Record<string, unknown> = {}) {
  const f = fixture();
  Object.assign(f.input, extra);
  await f.create();
  const orderId = f.order('process');
  f.decisions.set(orderId, { status: 1 });
  const records = new Map<string, CompanyProofReference>();
  const transactions: Array<{ method: string; args: unknown[] }> = [];
  const references: CompanyProofReferences = {
    domain: { chainId: 11155111, verifyingContract: creds },
    get: async (key) => records.get(key),
    list: async () => [...records.keys()],
    binding: async () => ({ cid: '', sourceHash: '', contentHash: '' }),
    prepare: (method, args) => {
      transactions.push({ method, args });
      return { chainId: 11155111, to: creds, data: String(transactions.length - 1), value: '0x0' };
    },
  };
  function apply(transaction: { data: string }, actor: string) {
    const { method, args } = transactions[Number(transaction.data)]!;
    const [requestId, ...values] = args as [string, ...any[]];
    if (method === 'request')
      records.set(requestId, {
        verifier: actor,
        presenter: values[0],
        challengeHash: values[1],
        expiresAt: values[2],
        requestHash: values[3],
        requestCid: values[4],
        responseHash: '',
        responseCid: '',
        status: 1,
      });
    else {
      const record = records.get(requestId)!;
      if (method === 'respond')
        Object.assign(record, { responseHash: values[1], responseCid: values[2], status: 2 });
      if (method === 'review') record.status = values[0] ? 4 : 3;
      if (method === 'reject') record.status = 5;
    }
  }
  const retired = {
    list: vi.fn().mockRejectedValue(new Error('Retired journal must not be read')),
  };
  let currentTime = now;
  const service = new ProductPresentationService({
    authService: f.auth,
    contentStore: f.content,
    gateway: () => new ProductCredentialGateway(f.gateway),
    references: () => references,
    batchRuntime: f.runtime,
    ecosystemId: () => 'test-food',
    clock: () => new Date(currentTime * 1000),
  });
  async function request(extra = {}) {
    f.setActor(buyer.address);
    const prepared = await service.create('session', {
      presenterWallet: maker.address,
      productBatchId: batchId,
      requiredClaims: ['productName'],
      optionalClaims: ['quantity'],
      ...extra,
    });
    apply(prepared.transaction, buyer.address);
    return prepared.requestId;
  }
  async function sign(requestId: string, selected = ['productName']) {
    f.setActor(maker.address);
    const material = await service.material('session', requestId);
    const credential = material.credentials[0]!;
    setWebWalletProvider({
      request: async ({ method, params }: { method: string; params?: string[] }) => {
        if (method === 'eth_chainId') return '0xaa36a7';
        if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [maker.address];
        if (method === 'eth_signTypedData_v4') {
          const { domain, types, message } = JSON.parse(params![1]!);
          delete types.EIP712Domain;
          return maker.signTypedData(domain, types, message);
        }
        throw new Error('Unexpected test wallet request');
      },
    });
    const { createOrderBatchPresentation } = await import(
      new URL(
        '../../../../web/src/features/production-flow/wallet-presentation.ts',
        import.meta.url,
      ).href
    );
    return createOrderBatchPresentation(
      credential.sdJwt,
      selected,
      credential.walletContext,
      credential.orderId,
    );
  }
  return {
    ...f,
    service,
    retired,
    records,
    references,
    request,
    sign,
    apply,
    orderId,
    setClock: (value: number) => {
      currentTime = value;
      f.setTime(value);
    },
  };
}

it('completes a real Manufacturer-held selective VP request, technical review and separate acceptance without business JSON', async () => {
  const f = await setup(),
    requestId = await f.request();
  const proof = await f.sign(requestId);
  const prepared = await f.service.present('session', requestId, proof);
  expect(prepared.state).toBe('TRANSACTION_REQUIRED');
  f.apply(prepared.transaction!, maker.address);
  f.setActor(buyer.address);
  const checked = await f.service.verify('session', requestId);
  expect(checked.verified).toBe(true);
  expect(checked.claims).toEqual({ productName: 'Chocolate' });
  expect(checked.claims).not.toHaveProperty('quantity');
  expect(f.records.get(requestId)!.status).toBe(2);
  f.apply(checked.transaction!, buyer.address);
  expect((await f.service.status('session', requestId)).status).toBe('VERIFIED');
  expect(f.retired.list).not.toHaveBeenCalled();
  expect(f.gateway.prepare).toHaveBeenCalledTimes(1); // Original batch registration only.
});

it('requires the actual holder consent and denies outsiders before uploading requests', async () => {
  const f = await setup();
  const requestId = await f.request();
  await expect(f.service.material('session', requestId)).rejects.toMatchObject({ status: 404 });
  const uploads = f.content.encryptAndStore.mock.calls.length;
  f.setActor(other.address);
  await expect(
    f.service.create('session', {
      presenterWallet: maker.address,
      productBatchId: batchId,
      requiredClaims: ['productName'],
      optionalClaims: [],
    }),
  ).rejects.toMatchObject({ code: 'REQUESTER_NOT_PARTICIPANT' });
  expect(f.content.encryptAndStore).toHaveBeenCalledTimes(uploads);
});

it.each(['holder', 'challenge', 'audience', 'purpose', 'request', 'deployment'])(
  'rejects a cryptographically signed Product VP with a wrong %s binding',
  async (mode) => {
    const f = await setup(),
      requestId = await f.request();
    const encoded = JSON.parse(await f.sign(requestId));
    const inner = JSON.parse(encoded.presentation);
    const context = inner.proof.context;
    let signer: Pick<Wallet, 'signTypedData'> = maker;
    if (mode === 'holder') {
      context.holder = buyer.address;
      signer = buyer;
    }
    if (mode === 'challenge') context.challenge = 'other-challenge:' + batchId;
    if (mode === 'audience') context.verifier = other.address;
    if (mode === 'purpose') context.purpose = 'Another purpose';
    if (mode === 'request') context.requestId = id('another-request');
    if (mode === 'deployment') context.verifyingContract = other.address;
    const data = walletProofData(inner.presentation, context);
    inner.proof.signature = await signer.signTypedData(data.domain, data.types, data.value);
    encoded.presentation = JSON.stringify(inner);
    await expect(
      f.service.present('session', requestId, JSON.stringify(encoded)),
    ).rejects.toMatchObject({ code: 'PRODUCT_PRESENTATION_INVALID' });
    expect(f.records.get(requestId)!.status).toBe(1);
  },
);

it.each([2, 3])(
  'blocks a Product VP when the original shared Batch VC has lifecycle status %s',
  async (status) => {
    const f = await setup(),
      requestId = await f.request(),
      proof = await f.sign(requestId);
    f.setCredentialStatus(status);
    await expect(f.service.present('session', requestId, proof)).rejects.toMatchObject({
      code: 'PRODUCT_CREDENTIAL_NOT_VALID',
    });
    expect(f.records.get(requestId)!.status).toBe(1);
  },
);

it('declines a request without revoking evidence or affecting a second order', async () => {
  const f = await setup(),
    requestId = await f.request();
  f.setActor(maker.address);
  const decline = await f.service.decline('session', requestId);
  f.apply(decline.transaction, maker.address);
  expect((await f.service.status('session', requestId)).status).toBe('DECLINED');
  expect(await f.runtime.dispatch(f.orderId, { seller: maker.address, buyer: buyer.address })).toBe(
    'ALLOWED',
  );
  expect(f.gateway.prepare).toHaveBeenCalledTimes(1);
});

it('limits carrier access to its current process without handing it reusable holder material', async () => {
  const f = await setup();
  f.setActor(carrier.address);
  const created = await f.service.create('session', {
    presenterWallet: maker.address,
    productBatchId: batchId,
    requiredClaims: ['productName'],
    optionalClaims: [],
  });
  f.apply(created.transaction, carrier.address);
  await expect(f.service.material('session', created.requestId)).rejects.toMatchObject({
    status: 404,
  });
  f.delivery.distributor = other.address;
  f.setActor(maker.address);
  await expect(f.service.material('session', created.requestId)).rejects.toMatchObject({
    status: 404,
  });
});

it('rejects missing required claims even when a holder response bypasses the submission API', async () => {
  const f = await setup(),
    requestId = await f.request(),
    proof = await f.sign(requestId, []);
  await expect(f.service.present('session', requestId, proof)).rejects.toMatchObject({
    code: 'REQUIRED_CLAIM_MISSING',
  });
  const stored = await f.content.encryptAndStore(proof, requestId);
  f.apply(
    f.references.prepare('respond', [
      requestId,
      f.records.get(requestId)!.challengeHash,
      hash(proof),
      stored.cid,
    ]),
    maker.address,
  );
  f.setActor(buyer.address);
  const result = await f.service.verify('session', requestId);
  expect(result.verified).toBe(false);
  expect(result).not.toHaveProperty('claims');
  expect(result).not.toHaveProperty('transaction');
});

it.each(['deadline', 'rejected', 'revoked'])(
  'withholds claims after %s without inventing a fresh credential',
  async (mode) => {
    const f = await setup(),
      requestId = await f.request({ expiresAt: now + 60 });
    const proof = await f.sign(requestId);
    f.apply((await f.service.present('session', requestId, proof)).transaction!, maker.address);
    f.setActor(buyer.address);
    const checked = await f.service.verify('session', requestId);
    expect(checked.verified).toBe(true);
    if (mode === 'deadline') {
      f.apply(checked.transaction!, buyer.address);
      f.setClock(now + 61);
    } else if (mode === 'rejected') {
      f.apply(
        (await f.service.reject('session', requestId, 'Wrong batch')).transaction,
        buyer.address,
      );
    } else f.setCredentialStatus(3);
    const hidden = await f.service.verify('session', requestId);
    expect(hidden).not.toHaveProperty('claims');
    expect(hidden).not.toHaveProperty('transaction');
    if (mode === 'deadline') expect(hidden.status).toBe('VERIFIED');
    expect(f.gateway.prepare).toHaveBeenCalledTimes(1);
  },
);

it('fails on missing or tampered pinned request content rather than using a local fallback', async () => {
  const f = await setup(),
    requestId = await f.request();
  f.setActor(maker.address);
  const cid = f.records.get(requestId)!.requestCid,
    original = f.remote.get(cid)!;
  f.remote.delete(cid);
  await expect(f.service.material('session', requestId)).rejects.toMatchObject({ status: 503 });
  f.remote.set(cid, original + ' ');
  await expect(f.service.material('session', requestId)).rejects.toMatchObject({ status: 503 });
  expect(f.retired.list).not.toHaveBeenCalled();
});

it('keeps largest accepted non-Latin quality selectively presentable within the request size limit', async () => {
  const quality = (length: number) => ({
    status: 'Passed',
    tests: [0, 1].map((index) => ({
      id: `00000000-0000-4000-8000-00000000000${index}`,
      laboratoryName: '\u5b9e\u9a8c\u5ba4',
      reportNumber: 'R',
      testDate: '2026-11-01',
      sampleReference: 'S',
      testedBatchReference: 'CHOC-1',
      results: '\u597d'.repeat(length),
    })),
  });
  let length = 4000;
  while (!productQualitySchema.safeParse(quality(length)).success) length--;
  expect(productQualitySchema.safeParse(quality(length + 1)).success).toBe(false);
  const f = await setup({ quality: quality(length) });
  const requestId = await f.request({ requiredClaims: ['quality'], optionalClaims: [] });
  const proof = await f.sign(requestId, ['quality']);
  expect(Buffer.byteLength(JSON.stringify({ presentation: proof }))).toBeLessThan(60_000);
  f.apply((await f.service.present('session', requestId, proof)).transaction!, maker.address);
  f.setActor(buyer.address);
  const result = await f.service.verify('session', requestId);
  expect(result.verified).toBe(true);
  expect(result.claims).toEqual({ quality: quality(length) });
});

it('preserves strict body limits on the HTTP presentation routes', async () => {
  const { createApp } = await import('../../app.js');
  const { env } = await import('../../config/env.js');
  const { default: request } = await import('supertest');
  const app = createApp(),
    base = '/api/product-credentials/presentation-requests';
  const post = (path: string, size: number) =>
    request(app)
      .post(base + path)
      .set('Origin', env.FRONTEND_URL)
      .send({ presentation: 'x'.repeat(size) });
  expect((await post(`/${id('request')}/present`, 20_000)).body.error.code).toBe(
    'AUTHORIZATION_REQUIRED',
  );
  expect((await post(`/${id('request')}/present`, 70_000)).status).toBe(413);
  expect((await post(`/${id('request')}/reject`, 2_000)).status).toBe(413);
  expect((await post('', 5_000)).status).toBe(413);
});

it('keeps private batch claims with the original holder until selectively disclosed to the process participant', async () => {
  const quality = {
    status: 'Passed',
    tests: [
      {
        id: '00000000-0000-4000-8000-000000000001',
        laboratoryName: 'PRIVATE-LAB',
        reportNumber: 'PRIVATE-REPORT',
        testDate: '2026-11-01',
        sampleReference: 'PRIVATE-SAMPLE',
        testedBatchReference: 'CHOC-1',
        results: 'PRIVATE-RESULTS',
      },
    ],
  };
  const f = await setup({ quality, productionLocationName: 'PRIVATE-FACTORY' });
  const own = await f.runtime.detail('session', f.orderId);
  expect(own.credential?.claims.quality).toEqual(quality);
  expect(own.credential?.claims.productionLocationName).toBe('PRIVATE-FACTORY');
  f.setActor(buyer.address);
  const received = await f.runtime.detail('session', f.orderId);
  expect(received.credential?.claims).toMatchObject({
    name: 'Chocolate',
    totalRegisteredQuantity: '123',
  });
  expect(JSON.stringify(received)).not.toContain('PRIVATE-');
  expect(received.credential?.claims).not.toHaveProperty('ingredientLinks');
  const requestId = await f.request({ requiredClaims: ['quality'], optionalClaims: [] });
  const proof = await f.sign(requestId, ['quality']);
  f.apply((await f.service.present('session', requestId, proof)).transaction!, maker.address);
  f.setActor(buyer.address);
  const verified = await f.service.verify('session', requestId);
  expect(verified.verified).toBe(true);
  expect(verified.claims).toEqual({ quality });
});

it('keeps the mounted batch registration endpoint while retiring per-order preparation', async () => {
  const f = fixture();
  await f.flow.prepareProduct('session', f.input);
  await f.flow.prepareProduct('session', f.input);
  const register = f.runtime.registerProduct.bind(f.runtime);
  const { BatchRuntime } = await import('../order-credentials/batch-runtime.js');
  const route = vi.spyOn(BatchRuntime.prototype, 'registerProduct').mockImplementation(register);
  try {
    const { createApp } = await import('../../app.js');
    const { env } = await import('../../config/env.js');
    const { default: request } = await import('supertest');
    const app = createApp({ authService: f.auth });
    const post = (path: string, body = {}) =>
      request(app)
        .post(path)
        .set('Origin', env.FRONTEND_URL)
        .set('Cookie', `${env.AUTH_COOKIE_NAME}=session`)
        .send(body);
    const prepared = await post(`/api/product-batch-credentials/${batchId}/prepare`).expect(200);
    expect(prepared.body.state).toBe('REGISTRATION_REQUIRED');
    expect(prepared.body.transaction.test.method).toBe('registerCredential');
    expect(route).toHaveBeenCalledWith('session', batchId);
    route.mockClear();
    await post(`/api/product-batch-credentials/${batchId}/prepare`, { ignored: true }).expect(400);
    await post('/api/product-batch-credentials/invalid/prepare').expect(400);
    expect(route).not.toHaveBeenCalled();
    await post(`/api/product-credentials/${id('order')}/prepare`).expect(404);
    await post(`/api/ingredient-credentials/${id('order')}/revoke/prepare`).expect(404);
    f.setActor(buyer.address);
    expect(
      (await post(`/api/product-batch-credentials/${batchId}/prepare`).expect(403)).body.error.code,
    ).toBe('MANUFACTURER_REQUIRED');
    f.auth.getSession.mockResolvedValueOnce({ authenticated: false });
    expect(
      (await post(`/api/product-batch-credentials/${batchId}/prepare`).expect(403)).body.error.code,
    ).toBe('AUTHORIZATION_REQUIRED');
  } finally {
    route.mockRestore();
  }
});
