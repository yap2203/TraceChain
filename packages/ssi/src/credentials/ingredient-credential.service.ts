import type {
  IngredientOrigin,
  IngredientQualityTest,
  IngredientAllergen,
  IngredientCertification,
} from '@tracechain/shared';
import { createHash } from 'node:crypto';

import { getAddress } from 'ethers';

import type { TraceChainAgent } from '../agent/tracechain-agent.js';
import { walletAddressToDid } from './company-role-credential.service.js';
import { ingredientCredentialSchema, type IngredientCredential } from './ingredient-credential.js';

export interface IssueIngredientCredentialInput {
  originDetails?: IngredientOrigin;
  qualityTests?: IngredientQualityTest[];
  internalQualityRemarks?: string;
  allergen?: IngredientAllergen;
  certificationEntries?: IngredientCertification[];
  priceBasis?: string;
  /** Held in the hashed batch metadata; signed into per-order credentials only. */
  quality?: { status: string; tests: unknown[] };
  price?: string;
  currency?: string;
  allergenInformation: string;
  batchId: string;
  category: string;
  certifications: string[];
  expiryDate: Date;
  ingredientName: string;
  issuanceDate?: Date;
  issuerDid: string;
  issuerOperatorChainId: number;
  origin: string;
  productionDate: Date;
  productionDateMeaning?: 'production' | 'processing';
  quantity: string;
  supplierWallet: string;
  unit: string;
}

export async function verifyIngredientCredential(
  agent: TraceChainAgent,
  credentialInput: unknown,
  supplierWalletInput: string,
  expectedIssuerDid: string,
  now = new Date(),
) {
  const parsed = ingredientCredentialSchema.safeParse(credentialInput);
  if (!parsed.success) return { reasons: ['MALFORMED_CREDENTIAL'] as const, verified: false };
  const credential = parsed.data as IngredientCredential;
  const reasons: string[] = [];
  const supplierWallet = getAddress(supplierWalletInput);
  const claimedWallet = getAddress(credential.credentialSubject.supplierWallet);
  if (
    claimedWallet !== supplierWallet ||
    credential.credentialSubject.id.toLowerCase() !==
      walletAddressToDid(supplierWallet).toLowerCase()
  ) {
    reasons.push('WRONG_WALLET');
  }
  if (
    credential.issuer.id !== expectedIssuerDid ||
    credential.issuer.blockchainAccountId !== `eip155:11155111:${supplierWallet}`
  ) {
    reasons.push('WRONG_ISSUER');
  }
  if (new Date(credential.issuanceDate).getTime() > now.getTime()) reasons.push('NOT_YET_VALID');
  if (new Date(credential.expirationDate).getTime() <= now.getTime()) reasons.push('EXPIRED');
  try {
    const verification = await agent.verifyCredential({
      credential,
      policies: {
        credentialStatus: false,
        expirationDate: false,
        issuanceDate: false,
        now: now.getTime() / 1_000,
      },
    });
    // `verification.issuer` is the DID whose key verified, not the issuer the payload names.
    if (!verification.verified || verification.issuer !== credential.issuer.id) {
      reasons.push('INVALID_SIGNATURE');
    }
  } catch {
    reasons.push('INVALID_SIGNATURE');
  }
  return {
    credentialHash: hashIngredientCredential(credential),
    reasons: [...new Set(reasons)],
    verified: reasons.length === 0,
  };
}

export function serializeIngredientCredential(credential: IngredientCredential) {
  return JSON.stringify(sortJson(credential));
}

export function hashIngredientCredential(credential: IngredientCredential) {
  return createHash('sha256')
    .update(serializeIngredientCredential(credential), 'utf8')
    .digest('hex');
}

export function canonicalIngredientMetadata(
  input: Omit<
    IssueIngredientCredentialInput,
    'issuanceDate' | 'issuerDid' | 'issuerOperatorChainId'
  >,
) {
  return JSON.stringify(
    sortJson({
      ...(input.qualityTests ? { qualityTests: input.qualityTests } : {}),
      ...(input.quality ? { quality: input.quality } : {}),
      ...(input.internalQualityRemarks
        ? { internalQualityRemarks: input.internalQualityRemarks }
        : {}),
      ...(input.originDetails ? { originDetails: input.originDetails } : {}),
      ...(input.allergen ? { allergen: input.allergen } : {}),
      ...(input.certificationEntries ? { certificationEntries: input.certificationEntries } : {}),
      ...(input.priceBasis ? { priceBasis: input.priceBasis } : {}),
      allergenInformation: input.allergenInformation,
      batchId: input.batchId,
      category: input.category,
      certifications: input.certifications,
      expiryDate: input.expiryDate.toISOString(),
      ingredientName: input.ingredientName,
      origin: input.origin,
      productionDate: input.productionDate.toISOString(),
      ...(input.productionDateMeaning
        ? { productionDateMeaning: input.productionDateMeaning }
        : {}),
      quantity: input.quantity,
      supplierWallet: getAddress(input.supplierWallet),
      unit: input.unit,
      ...(input.price !== undefined ? { price: input.price, currency: input.currency } : {}),
    }),
  );
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => [key, sortJson(nested)]),
  );
}
