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
  const controller = new BlockchainController(
    { prepareApplication, applicationExists } as never,
    {} as never,
    'session',
    { find: async () => undefined, save },
    {} as never,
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
  return { app, body, wallet, prepared, prepareApplication, save, applicationExists, retrieve };
}

describe('preparing an encrypted company application', () => {
  it('relies on the signed manifest, without a second applicant signature', async () => {
    const f = await setup();
    await request(f.app).post(path).send(f.body).expect(200);
    expect(f.prepareApplication).toHaveBeenCalledOnce();
    expect(f.save).toHaveBeenCalledWith(expect.objectContaining({ companyName: 'Signed Company' }));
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
});
