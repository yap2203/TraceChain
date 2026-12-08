import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { id, Wallet } from 'ethers';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createTraceChainAgent,
  createOrGetManufacturerIssuerDid,
  issueBatchSdJwt,
  verifyBatchSdJwt,
  presentBatchSdJwt,
  verifyBatchDisclosure,
  batchCredentialClaimsSchema,
  type BatchCredentialClaims,
  type TraceChainAgent,
} from '../src/index.js';

const manufacturer = Wallet.createRandom();
const now = Math.floor(Date.now() / 1000);
const claims: BatchCredentialClaims = {
  credentialId: id('batch-vc'),
  credentialModel: 'batch-v1',
  ecosystemId: 'test-food',
  chainId: 11155111,
  credentialRegistry: Wallet.createRandom().address,
  batchRegistry: Wallet.createRandom().address,
  batchKind: 'product',
  batchId: id('batch'),
  issuerWallet: manufacturer.address,
  batchReference: 'BAR-1',
  name: 'Chocolate',
  totalRegisteredQuantity: '123',
  unit: 'each',
  producedAt: now - 100,
  expiresAt: now + 3600,
  ingredientLinks: [{ batchId: id('cocoa'), quantity: '4' }],
};
let directory: string, agent: TraceChainAgent, issuerDid: string, token: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tc-batch-vc-'));
  agent = await createTraceChainAgent({
    chainId: 11155111,
    networkName: 'sepolia',
    rpcUrl: 'https://example.invalid',
    kmsSecretKey: '6'.repeat(64),
    publicStorePath: join(directory, 'public.json'),
    privateKeyStorePath: join(directory, 'private.json'),
  });
  issuerDid = await createOrGetManufacturerIssuerDid(agent, manufacturer.address);
  token = await issueBatchSdJwt(agent, { claims, issuerDid, issuedAt: now });
});
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

it('issues issuer-custodied batch evidence with no order or buyer binding', async () => {
  const verified = await verifyBatchSdJwt(agent, token, { claims, issuerDid, now });
  expect(verified.credentialId).toBe(claims.credentialId);
  expect(verified.cnf.wallet).toBe(manufacturer.address);
  expect(verified.totalRegisteredQuantity).toBe('123');
  expect(verified).not.toHaveProperty('orderId');
  expect(verified).not.toHaveProperty('holderWallet');
  expect(verified).not.toHaveProperty('orderedQuantity');
});
it('verifies only the requested disclosures and rejects a full-bundle substitution', async () => {
  const presentation = await presentBatchSdJwt(agent, token, ['name']);
  const expected = { claims, issuerDid, now, fields: ['name'] };
  const disclosed = await verifyBatchDisclosure(agent, presentation, expected);
  expect(disclosed.name).toBe('Chocolate');
  expect(disclosed).not.toHaveProperty('totalRegisteredQuantity');
  expect(disclosed).not.toHaveProperty('ingredientLinks');
  await expect(verifyBatchDisclosure(agent, token, expected)).rejects.toThrow('Unrequested');
});
it.each([
  ['ecosystemId', 'other'],
  ['chainId', 31337],
  ['credentialRegistry', Wallet.createRandom().address],
  ['batchRegistry', Wallet.createRandom().address],
  ['batchId', id('another')],
  ['issuerWallet', Wallet.createRandom().address],
  ['credentialId', id('another-vc')],
  ['totalRegisteredQuantity', '2'],
  ['name', 'Different name'],
  ['ingredientLinks', [{ batchId: id('cocoa'), quantity: '5' }]],
])('rejects an authoritative %s mismatch', async (key, value) => {
  await expect(
    verifyBatchSdJwt(agent, token, { claims: { ...claims, [key]: value }, issuerDid, now }),
  ).rejects.toThrow();
});
it('rejects tampering, an untrusted issuer, expiry and a different credential type', async () => {
  const parts = token.split('.');
  parts[1] = Buffer.from(JSON.stringify({ credentialId: id('tampered') })).toString('base64url');
  await expect(
    verifyBatchSdJwt(agent, parts.join('.'), { claims, issuerDid, now }),
  ).rejects.toThrow();
  await expect(
    verifyBatchSdJwt(agent, token, {
      claims,
      issuerDid: 'did:ethr:sepolia:0x0000000000000000000000000000000000000001',
      now,
    }),
  ).rejects.toThrow();
  await expect(
    verifyBatchSdJwt(agent, token, { claims, issuerDid, now: claims.expiresAt }),
  ).rejects.toThrow();
  const { ingredientLinks, ...ingredient } = claims;
  await expect(
    verifyBatchSdJwt(agent, token, {
      claims: { ...ingredient, batchKind: 'ingredient' },
      issuerDid,
      now,
    }),
  ).rejects.toThrow();
});
it('rejects buyer/order fields rather than silently converting an order credential', () => {
  expect(batchCredentialClaimsSchema.safeParse({ ...claims, orderId: id('order') }).success).toBe(
    false,
  );
  expect(
    batchCredentialClaimsSchema.safeParse({ ...claims, buyer: Wallet.createRandom().address })
      .success,
  ).toBe(false);
});

it('rejects expired issuance and future production before signing', async () => {
  await expect(
    issueBatchSdJwt(agent, { claims, issuerDid, issuedAt: claims.expiresAt }),
  ).rejects.toThrow();
  await expect(
    issueBatchSdJwt(agent, {
      claims: { ...claims, producedAt: now + 1 },
      issuerDid,
      issuedAt: now,
    }),
  ).rejects.toThrow();
});

it('rejects zero identifiers, unsafe contract quantities and duplicate ingredient links', () => {
  expect(
    batchCredentialClaimsSchema.safeParse({ ...claims, credentialId: '0x' + '0'.repeat(64) })
      .success,
  ).toBe(false);
  expect(
    batchCredentialClaimsSchema.safeParse({
      ...claims,
      totalRegisteredQuantity: (2n ** 256n).toString(),
    }).success,
  ).toBe(false);
  expect(
    batchCredentialClaimsSchema.safeParse({ ...claims, totalRegisteredQuantity: '1.5' }).success,
  ).toBe(false);
  expect(
    batchCredentialClaimsSchema.safeParse({
      ...claims,
      ingredientLinks: [claims.ingredientLinks![0], claims.ingredientLinks![0]],
    }).success,
  ).toBe(false);
});

it('measures Batch VC and selective VP verification latency (p50/p95)', async () => {
  const percentile = (values: number[], fraction: number) => {
    const sorted = [...values].sort((a, b) => a - b);
    return Math.round(sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] * 100) / 100;
  };
  const presentation = await presentBatchSdJwt(agent, token, ['name', 'totalRegisteredQuantity']);
  const vcTimings: number[] = [];
  const vpTimings: number[] = [];
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    await verifyBatchSdJwt(agent, token, { claims, issuerDid, now });
    vcTimings.push(performance.now() - t0);

    const t1 = performance.now();
    await verifyBatchDisclosure(agent, presentation, {
      claims,
      issuerDid,
      now,
      fields: ['name', 'totalRegisteredQuantity'],
    });
    vpTimings.push(performance.now() - t1);
  }
  console.info(
    JSON.stringify({
      benchmark: 'ssi-batch-verification',
      iterations: 20,
      vcVerifyP50Ms: percentile(vcTimings, 0.5),
      vcVerifyP95Ms: percentile(vcTimings, 0.95),
      vpVerifyP50Ms: percentile(vpTimings, 0.5),
      vpVerifyP95Ms: percentile(vpTimings, 0.95),
    }),
  );
  expect(vcTimings).toHaveLength(20);
  expect(vpTimings).toHaveLength(20);
});
