// Builds historical full-JWT ingredient credentials and backend-signed presentations. The app no
// longer creates them; tests need them to prove that old records still verify.
import { randomUUID } from 'node:crypto';

import type { VerifiableCredential } from '@veramo/core';
import { getAddress } from 'ethers';

import type { TraceChainAgent } from '../../src/agent/tracechain-agent.js';
import { COMPANY_ROLE_CREDENTIAL_CONTEXT } from '../../src/credentials/company-role-credential.js';
import { walletAddressToDid } from '../../src/credentials/company-role-credential.service.js';
import {
  INGREDIENT_CREDENTIAL_SCHEMA_ID,
  INGREDIENT_CREDENTIAL_SCHEMA_V2,
  INGREDIENT_CREDENTIAL_TYPE,
  SUPPLIER_INGREDIENT_ISSUER_NAME,
  ingredientCredentialSchema,
  type IngredientCredential,
} from '../../src/credentials/ingredient-credential.js';
import {
  hashIngredientCredential,
  type IssueIngredientCredentialInput,
} from '../../src/credentials/ingredient-credential.service.js';
import type { IngredientEvidenceBinding } from '../../src/presentations/ingredient-evidence-presentation.js';

export async function issueIngredientCredential(
  agent: TraceChainAgent,
  input: IssueIngredientCredentialInput,
) {
  const supplierWallet = getAddress(input.supplierWallet);
  const subjectDid = walletAddressToDid(supplierWallet);
  const credential = await agent.createVerifiableCredential({
    credential: {
      '@context': [COMPANY_ROLE_CREDENTIAL_CONTEXT],
      credentialSchema: {
        id: input.originDetails ? INGREDIENT_CREDENTIAL_SCHEMA_V2 : INGREDIENT_CREDENTIAL_SCHEMA_ID,
        type: 'JsonSchema',
      },
      credentialSubject: {
        ...(input.qualityTests ? { qualityTests: input.qualityTests } : {}),
        ...(input.internalQualityRemarks
          ? { internalQualityRemarks: input.internalQualityRemarks }
          : {}),
        ...(input.originDetails ? { originDetails: input.originDetails } : {}),
        ...(input.allergen ? { allergen: input.allergen } : {}),
        ...(input.certificationEntries ? { certificationEntries: input.certificationEntries } : {}),
        allergenInformation: input.allergenInformation,
        batchId: input.batchId,
        category: input.category,
        certifications: input.certifications,
        expiryDate: input.expiryDate.toISOString(),
        id: subjectDid,
        ingredientName: input.ingredientName,
        origin: input.origin,
        productionDate: input.productionDate.toISOString(),
        ...(input.productionDateMeaning
          ? { productionDateMeaning: input.productionDateMeaning }
          : {}),
        quantity: input.quantity,
        supplierWallet,
        unit: input.unit,
      },
      expirationDate: input.expiryDate.toISOString(),
      id: `urn:uuid:${randomUUID()}`,
      issuanceDate: (input.issuanceDate ?? new Date()).toISOString(),
      issuer: {
        blockchainAccountId: `eip155:${input.issuerOperatorChainId}:${supplierWallet}`,
        id: input.issuerDid,
        name: SUPPLIER_INGREDIENT_ISSUER_NAME,
      },
      type: ['VerifiableCredential', INGREDIENT_CREDENTIAL_TYPE],
    },
    proofFormat: 'jwt',
    save: false,
  });
  const validated = ingredientCredentialSchema.parse(credential) as IngredientCredential;
  await agent.dataStoreSaveVerifiableCredential({
    verifiableCredential: validated as VerifiableCredential,
  });
  return { credential: validated, credentialHash: hashIngredientCredential(validated) };
}

export interface CreateIngredientEvidencePresentationInput {
  batchId: string;
  challenge: string;
  credential: IngredientCredential;
  domain: string;
  expirationDate: Date;
  holderDid: string;
  issuedAt?: Date;
  purpose: string;
  requestId: string;
  supplierWallet: string;
  verifier: string;
}

export async function createIngredientEvidencePresentation(
  agent: TraceChainAgent,
  input: CreateIngredientEvidencePresentationInput,
) {
  // JWT dates are whole seconds; the binding must state exactly what gets signed.
  const issuedAt = wholeSecond(input.issuedAt ?? new Date());
  const expiresAt = wholeSecond(input.expirationDate);
  const binding: IngredientEvidenceBinding = {
    batchId: input.batchId,
    challenge: input.challenge,
    credentialHash: `0x${hashIngredientCredential(input.credential)}`,
    credentialId: input.credential.id,
    domain: input.domain,
    expiresAt: expiresAt.toISOString(),
    issuedAt: issuedAt.toISOString(),
    purpose: input.purpose,
    requestId: input.requestId,
    requesterWallet: input.verifier,
    supplierWallet: input.supplierWallet,
    verifierWallet: input.verifier,
    version: 1,
  };
  return agent.createVerifiablePresentation({
    challenge: input.challenge,
    domain: input.domain,
    presentation: {
      expirationDate: expiresAt.toISOString(),
      holder: input.holderDid,
      issuanceDate: issuedAt.toISOString(),
      tracechainEvidenceBinding: binding,
      type: ['VerifiablePresentation', 'TraceChainIngredientEvidencePresentation'],
      verifiableCredential: [input.credential],
    } as never,
    proofFormat: 'jwt',
  });
}

function wholeSecond(date: Date) {
  return new Date(Math.floor(date.getTime() / 1_000) * 1_000);
}
