import { dataFile } from './data-directory.js';

import { z } from 'zod';

import './load-env.js';

const storageSchema = z.discriminatedUnion('IPFS_UPLOAD_PROVIDER', [
  z.object({
    IPFS_UPLOAD_PROVIDER: z.literal('pinning-api'),
    IPFS_PINNING_API_URL: z.string().url(),
    IPFS_PINNING_TOKEN: z.string().min(1),
    IPFS_GATEWAY_URL: z.string().url().default('https://gateway.pinata.cloud/ipfs'),
  }),
  z.object({
    IPFS_UPLOAD_PROVIDER: z.literal('filebase'),
    FILEBASE_ACCESS_KEY_ID: z.string().trim().min(1),
    FILEBASE_SECRET_ACCESS_KEY: z.string().trim().min(1),
    FILEBASE_IPFS_BUCKET: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, 'A valid Filebase IPFS bucket name is required'),
    IPFS_GATEWAY_URL: z.string().url().default('https://ipfs.filebase.io/ipfs'),
  }),
]);

export function loadCredentialStoragePaths() {
  return {
    ingredientWorkflowStorePath: dataFile('issuance/ingredient-batches.json'),
    productionWorkflowStorePath: dataFile('issuance/production-flow.json'),
    workflowStorePath: dataFile('issuance/company-role.json'),
  };
}

// Backend configuration only: despite the historical name, this contains upload secrets.
export function loadCredentialStoragePublicEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
) {
  const parsed = storageSchema.parse({
    ...environment,
    IPFS_UPLOAD_PROVIDER: environment.IPFS_UPLOAD_PROVIDER ?? 'pinning-api',
  });
  return {
    pinningApiUrl: parsed.IPFS_UPLOAD_PROVIDER === 'pinning-api' ? parsed.IPFS_PINNING_API_URL : '',
    pinningToken: parsed.IPFS_UPLOAD_PROVIDER === 'pinning-api' ? parsed.IPFS_PINNING_TOKEN : '',
    filebase:
      parsed.IPFS_UPLOAD_PROVIDER === 'filebase'
        ? {
            accessKeyId: parsed.FILEBASE_ACCESS_KEY_ID,
            secretAccessKey: parsed.FILEBASE_SECRET_ACCESS_KEY,
            bucket: parsed.FILEBASE_IPFS_BUCKET,
          }
        : undefined,
    gatewayUrl: parsed.IPFS_GATEWAY_URL,
    ...loadCredentialStoragePaths(),
  };
}

export function loadCredentialStorageEnvironment(environment: NodeJS.ProcessEnv = process.env) {
  const key = z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'IPFS_ENCRYPTION_KEY must be a 32-byte hexadecimal key')
    .parse(environment.IPFS_ENCRYPTION_KEY);
  return {
    encryptionKey: Buffer.from(key, 'hex'),
    ...loadCredentialStoragePublicEnvironment(environment),
  };
}
