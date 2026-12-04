import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet, id } from 'ethers';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  createOrGetAuthorityDid,
  createOrGetManufacturerIssuerDid,
  createOrGetSupplierIssuerDid,
  createTraceChainAgent,
  issueBatchSdJwt,
  issueCompanyIdentitySdJwt,
  issueIngredientOrderSdJwt,
  issueIngredientSdJwt,
  issueProductSdJwt,
  presentIngredientSdJwt,
  readIngredientSdJwtClaims,
  verifyBatchSdJwt,
  verifyIssuedCompanyWalletAttestation,
  verifyIssuedIngredientOrderSdJwt,
  verifyIssuedIngredientSdJwt,
  verifyIssuedProductSdJwt,
  type TraceChainAgent,
} from '../src/index.js';

const supplier = Wallet.createRandom().address,
  manufacturer = Wallet.createRandom().address;
const now = Math.floor(Date.now() / 1000);
const times = { issuedAt: now, expiresAt: now + 10_000 };
const iso = (offset: number) => new Date((now + offset) * 1000).toISOString();
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString());

type Kind = 'product' | 'batch' | 'ingredient order' | 'ingredient batch' | 'company identity';
const kinds: Kind[] = [
  'product',
  'batch',
  'ingredient order',
  'ingredient batch',
  'company identity',
];

let directory: string, agent: TraceChainAgent, otherDid: string;
const dids = {} as Record<Kind, string>;
const kids = {} as Record<Kind, string>;
const credentials = {} as Record<Kind, string>;

const missingKey: Record<Kind, string> = {
  product: 'The Manufacturer issuer DID has no managed signing key.',
  batch: 'The batch issuer DID has no managed signing key.',
  'ingredient order': 'The Supplier issuer DID has no managed signing key.',
  'ingredient batch': 'The Supplier issuer DID has no managed signing key.',
  'company identity': 'The original Company Role issuer signing key is unavailable.',
};

const batchClaims = {
  credentialId: id('batch-vc'),
  credentialModel: 'batch-v1' as const,
  ecosystemId: 'acme-food',
  chainId: 11155111,
  credentialRegistry: Wallet.createRandom().address,
  batchRegistry: Wallet.createRandom().address,
  batchKind: 'product' as const,
  batchId: id('batch'),
  issuerWallet: manufacturer,
  batchReference: 'BAR-1',
  name: 'Chocolate bar',
  totalRegisteredQuantity: '20',
  unit: 'each',
  producedAt: now - 100,
  expiresAt: now + 10_000,
  ingredientLinks: [{ batchId: id('cocoa'), quantity: '4' }],
};

const issue: Record<Kind, (t?: typeof times) => Promise<string>> = {
  product: (t = times) =>
    issueProductSdJwt(agent, {
      claims: {
        credentialId: id('product-credential'),
        ecosystemId: 'acme-food',
        orderId: id('order'),
        productBatchId: id('product'),
        manufacturerWallet: manufacturer,
        batchReference: 'BAR-1',
        productName: 'Chocolate bar',
        quantity: '20',
        unit: 'each',
        manufacturingDate: iso(-100),
        expiryDate: iso(10_000),
        ingredientBatchIds: [id('cocoa')],
      },
      holderWallet: supplier,
      issuerDid: dids.product,
      ...t,
    }),
  batch: (t = times) =>
    issueBatchSdJwt(agent, {
      claims: { ...batchClaims, expiresAt: t.expiresAt },
      issuerDid: dids.batch,
      issuedAt: t.issuedAt,
    }),
  'ingredient order': (t = times) =>
    issueIngredientOrderSdJwt(agent, {
      claims: {
        credentialId: id('order-credential'),
        ecosystemId: 'acme-food',
        orderId: id('order'),
        batchId: id('batch'),
        supplierWallet: supplier,
        batchCredentialId: id('batch-credential'),
        batchReference: 'COCOA-1',
        ingredientName: 'Cocoa',
        manufacturerWallet: manufacturer,
        allocatedQuantity: '20',
        unit: 'kg',
        origin: 'Ghana',
        productionDate: iso(-100),
        expiryDate: iso(10_000),
      },
      holderWallet: manufacturer,
      issuerDid: dids['ingredient order'],
      ...t,
    }),
  'ingredient batch': (t = times) =>
    issueIngredientSdJwt(agent, {
      claims: {
        batchId: 'BATCH-1',
        credentialId: 'urn:ingredient:1',
        ingredientName: 'Cocoa',
        supplierWallet: supplier,
        countryOfOrigin: 'Ghana',
      },
      holderWallet: supplier,
      issuerDid: dids['ingredient batch'],
      ...t,
    }),
  'company identity': (t = times) =>
    issueCompanyIdentitySdJwt(agent, {
      issuerDid: dids['company identity'],
      holderWallet: supplier,
      credentialHash: id('source'),
      sourceCredentialId: 'urn:company:1',
      sourceCredentialIssuedAt: iso(-10),
      sourceCredentialExpiresAt: iso(10_000),
      claims: {
        companyName: 'Verified company',
        walletAddress: supplier,
        role: 'SUPPLIER',
        id: `did:ethr:sepolia:${supplier}`,
        ecosystemId: 'acme-food',
      },
      requestId: id('binding'),
      purpose: 'Generic binding',
      audience: supplier,
      challenge: 'binding',
      ...t,
    }),
};

const expectedOrder = () => ({
  issuerDid: dids['ingredient order'],
  ecosystemId: 'acme-food',
  orderId: id('order'),
  batchId: id('batch'),
  holderWallet: manufacturer,
  now: now + 1,
});
const verify: Record<Kind, (sdJwt: string) => Promise<unknown>> = {
  product: (sdJwt) =>
    verifyIssuedProductSdJwt(agent, sdJwt, {
      issuerDid: dids.product,
      ecosystemId: 'acme-food',
      orderId: id('order'),
      productBatchId: id('product'),
      holderWallet: supplier,
      now: now + 1,
    }),
  batch: (sdJwt) =>
    verifyBatchSdJwt(agent, sdJwt, {
      claims: batchClaims,
      issuerDid: dids.batch,
      now: now + 1,
    }),
  'ingredient order': (sdJwt) => verifyIssuedIngredientOrderSdJwt(agent, sdJwt, expectedOrder()),
  'ingredient batch': (sdJwt) =>
    verifyIssuedIngredientSdJwt(agent, sdJwt, {
      issuerDid: dids['ingredient batch'],
      now: now + 1,
      supplierWallet: supplier,
    }),
  'company identity': (sdJwt) =>
    verifyIssuedCompanyWalletAttestation(agent, sdJwt, dids['company identity'], now + 1),
};

const secpKid = async (did: string) =>
  (await agent.didManagerGet({ did })).keys.find((key) => key.type === 'Secp256k1')!.kid;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tc-issuer-signing-'));
  agent = await createTraceChainAgent({
    chainId: 11155111,
    networkName: 'sepolia',
    rpcUrl: 'https://example.invalid',
    kmsSecretKey: '7'.repeat(64),
    publicStorePath: join(directory, 'metadata.json'),
    privateKeyStorePath: join(directory, 'keys.json'),
  });
  dids.product = await createOrGetManufacturerIssuerDid(agent, manufacturer);
  dids.batch = dids.product;
  dids['ingredient order'] = (await createOrGetSupplierIssuerDid(agent, supplier)).identifier.did;
  dids['ingredient batch'] = dids['ingredient order'];
  dids['company identity'] = (await createOrGetAuthorityDid(agent, 'company')).identifier.did;
  otherDid = (await createOrGetAuthorityDid(agent, 'other')).identifier.did;
  for (const kind of kinds) {
    kids[kind] = await secpKid(dids[kind]);
    credentials[kind] = await issue[kind]();
  }
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => rm(directory, { recursive: true, force: true }));

describe.each(kinds)('Issuer signing: %s SD-JWT', (kind) => {
  const parts = () => {
    const sdJwt = credentials[kind];
    const [header, payload, signature] = sdJwt.slice(0, sdJwt.indexOf('~')).split('.') as [
      string,
      string,
      string,
    ];
    return { header, payload, signature, disclosures: sdJwt.slice(sdJwt.indexOf('~')) };
  };
  /** The credential under this header, genuinely signed with the issuer's ES256K key. */
  const resign = async (header: object) => {
    const { payload, disclosures } = parts();
    const data = `${encode(header)}.${payload}`;
    const signature = await agent.keyManagerSign({
      algorithm: 'ES256K',
      data,
      encoding: 'utf-8',
      keyRef: kids[kind],
    });
    return `${data}.${signature}${disclosures}`;
  };
  const withKeys = async (keys: (real: never[]) => unknown[]) => {
    const identifier = await agent.didManagerGet({ did: dids[kind] });
    return vi.spyOn(agent, 'didManagerGet').mockResolvedValue({
      ...identifier,
      keys: keys(identifier.keys as never[]) as typeof identifier.keys,
    });
  };

  it("signs with the issuer DID's own Secp256k1 key", async () => {
    expect(kids.product).not.toBe(kids['ingredient order']);
    expect(decode(parts().header)).toEqual({ alg: 'ES256K', typ: 'dc+sd-jwt', kid: kids[kind] });
    await expect(verify[kind](credentials[kind])).resolves.toBeDefined();
  });

  it('selects the Secp256k1 key by type, not by position', async () => {
    const other = await agent.keyManagerCreate({ kms: 'local', type: 'Ed25519' });
    const lookup = await withKeys((real) => [other, ...real]);
    const header = decode((await issue[kind]()).split('.')[0]!);
    expect(lookup).toHaveBeenCalled();
    expect(header.kid).toBe(kids[kind]);
  });

  it('rejects an issuer DID with no managed key without signing', async () => {
    await withKeys(() => []);
    const sign = vi.spyOn(agent, 'keyManagerSign');
    await expect(issue[kind]()).rejects.toThrow(missingKey[kind]);
    expect(sign).not.toHaveBeenCalled();
  });

  it('rejects an issuer DID with only a non-Secp256k1 key', async () => {
    const other = await agent.keyManagerCreate({ kms: 'local', type: 'Ed25519' });
    await withKeys(() => [other]);
    const sign = vi.spyOn(agent, 'keyManagerSign');
    await expect(issue[kind]()).rejects.toThrow(missingKey[kind]);
    expect(sign).not.toHaveBeenCalled();
  });

  it('rejects an expiry that does not follow issuance without signing', async () => {
    const sign = vi.spyOn(agent, 'keyManagerSign');
    for (const expiresAt of [now, now - 1])
      await expect(issue[kind]({ issuedAt: now, expiresAt })).rejects.toThrow(
        /Credential expiry must follow issuance|Batch credential issuance and production dates are invalid/,
      );
    expect(sign).not.toHaveBeenCalled();
  });

  it('propagates a signing failure', async () => {
    vi.spyOn(agent, 'keyManagerSign').mockRejectedValue(new Error('kms down'));
    await expect(issue[kind]()).rejects.toThrow('kms down');
  });

  it('rejects a changed header algorithm', async () => {
    const header = decode(parts().header);
    await expect(verify[kind](await resign(header))).resolves.toBeDefined();
    await expect(verify[kind](await resign({ ...header, alg: 'EdDSA' }))).rejects.toThrow();
    const { payload, disclosures } = parts();
    const unsigned = `${encode({ ...header, alg: 'none' })}.${payload}.${disclosures}`;
    await expect(verify[kind](unsigned)).rejects.toThrow();
  });

  it('rejects a tampered signature', async () => {
    const { header, payload, signature, disclosures } = parts();
    // Mid-string: the last base64url character carries padding bits that may not change the bytes.
    const flipped = signature[10] === 'A' ? 'B' : 'A';
    const altered = signature.slice(0, 10) + flipped + signature.slice(11);
    await expect(verify[kind](`${header}.${payload}.${altered}${disclosures}`)).rejects.toThrow();
  });
});

it('rejects a tampered ingredient batch disclosure', async () => {
  const [jwt, ...disclosures] = credentials['ingredient batch'].split('~');
  let changed = 0;
  const altered = disclosures.map((part) => {
    if (!part || decode(part)[1] !== 'countryOfOrigin') return part;
    changed++;
    const [salt, name] = decode(part);
    return encode([salt, name, 'Peru']);
  });
  expect(changed).toBe(1);
  await expect(verify['ingredient batch']([jwt, ...altered].join('~'))).rejects.toThrow();
});

it('rejects an ingredient order credential from another managed issuer', async () => {
  await expect(
    verifyIssuedIngredientOrderSdJwt(agent, credentials['ingredient order'], {
      ...expectedOrder(),
      issuerDid: dids.product,
    }),
  ).rejects.toThrow('Untrusted ingredient credential issuer.');
});

it('rejects an ingredient batch credential from another issuer', async () => {
  await expect(
    verifyIssuedIngredientSdJwt(agent, credentials['ingredient batch'], {
      issuerDid: dids.product,
      now: now + 1,
      supplierWallet: supplier,
    }),
  ).rejects.toThrow('Untrusted ingredient credential issuer.');
});

it('rejects a company wallet attestation from another issuer', async () => {
  await expect(
    verifyIssuedCompanyWalletAttestation(agent, credentials['company identity'], otherDid, now + 1),
  ).rejects.toThrow('Untrusted company identity credential issuer.');
});

it('presents only the requested selective claims from an ingredient SD-JWT', async () => {
  const presentation = await presentIngredientSdJwt(credentials['ingredient batch'], [
    'countryOfOrigin',
  ]);
  const claims = await readIngredientSdJwtClaims(presentation);
  expect(claims.countryOfOrigin).toBe('Ghana');
  expect(claims.batchId).toBeTypeOf('string');
  expect(claims.exactSourceFacility).toBeUndefined();
});
