import { SDJwtInstance } from '@sd-jwt/core';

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

function owned(value: Uint8Array) {
  return Uint8Array.from(value).buffer;
}
