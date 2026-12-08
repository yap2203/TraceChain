import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { Wallet, id, encodeBytes32String } from 'ethers';
import { SDJwtInstance } from '@sd-jwt/core';
import { CompanyRole, WALLET_VP_FORMAT, walletProofData } from '@tracechain/shared';
import {
  createTraceChainAgent,
  createOrGetAuthorityDid,
  createOrGetSupplierIssuerDid,
  issueCompanyRoleCredential,
  issueCompanyIdentitySdJwt,
  issueIngredientSdJwt,
  serializeIngredientCredential,
  type TraceChainAgent,
} from '@tracechain/ssi';
import { issueIngredientCredential } from '../../../../../packages/ssi/test/helpers/legacy-ingredient.js';
import {
  CredentialRetrievalError,
  IpfsEncryptedCredentialStore,
} from '../ssi/encrypted-credential.store.js';
import { JsonProductionFlowRepository } from './production-flow.repository.js';
import { ProductionFlowService } from './production-flow.service.js';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import type { Server } from 'node:http';
import { ProductionFlowController } from './production-flow.controller.js';
import { createProductionFlowRouter } from './production-flow.routes.js';
import type { CompanyProofReference, CompanyProofReferences } from './company-proof.gateway.js';

const sha = (v: string) => '0x' + createHash('sha256').update(v).digest('hex');
let directory: string;
const servers: Server[] = [];
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tc-two-api-wallet-'));
});
afterEach(async () => {
  for (const server of servers.splice(0))
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});
async function serve(service: ProductionFlowService) {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(
    '/api/production-flow',
    createProductionFlowRouter(new ProductionFlowController(service, 'test-session')),
  );
  const server = app.listen(0);
  servers.push(server);
  if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
  return server;
}
async function setup(companyExtra: { businessAddress?: string; ecosystemId?: string } = {}) {
  const supplier = Wallet.createRandom(),
    manufacturer = Wallet.createRandom(),
    retailer = Wallet.createRandom(),
    distributor = Wallet.createRandom(),
    stranger = Wallet.createRandom();
  const now = Math.floor(Date.now() / 1000),
    expires = now + 3600;
  const domain = { chainId: 31337, verifyingContract: Wallet.createRandom().address };
  const companyDomain = { chainId: 31337, verifyingContract: Wallet.createRandom().address };
  const ipfs = new Map<string, any>();
  let cidNumber = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) => {
      if (options?.method === 'POST') {
        const cid =
          'b' +
          'a'.repeat(24) +
          String.fromCharCode(97 + Math.floor(cidNumber / 26), 97 + (cidNumber++ % 26));
        const file = (options.body as FormData).get('file') as File;
        ipfs.set(cid, JSON.parse(await file.text()));
        return new Response(JSON.stringify({ IpfsHash: cid }), { status: 200 });
      }
      const value = ipfs.get(String(url).split('/').at(-1)!);
      return new Response(JSON.stringify(value), { status: value ? 200 : 404 });
    }),
  );
  const store = new IpfsEncryptedCredentialStore(
    Buffer.alloc(32, 7),
    'https://pinning.invalid',
    'synthetic-test-token',
    'https://gateway.invalid/ipfs',
  );
  async function agent(name: string) {
    return createTraceChainAgent({
      chainId: 11155111,
      networkName: 'sepolia',
      rpcUrl: 'https://rpc.invalid',
      kmsSecretKey: '4'.repeat(64),
      publicStorePath: join(directory, name, 'metadata.json'),
      privateKeyStorePath: join(directory, name, 'keys.json'),
      resolverOverrides: {
        ethr: async (did, parsed) => {
          const key = parsed.id.split(':').at(-1)!;
          const method = did + '#controllerKey';
          return {
            didDocument: {
              id: did,
              verificationMethod: [
                {
                  id: method,
                  controller: did,
                  publicKeyHex: key.slice(2),
                  type: 'EcdsaSecp256k1VerificationKey2019',
                },
              ],
              assertionMethod: [method],
              authentication: [method],
            },
            didDocumentMetadata: {},
            didResolutionMetadata: {},
          };
        },
      },
    });
  }
  const agentA = await agent('issuer-A'),
    agentB = await agent('verifier-B');
  const issuerDid = (await createOrGetAuthorityDid(agentA, 'authority')).identifier.did;
  const roles = new Map([
    [supplier.address, CompanyRole.SUPPLIER],
    [manufacturer.address, CompanyRole.MANUFACTURER],
    [retailer.address, CompanyRole.RETAILER],
    [distributor.address, CompanyRole.DISTRIBUTOR],
  ]);
  const companyRefs = new Map<string, { credentialHash: string; credentialCid: string }>();
  for (const [wallet, role] of roles) {
    const issued = await issueCompanyRoleCredential(agentA, {
      applicationReference: id('application:' + wallet),
      companyId: 'CO-' + wallet.slice(2, 6),
      companyName: 'Signed ' + role,
      companyRegistrationNumber: 'REG-' + wallet.slice(2, 6),
      registrationCountry: 'MY',
      ...companyExtra,
      issuerDid,
      subjectDid: `did:ethr:sepolia:${wallet}`,
      walletAddress: wallet,
      role,
      issuerOperatorWallet: supplier.address,
      issuerOperatorChainId: 31337,
      issuanceDate: new Date((now - 10) * 1000),
      expirationDate: new Date(expires * 1000),
    });
    const stored = await store.encryptAndStore(
      JSON.stringify(issued.credential),
      issued.credential.id,
    );
    companyRefs.set(wallet, {
      credentialHash: '0x' + issued.credentialHash,
      credentialCid: stored.cid,
    });
  }
  const batchId = id('ingredient-batch'),
    credentialId = id('urn:test:ingredient');
  const metadata = {
    batchId: 'ingredient-batch',
    ingredientName: 'Actual cocoa',
    supplierWallet: supplier.address,
  };
  const certificationId = '11111111-1111-4111-8111-111111111111',
    documentId = '22222222-2222-4222-8222-222222222222';
  const certKey = 'certification_' + certificationId.replaceAll('-', ''),
    docKey = 'certificationDocuments_' + documentId.replaceAll('-', '');
  const attachment = {
    fileName: 'authorized.pdf',
    mimeType: 'application/pdf',
    data: Buffer.from('%PDF-1.7\nTest authorized document\n%%EOF').toString('base64'),
  };
  const attachmentStored = await store.encryptAndStore(JSON.stringify(attachment), documentId);
  const attachmentHash = createHash('sha256')
    .update(Buffer.from(attachment.data, 'base64'))
    .digest('hex');
  const sdJwt = await issueIngredientSdJwt(agentA, {
    issuerDid,
    holderWallet: supplier.address,
    issuedAt: now - 1,
    expiresAt: expires,
    claims: {
      credentialId: 'urn:test:ingredient',
      batchId,
      batchReference: 'ingredient-batch',
      ingredientName: 'Actual cocoa',
      supplierWallet: supplier.address,
      [certKey]: {
        id: certificationId,
        name: 'Organic',
        issuer: 'Supplier-provided organization',
        reference: 'CERT-1',
        scope: 'This batch',
        scopeReference: 'ingredient-batch',
        noExpiry: true,
      },
      [docKey]: {
        certificationId,
        documents: [
          {
            id: documentId,
            fileName: attachment.fileName,
            mimeType: attachment.mimeType,
            size: Buffer.from(attachment.data, 'base64').length,
            sha256: attachmentHash,
            cid: attachmentStored.cid,
          },
        ],
      },
      supplierDid: `did:ethr:sepolia:${supplier.address}`,
      countryOfOrigin: 'Ghana',
      exactSourceFacility: 'Unselected confidential facility',
    },
  });
  const stored = await store.encryptAndStore(JSON.stringify({ sdJwt, metadata }), credentialId);
  const batch = {
    supplier: supplier.address,
    metadataHash: sha(JSON.stringify(metadata)),
    encryptedCid: stored.cid,
    credentialId,
    totalQuantity: '100',
    availableQuantity: '100',
    unit: encodeBytes32String('g'),
    producedAt: now - 1,
    expiresAt: expires,
    status: 1,
  };
  const credential = {
    credentialHash: sha(sdJwt),
    encryptedCid: stored.cid,
    credentialType: 2,
    issuer: supplier.address,
    subject: supplier.address,
    status: 1,
    expiresAt: expires,
  };
  const evidence = new Map<string, any>(),
    references = new Map<string, CompanyProofReference>(),
    bindings = new Map<string, any>();
  const pending = new Map<string, () => void>();
  let tx = 0;
  const prepare = (apply: () => void) => {
    const data = '0x' + (++tx).toString(16).padStart(8, '0');
    pending.set(data, apply);
    return { ...domain, to: domain.verifyingContract, value: '0x0' as const, data };
  };
  const apply = (transaction: any) => {
    pending.get(transaction.data)!();
  };
  const refs: CompanyProofReferences = {
    domain: companyDomain,
    get: async (key) => references.get(key),
    list: async (wallet) =>
      [...references]
        .filter(([, r]) => r.verifier === wallet || r.presenter === wallet)
        .map(([key]) => key),
    binding: async (wallet) => bindings.get(wallet) ?? { cid: '', sourceHash: '', contentHash: '' },
    prepare: (method, args) =>
      prepare(() => {
        const [key] = args as string[];
        if (method === 'request')
          references.set(key, {
            presenter: String(args[1]),
            verifier: activeVerifier!,
            challengeHash: String(args[2]),
            expiresAt: Number(args[3]),
            requestHash: String(args[4]),
            requestCid: String(args[5]),
            responseHash: '',
            responseCid: '',
            status: 1,
          });
        if (method === 'respond')
          Object.assign(references.get(key)!, {
            responseHash: args[2],
            responseCid: args[3],
            status: 2,
          });
        if (method === 'review') references.get(key)!.status = args[1] ? 4 : 3;
        if (method === 'reject') references.get(key)!.status = 5;
        if (method === 'registerBinding')
          bindings.set(activePresenter!, {
            sourceHash: args[0],
            contentHash: args[1],
            cid: args[2],
          });
      }),
  };
  let activeVerifier: string, activePresenter: string;
  const numbers = {
    [CompanyRole.SUPPLIER]: 2,
    [CompanyRole.MANUFACTURER]: 3,
    [CompanyRole.DISTRIBUTOR]: 4,
    [CompanyRole.RETAILER]: 5,
  };
  const revoked = new Set<string>();
  const gateway: any = {
    presentationDomain: () => domain,
    assertDeployment: async () => {},
    companyCredential: async (wallet: string) => companyRefs.get(wallet),
    getIngredient: async () => batch,
    getCredential: async () => credential,
    getEvidenceRequest: async (key: string) => evidence.get(key),
    listEvidenceRequestIds: async (wallet: string) =>
      [...evidence]
        .filter(([, r]) => r.supplier === wallet || r.requester === wallet)
        .map(([key]) => key),
    isRoleAuthorized: async (wallet: string, role: number) =>
      !revoked.has(wallet) && numbers[roles.get(wallet)!] === role,
    getAccess: async (wallet: string) => roles.has(wallet) && !revoked.has(wallet),
    hasPermission: async () => true,
    prepareEvidenceRequest: (input: any) =>
      prepare(() =>
        evidence.set(input.requestId, {
          ...input,
          requester: manufacturer.address,
          ingredientBatchId: input.batchId,
          status: 1,
          presentationCid: '',
          presentationHash: '',
          presentationExpiresAt: 0,
          updatedAt: now,
        }),
      ),
    prepareEvidenceResponse: (input: any) =>
      prepare(() =>
        Object.assign(evidence.get(input.requestId), {
          status: 2,
          presentationCid: input.presentationCid,
          presentationHash: input.presentationHash,
          presentationExpiresAt: input.expiresAt,
        }),
      ),
    prepareAccept: () => prepare(() => {}),
    getAccepted: async () => false,
  };
  const auth: any = {
    requireSession: async (wallet: string) => ({
      address: wallet,
      onChainAuthorization: {
        status: revoked.has(wallet) ? 'SUSPENDED' : 'AUTHORIZED',
        role: roles.get(wallet),
        credentialHash: companyRefs.get(wallet)?.credentialHash,
      },
    }),
  };
  function service(
    name: string,
    verifierAgent: TraceChainAgent,
    trusted = issuerDid,
    sharedListDeadlineMs?: number,
    ecosystem = 'acme',
  ) {
    return new ProductionFlowService({
      ecosystemId: () => ecosystem,
      trustedAuthorityDid: async () => trusted,
      agentProvider: async () => verifierAgent,
      authService: auth,
      contentStore: store,
      gateway,
      ingredientRepository: {
        find: async () => undefined,
        listForSupplier: async () => [],
        save: async () => {},
      },
      repository: new JsonProductionFlowRepository(join(directory, name, 'workflows.json')),
      companyReferences: () => refs,
      walletCompanyExchange: true,
      validateDeliveryIdentity: async () => true,
      sharedListDeadlineMs,
    });
  }
  async function sign(material: any, signer: Wallet, selected: string[]) {
    const value = material.sdJwt ?? material.credential;
    const instance = new SDJwtInstance<Record<string, unknown>>({
      hashAlg: 'sha-256',
      hasher: async (v) =>
        Uint8Array.from(
          createHash('sha256')
            .update(typeof v === 'string' ? v : Buffer.from(v))
            .digest(),
        ),
    });
    const presentation = await instance.present(
      value,
      Object.fromEntries(selected.map((key) => [key, true])) as never,
    );
    const context = material.walletContext;
    const data = walletProofData(presentation, context);
    return JSON.stringify({
      format: WALLET_VP_FORMAT,
      presentation: presentation,
      proof: {
        context,
        signature: await signer.signTypedData(data.domain, data.types, data.value),
      },
    });
  }
  return {
    supplier,
    manufacturer,
    retailer,
    distributor,
    stranger,
    agentA,
    agentB,
    now,
    expires,
    batchId,
    service,
    apply,
    refs,
    evidence,
    store,
    batch,
    metadata,
    issuerDid,
    revoked,
    credential,
    sign,
    certKey,
    docKey,
    documentId,
    attachment,
    setVerifier: (wallet: string) => {
      activeVerifier = wallet;
    },
    setPresenter: (wallet: string) => {
      activePresenter = wallet;
    },
  };
}

describe('Wallet exchange across independent API data directories', () => {
  it('stops HTTP API A, publishes through empty HTTP API B, then verifies on restarted A', async () => {
    const f = await setup();
    const a = await serve(f.service('HTTP-A', f.agentA));
    const prepared = await request(a)
      .post('/api/production-flow/evidence-requests/prepare')
      .set('Cookie', `test-session=${f.manufacturer.address}`)
      .send({
        operationId: crypto.randomUUID(),
        batchId: f.batchId,
        dueAt: new Date((f.now + 600) * 1000).toISOString(),
        claims: ['countryOfOrigin'],
        requiredClaims: ['countryOfOrigin'],
        reason: 'HTTP origin verification',
        policy: { policyVersion: 2, template: 'custom', allowUnknownAllergens: false },
      })
      .expect(200);
    f.apply(prepared.body.transaction);
    const key = prepared.body.requestId;
    await new Promise<void>((resolve) => a.close(() => resolve()));
    const b = await serve(f.service('HTTP-B', f.agentB));
    const decrypt = vi.spyOn(f.store, 'decrypt');
    decrypt.mockClear();
    await request(b)
      .get(`/api/production-flow/evidence-requests/${key}`)
      .set('Cookie', `test-session=${f.retailer.address}`)
      .expect(404);
    expect(decrypt).not.toHaveBeenCalled();
    const material = await request(b)
      .post(`/api/production-flow/evidence-requests/${key}/respond/prepare`)
      .set('Cookie', `test-session=${f.supplier.address}`)
      .expect(200);
    const presentation = await f.sign(material.body.holderSigning, f.supplier, ['countryOfOrigin']);
    const response = await request(b)
      .post(`/api/production-flow/evidence-requests/${key}/respond/prepare`)
      .set('Cookie', `test-session=${f.supplier.address}`)
      .send({ presentation })
      .expect(200);
    f.apply(response.body.transaction);
    const restarted = await serve(f.service('HTTP-A', f.agentA));
    const reviewed = await request(restarted)
      .get(`/api/production-flow/evidence-requests/${key}/review`)
      .set('Cookie', `test-session=${f.manufacturer.address}`)
      .expect(200);
    expect(reviewed.body.sharedClaims).not.toHaveProperty('exactSourceFacility');
    await request(restarted)
      .post(`/api/production-flow/evidence-requests/${key}/verify`)
      .set('Cookie', `test-session=${f.manufacturer.address}`)
      .expect(200);
    await expect(f.store.retrieveAndDecrypt('b' + 'z'.repeat(24))).rejects.toThrow();
  });
  it('saves no company request before its transaction and ignores a stale local one', async () => {
    const f = await setup();
    const a = f.service('API-A', f.agentA);
    const repository = (a as any).dependencies.repository;
    const verifier = f.supplier,
      presenter = f.manufacturer;
    f.setVerifier(verifier.address);
    const requestId = id('cancelled-request');
    const context = () => ({
      orderId: requestId,
      buyer: presenter.address,
      seller: verifier.address,
      batchId: f.batchId,
      purpose: 'First purpose',
      expiresAt: f.now + 600,
      requiredClaims: [] as string[],
      selectiveDisclosure: true,
    });
    const first = await a.startOrderIdentity(verifier.address, context());
    expect(await repository.findEvidence(requestId)).toBeUndefined();
    // A same-value retry keeps the challenge that another contract may already hold.
    expect((await a.startOrderIdentity(verifier.address, context())).challenge).toBe(
      first.challenge,
    );
    const stale = {
      orderContext: true,
      batchId: f.batchId,
      requestId,
      requester: presenter.address,
      supplier: verifier.address,
      operationId: requestId,
      challengeHash: id('stale'),
      claimsHash: id('stale'),
      dueAt: f.now + 600,
      requestCid: 'stale',
      identityProof: {
        audience: verifier.address,
        challenge: 'stale',
        expiresAt: f.now + 600,
        presenterRole: CompanyRole.MANUFACTURER,
        presenterWallet: presenter.address,
        purpose: 'Stale',
        status: 'REQUESTED' as const,
      },
    };
    await repository.saveEvidence(stale);
    // No chain record: nothing may be presented or declined, and nothing is written.
    await expect(a.declineCompanyIdentityProof(presenter.address, requestId)).rejects.toMatchObject(
      { code: 'SHARED_REQUEST_PUBLICATION_REQUIRED' },
    );
    await expect(
      a.presentCompanyIdentityProof(presenter.address, requestId, 'anything'),
    ).rejects.toMatchObject({ code: 'SHARED_REQUEST_PUBLICATION_REQUIRED' });
    await expect(a.companyIdentityProofOutcome(requestId, presenter.address)).rejects.toMatchObject(
      { code: 'REQUEST_NOT_FOUND' },
    );
    expect(await repository.findEvidence(requestId)).toEqual(stale);
    const changed = await a.startOrderIdentity(verifier.address, {
      ...context(),
      purpose: 'Second purpose',
    });
    expect(changed.challenge).not.toBe(first.challenge);
    f.apply(changed.referenceTransaction);
    // After a restart the anchored request is reused as is; changed values are refused.
    const restarted = f.service('API-D', f.agentA);
    const again = { ...context(), purpose: 'Second purpose' };
    expect(await restarted.startOrderIdentity(verifier.address, again)).toMatchObject({
      challenge: changed.challenge,
      referenceTransaction: undefined,
    });
    await expect(
      restarted.startOrderIdentity(verifier.address, { ...again, purpose: 'Third purpose' }),
    ).rejects.toMatchObject({ code: 'IDENTITY_REQUEST_EXISTS' });
    // An API that never read the request still sees it, with its anchored deadline, so it gates.
    expect(
      await f.service('API-C', f.agentA).companyIdentityProofOutcome(requestId, presenter.address),
    ).toMatchObject({ status: 'REQUESTED', expiresAt: f.now + 600 });
    // Confirmed: rebuilt from the chain CID, without touching the stale local copy.
    expect((await a.companyIdentityProofOutcome(requestId, presenter.address)).status).toBe(
      'REQUESTED',
    );
    expect(await repository.findEvidence(requestId)).toEqual(stale);
  });
  it('offers holder signing again after a cancelled evidence response', async () => {
    const f = await setup();
    const a = f.service('API-A', f.agentA);
    const prepared = await a.prepareEvidenceRequest(f.manufacturer.address, {
      operationId: crypto.randomUUID(),
      batchId: f.batchId,
      dueAt: new Date((f.now + 600) * 1000),
      claims: ['countryOfOrigin'],
      requiredClaims: [],
      reason: 'Origin check',
      policy: { policyVersion: 2, template: 'custom', allowUnknownAllergens: false },
    } as any);
    f.apply(prepared.transaction);
    const b = f.service('API-B', f.agentB);
    const repository = (b as any).dependencies.repository;
    // A cancelled Supplier company request leaves nothing, and new values are used.
    f.setVerifier(f.supplier.address);
    await b.requestCompanyIdentityProof(f.supplier.address, prepared.requestId, {
      purpose: 'First',
    });
    await expect(
      b.requestCompanyIdentityProof(f.supplier.address, prepared.requestId, { purpose: 'Second' }),
    ).resolves.toMatchObject({ purpose: 'Second', status: 'REQUESTED' });
    expect(await repository.findEvidence(prepared.requestId)).toBeUndefined();
    const respond = async (selected: string[]) => {
      const material: any = await b.prepareEvidenceResponse(f.supplier.address, prepared.requestId);
      expect(material.state).toBe('HOLDER_SIGNATURE_REQUIRED');
      const presentation = await f.sign(material.holderSigning, f.supplier, selected);
      return b.prepareEvidenceResponse(f.supplier.address, prepared.requestId, { presentation });
    };
    await respond([]); // cancelled in MetaMask
    expect(await repository.findEvidence(prepared.requestId)).toBeUndefined();
    // A response journal left by the earlier behaviour is ignored.
    await repository.saveEvidence({
      ...(await (b as any).requireWorkflow(prepared.requestId)),
      response: {
        credentialId: id('stale'),
        presentationCid: 'stale',
        presentationHash: id('stale'),
        presentationExpiresAt: f.now + 600,
      },
    });
    const second = await respond(['countryOfOrigin']);
    f.apply(second.transaction);
    await expect(
      b.prepareEvidenceResponse(f.supplier.address, prepared.requestId),
    ).resolves.toMatchObject({ state: 'COMPLETE' });
    const view = await a.reviewEvidence(f.manufacturer.address, prepared.requestId);
    expect(view.sharedClaims).toHaveProperty('countryOfOrigin');
    const fresh = f.service('API-C', f.agentA);
    const acceptance = await fresh.prepareEvidenceAcceptance(
      f.manufacturer.address,
      prepared.requestId,
    );
    expect(acceptance.state).toBe('TRANSACTION_REQUIRED');
    expect(
      await (fresh as any).dependencies.repository.findEvidence(prepared.requestId),
    ).toBeUndefined();
    const unavailableJournal = (fresh as any).dependencies.repository;
    unavailableJournal.findEvidence = vi.fn().mockRejectedValue(new Error('corrupt local journal'));
    unavailableJournal.saveEvidence = vi.fn().mockRejectedValue(new Error('corrupt local journal'));
    await expect(
      fresh.verifyEvidence(f.manufacturer.address, prepared.requestId),
    ).resolves.toMatchObject({
      requestId: prepared.requestId,
    });
    expect(unavailableJournal.saveEvidence).not.toHaveBeenCalled();
    // Modern verification leaves a stale compatibility record untouched.
    const own = (a as any).dependencies.repository;
    const identityProof = { challenge: 'stale', status: 'REQUESTED' };
    await own.saveEvidence({
      ...(await (a as any).requireWorkflow(prepared.requestId)),
      identityProof,
    });
    await a.verifyEvidence(f.manufacturer.address, prepared.requestId);
    expect((await own.findEvidence(prepared.requestId)).identityProof).toEqual(identityProof);
  });
  it('accepts a response that withholds a required field and reports it as unmet', async () => {
    const f = await setup();
    const a = f.service('API-A', f.agentA);
    const prepared = await a.prepareEvidenceRequest(f.manufacturer.address, {
      operationId: crypto.randomUUID(),
      batchId: f.batchId,
      dueAt: new Date((f.now + 600) * 1000),
      claims: ['countryOfOrigin'],
      requiredClaims: ['countryOfOrigin'],
      reason: 'Origin check',
      policy: { policyVersion: 2, template: 'custom', allowUnknownAllergens: false },
    } as any);
    f.apply(prepared.transaction);
    const b = f.service('API-B', f.agentB);
    const material = await b.prepareEvidenceResponse(f.supplier.address, prepared.requestId);
    const presentation = await f.sign(material.holderSigning, f.supplier, []);
    const response = await b.prepareEvidenceResponse(f.supplier.address, prepared.requestId, {
      presentation,
    });
    f.apply(response.transaction);
    const view = await f
      .service('API-A', f.agentA)
      .reviewEvidence(f.manufacturer.address, prepared.requestId);
    expect(view.sharedClaims).not.toHaveProperty('countryOfOrigin');
    expect(view.unmetRequirements).toEqual(['Country of origin is required.']);
  });
  it('lets the holder of an older full JWT credential still share it with a wallet signature', async () => {
    const f = await setup();
    // The helper is typed against SSI source while this agent comes from the built package.
    const { credential } = await issueIngredientCredential(f.agentA as never, {
      allergenInformation: 'None',
      batchId: 'ingredient-batch',
      category: 'cocoa',
      certifications: [],
      expiryDate: new Date(f.expires * 1000),
      ingredientName: 'Actual cocoa',
      issuanceDate: new Date((f.now - 10) * 1000),
      issuerDid: f.issuerDid,
      issuerOperatorChainId: 11155111,
      origin: 'Ghana',
      productionDate: new Date((f.now - 20) * 1000),
      quantity: '100',
      supplierWallet: f.supplier.address,
      unit: 'g',
    });
    const signed = serializeIngredientCredential(credential);
    const stored = await f.store.encryptAndStore(
      JSON.stringify({ credential, metadata: f.metadata }),
      credential.id,
    );
    f.batch.credentialId = id(credential.id);
    f.batch.encryptedCid = f.credential.encryptedCid = stored.cid;
    f.credential.credentialHash = sha(signed);
    const a = f.service('API-A', f.agentA);
    const prepared = await a.prepareEvidenceRequest(f.manufacturer.address, {
      operationId: crypto.randomUUID(),
      batchId: f.batchId,
      dueAt: new Date((f.now + 600) * 1000),
      claims: ['origin'],
      requiredClaims: ['origin'],
      reason: 'Origin check',
    } as any);
    f.apply(prepared.transaction);
    const material: any = await a.prepareEvidenceResponse(f.supplier.address, prepared.requestId);
    expect(material.state).toBe('HOLDER_SIGNATURE_REQUIRED');
    expect(material.holderSigning.credential).toBe(signed);
    const share = async (presentation: string) => {
      const context = material.holderSigning.walletContext;
      const data = walletProofData(presentation, context);
      return JSON.stringify({
        format: WALLET_VP_FORMAT,
        presentation,
        proof: {
          context,
          signature: await f.supplier.signTypedData(data.domain, data.types, data.value),
        },
      });
    };
    await expect(
      a.prepareEvidenceResponse(f.supplier.address, prepared.requestId, {
        presentation: await share(signed.replace('Ghana', 'Peru')),
      }),
    ).rejects.toThrow(/differs from the issued credential/);
    const response = await a.prepareEvidenceResponse(f.supplier.address, prepared.requestId, {
      presentation: await share(signed),
    });
    f.apply(response.transaction);
    const verifier = f.service('API-B', f.agentB);
    const checked = await verifier.verifyEvidence(f.manufacturer.address, prepared.requestId);
    expect(checked.checks.every((check) => check.passed)).toBe(true);
  });
  it('refuses a response when the on-chain credential issuer is not the batch Supplier', async () => {
    const f = await setup();
    const a = f.service('API-A', f.agentA);
    const prepared = await a.prepareEvidenceRequest(f.manufacturer.address, {
      operationId: crypto.randomUUID(),
      batchId: f.batchId,
      dueAt: new Date((f.now + 600) * 1000),
      claims: ['countryOfOrigin'],
      requiredClaims: ['countryOfOrigin'],
      reason: 'Origin check',
      policy: { policyVersion: 2, template: 'custom', allowUnknownAllergens: false },
    } as any);
    f.apply(prepared.transaction);
    const material = await a.prepareEvidenceResponse(f.supplier.address, prepared.requestId);
    const presentation = await f.sign(material.holderSigning, f.supplier, []);
    f.credential.issuer = f.stranger.address;
    await expect(
      a.prepareEvidenceResponse(f.supplier.address, prepared.requestId, { presentation }),
    ).rejects.toMatchObject({ status: 409 });
  });
  it('refuses a credential not signed by the Supplier issuer this instance holds', async () => {
    const f = await setup();
    const prepared = await f
      .service('API-A', f.agentA)
      .prepareEvidenceRequest(f.manufacturer.address, {
        operationId: crypto.randomUUID(),
        batchId: f.batchId,
        dueAt: new Date((f.now + 600) * 1000),
        claims: ['countryOfOrigin'],
        requiredClaims: ['countryOfOrigin'],
        reason: 'Origin check',
        policy: { policyVersion: 2, template: 'custom', allowUnknownAllergens: false },
      } as any);
    f.apply(prepared.transaction);
    const respond = (body?: { presentation: string }) =>
      f
        .service('API-B', f.agentB)
        .prepareEvidenceResponse(f.supplier.address, prepared.requestId, body);
    const material: any = await respond();
    const presentation = await f.sign(material.holderSigning, f.supplier, []);
    await createOrGetSupplierIssuerDid(f.agentB, f.supplier.address);
    await expect(respond()).resolves.toBeDefined();
    await expect(respond({ presentation })).rejects.toMatchObject({
      status: 409,
      code: 'PRESENTATION_INVALID',
      message:
        'This credential is not signed by the issuer this server holds for the Supplier. Ask the administrator to check the issuer records on this server.',
    });
    vi.spyOn(f.agentB, 'didManagerGetByAlias').mockResolvedValue({ did: f.issuerDid } as never);
    await expect(respond({ presentation })).resolves.toBeDefined();
  });
  it('opens the request and responds on empty B, then verifies on restarted A without a holder kit', async () => {
    const f = await setup();
    let a: ProductionFlowService | undefined = f.service('API-A', f.agentA);
    const prepared = await a.prepareEvidenceRequest(f.manufacturer.address, {
      operationId: crypto.randomUUID(),
      batchId: f.batchId,
      dueAt: new Date((f.now + 600) * 1000),
      claims: ['countryOfOrigin'],
      requiredClaims: ['countryOfOrigin'],
      reason: 'Origin check',
      policy: { policyVersion: 2, template: 'custom', allowUnknownAllergens: false },
    } as any);
    f.apply(prepared.transaction);
    const requestId = prepared.requestId;
    a = undefined; // No API A workflow lookup or issuer signing agent is supplied to B.
    const b = f.service('API-B', f.agentB);
    await expect(b.getEvidenceDetails(f.stranger.address, requestId)).rejects.toMatchObject({
      status: 403,
    });
    const details = await b.getEvidenceDetails(f.supplier.address, requestId);
    expect(details.reason).toBe('Origin check');
    expect((await b.listEvidence(f.supplier.address)).requests).toHaveLength(1);
    const material = await b.prepareEvidenceResponse(f.supplier.address, requestId);
    const presentation = await f.sign(material.holderSigning, f.supplier, ['countryOfOrigin']);
    const response = await b.prepareEvidenceResponse(f.supplier.address, requestId, {
      presentation,
    });
    f.apply(response.transaction);
    const restartedA = f.service('API-A', f.agentA);
    const view = await restartedA.reviewEvidence(f.manufacturer.address, requestId);
    expect(view.sharedClaims.countryOfOrigin).toBe('Ghana');
    expect(view.issuer?.did).toMatch(/^did:/);
    expect(view.issuer?.name).toBeTruthy();
    expect(view.sharedClaims).not.toHaveProperty('exactSourceFacility');
    expect(view.sharedClaims).not.toHaveProperty(f.docKey);
    await expect(
      restartedA.certificationDocument(f.manufacturer.address, requestId, f.documentId),
    ).rejects.toMatchObject({ code: 'DOCUMENT_ACCESS_DENIED' });
    expect(view.verification.state).toBe('NOT_VERIFIED');
    await expect(
      restartedA.verifyEvidence(f.manufacturer.address, requestId),
    ).resolves.toHaveProperty('verifiedAt');
    expect(
      (await b.prepareEvidenceResponse(f.supplier.address, requestId, { presentation })).state,
    ).toBe('COMPLETE');
    expect(await f.agentB.didManagerFind()).toHaveLength(0);
  });
  it('retrieves only an explicitly shared signed attachment on empty B without a local file index', async () => {
    const f = await setup(),
      a = f.service('attachment-A', f.agentA);
    const prepared = await a.prepareEvidenceRequest(f.manufacturer.address, {
      operationId: crypto.randomUUID(),
      batchId: f.batchId,
      dueAt: new Date((f.now + 600) * 1000),
      claims: ['countryOfOrigin', 'certifications', 'certificationDocuments'],
      requiredClaims: ['countryOfOrigin'],
      reason: 'Review attached certification',
      policy: { policyVersion: 2, template: 'custom', allowUnknownAllergens: false },
    } as any);
    f.apply(prepared.transaction);
    const key = prepared.requestId!;
    const b = f.service('attachment-B', f.agentB);
    const material = await b.prepareEvidenceResponse(f.supplier.address, key);
    const presentation = await f.sign(material.holderSigning, f.supplier, [
      'countryOfOrigin',
      f.certKey,
      f.docKey,
    ]);
    const response = await b.prepareEvidenceResponse(f.supplier.address, key, { presentation });
    f.apply(response.transaction);
    await expect(
      b.certificationDocument(f.manufacturer.address, key, f.documentId),
    ).resolves.toEqual(f.attachment);
    await expect(
      b.certificationDocument(f.manufacturer.address, key, 'unselected-file'),
    ).rejects.toMatchObject({ code: 'DOCUMENT_ACCESS_DENIED' });
    await expect(
      b.certificationDocument(f.retailer.address, key, f.documentId),
    ).rejects.toMatchObject({ status: 404 });
  });
  it.each([
    ['Manufacturer order', CompanyRole.MANUFACTURER, false],
    ['Retailer order', CompanyRole.RETAILER, false],
    ['Supplier delivery', CompanyRole.SUPPLIER, true],
    ['Manufacturer delivery', CompanyRole.MANUFACTURER, true],
  ] as const)(
    'recovers %s company request and response from chain/IPFS alone',
    async (_label, role, delivery) => {
      const f = await setup();
      const presenter =
        role === CompanyRole.SUPPLIER
          ? f.supplier
          : role === CompanyRole.RETAILER
            ? f.retailer
            : f.manufacturer;
      const verifier = delivery ? f.distributor : f.supplier;
      let a: ProductionFlowService | undefined = f.service('API-A', f.agentA);
      f.setPresenter(presenter.address);
      const binding = await a.prepareCompanyWalletBinding(presenter.address);
      f.apply(binding.transaction);
      f.setVerifier(verifier.address);
      const requestId = id('company-' + role + delivery);
      const result = await a.startOrderIdentity(verifier.address, {
        orderId: requestId,
        ...(delivery ? { deliveryOrderId: id('delivery') } : {}),
        buyer: presenter.address,
        seller: verifier.address,
        batchId: f.batchId,
        purpose: 'Review requesting company',
        expiresAt: f.now + 600,
        requiredClaims: ['companyName'],
        optionalClaims: ['companyId'],
        selectiveDisclosure: true,
      });
      f.apply(result.referenceTransaction);
      const stoppedA = await serve(a);
      await new Promise<void>((resolve) => stoppedA.close(() => resolve()));
      a = undefined;
      const b = f.service('API-B', f.agentB);
      expect((await b.listSharedCompanyRequests(presenter.address)).records).toHaveLength(1);
      // A product request and an unreadable one share the registry with the company request.
      const product = {
        version: 1,
        kind: 'product-credential',
        chainId: f.refs.domain.chainId,
        registry: f.refs.domain.verifyingContract,
        requestId: id('product-request'),
        presenter: presenter.address,
        verifier: verifier.address,
        productBatchId: f.batchId,
        ecosystemId: 'acme',
        purpose: 'Product fields',
        requiredClaims: ['productName'],
        optionalClaims: [],
        challenge: 'nonce',
        expiresAt: f.now + 600,
      };
      const serialized = JSON.stringify(product);
      const stored = await f.store.encryptAndStore(serialized, 'product-request');
      for (const [key, hash, cid] of [
        [id('not-fetched'), id('wrong'), 'b' + 'y'.repeat(24)],
        [
          product.requestId,
          `0x${createHash('sha256').update(serialized).digest('hex')}`,
          stored.cid,
        ],
        [id('unreadable'), id('wrong'), stored.cid],
      ])
        f.apply(
          f.refs.prepare('request', [key, presenter.address, id('nonce'), f.now + 600, hash, cid]),
        );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const listed = await b.listSharedCompanyRequests(presenter.address);
      expect(listed.records.map((record) => record.requestId)).toEqual([requestId]);
      expect(listed.products.map((entry) => entry.requestId)).toEqual([product.requestId]);
      expect(listed.unavailable.map((entry) => entry.requestId)).toEqual([id('unreadable')]);
      expect(listed.retryable.map((entry) => entry.requestId)).toEqual([id('not-fetched')]);
      // Busy storage is retryable for every row and never reported as permanent.
      const busy = vi
        .spyOn(f.store, 'retrieveAndDecrypt')
        .mockRejectedValue(new CredentialRetrievalError('IPFS_BUSY', 'Busy.', 503));
      const later = await b.listSharedCompanyRequests(presenter.address);
      expect(later.unavailable).toEqual([]);
      expect(later.retryable).toHaveLength(4);
      busy.mockRestore();
      // Never more than the store's two concurrent downloads.
      let active = 0;
      let peak = 0;
      const original = f.store.retrieveAndDecrypt.bind(f.store);
      const counted = vi.spyOn(f.store, 'retrieveAndDecrypt').mockImplementation(async (cid) => {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        try {
          return await original(cid);
        } finally {
          active -= 1;
        }
      });
      await b.listSharedCompanyRequests(presenter.address);
      expect(peak).toBe(2);
      counted.mockRestore();
      // Content that never arrives cannot hold the list past its overall deadline.
      const hanging = vi
        .spyOn(f.store, 'retrieveAndDecrypt')
        .mockImplementation(() => new Promise<string>(() => undefined));
      const bounded = await f
        .service('API-B', f.agentB, f.issuerDid, 20)
        .listSharedCompanyRequests(presenter.address);
      expect(bounded.retryable).toHaveLength(4);
      expect(bounded.retryable.every((entry) => entry.reference)).toBe(true);
      expect(bounded.unavailable).toEqual([]);
      hanging.mockRestore();
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
      const httpB = await serve(b);
      await request(httpB)
        .get(`/api/production-flow/evidence-requests/${product.requestId}/company-identity`)
        .set('Cookie', `test-session=${presenter.address}`)
        .expect(404);
      const base = `/api/production-flow/evidence-requests/${requestId}/company-identity`;
      const decrypt = vi.spyOn(f.store, 'decrypt');
      decrypt.mockClear();
      await request(httpB)
        .get(base + '/material')
        .set('Cookie', `test-session=${f.stranger.address}`)
        .expect(404);
      expect(decrypt).not.toHaveBeenCalled();
      const material = (
        await request(httpB)
          .get(base + '/material')
          .set('Cookie', `test-session=${presenter.address}`)
          .expect(200)
      ).body;
      expect(material.bindingTransaction).toBeUndefined();
      const presentation = await f.sign(material, presenter, material.requiredClaims!);
      const response = await request(httpB)
        .post(base + '/present')
        .set('Cookie', `test-session=${presenter.address}`)
        .send({ presentation })
        .expect(200);
      f.apply(response.body.transaction);
      const restartedA = f.service('API-A', f.agentA);
      const httpA = await serve(restartedA);
      await request(httpA)
        .get(base)
        .set('Cookie', `test-session=${f.stranger.address}`)
        .expect(404);
      const beforeDecision = (
        await request(httpA).get(base).set('Cookie', `test-session=${verifier.address}`).expect(200)
      ).body;
      expect(beforeDecision.status).toBe('PRESENTED');
      expect(beforeDecision.credential).toHaveProperty('companyName');
      expect(beforeDecision.credential).not.toHaveProperty('companyId');
      expect(beforeDecision.verification.state).toBe('PASSED');
      expect(beforeDecision.transaction).toBeUndefined();
      const checked = (
        await request(httpA)
          .post(base + '/verify')
          .set('Cookie', `test-session=${verifier.address}`)
          .expect(200)
      ).body;
      f.apply(checked.transaction);
      expect(checked.credential).toHaveProperty('companyName');
      expect(checked.credential).not.toHaveProperty('companyId');
      expect(checked.issuer).toMatchObject({ name: 'TraceChain Demo Authority' });
      expect(
        await restartedA.getCompanyIdentityProofStatus(verifier.address, requestId),
      ).toMatchObject({ issuer: { name: 'TraceChain Demo Authority' } });
      expect(
        (await restartedA.getCompanyIdentityProofStatus(verifier.address, requestId)).status,
      ).toBe('VERIFIED');
      f.revoked.add(presenter.address);
      await expect(
        restartedA.verifyCompanyIdentityProof(verifier.address, requestId),
      ).rejects.toMatchObject({ code: 'COMPANY_CREDENTIAL_INACTIVE' });
      expect(await f.agentB.didManagerFind()).toHaveLength(0);
    },
  );
  it('lets a version 3 company withhold every claim the workflow does not read', async () => {
    const f = await setup({ businessAddress: '1 Signed Street', ecosystemId: 'acme' });
    const presenter = f.manufacturer,
      verifier = f.supplier;
    const a = f.service('API-A', f.agentA);
    f.setPresenter(presenter.address);
    f.apply((await a.prepareCompanyWalletBinding(presenter.address)).transaction);
    f.setVerifier(verifier.address);
    const requestId = id('company-v4');
    const started = await a.startOrderIdentity(verifier.address, {
      orderId: requestId,
      buyer: presenter.address,
      seller: verifier.address,
      batchId: f.batchId,
      purpose: 'Review requesting company',
      expiresAt: f.now + 600,
      requiredClaims: [],
      optionalClaims: ['businessAddress', 'walletAddress'],
      selectiveDisclosure: true,
    });
    const context = {
      orderId: requestId,
      buyer: presenter.address,
      seller: verifier.address,
      batchId: f.batchId,
      purpose: 'Review requesting company',
      expiresAt: f.now + 600,
      requiredClaims: [] as string[],
      optionalClaims: ['businessAddress', 'walletAddress'],
      selectiveDisclosure: true,
    };
    // A request anchored under the earlier normalisation stays retryable with the same challenge.
    f.apply(started.referenceTransaction);
    const reference = (await f.refs.get(requestId))!;
    const current = { cid: reference.requestCid, hash: reference.requestHash };
    const old = JSON.parse(await f.store.retrieveAndDecrypt(current.cid));
    old.identityProof.requiredClaims = ['companyName', 'role', 'walletAddress', 'id'];
    old.identityProof.optionalClaims = ['businessAddress'];
    const serialized = JSON.stringify(old);
    reference.requestCid = (await f.store.encryptAndStore(serialized, 'old')).cid;
    reference.requestHash = '0x' + createHash('sha256').update(serialized).digest('hex');
    expect((await a.startOrderIdentity(verifier.address, { ...context })).challenge).toBe(
      started.challenge,
    );
    await expect(
      a.startOrderIdentity(verifier.address, { ...context, requiredClaims: ['companyId'] }),
    ).rejects.toMatchObject({ code: 'IDENTITY_REQUEST_EXISTS' });
    reference.requestCid = current.cid;
    reference.requestHash = current.hash;
    const material: any = await a.getCompanyIdentityProofMaterial(presenter.address, requestId);
    const elsewhere = f.service('API-A', f.agentA, f.issuerDid, undefined, 'other-ecosystem');
    await expect(
      elsewhere.getCompanyIdentityProofMaterial(presenter.address, requestId),
    ).rejects.toMatchObject({ code: 'COMPANY_CREDENTIAL_INVALID' });
    const source = JSON.parse(
      Buffer.from(material.sdJwt.split('.')[1], 'base64url').toString('utf8'),
    );
    const mismatched = await issueCompanyIdentitySdJwt(f.agentA, {
      issuerDid: f.issuerDid,
      holderWallet: presenter.address,
      credentialHash: source.sourceCredentialHash,
      sourceCredentialId: source.sourceCredentialId,
      sourceCredentialIssuedAt: source.sourceCredentialIssuedAt,
      sourceCredentialExpiresAt: source.sourceCredentialExpiresAt,
      claims: { ...material.claims, id: 'did:example:holder', ecosystemId: 'forged' },
      requestId,
      purpose: 'Company wallet holder binding',
      audience: presenter.address,
      challenge: 'wallet-binding:v1',
      issuedAt: f.now,
      expiresAt: f.expires,
    });
    await expect(
      a.presentCompanyIdentityProof(
        presenter.address,
        requestId,
        await f.sign({ ...material, sdJwt: mismatched }, presenter, ['companyName', 'role']),
      ),
    ).rejects.toMatchObject({ code: 'IDENTITY_HOLDER_PROOF_INVALID' });
    await expect(
      elsewhere.presentCompanyIdentityProof(
        presenter.address,
        requestId,
        await f.sign(material, presenter, ['companyName', 'role']),
      ),
    ).rejects.toMatchObject({ code: 'COMPANY_CREDENTIAL_INVALID' });
    expect(material).toMatchObject({
      policyVersion: 3,
      ecosystemId: 'acme',
      lockedClaims: ['companyName', 'role'],
      requiredClaims: ['companyName', 'role'],
    });
    expect(Object.keys(material.claims).sort()).toEqual([
      'businessAddress',
      'companyName',
      'role',
      'walletAddress',
    ]);
    await expect(
      a.presentCompanyIdentityProof(
        presenter.address,
        requestId,
        await f.sign(material, presenter, ['companyName']),
      ),
    ).rejects.toMatchObject({ code: 'REQUIRED_IDENTITY_CLAIM_MISSING' });
    // A claim the verifier never asked for is refused.
    await expect(
      a.presentCompanyIdentityProof(
        presenter.address,
        requestId,
        await f.sign(material, presenter, ['companyName', 'role', 'companyId']),
      ),
    ).rejects.toMatchObject({ code: 'IDENTITY_HOLDER_PROOF_INVALID' });
    const presentation = await f.sign(material, presenter, ['companyName', 'role']);
    await expect(
      f
        .service('API-A', f.agentA, 'did:example:other-authority')
        .presentCompanyIdentityProof(presenter.address, requestId, presentation),
    ).rejects.toMatchObject({ code: 'COMPANY_CREDENTIAL_INVALID' });
    f.apply(
      (await a.presentCompanyIdentityProof(presenter.address, requestId, presentation)).transaction,
    );
    const verified = await a.verifyCompanyIdentityProof(verifier.address, requestId);
    expect(verified.credential).toEqual({
      companyName: 'Signed ' + CompanyRole.MANUFACTURER,
      role: CompanyRole.MANUFACTURER,
      ecosystemId: 'acme',
    });
    await expect(
      a.presentCompanyIdentityProof(
        presenter.address,
        requestId,
        await f.sign(material, presenter, ['companyName', 'role', 'businessAddress']),
      ),
    ).rejects.toMatchObject({ code: 'IDENTITY_PROOF_REPLAY' });
  });
  it('refuses to bind a wallet to a Company Role VC from another authority', async () => {
    const f = await setup();
    const a = f.service('API-A', f.agentA, 'did:ethr:sepolia:0x' + '0'.repeat(40));
    f.setPresenter(f.manufacturer.address);
    await expect(a.prepareCompanyWalletBinding(f.manufacturer.address)).rejects.toThrow(
      'could not be verified',
    );
  });
  it('lets the requesting company reject shared company evidence with a reason', async () => {
    const f = await setup();
    const presenter = f.manufacturer,
      verifier = f.supplier;
    const a = f.service('API-A', f.agentA);
    f.setPresenter(presenter.address);
    f.apply((await a.prepareCompanyWalletBinding(presenter.address)).transaction);
    f.setVerifier(verifier.address);
    const requestId = id('company-reject');
    const started = await a.startOrderIdentity(verifier.address, {
      orderId: requestId,
      buyer: presenter.address,
      seller: verifier.address,
      batchId: f.batchId,
      purpose: 'Review requesting company',
      expiresAt: f.now + 600,
      requiredClaims: ['companyName'],
      optionalClaims: [],
      selectiveDisclosure: true,
    });
    f.apply(started.referenceTransaction);
    const http = await serve(a);
    const base = `/api/production-flow/evidence-requests/${requestId}/company-identity`;
    // Nothing to reject before the presenter has shared a response.
    await request(http)
      .post(base + '/reject')
      .set('Cookie', `test-session=${verifier.address}`)
      .send({ reason: 'Too early' })
      .expect(409);
    const material = (
      await request(http)
        .get(base + '/material')
        .set('Cookie', `test-session=${presenter.address}`)
        .expect(200)
    ).body;
    const presentation = await f.sign(material, presenter, material.requiredClaims!);
    f.apply(
      (
        await request(http)
          .post(base + '/present')
          .set('Cookie', `test-session=${presenter.address}`)
          .send({ presentation })
          .expect(200)
      ).body.transaction,
    );
    // Only the requesting company rejects, and a reason is required.
    await request(http)
      .post(base + '/reject')
      .set('Cookie', `test-session=${presenter.address}`)
      .send({ reason: 'Not mine to reject' })
      .expect(403);
    await request(http)
      .post(base + '/reject')
      .set('Cookie', `test-session=${verifier.address}`)
      .send({ reason: ' ' })
      .expect(400);
    const rejected = (
      await request(http)
        .post(base + '/reject')
        .set('Cookie', `test-session=${verifier.address}`)
        .send({ reason: 'Registration number does not match' })
        .expect(200)
    ).body;
    f.apply(rejected.transaction);
    expect((await a.getCompanyIdentityProofStatus(verifier.address, requestId)).status).toBe(
      'REJECTED',
    );
  });
});
