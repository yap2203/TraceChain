import type { VerifiablePresentation } from '@veramo/core';

import type { TraceChainAgent } from '../agent/tracechain-agent.js';
import type { IngredientCredential } from '../credentials/ingredient-credential.js';
import {
  hashIngredientCredential,
  verifyIngredientCredential,
} from '../credentials/ingredient-credential.service.js';

export interface IngredientEvidenceBinding {
  batchId: string;
  challenge: string;
  credentialHash: string;
  credentialId: string;
  domain: string;
  expiresAt: string;
  issuedAt: string;
  purpose: string;
  requestId: string;
  requesterWallet: string;
  supplierWallet: string;
  verifierWallet: string;
  version: 1;
}

interface ExpectedIngredientEvidence {
  batchId: string;
  challenge: string;
  domain: string;
  expectedIssuerDid: string;
  now?: Date;
  purpose: string;
  requestId: string;
  supplierWallet: string;
  verifier: string;
}

export async function verifyIngredientEvidencePresentation(
  agent: TraceChainAgent,
  presentationInput: unknown,
  input: ExpectedIngredientEvidence,
) {
  const now = input.now ?? new Date();
  // Unsigned wrapper: used only to name a rejection reason, never to accept.
  const claimed = checkPresentationContext(presentationInput, input, now);
  if (claimed.reason) return { reasons: [claimed.reason], verified: false };

  let signer: unknown;
  let signedPresentation: unknown;
  try {
    const verification = await agent.verifyPresentation({
      challenge: input.challenge,
      domain: input.domain,
      presentation: presentationInput as VerifiablePresentation,
      policies: { now: now.getTime() / 1_000 },
    });
    if (!verification.verified) {
      return { reasons: ['INVALID_PRESENTATION_SIGNATURE'] as const, verified: false };
    }
    // `issuer` is the DID whose key verified; `holder` is only a claim that DID signed.
    signer = verification.verifiablePresentation?.issuer;
    signedPresentation = verification.verifiablePresentation?.verifiablePresentation;
  } catch {
    return { reasons: ['INVALID_PRESENTATION_SIGNATURE'] as const, verified: false };
  }
  if (signer !== input.expectedIssuerDid) {
    return { reasons: ['INVALID_PRESENTATION_SIGNATURE'] as const, verified: false };
  }

  const signed = checkPresentationContext(signedPresentation, input, now);
  if (signed.reason) return { reasons: [signed.reason], verified: false };
  const credential = signed.credential;

  const credentialVerification = await verifyIngredientCredential(
    agent,
    credential,
    input.supplierWallet,
    input.expectedIssuerDid,
    now,
  );
  if (!credentialVerification.verified) {
    return {
      reasons: credentialVerification.reasons,
      verified: false as const,
    };
  }

  return {
    credential,
    credentialHash: credentialVerification.credentialHash,
    reasons: [] as string[],
    verified: true as const,
  };
}

function checkPresentationContext(value: unknown, input: ExpectedIngredientEvidence, now: Date) {
  const presentation = value as
    | (Partial<VerifiablePresentation> & {
        expirationDate?: string;
        issuanceDate?: string;
        tracechainEvidenceBinding?: Partial<IngredientEvidenceBinding>;
      })
    | null
    | undefined;
  const credentials = presentation?.verifiableCredential;
  if (
    !presentation ||
    presentation.holder !== input.expectedIssuerDid ||
    !Array.isArray(credentials) ||
    credentials.length !== 1
  ) {
    return { reason: 'MALFORMED_PRESENTATION' as const };
  }
  const binding = presentation.tracechainEvidenceBinding;
  const issuedAt = presentation.issuanceDate ? new Date(presentation.issuanceDate) : undefined;
  if (
    !presentation.expirationDate ||
    new Date(presentation.expirationDate).getTime() <= now.getTime()
  ) {
    return { reason: 'PRESENTATION_EXPIRED' as const };
  }
  if (!issuedAt || Number.isNaN(issuedAt.getTime()) || issuedAt.getTime() > now.getTime()) {
    return { reason: 'INVALID_PRESENTATION_ISSUED_AT' as const };
  }

  const credential = credentials[0] as IngredientCredential;
  const credentialHash = `0x${hashIngredientCredential(credential)}`;
  if (
    !binding ||
    binding.version !== 1 ||
    binding.requestId !== input.requestId ||
    !sameText(binding.batchId, input.batchId) ||
    binding.challenge !== input.challenge ||
    binding.domain !== input.domain ||
    binding.purpose !== input.purpose ||
    !sameText(binding.requesterWallet, input.verifier) ||
    !sameText(binding.verifierWallet, input.verifier) ||
    !sameText(binding.supplierWallet, input.supplierWallet) ||
    binding.credentialId !== credential.id ||
    !sameText(binding.credentialHash, credentialHash) ||
    binding.issuedAt !== presentation.issuanceDate ||
    binding.expiresAt !== presentation.expirationDate
  ) {
    return { reason: 'PRESENTATION_CONTEXT_MISMATCH' as const };
  }
  return { credential };
}

function sameText(value: unknown, expected: string) {
  return typeof value === 'string' && value.toLowerCase() === expected.toLowerCase();
}
