import express from 'express';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { CompanyRole } from '@tracechain/shared';
import { BlockchainController } from './blockchain.controller.js';
import { createBlockchainRouter } from './blockchain.routes.js';
import type { BlockchainGateway } from './blockchain-gateway.service.js';
import type { AuthService } from '../auth/auth.service.js';
import type { ApplicationMetadataRepository } from './application-metadata.repository.js';
import type { CompanyRoleIssuanceRepository } from '../ssi/issuance.repository.js';

const wallet = '0x1000000000000000000000000000000000000001';
const credentialId = `0x${'2'.repeat(64)}`;
const unknownId = `0x${'3'.repeat(64)}`;

function fixture(role: CompanyRole) {
  const gateway = {
    getCredential: vi.fn(async (requested: string) => {
      if (requested !== credentialId)
        throw Object.assign(new Error('InvalidInput'), { data: '0xb4fa3fb3' });
      return {
        credentialHash: `0x${'4'.repeat(64)}`,
        credentialType: 1,
        encryptedCid: 'cid',
        expiresAt: 2_000_000_000,
        issuedAt: 1,
        issuer: wallet,
        status: 2,
        subject: wallet,
        updatedAt: 2,
      };
    }),
    getStakeholder: vi.fn(async () => ({
      credentialHash: `0x${'4'.repeat(64)}`,
      status: 2,
      updatedAt: 3,
    })),
    getCredentialState: vi.fn(async () => ({ credentialId, status: 2 })),
    listApplications: vi.fn(async () => [
      {
        id: `0x${'5'.repeat(64)}`,
        applicant: wallet,
        requestedRole: 2,
        status: 'approved',
        encryptedProfileCid: 'local://profile',
      },
    ]),
  };
  const controller = new BlockchainController(
    gateway as unknown as BlockchainGateway,
    {
      getSession: vi.fn(async () => ({
        authenticated: true,
        authorizationReady: true,
        address: wallet,
        role,
      })),
    } as unknown as AuthService,
    'session',
    { find: async () => undefined } as unknown as ApplicationMetadataRepository,
    { list: async () => [] } as unknown as CompanyRoleIssuanceRepository,
  );
  const app = express();
  app.use(createBlockchainRouter(controller));
  return { app, gateway };
}

it('re-reads one credential with the same row as the administrator list', async () => {
  const f = fixture(CompanyRole.SYSTEM_ADMIN);
  const list = await request(f.app).get('/credentials').expect(200);
  const one = await request(f.app).get(`/credentials/${credentialId}`).expect(200);
  expect(one.body.credential).toEqual(list.body.credentials[0]);
  expect(one.body.credential).toMatchObject({
    status: 'suspended',
    stakeholderStatus: 'suspended',
  });

  const missing = await request(f.app).get(`/credentials/${unknownId}`).expect(404);
  expect(missing.body.error.code).toBe('CREDENTIAL_NOT_FOUND');
  // A registry that is not there answers with empty data: an outage, not a missing record.
  f.gateway.getCredential.mockRejectedValueOnce(
    Object.assign(new Error('missing revert data'), { code: 'CALL_EXCEPTION', data: '0x' }),
  );
  await request(f.app).get(`/credentials/${credentialId}`).expect(503);
  await request(f.app).get('/credentials/not-an-id').expect(400);
  await request(fixture(CompanyRole.SUPPLIER).app).get(`/credentials/${credentialId}`).expect(403);
});
