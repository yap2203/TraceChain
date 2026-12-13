import {
  certificationUploadSchema,
  decodeCertificationFile,
  validateCertificationStructure,
} from './certification-documents.js';
import {
  ingredientDetailClaims,
  visibleIngredientClaims,
  type CertificationDocument,
  CredentialStatusCode,
  CredentialTypeCode,
} from '@tracechain/shared';
import { createHash, randomUUID } from 'node:crypto';
import { withDisplayReadScope } from '../blockchain/display-read-cache.js';

import {
  canonicalIngredientMetadata,
  walletAddressToDid,
  createOrGetSupplierIssuerDid,
  findSupplierIssuerDid,
  ingredientCredentialSchema,
  issueIngredientSdJwt,
  readIngredientSdJwtClaims,
  verifyIngredientCredential,
  verifyIssuedIngredientSdJwt,
  type TraceChainAgent,
} from '@tracechain/ssi';
import { CompanyRole } from '@tracechain/shared';
import { decodeBytes32String, getAddress, id } from 'ethers';

import { assertAuthorizationAvailable, type AuthService } from '../auth/auth.service.js';
import type { CredentialContentStore } from '../ssi/encrypted-credential.store.js';
import type { TraceChainAgentProvider } from '../ssi/ssi.service.js';
import type { IngredientBatchGateway } from './ingredient-batch.gateway.js';
import { JsonCacheCorruptionError, JsonCacheStorageError } from '../storage/json-cache.js';
import { onEventIndexUpdate } from '../blockchain/contract-events.js';
import { DisplaySnapshots } from '../orders/display-snapshots.js';
import type {
  IngredientBatchWorkflowRecord,
  IngredientBatchWorkflowRepository,
} from './ingredient-batch.repository.js';
import type { IngredientBatchRequest } from './ingredient-batch.schema.js';

export class IngredientBatchApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

interface Dependencies {
  batchContext?: () => Promise<{
    ecosystemId: string;
    chainId: number;
    credentialRegistry: string;
    batchRegistry: string;
  }>;
  agentProvider: TraceChainAgentProvider;
  authService: AuthService;
  clock?: () => Date;
  contentStore: CredentialContentStore;
  gateway: IngredientBatchGateway;
  repository: IngredientBatchWorkflowRepository;
  messagingIdentityResolver?: {
    findIdentityByWallet(wallet: string): Promise<{ did: string } | undefined>;
  };
}

export class IngredientBatchService {
  configureBatchContext(context: NonNullable<Dependencies['batchContext']>) {
    this.dependencies.batchContext = context;
  }
  private readonly clock: () => Date;
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly listSnapshots = new DisplaySnapshots<Array<Record<string, unknown>>>();

  constructor(private readonly dependencies: Dependencies) {
    this.clock = dependencies.clock ?? (() => new Date());
    onEventIndexUpdate((update) => {
      if (update.kind === 'scan' || update.kind === 'reset') this.listSnapshots.invalidate();
    });
  }

  async requireSupplierDocumentAccess(sessionId: string | undefined) {
    const session = await this.requireSupplier(sessionId);
    const supplierWallet = getAddress(session.address);
    await this.requireChainAuthorization(
      supplierWallet,
      session.onChainAuthorization!.credentialHash!,
    );
    return { supplierWallet };
  }

  async prepare(
    sessionId: string | undefined,
    input: IngredientBatchRequest,
  ): Promise<Awaited<ReturnType<IngredientBatchService['workflowResponse']>>> {
    const key = id(input.batchReference);
    const previous = this.pending.get(key);
    if (previous) {
      await previous;
      return this.prepare(sessionId, input);
    }
    const operation = this.prepareOnce(sessionId, input);
    this.pending.set(key, operation);
    try {
      return await operation;
    } finally {
      if (this.pending.get(key) === operation) this.pending.delete(key);
    }
  }
  private async prepareOnce(sessionId: string | undefined, input: IngredientBatchRequest) {
    const { supplierWallet } = await this.requireSupplierDocumentAccess(sessionId);

    await this.verifyAttachments(input, supplierWallet);
    const normalized = this.issueInput(input, supplierWallet);
    const batchId = id(input.batchReference);
    const credentialMetadata = canonicalIngredientMetadata(normalized);
    // Listing copy belongs to encrypted catalogue metadata, never to credential claims.
    const canonicalMetadata =
      input.description === undefined
        ? credentialMetadata
        : JSON.stringify({ ...JSON.parse(credentialMetadata), description: input.description });
    const metadataHash = `0x${createHash('sha256').update(canonicalMetadata).digest('hex')}`;
    // Nothing is persisted until a transaction for it is confirmed: the chain decides the stage.
    const batch = await this.safeGateway(() => this.dependencies.gateway.getBatch(batchId));
    if (batch && getAddress(batch.supplier) !== supplierWallet) throw heldByAnotherCompany();
    let credentialId = batch?.credentialId ?? id(`urn:tracechain:ingredient:${batchId}`);
    let credential = await this.safeGateway(() =>
      this.dependencies.gateway.getCredential(credentialId),
    );
    let localUnavailable = false;
    const local = await this.dependencies.repository.find(batchId).catch((error: unknown) => {
      if (!batch && !credential) throw error;
      localUnavailable = true;
      return undefined;
    });
    // Drafts from older versions used a random credential ID; resume them if it was confirmed.
    if (!credential && !batch && local && (await this.isConfirmed(local))) {
      credentialId = local.credentialId;
      credential = await this.safeGateway(() =>
        this.dependencies.gateway.getCredential(credentialId),
      );
    }
    const agent = await this.dependencies.agentProvider();

    if (!credential) {
      if (batch)
        throw new IngredientBatchApiError(
          'CREDENTIAL_RECORD_MISMATCH',
          'The credential for this registered batch could not be found. Contact your administrator.',
          409,
        );
      const draft = await this.createWorkflow(
        agent,
        normalized,
        batchId,
        metadataHash,
        canonicalMetadata,
      );
      return this.workflowResponse(draft, null, null);
    }

    if (
      getAddress(credential.issuer) !== supplierWallet ||
      getAddress(credential.subject) !== supplierWallet
    )
      throw heldByAnotherCompany();
    if (
      !batch &&
      (credential.status !== CredentialStatusCode.ACTIVE ||
        credential.expiresAt <= Math.floor(this.clock().getTime() / 1_000))
    )
      throw new IngredientBatchApiError(
        'CREDENTIAL_RECORD_MISMATCH',
        'The blockchain credential for this batch reference is no longer active. Use a different batch reference.',
        409,
      );

    const record = await this.recordFromChain(agent, normalized, batchId, credentialId, credential);
    await this.requireMatchingWorkflow(
      record,
      canonicalMetadata,
      metadataHash,
      batch
        ? 'This batch is already registered with different details. Find it in My ingredients, or use a different batch reference.'
        : 'This batch reference is already held on the blockchain. Enter the original details to resume, or use a different batch reference.',
    );
    await this.verifyStoredCredential(agent, record);
    const response = this.workflowResponse(record, batch, credential);
    if (!localUnavailable && (!local || !isAnchored(local, credential)))
      await this.dependencies.repository.save(record, local?.credentialId);
    return response;
  }

  /** Rebuilds the record from the envelope the confirmed credential points to. */
  private async recordFromChain(
    agent: TraceChainAgent,
    input: ReturnType<IngredientBatchService['issueInput']>,
    batchId: string,
    credentialId: string,
    credential: ChainCredential,
  ): Promise<IngredientBatchWorkflowRecord> {
    let encryptedPayload;
    let envelope: { metadata?: Record<string, unknown>; sdJwt?: string };
    try {
      const store = this.dependencies.contentStore;
      encryptedPayload = await store.retrieveEnvelope!(credential.encryptedCid);
      envelope = JSON.parse(await store.decrypt(encryptedPayload));
    } catch {
      await this.dependencies.contentStore.invalidateEnvelope?.(credential.encryptedCid);
      throw new IngredientBatchApiError(
        'ENCRYPTED_STORAGE_UNAVAILABLE',
        'Your confirmed credential could not be downloaded yet. Wait a moment, then retry with the same details.',
        503,
      );
    }
    const issuer = await findSupplierIssuerDid(agent, input.supplierWallet);
    const claims =
      envelope.sdJwt && envelope.metadata
        ? ((await readIngredientSdJwtClaims(envelope.sdJwt)) as Record<string, unknown>)
        : undefined;
    const holder = (claims?.cnf as { wallet?: string } | undefined)?.wallet;
    if (
      !issuer ||
      !claims ||
      claims.batchId !== batchId ||
      !holder ||
      getAddress(holder) !== input.supplierWallet
    )
      throw new IngredientBatchApiError(
        'PERSISTED_CREDENTIAL_INVALID',
        'The confirmed credential for this batch reference cannot be verified here. Contact your administrator or use a different batch reference.',
        409,
      );
    return {
      batchId,
      operationId: input.operationId,
      certificationDocumentIds: certificationDocuments(envelope.metadata!).map((file) => file.id),
      ...(input.price !== undefined
        ? { price: input.price, currency: input.currency, priceBasis: input.priceBasis }
        : {}),
      credentialFormat: 'SD_JWT_VC',
      credentialHash: credential.credentialHash,
      credentialId,
      encryptedCid: credential.encryptedCid,
      ...(this.dependencies.contentStore.retrieveAndDecrypt ? {} : { encryptedPayload }),
      expiresAt: credential.expiresAt,
      holderDid: walletAddressToDid(input.supplierWallet),
      issuerDid: issuer,
      metadataHash: `0x${createHash('sha256').update(JSON.stringify(envelope.metadata)).digest('hex')}`,
      producedAt: Math.floor(input.productionDate.getTime() / 1_000),
      quantity: input.quantity,
      supplierWallet: input.supplierWallet,
      unit: input.unit,
    };
  }

  async uploadCertificationDocument(
    sessionId: string | undefined,
    raw: unknown,
  ): Promise<CertificationDocument> {
    const file = certificationUploadSchema.parse(raw),
      key = 'file:' + file.id;
    const previous = this.pending.get(key);
    if (previous) {
      await previous;
      return this.uploadCertificationDocument(sessionId, raw);
    }
    const operation = this.uploadDocumentOnce(sessionId, raw);
    this.pending.set(key, operation);
    try {
      return await operation;
    } finally {
      if (this.pending.get(key) === operation) this.pending.delete(key);
    }
  }
  private async uploadDocumentOnce(sessionId: string | undefined, raw: unknown) {
    const { supplierWallet } = await this.requireSupplierDocumentAccess(sessionId);
    const file = certificationUploadSchema.parse(raw),
      repo = this.dependencies.repository;
    if (!repo.findAttachment || !repo.saveAttachment)
      throw new IngredientBatchApiError(
        'DOCUMENT_STORAGE_UNAVAILABLE',
        'Document storage is not available.',
        503,
      );
    const { bytes, sha256 } = decodeCertificationFile(file);
    const old = await repo.findAttachment(file.id);
    if (!old)
      try {
        await validateCertificationStructure(bytes, file.mimeType);
      } catch {
        throw new IngredientBatchApiError(
          'DOCUMENT_INVALID',
          'The document could not be parsed safely. Use a readable PDF within the project page limit, PNG or JPEG.',
          400,
        );
      }
    if (
      old &&
      (old.supplierWallet !== supplierWallet ||
        old.operationId !== file.operationId ||
        old.certificationId !== file.certificationId ||
        old.sha256 !== sha256)
    )
      throw new IngredientBatchApiError(
        'DOCUMENT_CONFLICT',
        'This document ID is already bound to different content.',
        409,
      );
    const stored =
      old ??
      (await (async () => {
        const encrypted = await this.dependencies.contentStore
          .encryptAndStore(JSON.stringify(file), file.id)
          .catch((error) => {
            throw new IngredientBatchApiError(
              'DOCUMENT_STORAGE_UNAVAILABLE',
              'Encrypted document upload failed. Retry this file; no credential was issued.',
              503,
            );
          });
        const record = {
          id: file.id,
          operationId: file.operationId,
          certificationId: file.certificationId,
          supplierWallet,
          sha256,
          cid: encrypted.cid,
          ...(this.dependencies.contentStore.retrieveAndDecrypt
            ? {}
            : { payload: encrypted.payload }),
        };
        await repo.saveAttachment!(record);
        return record;
      })());
    return {
      id: file.id,
      fileName: file.fileName,
      mimeType: file.mimeType,
      size: bytes.length,
      sha256,
      cid: stored.cid,
    };
  }
  private async verifyAttachments(input: IngredientBatchRequest, wallet: string) {
    for (const entry of input.certificationEntries ?? [])
      for (const file of entry.documents) {
        let stored: Awaited<
          ReturnType<NonNullable<IngredientBatchWorkflowRepository['findAttachment']>>
        >;
        try {
          stored = await this.dependencies.repository.findAttachment?.(file.id);
        } catch (error) {
          if (
            !(
              error instanceof JsonCacheCorruptionError || error instanceof JsonCacheStorageError
            ) ||
            !file.cid ||
            !this.dependencies.contentStore.retrieveAndDecrypt
          )
            throw error;
        }
        let original: any;
        if (stored) {
          if (
            stored.supplierWallet !== wallet ||
            stored.operationId !== input.operationId ||
            stored.certificationId !== entry.id ||
            stored.sha256 !== file.sha256 ||
            stored.cid !== file.cid
          )
            throw new IngredientBatchApiError(
              'DOCUMENT_BINDING_MISMATCH',
              'Upload each certification document for this exact entry and operation before issuing.',
              409,
            );
          original = JSON.parse(
            stored.payload
              ? await this.dependencies.contentStore.decrypt(stored.payload)
              : await this.dependencies.contentStore.retrieveAndDecrypt!(stored.cid),
          );
        } else {
          if (!file.cid || !this.dependencies.contentStore.retrieveAndDecrypt)
            throw new IngredientBatchApiError(
              'DOCUMENT_BINDING_MISMATCH',
              'Upload each certification document for this exact entry and operation before issuing.',
              409,
            );
          try {
            original = JSON.parse(
              await this.dependencies.contentStore.retrieveAndDecrypt(file.cid),
            );
          } catch {
            throw new IngredientBatchApiError(
              'DOCUMENT_BINDING_MISMATCH',
              'Upload each certification document for this exact entry and operation before issuing.',
              409,
            );
          }
          if (
            original?.id !== file.id ||
            original?.operationId !== input.operationId ||
            original?.certificationId !== entry.id
          )
            throw new IngredientBatchApiError(
              'DOCUMENT_BINDING_MISMATCH',
              'Upload each certification document for this exact entry and operation before issuing.',
              409,
            );
        }
        if (
          decodeCertificationFile(original).sha256 !== file.sha256 ||
          original.fileName !== file.fileName ||
          original.mimeType !== file.mimeType ||
          Buffer.from(original.data, 'base64').length !== file.size
        )
          throw new IngredientBatchApiError(
            'DOCUMENT_HASH_MISMATCH',
            'The document reference does not match its stored content.',
            409,
          );
      }
  }
  async certificationDocument(sessionId: string | undefined, batchId: string, documentId: string) {
    const { supplierWallet } = await this.requireSupplierDocumentAccess(sessionId);
    const chainBatch = await this.safeGateway(() => this.dependencies.gateway.getBatch(batchId));
    if (!chainBatch || getAddress(chainBatch.supplier) !== supplierWallet)
      throw new IngredientBatchApiError(
        'DOCUMENT_ACCESS_DENIED',
        'This certification document is not available to your company.',
        403,
      );
    let value: {
      data: string;
      fileName: string;
      id: string;
      mimeType: CertificationDocument['mimeType'];
    };
    let expected!: CertificationDocument;
    try {
      if (!this.dependencies.contentStore.retrieveAndDecrypt)
        throw new Error('Remote encrypted content retrieval is unavailable.');
      const envelope = JSON.parse(
        await this.dependencies.contentStore.retrieveAndDecrypt(chainBatch.encryptedCid),
      ) as { metadata?: Record<string, unknown> };
      const metadata = envelope.metadata ?? {};
      const metadataHash = `0x${createHash('sha256')
        .update(JSON.stringify(metadata))
        .digest('hex')}`;
      if (metadataHash.toLowerCase() !== chainBatch.metadataHash.toLowerCase())
        throw new IngredientBatchApiError(
          'DOCUMENT_HASH_MISMATCH',
          'The ingredient metadata does not match its blockchain hash.',
          409,
        );
      if (
        typeof metadata.batchId !== 'string' ||
        id(metadata.batchId).toLowerCase() !== batchId.toLowerCase()
      )
        throw new IngredientBatchApiError(
          'DOCUMENT_HASH_MISMATCH',
          'The ingredient metadata belongs to a different batch.',
          409,
        );
      const remoteDocument = certificationDocuments(metadata).find(
        (document) => document.id === documentId,
      );
      if (!remoteDocument)
        throw new IngredientBatchApiError(
          'DOCUMENT_ACCESS_DENIED',
          'This certification document is not available to your company.',
          403,
        );
      expected = remoteDocument;
      value = certificationUploadSchema.parse(
        JSON.parse(await this.dependencies.contentStore.retrieveAndDecrypt(expected.cid)),
      );
    } catch (error) {
      if (error instanceof IngredientBatchApiError) throw error;
      throw new IngredientBatchApiError(
        'DOCUMENT_RETRIEVAL_UNAVAILABLE',
        'The encrypted document is temporarily unavailable. Retry when the service is restored.',
        503,
      );
    }
    let actualHash;
    try {
      actualHash = decodeCertificationFile(value).sha256;
    } catch {
      actualHash = 'invalid';
    }
    if (
      actualHash !== expected.sha256 ||
      value.id !== documentId ||
      value.fileName !== expected.fileName ||
      value.mimeType !== expected.mimeType ||
      Buffer.from(String(value.data ?? ''), 'base64').length !== expected.size
    )
      throw new IngredientBatchApiError(
        'DOCUMENT_HASH_MISMATCH',
        'Document integrity check failed.',
        409,
      );
    return { fileName: value.fileName, mimeType: value.mimeType, data: value.data };
  }
  async drafts(sessionId: string | undefined) {
    const { supplierWallet } = await this.requireSupplierDocumentAccess(sessionId);
    let localUnavailable = false;
    const [credentialIds, cachedRecords] = await Promise.all([
      this.safeGateway(() => this.dependencies.gateway.listIngredientCredentialIds(supplierWallet)),
      this.dependencies.repository.listForSupplier(supplierWallet).catch((error: unknown) => {
        if (error instanceof JsonCacheCorruptionError || error instanceof JsonCacheStorageError) {
          localUnavailable = true;
          return [];
        }
        throw error;
      }),
    ]);
    const cachedById = new Map(
      cachedRecords.map((record) => [record.credentialId.toLowerCase(), record]),
    );
    const agent = await this.dependencies.agentProvider();
    const workflows = [];
    for (let start = 0; start < credentialIds.length; start += 8) {
      const page = await Promise.all(
        credentialIds.slice(start, start + 8).map(async (credentialId) => {
          const credential = await this.safeGateway(() =>
            this.dependencies.gateway.getCredential(credentialId),
          );
          if (
            !credential ||
            credential.status !== CredentialStatusCode.ACTIVE ||
            credential.credentialType !== CredentialTypeCode.INGREDIENT ||
            credential.expiresAt <= Math.floor(this.clock().getTime() / 1_000) ||
            getAddress(credential.subject) !== supplierWallet ||
            getAddress(credential.issuer) !== supplierWallet
          )
            return undefined;
          const recovered = await this.recoverConfirmedDraft(
            agent,
            credentialId,
            credential,
            supplierWallet,
            cachedById.get(credentialId.toLowerCase()),
            localUnavailable,
          );
          if (!recovered) return undefined;
          const {
            batchId,
            supplierWallet: _wallet,
            ...metadata
          } = visibleIngredientClaims(recovered.metadata);
          return {
            batchId: recovered.record.batchId,
            input: {
              ...metadata,
              batchReference: batchId,
              ...(recovered.record.operationId
                ? { operationId: recovered.record.operationId }
                : {}),
            },
          };
        }),
      );
      workflows.push(...page.filter((workflow) => workflow !== undefined));
    }
    return { workflows };
  }

  private async recoverConfirmedDraft(
    agent: TraceChainAgent,
    credentialId: string,
    credential: ChainCredential,
    supplierWallet: string,
    cachedRecord: IngredientBatchWorkflowRecord | undefined,
    localUnavailable = false,
  ) {
    const store = this.dependencies.contentStore;
    let encryptedPayload;
    let envelope: {
      credential?: unknown;
      credentialFormat?: unknown;
      metadata?: unknown;
      sdJwt?: unknown;
    };
    try {
      if (!store.retrieveEnvelope)
        throw new Error('Remote encrypted content retrieval is unavailable.');
      encryptedPayload = await store.retrieveEnvelope(credential.encryptedCid);
      envelope = JSON.parse(await store.decrypt(encryptedPayload));
    } catch (error) {
      await store.invalidateEnvelope?.(credential.encryptedCid);
      throw new IngredientBatchApiError(
        'ENCRYPTED_STORAGE_UNAVAILABLE',
        'A confirmed ingredient credential could not be downloaded yet. Retry shortly.',
        503,
      );
    }

    const issuerDid = await findSupplierIssuerDid(agent, supplierWallet);
    if (!issuerDid)
      throw new IngredientBatchApiError(
        'PERSISTED_CREDENTIAL_INVALID',
        'A confirmed ingredient credential has no trusted Supplier issuer here.',
        409,
      );

    let metadata: Record<string, unknown> | undefined;
    let signedClaims: Record<string, unknown>;
    let credentialFormat: 'JWT_VC' | 'SD_JWT_VC';
    if (typeof envelope.sdJwt === 'string') {
      credentialFormat = 'SD_JWT_VC';
      signedClaims = (await readIngredientSdJwtClaims(envelope.sdJwt)) as Record<string, unknown>;
      await verifyIssuedIngredientSdJwt(agent, envelope.sdJwt, {
        issuerDid,
        now: Math.floor(this.clock().getTime() / 1_000),
        supplierWallet,
      });
      const hash = '0x' + createHash('sha256').update(envelope.sdJwt).digest('hex');
      if (hash.toLowerCase() !== credential.credentialHash.toLowerCase())
        throw persistedCredentialInvalid();
      metadata = asRecord(envelope.metadata);
    } else {
      credentialFormat = 'JWT_VC';
      const legacyCredential = ingredientCredentialSchema.parse(envelope.credential);
      const verification = await verifyIngredientCredential(
        agent,
        legacyCredential,
        supplierWallet,
        issuerDid,
        this.clock(),
      );
      if (
        !verification.verified ||
        ('0x' + verification.credentialHash).toLowerCase() !==
          credential.credentialHash.toLowerCase()
      )
        throw persistedCredentialInvalid();
      signedClaims = legacyCredential.credentialSubject as unknown as Record<string, unknown>;
      metadata = asRecord(envelope.metadata) ?? signedClaims;
    }

    const reference = metadata && stringValue(metadata.batchId);
    const visible = metadata ? visibleIngredientClaims(metadata) : undefined;
    if (
      !metadata ||
      !reference ||
      !visible ||
      signedClaims.supplierWallet?.toString().toLowerCase() !== supplierWallet.toLowerCase() ||
      signedClaims.ingredientName !== visible.ingredientName ||
      signedClaims.category !== visible.category ||
      signedClaims.quantity !== visible.quantity ||
      signedClaims.unit !== visible.unit ||
      (signedClaims.productionDate !== undefined &&
        signedClaims.productionDate !== visible.productionDate) ||
      (signedClaims.expiryDate !== undefined && signedClaims.expiryDate !== visible.expiryDate)
    )
      throw persistedCredentialInvalid();

    const batchId = id(reference);
    if (credentialFormat === 'SD_JWT_VC') {
      const namedCredential = stringValue(signedClaims.credentialId);
      const holder = asRecord(signedClaims.cnf)?.wallet;
      if (
        signedClaims.batchId?.toString().toLowerCase() !== batchId.toLowerCase() ||
        signedClaims.batchReference !== reference ||
        !namedCredential ||
        id(namedCredential).toLowerCase() !== credentialId.toLowerCase() ||
        typeof holder !== 'string' ||
        getAddress(holder) !== supplierWallet
      )
        throw persistedCredentialInvalid();
    }

    if (await this.safeGateway(() => this.dependencies.gateway.getBatch(batchId))) return undefined;

    const producedAt = Math.floor(new Date(stringValue(visible.productionDate)).getTime() / 1_000);
    const quantity = stringValue(visible.quantity);
    const unit = stringValue(visible.unit);
    if (!Number.isFinite(producedAt) || !quantity || !unit) throw persistedCredentialInvalid();
    const operationId = stringValue(metadata.operationId) || undefined;
    const record: IngredientBatchWorkflowRecord = {
      ...(operationId ? { operationId } : {}),
      certificationDocumentIds: certificationDocuments(metadata).map((file) => file.id),
      ...(typeof metadata.price === 'string'
        ? {
            price: metadata.price,
            currency: stringValue(metadata.currency) || undefined,
            priceBasis: stringValue(metadata.priceBasis) || undefined,
          }
        : {}),
      batchId,
      credentialFormat,
      credentialHash: credential.credentialHash,
      credentialId,
      encryptedCid: credential.encryptedCid,
      ...(this.dependencies.contentStore.retrieveAndDecrypt ? {} : { encryptedPayload }),
      expiresAt: credential.expiresAt,
      holderDid: walletAddressToDid(supplierWallet),
      issuerDid,
      metadataHash: '0x' + createHash('sha256').update(JSON.stringify(metadata)).digest('hex'),
      producedAt,
      quantity,
      supplierWallet,
      unit,
    };
    if (!localUnavailable) {
      await this.dependencies.repository
        .save(record, cachedRecord?.credentialId)
        .catch((error: unknown) => {
          if (error instanceof JsonCacheCorruptionError || error instanceof JsonCacheStorageError)
            return;
          throw error;
        });
    }
    return { record, metadata };
  }

  async list(
    sessionId: string | undefined,
    options?: { page?: number; pageSize?: number; refresh?: boolean },
  ) {
    const { supplierWallet } = await this.requireSupplierDocumentAccess(sessionId);
    return withDisplayReadScope(async () => {
      const paginated = options?.page !== undefined || options?.pageSize !== undefined;
      if (!paginated) {
        const snapshot = await this.listSnapshots.get(
          supplierWallet.toLowerCase(),
          () => this.loadAllBatches(supplierWallet),
          Boolean(options?.refresh),
        );
        return { batches: snapshot.value };
      }
      const allBatchIds = await this.safeGateway(() =>
        this.dependencies.gateway.listBatchIds(supplierWallet),
      );
      const pageSize = Math.min(100, Math.max(1, options?.pageSize ?? 25));
      const page = Math.min(
        Math.max(1, options?.page ?? 1),
        Math.max(1, Math.ceil(allBatchIds.length / pageSize)),
      );
      const slicedIds = [...allBatchIds].reverse().slice((page - 1) * pageSize, page * pageSize);
      const batches = await this.loadBatchesByIds(supplierWallet, slicedIds);
      return {
        batches,
        pagination: { page, pageSize, total: allBatchIds.length },
      };
    }, Boolean(options?.refresh));
  }

  /** One list entry, read from the batch record itself, so it needs no event index. */
  async get(sessionId: string | undefined, batchId: string) {
    const { supplierWallet } = await this.requireSupplierDocumentAccess(sessionId);
    const [batch] = await this.loadBatchesByIds(supplierWallet, [batchId]);
    if (!batch)
      throw new IngredientBatchApiError(
        'BATCH_NOT_FOUND',
        'This batch is not available to your company. Refresh your batches.',
        404,
      );
    return { batch };
  }

  private async loadAllBatches(supplierWallet: string) {
    const batchIds = await this.safeGateway(() =>
      this.dependencies.gateway.listBatchIds(supplierWallet),
    );
    return this.loadBatchesByIds(supplierWallet, batchIds);
  }

  private async loadBatchesByIds(supplierWallet: string, batchIds: readonly string[]) {
    const pages = [];
    for (let start = 0; start < batchIds.length; start += 8) {
      pages.push(
        await Promise.all(
          batchIds.slice(start, start + 8).map(async (batchId) => {
            const batch = await this.safeGateway(() => this.dependencies.gateway.getBatch(batchId));
            if (!batch || getAddress(batch.supplier) !== supplierWallet) return null;
            let metadata: Record<string, unknown> = {};
            try {
              if (!this.dependencies.contentStore.retrieveAndDecrypt)
                throw new Error('Remote encrypted content retrieval is unavailable.');
              const serialized = await this.dependencies.contentStore.retrieveAndDecrypt(
                batch.encryptedCid,
              );
              if (serialized) {
                const envelope = JSON.parse(serialized) as { metadata?: Record<string, unknown> };
                const privateMetadata = envelope.metadata ?? {};
                const calculated = `0x${createHash('sha256')
                  .update(JSON.stringify(privateMetadata))
                  .digest('hex')}`;
                if (calculated.toLowerCase() !== batch.metadataHash.toLowerCase())
                  throw new IngredientBatchApiError(
                    'INGREDIENT_METADATA_INTEGRITY_MISMATCH',
                    'The encrypted ingredient metadata does not match its blockchain hash.',
                    409,
                  );
                if (
                  typeof privateMetadata.batchId !== 'string' ||
                  id(privateMetadata.batchId).toLowerCase() !== batchId.toLowerCase()
                )
                  throw new IngredientBatchApiError(
                    'INGREDIENT_METADATA_BINDING_MISMATCH',
                    'The encrypted ingredient metadata belongs to a different batch.',
                    409,
                  );
                metadata = visibleIngredientClaims(privateMetadata);
              }
            } catch (error) {
              if (error instanceof IngredientBatchApiError) throw error;
              throw new IngredientBatchApiError(
                'INGREDIENT_METADATA_UNAVAILABLE',
                'The encrypted ingredient metadata could not be downloaded or decrypted.',
                503,
              );
            }
            return {
              allergenInformation: stringValue(metadata.allergenInformation),
              availableQuantity: batch.availableQuantity,
              batchId,
              batchReference: stringValue(metadata.batchId, batchId),
              category: stringValue(metadata.category),
              certifications: Array.isArray(metadata.certifications)
                ? metadata.certifications.filter(
                    (value): value is string => typeof value === 'string',
                  )
                : [],
              credentialId: batch.credentialId,
              encryptedCid: batch.encryptedCid,
              expiresAt: batch.expiresAt,
              ingredientName: stringValue(metadata.ingredientName, 'Registered ingredient'),
              metadataHash: batch.metadataHash,
              origin: stringValue(metadata.origin),
              originDetails:
                metadata.originDetails && typeof metadata.originDetails === 'object'
                  ? metadata.originDetails
                  : undefined,
              allergen: metadata.allergen,
              certificationEntries: metadata.certificationEntries,
              producedAt: batch.producedAt,
              quantity: batch.totalQuantity,
              status: batch.status,
              supplier: batch.supplier,
              unit: decodeUnit(batch.unit),
            };
          }),
        ),
      );
    }
    return pages.flat().filter((batch) => batch !== null);
  }

  /** Records written before confirmation (older versions) are never anchored, so reads skip them. */
  private async isConfirmed(record: IngredientBatchWorkflowRecord) {
    const credential = await this.safeGateway(() =>
      this.dependencies.gateway.getCredential(record.credentialId),
    );
    return !!credential && isAnchored(record, credential);
  }

  private workflowResponse(
    record: IngredientBatchWorkflowRecord,
    batch: Awaited<ReturnType<IngredientBatchGateway['getBatch']>>,
    credential: ChainCredential | null,
  ) {
    const base = {
      batchId: record.batchId,
      credentialId: record.credentialId,
      supplierWallet: record.supplierWallet,
    };
    if (batch) {
      this.verifyBatchRecord(batch, record);
      return { ...base, state: 'COMPLETE' as const };
    }
    if (!credential) {
      return {
        ...base,
        state: 'CREDENTIAL_REGISTRATION_REQUIRED' as const,
        transaction: this.dependencies.gateway.prepareIngredientCredentialRegistration({
          credentialHash: record.credentialHash,
          credentialId: record.credentialId,
          encryptedCid: record.encryptedCid,
          expiresAt: record.expiresAt,
          supplierWallet: record.supplierWallet,
        }),
      };
    }
    this.verifyCredentialRecord(credential, record);
    return {
      ...base,
      state: 'BATCH_REGISTRATION_REQUIRED' as const,
      transaction: this.dependencies.gateway.prepareBatchRegistration({
        batchId: record.batchId,
        credentialId: record.credentialId,
        encryptedCid: record.encryptedCid,
        expiresAt: record.expiresAt,
        metadataHash: record.metadataHash,
        producedAt: record.producedAt,
        quantity: record.quantity,
        unit: record.unit,
      }),
    };
  }

  private async createWorkflow(
    agent: TraceChainAgent,
    input: ReturnType<IngredientBatchService['issueInput']>,
    batchId: string,
    metadataHash: string,
    canonicalMetadata: string,
  ) {
    const issuer = await createOrGetSupplierIssuerDid(agent, input.supplierWallet);
    const context = await this.dependencies.batchContext?.();
    const messagingIdentity = { did: walletAddressToDid(input.supplierWallet) };
    {
      const credentialUrn = `urn:tracechain:ingredient:${batchId}`;
      const sdJwt = await issueIngredientSdJwt(agent, {
        claims: {
          ...(context ? { credentialModel: 'batch-v1', ...context } : {}),
          policyVersion: 2,
          supplierDid: walletAddressToDid(input.supplierWallet),
          allergenDeclaration: input.allergenInformation || undefined,
          ...ingredientDetailClaims(
            input.originDetails,
            input.allergen,
            input.certificationEntries,
          ),
          batchId,
          batchReference: input.batchId,
          certificationDetails: input.certifications.length ? input.certifications : undefined,
          countryOfOrigin: input.originDetails?.countryName ?? input.origin,
          credentialId: credentialUrn,
          expiryDate: input.expiryDate.toISOString(),
          ingredientName: input.ingredientName,
          category: input.category,
          quantity: input.quantity,
          unit: input.unit,
          productionDate: input.productionDate.toISOString(),
          supplierWallet: input.supplierWallet,
        },
        expiresAt: Math.floor(input.expiryDate.getTime() / 1_000),
        holderWallet: input.supplierWallet,
        issuerDid: issuer.identifier.did,
        issuedAt: Math.floor(this.clock().getTime() / 1_000),
      });
      await verifyIssuedIngredientSdJwt(agent, sdJwt, {
        issuerDid: issuer.identifier.did,
        now: Math.floor(this.clock().getTime() / 1_000),
        supplierWallet: input.supplierWallet,
      });
      const credentialId = id(credentialUrn);
      const credentialHash = `0x${createHash('sha256').update(sdJwt).digest('hex')}`;
      let stored;
      try {
        stored = await this.dependencies.contentStore.encryptAndStore(
          JSON.stringify({
            credentialFormat: 'SD_JWT_VC',
            metadata: JSON.parse(canonicalMetadata),
            sdJwt,
            version: 2,
          }),
          credentialId,
        );
      } catch (error) {
        throw new IngredientBatchApiError(
          'ENCRYPTED_STORAGE_UNAVAILABLE',
          'The encrypted Ingredient Credential could not be stored. No blockchain transaction was prepared.',
          503,
        );
      }
      const record: IngredientBatchWorkflowRecord = {
        batchId,
        operationId: input.operationId,
        certificationDocumentIds: (input.certificationEntries ?? []).flatMap((entry) =>
          entry.documents.map((file) => file.id),
        ),
        ...(input.price !== undefined
          ? { price: input.price, currency: input.currency, priceBasis: input.priceBasis }
          : {}),
        credentialFormat: 'SD_JWT_VC',
        credentialHash,
        credentialId,
        encryptedCid: stored.cid,
        ...(this.dependencies.contentStore.retrieveAndDecrypt
          ? {}
          : { encryptedPayload: stored.payload }),
        expiresAt: Math.floor(input.expiryDate.getTime() / 1_000),
        holderDid: messagingIdentity.did,
        issuerDid: issuer.identifier.did,
        metadataHash,
        producedAt: Math.floor(input.productionDate.getTime() / 1_000),
        quantity: input.quantity,
        supplierWallet: input.supplierWallet,
        unit: input.unit,
      };
      return record;
    }
  }

  private async verifyStoredCredential(
    agent: TraceChainAgent,
    record: IngredientBatchWorkflowRecord,
  ) {
    const envelope = JSON.parse(
      record.encryptedPayload
        ? await this.dependencies.contentStore.decrypt(record.encryptedPayload)
        : await this.dependencies.contentStore.retrieveAndDecrypt!(record.encryptedCid),
    ) as { credential?: unknown; sdJwt?: string };
    if (record.credentialFormat === 'SD_JWT_VC') {
      if (!envelope.sdJwt) throw new Error('The stored SD-JWT credential is missing.');
      await verifyIssuedIngredientSdJwt(agent, envelope.sdJwt, {
        issuerDid: record.issuerDid!,
        now: Math.floor(this.clock().getTime() / 1_000),
        supplierWallet: record.supplierWallet!,
      }).catch((error: unknown) => {
        if (error instanceof Error && error.message === 'Untrusted ingredient credential issuer.')
          throw new IngredientBatchApiError(
            'PERSISTED_CREDENTIAL_INVALID',
            'The persisted Ingredient Credential is not signed by the recorded issuer.',
            500,
          );
        throw error;
      });
      const hash = `0x${createHash('sha256').update(envelope.sdJwt).digest('hex')}`;
      if (hash.toLowerCase() !== record.credentialHash.toLowerCase())
        throw new IngredientBatchApiError(
          'PERSISTED_CREDENTIAL_INVALID',
          'The persisted Ingredient Credential hash does not match.',
          500,
        );
      return;
    }
    const credential = ingredientCredentialSchema.parse(envelope.credential);
    const verification = await verifyIngredientCredential(
      agent,
      credential,
      record.supplierWallet,
      record.issuerDid,
      this.clock(),
    );
    if (
      !verification.verified ||
      `0x${verification.credentialHash}`.toLowerCase() !== record.credentialHash.toLowerCase()
    ) {
      throw new IngredientBatchApiError(
        'PERSISTED_CREDENTIAL_INVALID',
        'The persisted Ingredient Credential failed verification.',
        500,
      );
    }
  }

  private async requireSupplier(sessionId: string | undefined) {
    const session = await this.dependencies.authService.requireSession(sessionId, {
      includeCompanyIdentity: false,
    });
    assertAuthorizationAvailable(session);
    const authorization = session.onChainAuthorization;
    if (
      authorization?.status !== 'AUTHORIZED' ||
      authorization.role !== CompanyRole.SUPPLIER ||
      !authorization.credentialHash
    ) {
      throw new IngredientBatchApiError(
        'SUPPLIER_AUTHORIZATION_REQUIRED',
        'Current on-chain Supplier authorization is required.',
        403,
      );
    }
    return session;
  }

  private async requireChainAuthorization(wallet: string, companyRoleCredentialHash: string) {
    await this.safeGateway(() => this.dependencies.gateway.assertDeployment());
    const access = await this.safeGateway(() =>
      this.dependencies.gateway.getSupplierAccess(wallet, companyRoleCredentialHash),
    );
    if (access.role !== 2 || access.status !== 1 || !access.credentialAuthorized) {
      throw new IngredientBatchApiError(
        'SUPPLIER_AUTHORIZATION_REQUIRED',
        'The authenticated wallet is not an active on-chain Supplier.',
        403,
      );
    }
    if (!access.issuePermission || !access.registerPermission) {
      throw new IngredientBatchApiError(
        'SUPPLIER_PERMISSION_REQUIRED',
        'The Supplier role lacks an ingredient issuance or registration permission.',
        403,
      );
    }
  }

  private issueInput(input: IngredientBatchRequest, supplierWallet: string) {
    return {
      operationId: input.operationId,
      ...(input.originDetails ? { originDetails: input.originDetails } : {}),
      ...(input.allergen ? { allergen: input.allergen } : {}),
      ...(input.certificationEntries ? { certificationEntries: input.certificationEntries } : {}),
      ...(input.priceBasis ? { priceBasis: input.priceBasis } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.quality ? { quality: input.quality } : {}),
      allergenInformation: input.allergenInformation,
      batchId: input.batchReference,
      category: input.category,
      certifications: [...input.certifications].sort(),
      expiryDate: input.expiryDate,
      ingredientName: input.ingredientName,
      origin: input.origin,
      productionDate: input.productionDate,
      quantity: input.quantity,
      supplierWallet,
      unit: input.unit,
      ...(input.price !== undefined ? { price: input.price, currency: input.currency } : {}),
    };
  }

  private async requireMatchingWorkflow(
    record: IngredientBatchWorkflowRecord,
    canonicalMetadata: string,
    metadataHash: string,
    conflictMessage: string,
  ) {
    if (record.metadataHash.toLowerCase() === metadataHash.toLowerCase()) return;
    try {
      const envelope = JSON.parse(
        record.encryptedPayload
          ? await this.dependencies.contentStore.decrypt(record.encryptedPayload)
          : await this.dependencies.contentStore.retrieveAndDecrypt!(record.encryptedCid),
      ) as { metadata?: Record<string, unknown> };
      const stored = envelope.metadata;
      const requested = visibleIngredientClaims(JSON.parse(canonicalMetadata));
      // Quality is no longer entered; a draft anchored with it resumes with its stored metadata.
      const kept: Record<string, unknown> = stored ? { ...visibleIngredientClaims(stored) } : {};
      if (!('quality' in requested)) delete kept.quality;
      if (
        stored &&
        `0x${createHash('sha256').update(JSON.stringify(stored)).digest('hex')}`.toLowerCase() ===
          record.metadataHash.toLowerCase() &&
        stableJson(kept) === stableJson(requested)
      )
        return;
    } catch {
      // Fail closed below. Legacy retry compatibility never bypasses integrity checks.
    }
    throw new IngredientBatchApiError('WORKFLOW_CONFLICT', conflictMessage, 409);
  }

  private verifyCredentialRecord(
    credential: NonNullable<Awaited<ReturnType<IngredientBatchGateway['getCredential']>>>,
    record: IngredientBatchWorkflowRecord,
  ) {
    if (
      credential.status !== CredentialStatusCode.ACTIVE ||
      credential.credentialType !== CredentialTypeCode.INGREDIENT ||
      credential.credentialHash.toLowerCase() !== record.credentialHash.toLowerCase() ||
      credential.encryptedCid !== record.encryptedCid ||
      getAddress(credential.subject) !== getAddress(record.supplierWallet) ||
      getAddress(credential.issuer) !== getAddress(record.supplierWallet) ||
      credential.expiresAt !== record.expiresAt
    ) {
      throw new IngredientBatchApiError(
        'CREDENTIAL_RECORD_MISMATCH',
        'The on-chain Ingredient Credential does not match this workflow.',
        409,
      );
    }
  }

  private verifyBatchRecord(
    batch: NonNullable<Awaited<ReturnType<IngredientBatchGateway['getBatch']>>>,
    record: IngredientBatchWorkflowRecord,
  ) {
    if (
      batch.status !== 1 ||
      getAddress(batch.supplier) !== getAddress(record.supplierWallet) ||
      batch.credentialId.toLowerCase() !== record.credentialId.toLowerCase() ||
      batch.metadataHash.toLowerCase() !== record.metadataHash.toLowerCase() ||
      batch.encryptedCid !== record.encryptedCid ||
      batch.totalQuantity !== record.quantity ||
      batch.producedAt !== record.producedAt ||
      batch.expiresAt !== record.expiresAt ||
      decodeUnit(batch.unit) !== record.unit
    ) {
      throw new IngredientBatchApiError(
        'BATCH_RECORD_MISMATCH',
        'The on-chain ingredient batch does not match this workflow.',
        409,
      );
    }
  }

  private async safeGateway<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (
        error instanceof IngredientBatchApiError ||
        error instanceof JsonCacheCorruptionError ||
        error instanceof JsonCacheStorageError
      )
        throw error;
      throw new IngredientBatchApiError(
        'INGREDIENT_BLOCKCHAIN_UNAVAILABLE',
        'The ingredient blockchain service is unavailable.',
        503,
      );
    }
  }
}

type ChainCredential = NonNullable<Awaited<ReturnType<IngredientBatchGateway['getCredential']>>>;

function isAnchored(record: IngredientBatchWorkflowRecord, credential: ChainCredential) {
  return (
    credential.credentialHash.toLowerCase() === record.credentialHash.toLowerCase() &&
    credential.encryptedCid === record.encryptedCid
  );
}

function heldByAnotherCompany() {
  return new IngredientBatchApiError(
    'DUPLICATE_BATCH',
    'This batch reference belongs to another company. Use a different batch reference.',
    409,
  );
}

function certificationDocuments(metadata: Record<string, unknown>) {
  const entries = Array.isArray(metadata.certificationEntries) ? metadata.certificationEntries : [];
  return entries.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const documents = (entry as { documents?: unknown }).documents;
    if (!Array.isArray(documents)) return [];
    return documents.filter((document): document is CertificationDocument => {
      if (!document || typeof document !== 'object') return false;
      const value = document as Record<string, unknown>;
      return (
        typeof value.id === 'string' &&
        typeof value.cid === 'string' &&
        typeof value.fileName === 'string' &&
        typeof value.mimeType === 'string' &&
        typeof value.sha256 === 'string' &&
        typeof value.size === 'number'
      );
    });
  });
}

function decodeUnit(value: string) {
  try {
    return decodeBytes32String(value);
  } catch {
    return value;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function persistedCredentialInvalid() {
  return new IngredientBatchApiError(
    'PERSISTED_CREDENTIAL_INVALID',
    'A confirmed ingredient credential failed integrity or signature verification.',
    409,
  );
}

function stringValue(value: unknown, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
    .join(',')}}`;
}
