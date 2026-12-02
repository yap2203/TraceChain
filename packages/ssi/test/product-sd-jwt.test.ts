import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { SDJwtInstance } from '@sd-jwt/core';
import { Wallet, id } from 'ethers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WALLET_VP_FORMAT, walletProofData } from '@tracechain/shared';
import {
  createOrGetManufacturerIssuerDid,
  createTraceChainAgent,
  findManufacturerIssuerDid,
  issueProductSdJwt,
  PRODUCT_SD_JWT_VCT,
  verifyIssuedProductSdJwt,
  verifyProductSdJwtPresentation,
  type ProductCredentialClaims,
  type TraceChainAgent,
} from '../src/index.js';
import { issuerInstance } from '../src/credentials/ingredient-sd-jwt.js';

const manufacturer = Wallet.createRandom(),
  retailer = Wallet.createRandom(),
  verifier = Wallet.createRandom();
const now = Math.floor(Date.now() / 1000);
const claims: ProductCredentialClaims = {
  credentialId: id('credential'),
  ecosystemId: 'acme-food',
  orderId: id('order'),
  productBatchId: id('product'),
  manufacturerWallet: manufacturer.address,
  batchReference: 'BAR-1',
  productName: 'Chocolate bar',
  quantity: '20',
  unit: 'each',
  manufacturingDate: new Date((now - 100) * 1000).toISOString(),
  expiryDate: new Date((now + 10_000) * 1000).toISOString(),
  ingredientBatchIds: [id('cocoa'), id('sugar')],
  productionLocationName: 'Factory 1',
  category: 'Food',
};
const sd = new SDJwtInstance<Record<string, unknown>>({
  hashAlg: 'sha-256',
  hasher: async (value) =>
    Uint8Array.from(
      createHash('sha256')
        .update(typeof value === 'string' ? value : Buffer.from(value))
        .digest(),
    ),
});
let directory: string, agent: TraceChainAgent, issuerDid: string, credential: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tc-product-vc-'));
  agent = await createTraceChainAgent({
    chainId: 11155111,
    networkName: 'sepolia',
    rpcUrl: 'https://example.invalid',
    kmsSecretKey: '4'.repeat(64),
    publicStorePath: join(directory, 'metadata.json'),
    privateKeyStorePath: join(directory, 'keys.json'),
  });
  issuerDid = await createOrGetManufacturerIssuerDid(agent, manufacturer.address);
  credential = await issueProductSdJwt(agent, {
    claims,
    holderWallet: retailer.address,
    issuerDid,
    issuedAt: now,
    expiresAt: now + 10_000,
  });
});
afterAll(() => rm(directory, { recursive: true, force: true }));

const expected = () => ({
  issuerDid,
  ecosystemId: claims.ecosystemId,
  orderId: claims.orderId,
  productBatchId: claims.productBatchId,
  holderWallet: retailer.address,
  now: now + 1,
});
const request = {
  requestId: id('request'),
  purpose: 'Check product',
  challenge: id('challenge'),
  audience: verifier.address,
  walletDomain: { chainId: 31337, verifyingContract: Wallet.createRandom().address },
  expiresAt: now + 300,
};
async function present(disclose: string[], signer = retailer) {
  const selected = await sd.present(
    credential,
    Object.fromEntries(disclose.map((claim) => [claim, true])) as never,
  );
  const context = {
    ...request.walletDomain,
    requestId: request.requestId,
    purpose: request.purpose,
    challenge: request.challenge,
    verifier: request.audience,
    holder: retailer.address,
    batchId: claims.productBatchId,
    issuedAt: now,
    expiresAt: now + 240,
  };
  const data = walletProofData(selected, context);
  return JSON.stringify({
    format: WALLET_VP_FORMAT,
    presentation: selected,
    proof: { context, signature: await signer.signTypedData(data.domain, data.types, data.value) },
  });
}
const verify = (presentation: string, requiredClaims: Array<'quantity'> = []) =>
  verifyProductSdJwtPresentation(agent, presentation, {
    ...expected(),
    ...request,
    requiredClaims,
  });

describe('Product SD-JWT', () => {
  it('uses one stable issuer per Manufacturer and never creates one on lookup', async () => {
    expect(await createOrGetManufacturerIssuerDid(agent, manufacturer.address)).toBe(issuerDid);
    expect(await findManufacturerIssuerDid(agent, manufacturer.address)).toBe(issuerDid);
    const stranger = Wallet.createRandom().address;
    expect(await findManufacturerIssuerDid(agent, stranger)).toBeUndefined();
    expect(await findManufacturerIssuerDid(agent, stranger)).toBeUndefined();
  });
  it('verifies the full credential and keeps business claims selectively disclosable', async () => {
    expect(await verifyIssuedProductSdJwt(agent, credential, expected())).toMatchObject(claims);
    const body = JSON.parse(Buffer.from(credential.split('.')[1]!, 'base64url').toString());
    expect(body.productName).toBeUndefined();
    expect(body.ingredientBatchIds).toBeUndefined();
    expect(body.status).toBeUndefined();
    expect(body.manufacturerWallet).toBe(manufacturer.address);
  });
  it('verifies a presentation that withholds fields', async () => {
    const result = await verify(await present(['productName']));
    expect(result.productName).toBe('Chocolate bar');
    expect(result.quantity).toBeUndefined();
    expect(result.ingredientBatchIds).toBeUndefined();
    await expect(verify(await present(['productName']), ['quantity'])).rejects.toThrow('quantity');
  });
  it('never accepts an altered disclosure value', async () => {
    const [jwt, ...disclosures] = credential.split('~').filter(Boolean);
    const altered = disclosures.map((disclosure) => {
      const [salt, name, value] = JSON.parse(Buffer.from(disclosure, 'base64url').toString());
      return name === 'productName'
        ? Buffer.from(JSON.stringify([salt, name, `${value}!`])).toString('base64url')
        : disclosure;
    });
    await expect(
      verifyIssuedProductSdJwt(agent, [jwt, ...altered, ''].join('~'), expected()),
    ).rejects.toThrow();
  });
  it.each([
    ['issuer', { issuerDid: 'did:ethr:sepolia:0x0000000000000000000000000000000000000001' }],
    ['ecosystem', { ecosystemId: 'other' }],
    ['holder', { holderWallet: manufacturer.address }],
    ['order', { orderId: id('another') }],
  ])('rejects the wrong %s', async (_name, override) => {
    await expect(
      verifyIssuedProductSdJwt(agent, credential, { ...expected(), ...override }),
    ).rejects.toThrow();
  });
  it('rejects a proof signed by a wallet other than the buyer', async () => {
    await expect(verify(await present(['productName'], manufacturer))).rejects.toThrow('signature');
  });
  it('rejects another credential type even when the trusted issuer signed it', async () => {
    const key = (await agent.didManagerGet({ did: issuerDid })).keys[0]!.kid;
    const body = JSON.parse(Buffer.from(credential.split('.')[1]!, 'base64url').toString());
    const { _sd, _sd_alg, ...visible } = body;
    const sign = (vct: string) =>
      issuerInstance(agent, key).issue({ ...visible, vct }, { _sd: [] } as never, {
        header: { kid: key, typ: 'dc+sd-jwt' },
      });
    await expect(
      verifyIssuedProductSdJwt(agent, await sign(PRODUCT_SD_JWT_VCT), expected()),
    ).resolves.toMatchObject({ orderId: claims.orderId });
    await expect(
      verifyIssuedProductSdJwt(agent, await sign('urn:other'), expected()),
    ).rejects.toThrow(/vct/i);
  });
});
