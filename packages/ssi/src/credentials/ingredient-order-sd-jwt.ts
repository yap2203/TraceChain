import { WALLET_HOLDER_BINDING } from '@tracechain/shared';
import { getAddress } from 'ethers';
import { z } from 'zod';

import type { TraceChainAgent } from '../agent/tracechain-agent.js';
import { issuerInstance, verifierInstance } from './ingredient-sd-jwt.js';
import { certificationWithoutDocuments, productQualitySchema } from './product-sd-jwt.js';

/**
 * Per-order Ingredient Credential. It shares on-chain type 2 with the batch credential, so this
 * separate type string (and the on-chain subject) keeps either from being accepted as the other.
 */
export const INGREDIENT_ORDER_SD_JWT_VCT = 'urn:tracechain:credential:ingredient-order:sd-jwt:v1';

const text = (maximum: number) => z.string().trim().min(1).max(maximum);
const bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const wallet = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

const alwaysVisible = {
  credentialId: bytes32,
  ecosystemId: text(64),
};
/** Holder-selectable, but issuer-side verification requires all three to be disclosed. */
const binding = {
  orderId: bytes32,
  batchId: bytes32,
  supplierWallet: wallet,
};
const selective = {
  ...binding,
  batchCredentialId: bytes32,
  batchReference: text(120),
  ingredientName: text(160),
  category: text(80).optional(),
  manufacturerWallet: wallet,
  allocatedQuantity: z.string().regex(/^[1-9]\d{0,38}$/),
  unit: text(31),
  origin: text(160),
  productionDate: z.iso.datetime(),
  expiryDate: z.iso.datetime(),
  // Entries only: certificate files stay behind the batch credential's document access.
  certificationEntries: z.array(certificationWithoutDocuments).min(1).max(20).optional(),
  certificationDetails: z.array(text(120)).min(1).max(20).optional(),
  quality: productQualitySchema.optional(),
};
export const INGREDIENT_ORDER_SELECTIVE_CLAIMS = Object.keys(selective) as Array<
  keyof typeof selective
>;
const claimsSchema = z.object({ ...alwaysVisible, ...selective }).strict();
const disclosedSchema = z
  .object({
    ...alwaysVisible,
    ...z.object(selective).partial().shape,
    ...binding,
    iss: z.string().startsWith('did:'),
    vct: z.literal(INGREDIENT_ORDER_SD_JWT_VCT),
    cnf: z.object({ wallet, proof: z.literal(WALLET_HOLDER_BINDING) }).strict(),
    iat: z.number().int(),
    exp: z.number().int(),
  })
  .strict();

export type IngredientOrderCredentialClaims = z.infer<typeof claimsSchema>;
export type DisclosedIngredientOrderClaims = z.infer<typeof disclosedSchema>;

export async function issueIngredientOrderSdJwt(
  agent: TraceChainAgent,
  input: {
    claims: IngredientOrderCredentialClaims;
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
  if (!key) throw new Error('The Supplier issuer DID has no managed signing key.');
  const payload: Record<string, unknown> = {
    ...claims,
    iss: input.issuerDid,
    vct: INGREDIENT_ORDER_SD_JWT_VCT,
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

/** Issuer signature and bindings only; registration and order state are checked by the caller. */
export async function verifyIssuedIngredientOrderSdJwt(
  agent: TraceChainAgent,
  sdJwt: string,
  expected: {
    /** The issuer DID the caller trusts, looked up independently of the credential. */
    issuerDid: string;
    ecosystemId: string;
    orderId: string;
    batchId: string;
    holderWallet: string;
    now: number;
  },
): Promise<DisclosedIngredientOrderClaims> {
  const result = await verifierInstance(agent).verify(sdJwt, {
    allowedIssuerAlgorithms: ['ES256K'],
    currentDate: expected.now,
    expectedVct: [INGREDIENT_ORDER_SD_JWT_VCT],
  });
  const claims = disclosedSchema.parse(result.payload);
  if (claims.iss !== expected.issuerDid) throw new Error('Untrusted ingredient credential issuer.');
  if (claims.ecosystemId !== expected.ecosystemId) throw new Error('Wrong ecosystem.');
  if (claims.orderId.toLowerCase() !== expected.orderId.toLowerCase())
    throw new Error('The ingredient credential belongs to another order.');
  if (claims.batchId.toLowerCase() !== expected.batchId.toLowerCase())
    throw new Error('The ingredient credential belongs to another batch.');
  if (getAddress(claims.cnf.wallet) !== getAddress(expected.holderWallet))
    throw new Error('The ingredient credential is bound to another holder.');
  return claims;
}
