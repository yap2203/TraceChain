import express from 'express';
import request from 'supertest';
import {
  companyApplicationContentAuthorizationMessage,
  type CompanyApplicationContentAuthorization,
} from '@tracechain/shared';
import { Wallet, ZeroHash, decodeBase64, sha256 } from 'ethers';
import { describe, expect, it, vi } from 'vitest';

import type { CredentialContentStore } from '../ssi/encrypted-credential.store.js';
import { ApplicationManifestService } from './application-manifest.js';
import { BlockchainController } from './blockchain.controller.js';
import { createBlockchainRouter } from './blockchain.routes.js';

const registry = '0x1000000000000000000000000000000000000001';
const path = '/transactions/company-application';

async function setup(extra: Record<string, unknown> = {}) {
  const wallet = Wallet.createRandom();
  const values = new Map<string, string>();
  const store = {
    encryptAndStore: async (serialized: string) => {
      const cid = `b${'a'.repeat(48)}${String.fromCharCode(97 + values.size)}`;
      values.set(cid, serialized);
      return { cid, payload: {} };
    },
    retrieveAndDecrypt: async (reference: string) => values.get(reference.slice(7))!,
  } as unknown as CredentialContentStore;
  const manifests = new ApplicationManifestService(
    { chainId: 31_337, registryAddress: registry },
    store,
    { listApplications: async () => [] },
  );
  const files = ['registrationProof', 'businessProof', 'authorisationProof'].map((kind) => ({
    kind,
    fileName: `${kind}.pdf`,
    mimeType: 'application/pdf',
    data: Buffer.from(`%PDF-${kind}`).toString('base64'),
  }));
  const content: CompanyApplicationContentAuthorization = {
    applicationId: `0x${'12'.repeat(32)}`,
    applicantWallet: wallet.address,
    businessAddress: '1 Supply Chain Road',
    chainId: 31_337,
    companyEmail: 'company@example.test',
    companyName: 'Signed Company',
    companyRegistrationNumber: 'MY-1',
    contactNumber: '+60123456789',
    declarationAcceptedAt: '2026-11-20T14:00:00.000Z',
    declarationVersion: 'tracechain-company-registration-v1',
    documents: files.map(({ data, ...file }) => ({
      ...file,
      contentHash: sha256(decodeBase64(data)),
      size: decodeBase64(data).length,
    })),
    previousApplicationId: ZeroHash,
    registryAddress: registry,
    representativeName: 'A. Representative',
    representativePosition: 'Director',
    requestedRole: 3,
    submissionTime: '2026-11-20T14:00:00.000Z',
  };
  const { chainId: _chain, registryAddress: _registry, ...fields } = content;
  const prepared = await manifests.create({
    ...fields,
    documents: files,
    contentAuthorizationSignature: await wallet.signMessage(
      companyApplicationContentAuthorizationMessage(content),
    ),
    ...extra,
  });
  const prepareApplication = vi.fn(() => ({ chainId: 31_337 }));
  const save = vi.fn(async () => undefined);
  const applicationExists = vi.fn(async () => false);
  const retrieve = vi.spyOn(store, 'retrieveAndDecrypt' as never);
  const find = vi.fn(async () => undefined);
  const listApplications = vi.fn(async () => [
    {
      id: content.applicationId,
      applicant: wallet.address,
      requestedRole: 'Manufacturer',
      profileHash: prepared.profileHash,
      encryptedProfileCid: prepared.encryptedProfileCid,
      previousApplicationId: ZeroHash,
      status: 'pending',
      submittedAt: 1,
      updatedAt: 1,
    },
  ]);
  const issuanceList = vi.fn(async () => {
    throw new Error('Retired issuance cache is corrupt');
  });
  const credentialHash = '0x' + '34'.repeat(32);
  const getCredential = vi.fn(async () => ({
    credentialHash,
    subject: wallet.address,
    issuer: registry,
    credentialType: 1,
    status: 1,
    expiresAt: 2_000_000_000,
    issuedAt: 1,
    updatedAt: 1,
    encryptedCid: 'ipfs://credential',
  }));
  const listApplicationsForApplicant = vi.fn(async () => []);
  const getStakeholder = vi.fn(async () => ({
    credentialHash,
    role: 0,
    status: 0,
    updatedAt: 1,
  }));
  const controller = new BlockchainController(
    {
      prepareApplication,
      applicationExists,
      listApplications,
      listApplicationsForApplicant,
      getCredential,
      getCredentialState: async () => ({ credentialId: '0x' + '56'.repeat(32) }),
      getStakeholder,
    } as never,
    {} as never,
    'session',
    { find, save },
    { list: issuanceList } as never,
    undefined,
    undefined,
    undefined,
    undefined,
    manifests,
  );
  const app = express().use(express.json()).use(createBlockchainRouter(controller));
  const body = {
    applicationId: content.applicationId,
    applicantWallet: wallet.address,
    companyName: content.companyName,
    companyRegistrationNumber: content.companyRegistrationNumber,
    encryptedProfileCid: prepared.encryptedProfileCid,
    previousApplicationId: ZeroHash,
    profileHash: prepared.profileHash,
    requestedRole: 3,
  };
  return {
    app,
    body,
    wallet,
    prepared,
    prepareApplication,
    save,
    applicationExists,
    retrieve,
    find,
    controller,
    manifests,
    issuanceList,
    listApplications,
    listApplicationsForApplicant,
    getCredential,
    getStakeholder,
  };
}

describe('preparing an encrypted company application', () => {
  it('rebuilds Company Role views from confirmed chain references and signed manifests without an issuance journal', async () => {
    const f = await setup();
    f.getStakeholder.mockResolvedValue({
      credentialHash: '0x' + '34'.repeat(32),
      role: 3,
      status: 1,
      updatedAt: 1,
    });
    const applications = await f.listApplications();
    applications[0]!.status = 'approved';
    f.listApplications.mockResolvedValue(applications);
    vi.spyOn(f.controller as never, 'requireAdministrator').mockResolvedValue(undefined as never);
    vi.spyOn(f.controller as never, 'requireAuthorizedStakeholder').mockResolvedValue({
      address: f.wallet.address,
      role: 'MANUFACTURER',
    } as never);
    const list = await request(f.app).get('/credentials').expect(200);
    expect(list.body.credentials).toHaveLength(1);
    expect(list.body.credentials[0]).toMatchObject({
      companyName: 'Signed Company',
      subject: f.wallet.address,
    });
    const own = await request(f.app).get('/credentials/me').expect(200);
    expect(own.body.credential).toMatchObject({
      companyName: 'Signed Company',
      subject: f.wallet.address,
    });
    expect(f.issuanceList).not.toHaveBeenCalled();
  });
  it('rejects a Company Role view whose retrieved registration belongs to another wallet', async () => {
    const f = await setup();
    vi.spyOn(f.controller as never, 'requireAuthorizedStakeholder').mockResolvedValue({
      address: f.wallet.address,
      role: 'MANUFACTURER',
    } as never);
    f.getCredential.mockResolvedValue({
      ...(await f.getCredential()),
      subject: Wallet.createRandom().address,
    });
    const response = await request(f.app).get('/credentials/me').expect(403);
    expect(response.body.error.code).toBe('CREDENTIAL_CONTEXT_MISMATCH');
    expect(f.issuanceList).not.toHaveBeenCalled();
  });
  it('lists confirmed manifest data once without reading a corrupt local metadata journal', async () => {
    const f = await setup();
    vi.spyOn(f.controller as never, 'requireAdministrator').mockResolvedValue(undefined as never);
    f.find.mockRejectedValue(new Error('Corrupt retired local journal'));
    const resolve = vi.spyOn(f.manifests, 'resolve');
    const result = await request(f.app).get('/applications').expect(200);
    expect(result.body.applications[0]).toMatchObject({
      companyName: 'Signed Company',
      contentStatus: 'available',
    });
    expect(f.find).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledTimes(1);
  });
  it('relies on the signed manifest, without a second applicant signature', async () => {
    const f = await setup();
    await request(f.app).post(path).send(f.body).expect(200);
    expect(f.prepareApplication).toHaveBeenCalledOnce();
    expect(f.save).not.toHaveBeenCalled();
  });

  it('refuses an already submitted application before reading any encrypted content', async () => {
    const f = await setup();
    f.applicationExists.mockResolvedValue(true);
    const response = await request(f.app).post(path).send(f.body).expect(409);
    expect(response.body.error.code).toBe('APPLICATION_ALREADY_SUBMITTED');
    expect(f.retrieve).not.toHaveBeenCalled();
    expect(f.save).not.toHaveBeenCalled();
  });

  it('fails closed when the chain cannot say whether it was submitted', async () => {
    const f = await setup();
    f.applicationExists.mockRejectedValue(new Error('RPC unavailable'));
    const response = await request(f.app).post(path).send(f.body).expect(503);
    expect(response.body.error.code).toBe('BLOCKCHAIN_UNAVAILABLE');
    expect(f.retrieve).not.toHaveBeenCalled();
    expect(f.prepareApplication).not.toHaveBeenCalled();
  });

  it.each([
    ['another applicant', { applicantWallet: Wallet.createRandom().address }],
    ['another company name', { companyName: 'Someone Else' }],
    ['another role', { requestedRole: 2 }],
    ['another content hash', { profileHash: `0x${'ff'.repeat(32)}` }],
  ])('rejects %s than the manifest records', async (_label, change) => {
    const f = await setup();
    await request(f.app)
      .post(path)
      .send({ ...f.body, ...change })
      .expect(409);
    expect(f.prepareApplication).not.toHaveBeenCalled();
    expect(f.save).not.toHaveBeenCalled();
  });

  it('still requires the signature for an initial location, which the content signature omits', async () => {
    const f = await setup({ initialLocationName: 'Plant', initialLocationAddress: '2 Road' });
    await request(f.app).post(path).send(f.body).expect(400);
    expect(f.save).not.toHaveBeenCalled();
    await request(f.app)
      .post(path)
      .send({
        ...f.body,
        applicantSignature: await f.wallet.signMessage(f.prepared.bindingMessage),
      })
      .expect(200);
  });

  it('still requires the signature for the legacy request format', async () => {
    const f = await setup();
    const response = await request(f.app)
      .post(path)
      .send({ ...f.body, encryptedProfileCid: 'urn:tracechain:application:test' })
      .expect(400);
    expect(response.body.error.code).toBe('APPLICANT_SIGNATURE_REQUIRED');
  });

  it('restricts same-wallet registration unless the latest application was rejected', async () => {
    const f = await setup();
    const pendingApp = {
      id: `0x${'a1'.repeat(32)}`,
      applicant: f.wallet.address,
      requestedRole: 'Manufacturer',
      status: 'pending',
      profileHash: `0x${'1'.repeat(64)}`,
      encryptedProfileCid: 'ipfs://pending',
      previousApplicationId: `0x${'0'.repeat(64)}`,
      submittedAt: 100,
      updatedAt: 100,
    };
    const rejectedApp = { ...pendingApp, id: `0x${'b2'.repeat(32)}`, status: 'rejected' };

    f.listApplicationsForApplicant.mockResolvedValueOnce([pendingApp] as never);
    const eligPending = await request(f.app)
      .get(`/applications/eligibility/${f.wallet.address}`)
      .expect(200);
    expect(eligPending.body).toMatchObject({
      eligible: false,
      code: 'WALLET_APPLICATION_PENDING',
    });

    f.listApplicationsForApplicant.mockResolvedValueOnce([pendingApp] as never);
    await request(f.app).post(path).send(f.body).expect(409);

    // Rejected application -> eligible with previousApplicationId.
    f.listApplicationsForApplicant.mockResolvedValueOnce([rejectedApp] as never);
    const eligRejected = await request(f.app)
      .get(`/applications/eligibility/${f.wallet.address}`)
      .expect(200);
    expect(eligRejected.body).toMatchObject({
      eligible: true,
      previousApplicationId: rejectedApp.id,
    });

    // Already registered stakeholder -> ineligible.
    f.getStakeholder.mockResolvedValueOnce({
      role: 3,
      status: 1,
      credentialHash: `0x${'2'.repeat(64)}`,
      updatedAt: 200,
    });
    const eligRegistered = await request(f.app)
      .get(`/applications/eligibility/${f.wallet.address}`)
      .expect(200);
    expect(eligRegistered.body).toMatchObject({
      eligible: false,
      code: 'WALLET_ALREADY_REGISTERED',
    });
  });
});
