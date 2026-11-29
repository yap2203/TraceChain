import { createHash } from 'node:crypto';
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export interface FilebaseUploadConfiguration {
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

export class FilebaseUploadError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** S3 authentication to Filebase's IPFS tier; never return an S3 key/ETag as a CID. */
export async function uploadFilebaseEnvelope(
  serializedEnvelope: string,
  configuration: FilebaseUploadConfiguration,
  suppliedClient?: S3Client,
) {
  const client =
    suppliedClient ??
    new S3Client({
      endpoint: 'https://s3.filebase.com',
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: {
        accessKeyId: configuration.accessKeyId,
        secretAccessKey: configuration.secretAccessKey,
      },
      maxAttempts: 1,
      // Avoid SDK-added optional checksum trailers unsupported by some compatible services.
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
  // Opaque, content-derived name; no company, credential ID or document name in S3 keys.
  const key = `tracechain/${createHash('sha256').update(serializedEnvelope).digest('hex')}.encrypted.json`;
  const signal = AbortSignal.timeout(60_000);
  try {
    let cid: string | undefined;
    const command = new PutObjectCommand({
      Bucket: configuration.bucket,
      Key: key,
      Body: Buffer.from(serializedEnvelope),
      ContentType: 'application/json',
    });
    // SDK PutObjectOutput does not expose custom metadata headers. Capture the real
    // upload response before deserialization so the normal path needs no extra HEAD.
    command.middlewareStack.add(
      (next) => async (args) => {
        const result = await next(args);
        cid = (result.response as { headers?: Record<string, string> })?.headers?.[
          'x-amz-meta-cid'
        ];
        return result;
      },
      { step: 'deserialize', name: 'tracechainFilebaseCid', priority: 'low' },
    );
    await client.send(command, { abortSignal: signal });
    if (!cid) {
      const metadata = await client.send(
        new HeadObjectCommand({ Bucket: configuration.bucket, Key: key }),
        { abortSignal: signal },
      );
      cid = metadata.Metadata?.cid;
    }
    if (!cid || !/^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{20,})$/.test(cid))
      throw new FilebaseUploadError(
        'FILEBASE_IPFS_CID_MISSING',
        'Filebase did not return a valid IPFS CID. Check that the selected bucket is IPFS-backed.',
      );
    return cid;
  } catch (error) {
    if (error instanceof FilebaseUploadError) throw error;
    const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata
      ?.httpStatusCode;
    if (status === 401 || status === 403)
      throw new FilebaseUploadError(
        'FILEBASE_ACCESS_DENIED',
        'Filebase rejected the backend access keys or bucket access.',
      );
    if (status === 429 || status === 402)
      throw new FilebaseUploadError(
        'FILEBASE_UPLOAD_LIMITED',
        'Filebase upload allowance is temporarily unavailable. Check the account limits before retrying.',
      );
    throw new FilebaseUploadError(
      'FILEBASE_UPLOAD_UNAVAILABLE',
      'Filebase IPFS upload or CID lookup failed. Check storage availability before retrying.',
    );
  } finally {
    client.destroy();
  }
}
