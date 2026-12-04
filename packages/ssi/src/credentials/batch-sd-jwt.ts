import { z } from 'zod';
import { getAddress } from 'ethers';
import { WALLET_HOLDER_BINDING } from '@tracechain/shared';
import type { TraceChainAgent } from '../agent/tracechain-agent.js';
import { productQualitySchema, certificationWithoutDocuments } from './product-sd-jwt.js';
import {
  issuerInstance,
  verifierInstance,
  selectivePresentationFrame,
} from './ingredient-sd-jwt.js';

export const BATCH_VCT = {
  ingredient: 'urn:tracechain:credential:ingredient-batch:sd-jwt:v1',
  product: 'urn:tracechain:credential:product-batch:sd-jwt:v1',
} as const;
const bytes32 = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/)
  .refine((v) => /^0x[0-9a-fA-F]{64}$/.test(v) && BigInt(v) !== 0n);
const quantity = z
  .string()
  .regex(/^[1-9]\d{0,77}$/)
  .refine((v) => /^[1-9]\d{0,77}$/.test(v) && BigInt(v) < 2n ** 256n);
const address = z.string().refine((v) => {
  try {
    return getAddress(v) !== '0x0000000000000000000000000000000000000000';
  } catch {
    return false;
  }
});
export const batchCredentialClaimsSchema = z
  .object({
    credentialId: bytes32,
    credentialModel: z.literal('batch-v1'),
    ecosystemId: z.string().trim().min(1).max(128),
    chainId: z.number().int().positive(),
    credentialRegistry: address,
    batchRegistry: address,
    batchKind: z.enum(['ingredient', 'product']),
    batchId: bytes32,
    issuerWallet: address,
    batchReference: z.string().trim().min(1).max(120),
    name: z.string().trim().min(1).max(160),
    totalRegisteredQuantity: quantity,
    unit: z.string().trim().min(1).max(31),
    producedAt: z.number().int().positive(),
    expiresAt: z.number().int().positive(),
    category: z.string().trim().min(1).max(100).optional(),
    productionLocationName: z.string().trim().min(1).max(160).optional(),
    quality: productQualitySchema.optional(),
    certifications: z.array(certificationWithoutDocuments).max(20).optional(),
    ingredientLinks: z
      .array(z.object({ batchId: bytes32, quantity }).strict())
      .max(50)
      .optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.expiresAt <= v.producedAt)
      ctx.addIssue({ code: 'custom', message: 'Invalid batch dates.' });
    if (v.batchKind === 'product' && !v.ingredientLinks?.length)
      ctx.addIssue({ code: 'custom', message: 'Product ingredient links required.' });
    if (v.batchKind === 'ingredient' && v.ingredientLinks)
      ctx.addIssue({ code: 'custom', message: 'Ingredient cannot contain product links.' });
    if (
      v.ingredientLinks &&
      new Set(v.ingredientLinks.map((link) => link.batchId.toLowerCase())).size !==
        v.ingredientLinks.length
    )
      ctx.addIssue({ code: 'custom', message: 'Duplicate ingredient links.' });
  });
export type BatchCredentialClaims = z.infer<typeof batchCredentialClaimsSchema>;
export const BATCH_DISPLAY_FIELDS = [
  'category',
  'productionLocationName',
  'quality',
  'certifications',
  'batchReference',
  'name',
  'totalRegisteredQuantity',
  'unit',
  'producedAt',
  'expiresAt',
  'ingredientLinks',
] as const;

/** Issuer-custodied evidence. A buyer never becomes this credential's cnf holder. */
export async function issueBatchSdJwt(
  agent: TraceChainAgent,
  input: {
    claims: BatchCredentialClaims;
    issuerDid: string;
    issuedAt: number;
  },
) {
  const claims = batchCredentialClaimsSchema.parse(input.claims);
  if (
    !Number.isSafeInteger(input.issuedAt) ||
    input.issuedAt <= 0 ||
    input.issuedAt >= claims.expiresAt ||
    claims.producedAt > input.issuedAt
  )
    throw new Error('Batch credential issuance and production dates are invalid.');
  const issuer = await agent.didManagerGet({ did: input.issuerDid });
  if (!issuer.keys[0]) throw new Error('Issuer signing key unavailable.');
  return issuerInstance(agent, issuer.keys[0].kid).issue(
    {
      ...claims,
      iss: input.issuerDid,
      vct: BATCH_VCT[claims.batchKind],
      cnf: { wallet: getAddress(claims.issuerWallet), proof: WALLET_HOLDER_BINDING },
      iat: input.issuedAt,
      exp: claims.expiresAt,
    },
    { _sd: [...BATCH_DISPLAY_FIELDS].filter((key) => key in claims) } as never,
    { header: { kid: issuer.keys[0].kid, typ: 'dc+sd-jwt' } },
  );
}

/** expected comes from authoritative registration and hash-checked metadata, never the JWT alone. */
export async function verifyBatchSdJwt(
  agent: TraceChainAgent,
  sdJwt: string,
  expected: {
    claims: BatchCredentialClaims;
    issuerDid: string;
    now: number;
  },
) {
  const wanted = batchCredentialClaimsSchema.parse(expected.claims);
  const result = await verifierInstance(agent, { propagateResolutionErrors: true }).verify(sdJwt, {
    allowedIssuerAlgorithms: ['ES256K'],
    currentDate: expected.now,
    expectedVct: [BATCH_VCT[wanted.batchKind]],
  });
  const { iss, vct, cnf, iat, exp, ...raw } = result.payload as Record<string, any>;
  const actual = batchCredentialClaimsSchema.parse(raw);
  if (
    iss !== expected.issuerDid ||
    cnf?.proof !== WALLET_HOLDER_BINDING ||
    getAddress(cnf?.wallet) !== getAddress(wanted.issuerWallet) ||
    !Number.isSafeInteger(iat) ||
    iat > expected.now ||
    exp !== wanted.expiresAt ||
    exp <= expected.now
  )
    throw new Error('Batch issuer, custody binding or validity mismatch.');
  for (const key of Object.keys(wanted) as Array<keyof BatchCredentialClaims>) {
    const normalize = (value: unknown): string =>
      typeof value === 'string' && /^0x[\da-f]+$/i.test(value)
        ? value.toLowerCase()
        : JSON.stringify(value);
    if (normalize(actual[key]) !== normalize(wanted[key]))
      throw new Error(`Batch binding mismatch: ${key}.`);
  }
  return { ...actual, iss, vct, cnf, iat, exp };
}

/** Server-side partial evidence only; never return the full disclosure bundle to an order buyer. */
export function presentBatchSdJwt(agent: TraceChainAgent, full: string, fields: string[]) {
  if (fields.some((key) => !(BATCH_DISPLAY_FIELDS as readonly string[]).includes(key)))
    throw new Error('Unsupported batch disclosure.');
  return verifierInstance(agent).present(full, selectivePresentationFrame(fields));
}

/** Verifies only actually disclosed claims. Order authorization is a separate mandatory API check. */
export async function verifyBatchDisclosure(
  agent: TraceChainAgent,
  presentation: string,
  expected: {
    claims: BatchCredentialClaims;
    issuerDid: string;
    now: number;
    fields: string[];
  },
) {
  const wanted = batchCredentialClaimsSchema.parse(expected.claims);
  const result = await verifierInstance(agent, { propagateResolutionErrors: true }).verify(
    presentation,
    {
      allowedIssuerAlgorithms: ['ES256K'],
      currentDate: expected.now,
      expectedVct: [BATCH_VCT[wanted.batchKind]],
    },
  );
  const { iss, vct, cnf, iat, exp, ...raw } = result.payload as Record<string, any>;
  if (
    iss !== expected.issuerDid ||
    cnf?.proof !== WALLET_HOLDER_BINDING ||
    getAddress(cnf.wallet) !== getAddress(wanted.issuerWallet) ||
    !Number.isSafeInteger(iat) ||
    iat > expected.now ||
    exp !== wanted.expiresAt ||
    exp <= expected.now
  )
    throw new Error('Invalid batch issuer custody or validity.');
  const selective = BATCH_DISPLAY_FIELDS as readonly string[];
  for (const key of Object.keys(wanted))
    if (!selective.includes(key) && !(key in raw))
      throw new Error('Missing mandatory batch binding.');
  batchCredentialClaimsSchema.parse({ ...wanted, ...raw });
  for (const [key, value] of Object.entries(raw)) {
    if (!(key in wanted) || (selective.includes(key) && !expected.fields.includes(key)))
      throw new Error('Unrequested batch disclosure.');
    const normalize = (v: unknown) =>
      typeof v === 'string' && /^0x[\da-f]+$/i.test(v) ? v.toLowerCase() : JSON.stringify(v);
    if (normalize(value) !== normalize(wanted[key as keyof BatchCredentialClaims]))
      throw new Error('Disclosed batch claim mismatch.');
  }
  return raw;
}
