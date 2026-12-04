import { createHash } from 'node:crypto';
import { getAddress, ZeroHash } from 'ethers';
import {
  COMPANY_IDENTITY_SD_VCT_V4,
  issueCompanyIdentitySdJwt,
  verifyIssuedCompanyWalletAttestation,
  type CompanyRoleCredential,
  type TraceChainAgent,
} from '@tracechain/ssi';

import type { CompanyProofReferences } from './company-proof.gateway.js';

const normalizeHash = (value: string) => value.replace(/^0x/i, '').toLowerCase();
const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const sha256 = (value: string) => `0x${createHash('sha256').update(value, 'utf8').digest('hex')}`;

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, nested]) => [key, sortJson(nested)]),
  );
}

export interface EnsureCompanyWalletAttestationInput {
  agent: TraceChainAgent;
  refs: Pick<CompanyProofReferences, 'binding' | 'prepare'>;
  retrieveEncrypted: (cid: string, label: string) => Promise<string>;
  store: (content: string, key: string) => Promise<{ cid: string }>;
  wallet: string;
  credentialHash: string;
  credential: CompanyRoleCredential;
  issuerDid: string;
  now: number;
  createError: (code: string, message: string, status: number) => Error;
}

/**
 * Loads or issues the wallet-bound Company Identity SD-JWT attestation for an active
 * Company Role Credential, preparing `registerBinding` when no on-chain binding exists yet.
 */
export async function ensureCompanyWalletAttestation(input: EnsureCompanyWalletAttestationInput) {
  const {
    agent,
    refs,
    retrieveEncrypted,
    store,
    wallet,
    credentialHash,
    credential,
    issuerDid,
    now,
    createError,
  } = input;
  const binding = await refs.binding(wallet);
  let sdJwt: string;
  let bindingTransaction: ReturnType<CompanyProofReferences['prepare']> | undefined;

  if (binding.cid && normalizeHash(binding.sourceHash) === normalizeHash(credentialHash)) {
    sdJwt = await retrieveEncrypted(binding.cid, 'COMPANY_WALLET_ATTESTATION');
    if (sha256(sdJwt).toLowerCase() !== binding.contentHash.toLowerCase()) {
      throw createError(
        'ON_CHAIN_RECORD_MISMATCH',
        'Company wallet attestation hash mismatch.',
        409,
      );
    }
  } else {
    sdJwt = await issueCompanyIdentitySdJwt(agent, {
      issuerDid,
      holderWallet: wallet,
      credentialHash,
      claims: credential.credentialSubject,
      sourceCredentialId: credential.id,
      sourceCredentialIssuedAt: credential.issuanceDate,
      sourceCredentialExpiresAt: credential.expirationDate,
      requestId: ZeroHash,
      purpose: 'Company wallet holder binding',
      audience: getAddress(wallet).toLowerCase(),
      challenge: 'wallet-binding:v1',
      issuedAt: now,
      expiresAt: Math.floor(Date.parse(credential.expirationDate) / 1000),
    }).catch(() => {
      throw createError(
        'COMPANY_WALLET_BINDING_REQUIRED',
        'The original issuer must authorize and publish a wallet attestation once before this credential can be shared from an API without issuer keys.',
        409,
      );
    });
    const stored = await store(sdJwt, `${credential.id}-wallet-attestation`);
    bindingTransaction = refs.prepare('registerBinding', [
      `0x${normalizeHash(credentialHash)}`,
      sha256(sdJwt),
      stored.cid,
    ]);
  }

  const attestation = (
    await verifyIssuedCompanyWalletAttestation(agent, sdJwt, issuerDid, now).catch(
      (error: unknown) => {
        if (
          error instanceof Error &&
          error.message === 'Untrusted company identity credential issuer.'
        ) {
          throw createError(
            'ON_CHAIN_RECORD_MISMATCH',
            'The issuer-authorized wallet attestation differs from the current Company Role Credential.',
            409,
          );
        }
        throw error;
      },
    )
  ).payload;

  const cnf = attestation.cnf as { wallet?: string; proof?: string };
  if (
    normalizeHash(String(attestation.sourceCredentialHash)) !== normalizeHash(credentialHash) ||
    attestation.sourceCredentialId !== credential.id ||
    attestation.sourceCredentialIssuedAt !== credential.issuanceDate ||
    attestation.sourceCredentialExpiresAt !== credential.expirationDate ||
    !sameAddress(cnf.wallet ?? '', wallet) ||
    (attestation.vct === COMPANY_IDENTITY_SD_VCT_V4 &&
      attestation.ecosystemId !== credential.credentialSubject.ecosystemId) ||
    cnf.proof !== 'tracechain:eip712:holder:v1' ||
    Object.entries(credential.credentialSubject).some(
      ([key, value]) =>
        key in attestation && canonicalJson(value) !== canonicalJson(attestation[key]),
    )
  ) {
    throw createError(
      'ON_CHAIN_RECORD_MISMATCH',
      'The issuer-authorized wallet attestation differs from the current Company Role Credential.',
      409,
    );
  }

  return { sdJwt, attestation, bindingTransaction };
}
