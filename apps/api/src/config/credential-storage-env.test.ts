import { expect, it } from 'vitest';
import {
  loadCredentialStorageEnvironment,
  loadCredentialStoragePublicEnvironment,
} from './credential-storage-env.js';

const filebase = {
  IPFS_UPLOAD_PROVIDER: 'filebase',
  FILEBASE_ACCESS_KEY_ID: 'fixture-access',
  FILEBASE_SECRET_ACCESS_KEY: 'fixture-secret',
  FILEBASE_IPFS_BUCKET: 'tracechain-ipfs',
};
it('keeps the existing pinning API configuration as the default', () => {
  const config = loadCredentialStoragePublicEnvironment({
    IPFS_PINNING_API_URL: 'https://pin.invalid/upload',
    IPFS_PINNING_TOKEN: 'fixture-token',
  });
  expect(config).toMatchObject({
    pinningApiUrl: 'https://pin.invalid/upload',
    pinningToken: 'fixture-token',
    gatewayUrl: 'https://gateway.pinata.cloud/ipfs',
    filebase: undefined,
  });
});
it('selects Filebase access keys without requiring a pinning or temporary RPC token', () => {
  const config = loadCredentialStorageEnvironment({
    ...filebase,
    IPFS_ENCRYPTION_KEY: 'ab'.repeat(32),
  });
  expect(config.filebase).toEqual({
    accessKeyId: 'fixture-access',
    secretAccessKey: 'fixture-secret',
    bucket: 'tracechain-ipfs',
  });
  expect(config.gatewayUrl).toBe('https://ipfs.filebase.io/ipfs');
  expect(config.encryptionKey.equals(Buffer.from('ab'.repeat(32), 'hex'))).toBe(true);
  expect(config.pinningToken).toBe('');
});
it('honors an explicitly selected retrieval gateway independently of the upload provider', () => {
  const config = loadCredentialStoragePublicEnvironment({
    ...filebase,
    IPFS_GATEWAY_URL: 'https://gateway.example.invalid/ipfs',
  });
  expect(config.gatewayUrl).toBe('https://gateway.example.invalid/ipfs');
});
it.each(['FILEBASE_ACCESS_KEY_ID', 'FILEBASE_SECRET_ACCESS_KEY', 'FILEBASE_IPFS_BUCKET'])(
  'rejects missing Filebase %s without falling back to another upload provider',
  (field) => {
    expect(() =>
      loadCredentialStoragePublicEnvironment({ ...filebase, [field]: undefined }),
    ).toThrow();
  },
);
it('rejects an unsupported provider, invalid bucket, or missing original encryption key', () => {
  expect(() => loadCredentialStoragePublicEnvironment({ IPFS_UPLOAD_PROVIDER: 's3' })).toThrow();
  expect(() =>
    loadCredentialStoragePublicEnvironment({
      ...filebase,
      FILEBASE_IPFS_BUCKET: '../wrong-bucket',
    }),
  ).toThrow();
  expect(() => loadCredentialStorageEnvironment(filebase)).toThrow();
});
