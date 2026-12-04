import { createHash, createPublicKey, randomBytes, verify as verifySignature } from 'node:crypto';

import { SDJwtInstance, type PresentationFrame } from '@sd-jwt/core';
import { Resolver } from 'did-resolver';
import { bytesToBase64url, decodeJWT, extractPublicKeyBytes, verifyJWS } from 'did-jwt';
import { getResolver } from 'key-did-resolver';

import type { IKey } from '@veramo/core';

import type { TraceChainAgent } from '../agent/tracechain-agent.js';

export interface SdJwtIssuanceInput<C> {
  issuerDid: string;
  holderWallet?: string;
  issuedAt: number;
  expiresAt: number;
  claims: C;
}

/** The issuer DID's managed Secp256k1 signing key. */
export async function issuerSigningKey(
  agent: TraceChainAgent,
  issuerDid: string,
  missingKeyMessage: string,
): Promise<IKey> {
  const issuer = await agent.didManagerGet({ did: issuerDid });
  const key = issuer.keys.find((candidate) => candidate.type === 'Secp256k1');
  if (!key) throw new Error(missingKeyMessage);
  return key;
}

/** Signs a dc+sd-jwt with the issuer DID's managed Secp256k1 key. */
export async function signSdJwt(
  agent: TraceChainAgent,
  issuerDid: string,
  missingKeyMessage: string,
  payload: Record<string, unknown>,
  disclosed: string[],
) {
  if (!(Number(payload.exp) > Number(payload.iat)))
    throw new Error('Credential expiry must follow issuance.');
  const key = await issuerSigningKey(agent, issuerDid, missingKeyMessage);
  return issuerInstance(agent, key.kid).issue<Record<string, unknown>>(
    payload,
    { _sd: disclosed } as never,
    { header: { kid: key.kid, typ: 'dc+sd-jwt' } },
  );
}

export function issuerInstance(agent: TraceChainAgent, keyRef: string) {
  return new SDJwtInstance<Record<string, unknown>>({
    hashAlg: 'sha-256',
    hasher,
    saltGenerator: (length) => randomBytes(Math.max(length, 16)).toString('base64url'),
    signAlg: 'ES256K',
    signer: (data) =>
      agent.keyManagerSign({
        algorithm: 'ES256K',
        data,
        encoding: 'utf-8',
        keyRef,
      }),
  });
}

export function verifierInstance(
  agent: TraceChainAgent,
  options: { propagateResolutionErrors?: boolean } = {},
) {
  return new SDJwtInstance<Record<string, unknown>>({
    hashAlg: 'sha-256',
    hasher,
    kbVerifier: async (data, signature, payload) => {
      const jwk = payload.cnf?.jwk;
      if (!jwk || jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519') return false;
      try {
        return verifySignature(
          null,
          Buffer.from(data),
          createPublicKey({ format: 'jwk', key: jwk as JsonWebKey }),
          Buffer.from(signature, 'base64url'),
        );
      } catch {
        return false;
      }
    },
    verifier: async (data, signature) => {
      try {
        const decoded = decodeJWT(`${data}.${signature}`);
        const issuer = String(decoded.payload.iss ?? '');
        const keyId = String(decoded.header.kid ?? '');
        let methods: Array<{
          controller: string;
          id: string;
          publicKeyHex: string;
          type: string;
        }> = [];
        try {
          const managed = await agent.didManagerGet({ did: issuer });
          methods = managed.keys
            .filter((key) => !keyId || key.kid === keyId)
            .map((key) => ({
              controller: issuer,
              id: key.kid,
              publicKeyHex: key.publicKeyHex,
              type: 'EcdsaSecp256k1VerificationKey2019',
            }));
        } catch {
          // External issuers fall back to normal DID resolution below.
        }
        if (methods.length === 0) {
          let resolved;
          try {
            resolved = await agent.resolveDid({ didUrl: issuer });
            if (!resolved.didDocument) throw new Error('DID unavailable');
          } catch {
            if (options.propagateResolutionErrors)
              throw Object.assign(new Error('Issuer DID resolution is unavailable.'), {
                code: 'ISSUER_DID_UNAVAILABLE',
              });
            return false;
          }
          methods = (resolved.didDocument?.verificationMethod ?? []) as typeof methods;
        }
        verifyJWS(`${data}.${signature}`, methods);
        return true;
      } catch (error) {
        if (
          options.propagateResolutionErrors &&
          (error as { code?: string }).code === 'ISSUER_DID_UNAVAILABLE'
        )
          throw error;
        return false;
      }
    },
  });
}

/** `issuerDid` is the issuer the caller trusts: a valid signature alone proves no trust. */
export async function verifySdJwt(
  agent: TraceChainAgent,
  token: string,
  issuerDid: string,
  untrustedMessage: string,
  options: Parameters<ReturnType<typeof verifierInstance>['verify']>[1],
  resolution: { propagateResolutionErrors?: boolean } = {},
) {
  const result = await verifierInstance(agent, resolution).verify(token, options);
  if (result.payload.iss !== issuerDid) throw new Error(untrustedMessage);
  return result;
}

export async function holderPublicJwk(holderDid: string) {
  if (!holderDid.startsWith('did:key:')) throw new Error('A did:key holder identity is required.');
  const resolved = await new Resolver(getResolver()).resolve(holderDid);
  const method = resolved.didDocument?.verificationMethod?.find(
    (candidate) =>
      candidate.type === 'Ed25519VerificationKey2018' ||
      candidate.type === 'Ed25519VerificationKey2020' ||
      candidate.type === 'Multikey',
  );
  if (!method) throw new Error('The holder DID has no Ed25519 verification key.');
  const { keyBytes, keyType } = extractPublicKeyBytes(method);
  if (keyType && keyType !== 'Ed25519')
    throw new Error('The holder DID verification key is not Ed25519.');
  return { crv: 'Ed25519', kty: 'OKP', x: bytesToBase64url(keyBytes) };
}

export async function hasher(data: string | ArrayBuffer, algorithm: string) {
  if (algorithm !== 'sha-256') throw new Error(`Unsupported disclosure hash: ${algorithm}`);
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
  return new Uint8Array(createHash('sha256').update(bytes).digest());
}

export function selectivePresentationFrame(claims: string[]) {
  return Object.fromEntries(claims.map((claim) => [claim, true])) as PresentationFrame<
    Record<string, unknown>
  >;
}
