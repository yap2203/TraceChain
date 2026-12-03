import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { CompanyRole } from '@tracechain/shared';
import { OrdersService } from './orders.service.js';
import { createOrdersRouter } from './orders.routes.js';
import { JsonProductionFlowRepository } from '../production-flow/production-flow.repository.js';
import type { AuthService } from '../auth/auth.service.js';
import type { OrdersGateway } from './orders.gateway.js';
import type { CredentialContentStore } from '../ssi/encrypted-credential.store.js';

const admin = '0x1000000000000000000000000000000000000001';
const other = '0x2000000000000000000000000000000000000002';
const logo = {
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  fileName: 'logo.png',
  mimeType: 'image/png',
};
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'tracechain-organisation-'));
  directories.push(directory);
  const path = join(directory, 'workflow.json');
  const session = {
    authenticated: true,
    authorizationReady: true,
    address: admin,
    role: CompanyRole.SYSTEM_ADMIN,
  };
  const auth = { getSession: vi.fn(async () => session) };
  const gateway = {
    chainId: 31337,
    address: other,
    read: vi.fn(async () => admin),
    prepare: vi.fn(),
  };
  // A synthetic envelope, never a real key or record. The existing AES store has separate tests.
  const store = {
    encryptAndStore: vi.fn(async (text: string) => ({
      cid: 'fixture-encrypted-cid',
      payload: {
        version: 1,
        algorithm: 'aes-256-gcm',
        iv: 'fixture',
        authTag: 'fixture',
        ciphertext: Buffer.from(text).toString('base64'),
      },
    })),
    decrypt: vi.fn(async (payload: { ciphertext: string }) =>
      Buffer.from(payload.ciphertext, 'base64').toString(),
    ),
  };
  const service = () =>
    new OrdersService(
      auth as unknown as AuthService,
      gateway as unknown as OrdersGateway,
      store as unknown as CredentialContentStore,
      new JsonProductionFlowRepository(path),
    );
  const app = express();
  app.use(express.json());
  app.use('/api/orders', createOrdersRouter(service, 'session'));
  return { session, gateway, store, path, app, service };
}
it('persists name and validated logo across repository/service restarts without a transaction', async () => {
  const f = await fixture();
  await request(f.app)
    .put('/api/orders/organisation')
    .send({ displayName: 'TraceChain Office', logo })
    .expect(200);
  const profile = await f.service().organisationProfile('session');
  expect(profile.branding).toMatchObject({
    companyName: 'TraceChain Office',
    logoPath: '/organisation/logo',
    role: CompanyRole.SYSTEM_ADMIN,
  });
  expect((await f.service().organisationLogo('session')).bytes).toEqual(
    Buffer.from(logo.data, 'base64'),
  );
  expect(await readFile(f.path, 'utf8')).not.toContain('TraceChain Office');
  expect(f.gateway.prepare).not.toHaveBeenCalled();
  await request(f.app)
    .put('/api/orders/organisation')
    .send({ displayName: 'New office' })
    .expect(200);
  expect((await f.service().organisationProfile('session')).branding.logoPath).toBe(
    '/organisation/logo',
  );
  await request(f.app)
    .put('/api/orders/organisation')
    .send({ displayName: 'New office', logo: null })
    .expect(200);
  expect((await f.service().organisationProfile('session')).branding.logoPath).toBeUndefined();
  await request(f.app).get('/api/orders/organisation/logo').expect(404);
});
it('rejects malformed bytes and identity/permission fields before persistence', async () => {
  const f = await fixture();
  await request(f.app)
    .put('/api/orders/organisation')
    .send({ displayName: 'Office', logo: { ...logo, data: 'bm90IGFuIGltYWdl' } })
    .expect(400);
  for (const field of ['authorityDid', 'ecosystemId', 'role', 'walletAddress'])
    await request(f.app)
      .put('/api/orders/organisation')
      .send({ displayName: 'Office', [field]: 'changed' })
      .expect(400);
  expect(f.store.encryptAndStore).not.toHaveBeenCalled();
  expect((await f.service().organisationProfile('session')).branding.companyName).toBe(
    'TraceChain Authority',
  );
});
it('checks current role, authorization and administrator ownership for reads, writes and logo access', async () => {
  const f = await fixture();
  for (const change of [
    { role: CompanyRole.SUPPLIER },
    { role: CompanyRole.SYSTEM_ADMIN, address: other },
    { address: admin, authorizationReady: false },
  ]) {
    Object.assign(f.session, change);
    await request(f.app).get('/api/orders/organisation').expect(403);
    await request(f.app).get('/api/orders/organisation/logo').expect(403);
    await request(f.app)
      .put('/api/orders/organisation')
      .send({ displayName: 'Denied' })
      .expect(403);
  }
  expect(f.store.encryptAndStore).not.toHaveBeenCalled();
});
it('returns unavailable for failed registry reads and does not replace corrupt saved profiles with defaults', async () => {
  const f = await fixture();
  f.gateway.read.mockRejectedValueOnce(new Error('RPC down'));
  await request(f.app).get('/api/orders/organisation').expect(503);
  await request(f.app).put('/api/orders/organisation').send({ displayName: 'Office' }).expect(200);
  f.store.decrypt.mockResolvedValueOnce('{}');
  await request(f.app).get('/api/orders/organisation').expect(503);
});
