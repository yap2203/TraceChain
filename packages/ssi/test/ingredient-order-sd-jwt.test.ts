import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet, id } from 'ethers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createOrGetSupplierIssuerDid,
  createTraceChainAgent,
  INGREDIENT_ORDER_SELECTIVE_CLAIMS,
  issueIngredientOrderSdJwt,
  verifyIssuedIngredientOrderSdJwt,
  type TraceChainAgent,
} from '../src/index.js';

const supplier = Wallet.createRandom().address,
  manufacturer = Wallet.createRandom().address;
const now = Math.floor(Date.now() / 1000);
const binding = { orderId: id('order'), batchId: id('batch'), supplierWallet: supplier };
const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString());

let directory: string, agent: TraceChainAgent, issuerDid: string, credential: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tc-ingredient-order-vc-'));
  agent = await createTraceChainAgent({
    chainId: 11155111,
    networkName: 'sepolia',
    rpcUrl: 'https://example.invalid',
    kmsSecretKey: '6'.repeat(64),
    publicStorePath: join(directory, 'metadata.json'),
    privateKeyStorePath: join(directory, 'keys.json'),
  });
  issuerDid = (await createOrGetSupplierIssuerDid(agent, supplier)).identifier.did;
  credential = await issueIngredientOrderSdJwt(agent, {
    claims: {
      credentialId: id('credential'),
      ecosystemId: 'acme-food',
      ...binding,
      batchCredentialId: id('batch-credential'),
      batchReference: 'COCOA-1',
      ingredientName: 'Cocoa',
      manufacturerWallet: manufacturer,
      allocatedQuantity: '20',
      unit: 'kg',
      origin: 'Ghana',
      productionDate: new Date((now - 100) * 1000).toISOString(),
      expiryDate: new Date((now + 10_000) * 1000).toISOString(),
    },
    holderWallet: manufacturer,
    issuerDid,
    issuedAt: now,
    expiresAt: now + 10_000,
  });
});
afterAll(() => rm(directory, { recursive: true, force: true }));

const verify = (sdJwt: string) =>
  verifyIssuedIngredientOrderSdJwt(agent, sdJwt, {
    issuerDid,
    ecosystemId: 'acme-food',
    orderId: binding.orderId,
    batchId: binding.batchId,
    holderWallet: manufacturer,
    now,
  });

describe.each(Object.keys(binding))('Per-order Ingredient Credential binding: %s', (claim) => {
  /** The SD-JWT with this claim's disclosure replaced (or dropped). */
  const edited = (replace: (disclosure: string[]) => string[]) => {
    const [jwt, ...disclosures] = credential.split('~');
    return [
      jwt,
      ...disclosures.flatMap((part) => {
        if (!part || decode(part)[1] !== claim) return [part];
        return replace(decode(part)).map((entry) => entry);
      }),
    ].join('~');
  };

  it('is a selective disclosure, absent from the signed payload', async () => {
    expect(INGREDIENT_ORDER_SELECTIVE_CLAIMS).toContain(claim);
    const payload = decode(credential.split('~')[0]!.split('.')[1]!);
    expect(payload).not.toHaveProperty(claim);
    expect(payload).toMatchObject({ ecosystemId: 'acme-food', credentialId: id('credential') });
    await expect(verify(credential)).resolves.toMatchObject(binding);
  });

  it('fails full verification when withheld', async () => {
    await expect(verify(edited(() => []))).rejects.toThrow();
  });

  it('fails full verification when altered', async () => {
    const altered = edited(([salt, name]) => [
      Buffer.from(JSON.stringify([salt, name, id('other')])).toString('base64url'),
    ]);
    await expect(verify(altered)).rejects.toThrow();
  });
});
