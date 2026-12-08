import { describe, expect, it, vi } from 'vitest';
import { id, ZeroHash } from 'ethers';
import { CompanyRole } from '@tracechain/shared';
import { CompanyRoleSsiService } from './ssi.service.js';
import express from 'express';
import request from 'supertest';
import { SsiController } from './ssi.controller.js';
import { createSsiRouter } from './ssi.routes.js';

const admin = '0x1000000000000000000000000000000000000001';
const applicant = '0x2000000000000000000000000000000000000002';
const applicationId = id('application');
const expiresAt = 2_000_000_000;
function fixture() {
  const record = {
    applicationId,
    applicantWallet: applicant,
    role: CompanyRole.SUPPLIER,
    credentialHash: id('credential'),
    credentialId: id('credential-id'),
    encryptedCredentialCid: 'encrypted-cid',
    expiresAt,
  };
  const gateway = {
    getAdministrator: vi.fn(async () => admin),
    getApplicationForIssuance: vi.fn(async () => ({ applicant, requestedRole: 2, status: 3 })),
    getStakeholder: vi.fn(async () => ({
      credentialHash: record.credentialHash,
      credentialCid: record.encryptedCredentialCid,
      credentialExpiresAt: expiresAt,
      role: 2,
      status: 1,
    })),
    getCredentialState: vi.fn(async () => ({ credentialId: record.credentialId, status: 1 })),
    getCredential: vi.fn(async () => ({
      credentialHash: record.credentialHash,
      encryptedCid: record.encryptedCredentialCid,
      expiresAt,
      subject: applicant,
      credentialType: 1,
    })),
  };
  const auth = {
    requireSession: vi.fn(async () => ({
      address: admin,
      onChainAuthorization: { status: 'AUTHORIZED', role: CompanyRole.SYSTEM_ADMIN },
    })),
  };
  const repository = { find: vi.fn(async () => record) };
  const service = new CompanyRoleSsiService({
    authService: auth,
    blockchainGateway: gateway,
    issuanceRepository: repository,
    clock: () => new Date('2026-12-03T00:00:00Z'),
  } as unknown as ConstructorParameters<typeof CompanyRoleSsiService>[0]);
  const anchoredSpy = vi
    .spyOn(service as any, 'anchoredIssuance')
    .mockImplementation(async () => record);
  return { anchoredSpy, gateway, auth, repository, record, service };
}
describe('Authoritative application credential status', () => {
  it('provides a protected read-only endpoint and safe unavailable errors', async () => {
    const f = fixture();
    const app = express();
    app.use('/api/ssi', createSsiRouter(new SsiController(f.service, 'session')));
    await request(app)
      .get(`/api/ssi/company-role/applications/${applicationId}/status`)
      .expect(200);
    await request(app).get('/api/ssi/company-role/applications/invalid/status').expect(400);
    f.gateway.getCredentialState.mockRejectedValue(new Error('private RPC detail'));
    const failed = await request(app)
      .get(`/api/ssi/company-role/applications/${applicationId}/status`)
      .expect(503);
    expect(JSON.stringify(failed.body)).not.toContain('private RPC detail');
    f.auth.requireSession.mockResolvedValue({
      address: admin,
      onChainAuthorization: { status: 'AUTHORIZED', role: CompanyRole.SUPPLIER },
    } as any);
    await request(app)
      .get(`/api/ssi/company-role/applications/${applicationId}/status`)
      .expect(403);
  });
  it('reports active registration and returns the exact original expiry without preparing anything', async () => {
    const f = fixture();
    expect(await f.service.applicationCredentialStatus('session', applicationId)).toEqual({
      state: 'ACTIVE',
      expirationDate: new Date(expiresAt * 1000).toISOString(),
    });
    expect(f.gateway.getCredential).toHaveBeenCalledWith(f.record.credentialId);
  });
  it('only reports incomplete registration for an approved, bound, saved issuance', async () => {
    const f = fixture();
    f.gateway.getCredentialState.mockResolvedValue({ credentialId: ZeroHash, status: 0 });
    expect(await f.service.applicationCredentialStatus('session', applicationId)).toMatchObject({
      state: 'REGISTRATION_PENDING',
    });
    f.gateway.getApplicationForIssuance.mockResolvedValue({
      applicant,
      requestedRole: 2,
      status: 1,
    });
    // An unapproved attempt fixes no expiry date.
    expect(await f.service.applicationCredentialStatus('session', applicationId)).toEqual({
      state: 'NOT_APPROVED',
    });
    expect(f.gateway.getCredential).not.toHaveBeenCalled();
  });
  it('fails closed when the original issuance or a registry read is unavailable', async () => {
    const f = fixture();
    f.gateway.getCredentialState.mockRejectedValue(new Error('RPC failure'));
    await expect(
      f.service.applicationCredentialStatus('session', applicationId),
    ).rejects.toMatchObject({ code: 'ISSUANCE_STATUS_UNAVAILABLE', status: 503 });
    f.gateway.getCredentialState.mockResolvedValue({ credentialId: ZeroHash, status: 0 });
    f.anchoredSpy.mockRejectedValueOnce(new Error('missing'));
    await expect(
      f.service.applicationCredentialStatus('session', applicationId),
    ).rejects.toMatchObject({ code: 'ISSUANCE_STATUS_UNAVAILABLE' });
  });
  it('does not offer registration for a suspended company, even when registration is absent', async () => {
    const f = fixture();
    f.gateway.getCredentialState.mockResolvedValue({ credentialId: ZeroHash, status: 0 });
    f.gateway.getStakeholder.mockResolvedValue({
      ...(await f.gateway.getStakeholder()),
      status: 2,
    });
    expect(await f.service.applicationCredentialStatus('session', applicationId)).toMatchObject({
      state: 'INACTIVE',
    });
  });
  it.each([2, 3, 4])('does not offer activation for lifecycle status %s', async (status) => {
    const f = fixture();
    f.gateway.getCredentialState.mockResolvedValue({ credentialId: f.record.credentialId, status });
    expect(await f.service.applicationCredentialStatus('session', applicationId)).toMatchObject({
      state: 'INACTIVE',
    });
  });
  it('rejects mismatched subject, reference and former administrator', async () => {
    const f = fixture();
    f.gateway.getCredential.mockResolvedValue({
      ...(await f.gateway.getCredential()),
      subject: admin,
    });
    await expect(
      f.service.applicationCredentialStatus('session', applicationId),
    ).rejects.toMatchObject({ code: 'ISSUANCE_STATUS_UNAVAILABLE' });
    f.gateway.getAdministrator.mockResolvedValue(applicant);
    await expect(
      f.service.applicationCredentialStatus('session', applicationId),
    ).rejects.toMatchObject({ code: 'ADMIN_WALLET_MISMATCH', status: 403 });
  });
});
