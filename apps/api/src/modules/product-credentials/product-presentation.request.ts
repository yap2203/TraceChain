import { id } from 'ethers';
import { z } from 'zod';

import type { CompanyProofReference } from '../production-flow/company-proof.gateway.js';

/** Marks a product request in the shared CompanyProofRegistry. */
export const PRODUCT_PROOF_KIND = 'product-credential';

const text = z.string().min(1).max(200);
const requestSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal(PRODUCT_PROOF_KIND),
    chainId: z.number().int(),
    registry: text,
    requestId: text,
    presenter: text,
    verifier: text,
    productBatchId: text,
    processOrderId: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/)
      .optional(),
    ecosystemId: text,
    purpose: text,
    requiredClaims: z.array(text).max(20),
    optionalClaims: z.array(text).max(20),
    challenge: text,
    expiresAt: z.number().int(),
  })
  .strict();

export type ProductProofRequest = z.infer<typeof requestSchema>;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Throws unless the off-chain request is the one its chain reference committed to. */
export function parseProductRequest(
  value: unknown,
  requestId: string,
  reference: CompanyProofReference,
  domain: { chainId: number; verifyingContract: string },
): ProductProofRequest {
  const request = requestSchema.parse(value);
  if (
    request.chainId !== domain.chainId ||
    !same(request.registry, domain.verifyingContract) ||
    !same(request.requestId, requestId) ||
    !same(request.presenter, reference.presenter) ||
    !same(request.verifier, reference.verifier) ||
    id(request.challenge) !== reference.challengeHash ||
    request.expiresAt !== reference.expiresAt
  )
    throw new Error('The product request differs from its chain reference.');
  return request;
}

/** A decision stays readable after the deadline; only an unanswered or undecided one expires. */
export function productRequestStatus(reference: CompanyProofReference, now: number) {
  if (reference.status === 3) return 'VERIFIED' as const;
  if (reference.status === 4) return 'DECLINED' as const;
  if (reference.status === 5) return 'REJECTED' as const;
  if (reference.expiresAt <= now) return 'EXPIRED' as const;
  return reference.status === 2 ? ('PRESENTED' as const) : ('REQUESTED' as const);
}
