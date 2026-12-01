// Signs historical Ed25519 holder presentations. The web app no longer does; tests need them to
// prove that old records still verify.
import { createAgent, type IDIDManager, type IKeyManager, type IResolver } from '@veramo/core';
import { SDJwtInstance } from '@sd-jwt/core';
import { DIDManager, MemoryDIDStore } from '@veramo/did-manager';
import { KeyDIDProvider } from '@veramo/did-provider-key';
import { DIDResolverPlugin } from '@veramo/did-resolver';
import { KeyManager, MemoryKeyStore, MemoryPrivateKeyStore } from '@veramo/key-manager';
import { KeyManagementSystem } from '@veramo/kms-local';
import { Resolver } from 'did-resolver';
import { EdDSASigner } from 'did-jwt';
import { getResolver } from 'key-did-resolver';

type MessagingAgent = ReturnType<typeof createAgent<IResolver & IKeyManager & IDIDManager>>;
export interface HolderMessagingAgent {
  agent: MessagingAgent;
  did: string;
  privateKey: Uint8Array;
}
export async function createMessagingAgent(
  privateKey = crypto.getRandomValues(new Uint8Array(32)),
): Promise<HolderMessagingAgent> {
  const agent = createAgent<IResolver & IKeyManager & IDIDManager>({
    plugins: [
      new KeyManager({
        store: new MemoryKeyStore(),
        kms: { local: new KeyManagementSystem(new MemoryPrivateKeyStore()) },
      }),
      new DIDManager({
        defaultProvider: 'did:key',
        providers: { 'did:key': new KeyDIDProvider({ defaultKms: 'local' }) },
        store: new MemoryDIDStore(),
      }),
      new DIDResolverPlugin({ resolver: new Resolver(getResolver()) }),
    ],
  });
  const identifier = await agent.didManagerCreate({
    provider: 'did:key',
    options: { key: { privateKeyHex: toHex(privateKey), type: 'Ed25519' } },
  });
  return { agent, did: identifier.did, privateKey };
}

export async function createSelectiveIngredientPresentation(
  holder: HolderMessagingAgent,
  credential: string,
  input: {
    audience: string;
    claims: string[];
    nonce: string;
    context?: { requestId: string; purpose: string; batchId: string; expiresAt: number };
  },
) {
  const signer = EdDSASigner(holder.privateKey);
  const instance = new SDJwtInstance<Record<string, unknown>>({
    hashAlg: 'sha-256',
    hasher: async (data, algorithm) => {
      if (algorithm !== 'sha-256') throw new Error(`Unsupported disclosure hash: ${algorithm}`);
      const bytes =
        typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
      return new Uint8Array(await crypto.subtle.digest('SHA-256', owned(bytes)));
    },
    kbSignAlg: 'EdDSA',
    kbSigner: async (data) => {
      const signature = await signer(data);
      if (typeof signature !== 'string') throw new Error('Unexpected holder signature format.');
      return signature;
    },
  });
  return instance.present(
    credential,
    Object.fromEntries(input.claims.map((claim) => [claim, true])),
    {
      kb: {
        payload: {
          aud: input.audience,
          iat: Math.floor(Date.now() / 1_000),
          nonce: input.nonce,
          ...(input.context
            ? {
                requestId: input.context.requestId,
                purpose: input.context.purpose,
                batchId: input.context.batchId,
                exp: input.context.expiresAt,
              }
            : {}),
        },
      },
    },
  );
}
export async function readSelectiveIngredientClaims(credential: string) {
  const instance = new SDJwtInstance<Record<string, unknown>>({
    hashAlg: 'sha-256',
    hasher: async (data, algorithm) => {
      if (algorithm !== 'sha-256') throw new Error(`Unsupported disclosure hash: ${algorithm}`);
      const bytes =
        typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
      return new Uint8Array(await crypto.subtle.digest('SHA-256', owned(bytes)));
    },
  });
  return instance.getClaims(credential);
}
export const createSelectiveCompanyIdentityPresentation = createSelectiveIngredientPresentation;

function owned(value: Uint8Array) {
  return Uint8Array.from(value).buffer;
}

function toHex(bytes: Uint8Array) {
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
}
