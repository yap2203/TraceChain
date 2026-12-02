import {
  WALLET_HOLDER_BINDING,
  parseWalletPresentation,
  verifyWalletPresentation,
} from '@tracechain/shared';
import { getAddress } from 'ethers';
import { z } from 'zod';

import type { TraceChainAgent } from '../agent/tracechain-agent.js';
import {
  ingredientCertificationSchema,
  ingredientQualityTestSchema,
} from './ingredient-details.js';
import { issuerInstance, verifierInstance } from './ingredient-sd-jwt.js';

export const PRODUCT_SD_JWT_VCT = 'urn:tracechain:credential:product:sd-jwt:v1';

const text = (maximum: number) => z.string().trim().min(1).max(maximum);
const bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const wallet = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
// Product certifications carry no documents; the shared entry rules are applied with an empty list.
export const certificationWithoutDocuments = z
  .record(z.string(), z.unknown())
  .refine(
    (entry) =>
      !('documents' in entry) &&
      ingredientCertificationSchema.safeParse({ ...entry, documents: [] }).success,
    'Invalid certification entry.',
  );

/**
 * UTF-8 bytes of the serialized quality. With every other claim disclosed, the presentation stays
 * inside the API's 60,000-character limit.
 */
export const PRODUCT_QUALITY_MAX_BYTES = 24_000;
export const productQualitySchema = z
  .object({
    status: text(120),
    tests: z.array(ingredientQualityTestSchema.omit({ documents: true })).max(10),
  })
  .strict()
  .refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).length <= PRODUCT_QUALITY_MAX_BYTES,
    { message: `Quality details exceed ${PRODUCT_QUALITY_MAX_BYTES} bytes.` },
  );

const alwaysVisible = {
  credentialId: bytes32,
  ecosystemId: text(64),
  orderId: bytes32,
  productBatchId: bytes32,
  manufacturerWallet: wallet,
};
const selective = {
  batchReference: text(120),
  productName: text(160),
  quantity: z.string().regex(/^[1-9]\d{0,38}$/),
  unit: text(31),
  manufacturingDate: z.iso.datetime(),
  expiryDate: z.iso.datetime(),
  // Batch IDs only: supplier names and ingredient details stay in the Supplier-issued credentials.
  ingredientBatchIds: z.array(bytes32).min(1).max(50),
  productionLocationName: text(160).optional(),
  category: text(100).optional(),
  quality: productQualitySchema.optional(),
  certifications: z.array(certificationWithoutDocuments).min(1).max(20).optional(),
};
export const PRODUCT_SELECTIVE_CLAIMS = Object.keys(selective) as Array<keyof typeof selective>;
const claimsSchema = z.object({ ...alwaysVisible, ...selective }).strict();
const disclosedSchema = z
  .object({
    ...alwaysVisible,
    ...z.object(selective).partial().shape,
    iss: z.string().startsWith('did:'),
    vct: z.literal(PRODUCT_SD_JWT_VCT),
    cnf: z.object({ wallet, proof: z.literal(WALLET_HOLDER_BINDING) }).strict(),
    iat: z.number().int(),
    exp: z.number().int(),
  })
  .strict();

export type ProductCredentialClaims = z.infer<typeof claimsSchema>;
export type DisclosedProductClaims = z.infer<typeof disclosedSchema>;

export async function issueProductSdJwt(
  agent: TraceChainAgent,
  input: {
    claims: ProductCredentialClaims;
    holderWallet: string;
    issuerDid: string;
    issuedAt: number;
    expiresAt: number;
  },
) {
  const claims = claimsSchema.parse(input.claims);
  if (input.expiresAt <= input.issuedAt) throw new Error('Credential expiry must follow issuance.');
  const issuer = await agent.didManagerGet({ did: input.issuerDid });
  const key = issuer.keys[0];
  if (!key) throw new Error('The Manufacturer issuer DID has no managed signing key.');
  const payload: Record<string, unknown> = {
    ...claims,
    iss: input.issuerDid,
    vct: PRODUCT_SD_JWT_VCT,
    cnf: { wallet: getAddress(input.holderWallet), proof: WALLET_HOLDER_BINDING },
    iat: input.issuedAt,
    exp: input.expiresAt,
  };
  return issuerInstance(agent, key.kid).issue(
    payload,
    { _sd: Object.keys(selective).filter((claim) => claim in claims) } as never,
    { header: { kid: key.kid, typ: 'dc+sd-jwt' } },
  );
}

interface ExpectedProduct {
  /** The issuer DID the caller trusts, looked up independently of the credential. */
  issuerDid: string;
  ecosystemId: string;
  orderId: string;
  productBatchId: string;
  holderWallet: string;
  now: number;
}

/** Issuer signature and bindings only; registration and order state are checked by the caller. */
export async function verifyIssuedProductSdJwt(
  agent: TraceChainAgent,
  sdJwt: string,
  expected: ExpectedProduct,
): Promise<DisclosedProductClaims> {
  const result = await verifierInstance(agent).verify(sdJwt, {
    allowedIssuerAlgorithms: ['ES256K'],
    currentDate: expected.now,
    expectedVct: [PRODUCT_SD_JWT_VCT],
  });
  const claims = disclosedSchema.parse(result.payload);
  if (claims.iss !== expected.issuerDid) throw new Error('Untrusted product credential issuer.');
  if (claims.ecosystemId !== expected.ecosystemId) throw new Error('Wrong ecosystem.');
  if (claims.orderId.toLowerCase() !== expected.orderId.toLowerCase())
    throw new Error('The product credential belongs to another order.');
  if (claims.productBatchId.toLowerCase() !== expected.productBatchId.toLowerCase())
    throw new Error('The product credential belongs to another batch.');
  if (getAddress(claims.cnf.wallet) !== getAddress(expected.holderWallet))
    throw new Error('The product credential is bound to another holder.');
  return claims;
}

/** A holder's selective presentation, signed by the bound wallet with EIP-712. */
export async function verifyProductSdJwtPresentation(
  agent: TraceChainAgent,
  presentation: string,
  expected: ExpectedProduct & {
    requestId: string;
    purpose: string;
    challenge: string;
    audience: string;
    walletDomain: { chainId: number; verifyingContract: string };
    requiredClaims: Array<keyof typeof selective>;
    expiresAt: number;
  },
) {
  const proof = parseWalletPresentation(presentation);
  if (!proof) throw new Error('A product credential requires the EIP-712 holder proof.');
  const claims = await verifyIssuedProductSdJwt(agent, proof.presentation, expected);
  for (const claim of expected.requiredClaims)
    if (claims[claim] === undefined) throw new Error(`Required claim not disclosed: ${claim}.`);
  verifyWalletPresentation(proof, {
    ...expected.walletDomain,
    requestId: expected.requestId,
    purpose: expected.purpose,
    challenge: expected.challenge,
    batchId: expected.productBatchId,
    holder: claims.cnf.wallet,
    verifier: expected.audience,
    now: expected.now,
    expiresAt: Math.min(expected.expiresAt, claims.exp),
  });
  return claims;
}

/** The issuer-signed credential with only these disclosures and no holder proof. */
export function presentProductSdJwt(
  agent: TraceChainAgent,
  sdJwt: string,
  claims: readonly string[],
) {
  return verifierInstance(agent).present(
    sdJwt,
    Object.fromEntries(claims.map((claim) => [claim, true])) as never,
  );
}
