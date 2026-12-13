import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { ZeroHash } from 'ethers';
import { createHash } from 'node:crypto';
import { CompanyRole } from '@tracechain/shared';
import { OrdersService } from './orders.service.js';
import { createOrdersRouter } from './orders.routes.js';
import { JsonProductionFlowRepository } from '../production-flow/production-flow.repository.js';
import type { AuthService } from '../auth/auth.service.js';
import type { OrdersGateway } from './orders.gateway.js';
import type { CredentialContentStore } from '../ssi/encrypted-credential.store.js';
import { currentConfirmedReadBlock } from '../blockchain/read-timing.js';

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
  let reference = { contentHash: ZeroHash, encryptedCid: '', updatedAt: 0 };
  const gateway = {
    chainId: 31337,
    address: other,
    read: vi.fn(async (_contract: string, method: string) => {
      if (method === 'administrator') return admin;
      if (method === 'getCompanyBranding') return reference;
      throw new Error(`Unexpected read ${method}`);
    }),
    prepare: vi.fn(async (_actor: string, _contract: string, _method: string, args: unknown[]) => ({
      chainId: 31337,
      to: other,
      data: '0x01',
      value: '0x0',
      testArgs: args,
    })),
  };
  // A synthetic envelope, never a real key or record. The existing AES store has separate tests.
  const pins = new Map<string, string>();
  const store = {
    retrieveAndDecrypt: vi.fn(async (cid: string) => {
      const value = pins.get(cid);
      if (value === undefined) throw new Error('Pin unavailable');
      return value;
    }),
    encryptAndStore: vi.fn(async (text: string) => {
      const cid = `fixture-encrypted-${pins.size}`;
      pins.set(cid, text);
      return {
        cid,
        payload: {
          version: 1,
          algorithm: 'aes-256-gcm',
          iv: 'fixture',
          authTag: 'fixture',
          ciphertext: Buffer.from(text).toString('base64'),
        },
      };
    }),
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
  return {
    session,
    gateway,
    store,
    path,
    app,
    service,
    pins,
    reference: () => reference,
    mine: () => {
      const args = gateway.prepare.mock.calls.at(-1)![3] as string[];
      reference = { contentHash: args[1], encryptedCid: args[2], updatedAt: 1 };
    },
    setReference: (next: typeof reference) => {
      reference = next;
    },
  };
}

const input = (extra: object = {}) => ({
  expectedHash: ZeroHash,
  displayName: 'TraceChain Office',
  ...extra,
});
const prepare = (f: Awaited<ReturnType<typeof fixture>>, body = input()) =>
  request(f.app).put('/api/orders/organisation').send(body);
it('anchors only after wallet confirmation and recovers name/logo without any local journal', async () => {
  const f = await fixture();
  const prepared = await prepare(f, input({ logo })).expect(200);
  expect(prepared.body.state).toBe('TRANSACTION_REQUIRED');
  expect(prepared.body.transaction.testArgs[0]).toBe(ZeroHash);
  expect((await f.service().organisationProfile('session')).branding.companyName).toBe(
    'TraceChain Authority',
  );
  await expect(readFile(f.path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  f.mine();
  // A second service has only the current chain reference and the original content store.
  await writeFile(f.path, '{corrupt old journal');
  expect((await f.service().organisationProfile('session')).branding).toMatchObject({
    companyName: 'TraceChain Office',
    logoPath: '/organisation/logo',
  });
  expect((await f.service().organisationLogo('session')).bytes).toEqual(
    Buffer.from(logo.data, 'base64'),
  );
  expect((await prepare(f, input({ logo })).expect(200)).body.state).toBe('COMPLETE');
  expect(f.gateway.prepare).toHaveBeenCalledTimes(1);
  expect(await readFile(f.path, 'utf8')).toBe('{corrupt old journal');
});
it('preserves an omitted logo and removes one only after the separate confirmed update', async () => {
  const f = await fixture();
  await prepare(f, input({ logo })).expect(200);
  f.mine();
  const before = f.reference().contentHash;
  await prepare(f, input({ expectedHash: before, displayName: 'New office' })).expect(200);
  expect((await f.service().organisationProfile('session')).branding.companyName).toBe(
    'TraceChain Office',
  );
  f.mine();
  expect((await f.service().organisationProfile('session')).branding).toMatchObject({
    companyName: 'New office',
    logoPath: '/organisation/logo',
  });
  await prepare(
    f,
    input({ expectedHash: f.reference().contentHash, displayName: 'New office', logo: null }),
  ).expect(200);
  expect((await f.service().organisationProfile('session')).branding.logoPath).toBeTruthy();
  f.mine();
  await request(f.app).get('/api/orders/organisation/logo').expect(404);
});
it('refuses stale edits before uploading and requires an explicit version', async () => {
  const f = await fixture();
  await prepare(f).expect(200);
  f.mine();
  f.store.encryptAndStore.mockClear();
  const stale = await prepare(f, input({ displayName: 'Stale overwrite' })).expect(409);
  expect(stale.body.error.code).toBe('ORGANISATION_PROFILE_CHANGED');
  await prepare(f, { displayName: 'Missing version' } as never).expect(400);
  expect(f.store.encryptAndStore).not.toHaveBeenCalled();
});
it('rejects malformed image bytes and unrelated identity fields before uploading', async () => {
  const f = await fixture();
  await prepare(f, input({ logo: { ...logo, data: 'bm90IGFuIGltYWdl' } })).expect(400);
  for (const field of ['authorityDid', 'ecosystemId', 'role', 'walletAddress'])
    await prepare(f, input({ [field]: 'changed' })).expect(400);
  expect(f.store.encryptAndStore).not.toHaveBeenCalled();
});
it('checks current role, authorization and administrator ownership for all accesses', async () => {
  const f = await fixture();
  for (const change of [
    { role: CompanyRole.SUPPLIER },
    { role: CompanyRole.SYSTEM_ADMIN, address: other },
    { address: admin, authorizationReady: false },
  ]) {
    Object.assign(f.session, change);
    await request(f.app).get('/api/orders/organisation').expect(403);
    await request(f.app).get('/api/orders/organisation/logo').expect(403);
    await prepare(f).expect(403);
  }
  expect(f.store.encryptAndStore).not.toHaveBeenCalled();
});
it('fails closed on registry, unavailable content and hash failures without overwriting anything', async () => {
  const f = await fixture();
  f.gateway.read.mockRejectedValueOnce(new Error('RPC down'));
  await request(f.app).get('/api/orders/organisation').expect(503);
  await prepare(f).expect(200);
  f.mine();
  f.store.retrieveAndDecrypt.mockRejectedValueOnce(new Error('Missing pin'));
  await request(f.app).get('/api/orders/organisation').expect(503);
  f.store.retrieveAndDecrypt.mockResolvedValueOnce('{}');
  expect((await request(f.app).get('/api/orders/organisation').expect(409)).body.error.code).toBe(
    'ENCRYPTED_RECORD_INTEGRITY_MISMATCH',
  );
  expect(f.gateway.prepare).toHaveBeenCalledTimes(1);
});
it.each(['owner', 'recordId', 'contractAddress', 'chainId'])(
  'rejects a hash-correct profile with the wrong %s binding',
  async (key) => {
    const f = await fixture();
    await prepare(f).expect(200);
    f.mine();
    const value = JSON.parse(f.pins.get(f.reference().encryptedCid)!);
    value.tracechainBinding[key] =
      key === 'chainId' ? 1 : key === 'owner' || key === 'contractAddress' ? other : ZeroHash;
    // The fixture's actual contractAddress is other; choose a distinct address.
    if (key === 'contractAddress') value.tracechainBinding[key] = admin;
    const body = JSON.stringify(value);
    f.pins.set(f.reference().encryptedCid, body);
    f.setReference({
      ...f.reference(),
      contentHash: '0x' + createHash('sha256').update(body).digest('hex'),
    });
    expect((await request(f.app).get('/api/orders/organisation').expect(409)).body.error.code).toBe(
      'ENCRYPTED_RECORD_BINDING_MISMATCH',
    );
  },
);

it('serves a tip read of the profile without pinning the administrator check to it', async () => {
  const f = await fixture();
  Object.assign(f.gateway, { actionIndexBlock: () => 100 });
  const blocks: Record<string, number | undefined> = {};
  const read = f.gateway.read.getMockImplementation()!;
  f.gateway.read.mockImplementation(async (contract, method) => {
    blocks[method] = currentConfirmedReadBlock();
    return read(contract, method);
  });
  const response = await request(f.app)
    .get('/api/orders/organisation')
    .set('Cookie', 's=1')
    .set('X-Min-Block', '105')
    .expect(200);
  expect(response.headers['x-read-source']).toBe('tip');
  expect(blocks).toEqual({ administrator: undefined, getCompanyBranding: 105 });
});
