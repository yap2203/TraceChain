import { CompanyRole, TransferQrError, decodeTransferQrPayload } from '@tracechain/shared';
import { withDisplayReadScope } from '../blockchain/display-read-cache.js';
import { randomUUID } from 'node:crypto';
import { getAddress, id, sha256, toUtf8Bytes, ZeroHash } from 'ethers';

import type { AuthService } from '../auth/auth.service.js';
import type { AttachedCompanyCredentialView } from '../orders/company-credential-attachment.js';
import type { CredentialPanel } from '../orders/custody-credential-vp.js';
import type { TraceabilityMetadataReader } from '../product-traceability/product-traceability.types.js';
import type { CredentialContentStore } from '../ssi/encrypted-credential.store.js';
import type { StakeholderDirectory } from '../stakeholder-directory/stakeholder-directory.service.js';
import type { CustodyTransferGateway } from './custody-transfer.gateway.js';
import type {
  ReceiptWorkflowRecord,
  ReceiptWorkflowReference,
  ReceiptWorkflowRepository,
} from './custody-transfer.repository.js';
import {
  attachTransferCredentialRequestSchema,
  prepareReceiptConfirmationRequestSchema,
  rejectTransferRequestSchema,
  resolveDiscrepancyRequestSchema,
  resolveTransferQrRequestSchema,
  transferIdParameterSchema,
} from './custody-transfer.schema.js';
import type {
  CustodyTransferConfiguration,
  CustodyTransferRecord,
  CustodyTransferSummary,
  ReceiptEvidenceInput,
} from './custody-transfer.types.js';

const AWAITING_RECEIPT_STATUS = 1;
const DISCREPANCY_REPORTED_STATUS = 5;
const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024;

export class CustodyTransferApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

interface CustodyTransferServiceDependencies {
  authService: AuthService;
  clock?: () => Date;
  configuration: () => CustodyTransferConfiguration;
  contentStore?: CredentialContentStore;
  gateway: CustodyTransferGateway;
  hasReceiptPermission: (address: string, permission: string) => Promise<boolean>;
  productMetadata?: Pick<TraceabilityMetadataReader, 'product'>;
  receiptRepository?: ReceiptWorkflowRepository;
  stakeholderDirectory?: StakeholderDirectory;
  resolveCompanyCredential?: (
    wallet: string,
    roleLabel: string,
    credentialId: string | undefined | null,
    /** Lets the resolver find a reference attached to a related record (warehouse position). */
    context?: { transferId: string; productBatchId: string; side: 'sender' | 'recipient' },
  ) => Promise<AttachedCompanyCredentialView>;
  isValidCompanyRoleCredential?: (credentialId: string, subject: string) => Promise<boolean>;
  buildCredentialPanel?: (input: {
    transferId: string;
    productBatchId: string;
    sender: string;
    recipient: string;
    actorWallet?: string;
    actorRole?: CompanyRole;
    companyCredentials?: AttachedCompanyCredentialView[];
  }) => Promise<CredentialPanel | undefined>;
}

export class CustodyTransferService {
  private readonly clock: () => Date;
  private readonly workflowWrites = new Map<string, Promise<ReceiptWorkflowRecord>>();

  constructor(private readonly dependencies: CustodyTransferServiceDependencies) {
    this.clock = dependencies.clock ?? (() => new Date());
  }

  async resolveQr(sessionId: string | undefined, body: unknown): Promise<CustodyTransferSummary> {
    const session = await this.requireReceiptAuthorizedSession(sessionId);
    const inputResult = resolveTransferQrRequestSchema.safeParse(body);
    if (!inputResult.success)
      throw new CustodyTransferApiError('INVALID_REQUEST', 'The QR request is invalid.', 400);
    let qr;
    try {
      const configuration = this.dependencies.configuration();
      qr = decodeTransferQrPayload(inputResult.data.qrPayload, {
        publicAppUrl: configuration.publicAppUrl,
      });
    } catch (error) {
      if (error instanceof TransferQrError)
        throw new CustodyTransferApiError(
          'INVALID_TRANSFER_QR',
          'The custody-transfer QR payload is invalid.',
          400,
        );
      throw error;
    }
    const configuration = this.dependencies.configuration();
    if (qr.chainId !== configuration.chainId)
      throw new CustodyTransferApiError(
        'QR_CHAIN_MISMATCH',
        'The QR code is for a different blockchain network.',
        400,
      );
    if (getAddress(qr.custodyTransferAddress) !== getAddress(configuration.contractAddress))
      throw new CustodyTransferApiError(
        'QR_CONTRACT_MISMATCH',
        'The QR code does not reference the configured CustodyTransfer contract.',
        400,
      );
    const transfer = await this.lookupTransfer(qr.transferId);
    if (transfer.status !== AWAITING_RECEIPT_STATUS) throw transferStatusError(transfer.status);
    this.requireRecipient(session.address, transfer.recipient);
    return this.safeSummary(qr.transferId, transfer, {
      actorWallet: session.address,
      actorRole: session.onChainAuthorization?.role,
    });
  }

  async getTransfer(sessionId: string | undefined, parameters: unknown) {
    const session = await this.requireAuthorizedSession(sessionId);
    const transferId = this.transferId(parameters);
    const transfer = await this.lookupTransfer(transferId);
    this.requireParticipantOrAdmin(session.address, session.onChainAuthorization?.role, transfer);
    const summary = await this.safeSummary(transferId, transfer, {
      actorWallet: session.address,
      actorRole: session.onChainAuthorization?.role,
    });
    if (transfer.status !== 2) return summary;
    const details = await this.authoritativePrivateDetails(transferId, transfer);
    return {
      ...summary,
      actualArrivalAt:
        typeof details?.actualArrivalAt === 'string' ? details.actualArrivalAt : null,
    };
  }

  async prepareReceiptConfirmation(sessionId: string | undefined, body: unknown) {
    const session = await this.requireReceiptAuthorizedSession(sessionId);
    const parsed = prepareReceiptConfirmationRequestSchema.safeParse(body);
    if (!parsed.success)
      throw new CustodyTransferApiError(
        'INVALID_RECEIPT',
        parsed.error.issues[0]?.message ?? 'The receipt details are invalid.',
        400,
      );
    const input = parsed.data;
    const transfer = await this.awaitingRecipientTransfer(session.address, input.transferId);
    const actual = BigInt(input.actualQuantity);
    const damaged = BigInt(input.damagedQuantity);
    const rejected = BigInt(input.rejectedQuantity);
    if (damaged + rejected > actual)
      throw new CustodyTransferApiError(
        'INVALID_RECEIPT_QUANTITIES',
        'Damaged plus rejected quantities cannot exceed the actual received quantity.',
        400,
      );
    const usable = actual - damaged - rejected;
    if (actual !== transfer.quantity && !input.notes)
      throw new CustodyTransferApiError(
        'DISCREPANCY_EXPLANATION_REQUIRED',
        'Explain the shortage or excess before reporting it.',
        400,
      );
    const kind = actual === transfer.quantity ? 'RECEIPT' : 'DISCREPANCY';
    const serialized = canonical({
      actualArrivalAt: input.actualArrivalAt ?? null,
      actualQuantity: input.actualQuantity,
      damagedQuantity: input.damagedQuantity,
      evidence: validateEvidence(input.evidence),
      expectedQuantity: transfer.quantity.toString(),
      notes: input.notes,
      rejectedQuantity: input.rejectedQuantity,
      transferId: input.transferId,
      usableQuantity: usable.toString(),
      version: 1,
    });
    const record = await this.storeWorkflow(input.transferId, session.address, kind, serialized);
    const configuration = this.dependencies.configuration();
    if (kind === 'DISCREPANCY') {
      return {
        action: 'REPORT_DISCREPANCY' as const,
        discrepancyType: actual < transfer.quantity ? 'SHORTAGE' : 'EXCESS',
        transaction: this.dependencies.gateway.prepareDiscrepancyReport({
          actualQuantity: actual,
          chainId: configuration.chainId,
          contractAddress: configuration.contractAddress,
          detailsHash: record.contentHash,
          evidenceCid: record.cid,
          kind: actual < transfer.quantity ? 1 : 2,
          transferId: input.transferId,
        }),
        usableQuantity: usable.toString(),
      };
    }
    return {
      action: 'CONFIRM_RECEIPT' as const,
      transaction: this.dependencies.gateway.prepareReceiptConfirmation({
        chainId: configuration.chainId,
        contractAddress: configuration.contractAddress,
        damaged,
        quantity: actual,
        receiptCid: record.cid,
        receiptHash: record.contentHash,
        rejected,
        transferId: input.transferId,
      }),
      usableQuantity: usable.toString(),
    };
  }

  async prepareRejection(sessionId: string | undefined, body: unknown) {
    const session = await this.requireReceiptAuthorizedSession(sessionId);
    const parsed = rejectTransferRequestSchema.safeParse(body);
    if (!parsed.success)
      throw new CustodyTransferApiError('INVALID_REJECTION', 'Rejection details are invalid.', 400);
    const input = parsed.data;
    await this.awaitingRecipientTransfer(session.address, input.transferId);
    const serialized = canonical({
      evidence: validateEvidence(input.evidence),
      reason: input.reason,
      reasonType: input.reasonType,
      transferId: input.transferId,
      version: 1,
    });
    const record = await this.storeWorkflow(
      input.transferId,
      session.address,
      'REJECTION',
      serialized,
    );
    const configuration = this.dependencies.configuration();
    return {
      action: 'REJECT_TRANSFER' as const,
      transaction: this.dependencies.gateway.prepareRejection({
        chainId: configuration.chainId,
        contractAddress: configuration.contractAddress,
        reasonHash: record.contentHash,
        rejectionCid: record.cid,
        transferId: input.transferId,
      }),
    };
  }

  async prepareAttachCredential(sessionId: string | undefined, body: unknown) {
    const session = await this.dependencies.authService.requireSession(sessionId);
    const parsed = attachTransferCredentialRequestSchema.safeParse(body);
    if (!parsed.success)
      throw new CustodyTransferApiError(
        'INVALID_REQUEST',
        'The credential attachment request is invalid.',
        400,
      );
    const { transferId, credentialId } = parsed.data;
    if (credentialId.toLowerCase() === ZeroHash.toLowerCase())
      throw new CustodyTransferApiError(
        'CREDENTIAL_ID_REQUIRED',
        'Select a Company Role credential to attach.',
        400,
      );
    const transfer = await this.lookupTransfer(transferId);
    if (
      !sameAddress(session.address, transfer.sender) &&
      !sameAddress(session.address, transfer.recipient)
    )
      throw new CustodyTransferApiError(
        'TRANSFER_PARTICIPANT_REQUIRED',
        'Only participating companies on this transfer can attach their Company Role VC.',
        403,
      );
    if (this.dependencies.isValidCompanyRoleCredential) {
      const valid = await this.dependencies.isValidCompanyRoleCredential(
        credentialId,
        session.address,
      );
      if (!valid)
        throw new CustodyTransferApiError(
          'INVALID_COMPANY_CREDENTIAL',
          'Only a valid Company Role credential issued to your wallet can be attached.',
          400,
        );
    }
    if (!this.dependencies.gateway.prepareAttachCredential)
      throw new CustodyTransferApiError(
        'CUSTODY_TRANSFER_UPGRADE_REQUIRED',
        'The custody transfer gateway does not support attaching credentials.',
        503,
      );
    const configuration = this.dependencies.configuration();
    return {
      action: 'ATTACH_COMPANY_CREDENTIAL' as const,
      transaction: this.dependencies.gateway.prepareAttachCredential({
        chainId: configuration.chainId,
        contractAddress: configuration.contractAddress,
        credentialId,
        transferId,
      }),
    };
  }

  async listDiscrepancies(sessionId: string | undefined) {
    return withDisplayReadScope(() => this.listDiscrepanciesLive(sessionId));
  }

  private async listDiscrepanciesLive(sessionId: string | undefined) {
    const session = await this.requireAdmin(sessionId);
    let discrepancies;
    try {
      discrepancies = await this.dependencies.gateway.listDiscrepancies();
    } catch {
      throw new CustodyTransferApiError(
        'DISCREPANCY_LOOKUP_UNAVAILABLE',
        'Discrepancies could not be retrieved.',
        502,
      );
    }
    return {
      discrepancies: await Promise.all(
        discrepancies.map(async (discrepancy) => {
          const transfer = await this.lookupTransfer(discrepancy.transferId);
          const summary = await this.safeSummary(discrepancy.transferId, transfer, {
            actorWallet: session.address,
            actorRole: session.onChainAuthorization?.role,
          });
          return {
            ...summary,
            actualQuantity: discrepancy.actualQuantity.toString(),
            discrepancyType: discrepancyKind(discrepancy.kind),
            expectedQuantity: discrepancy.expectedQuantity.toString(),
            privateDetails: await this.privateDetails({
              cid: discrepancy.evidenceCid,
              contentHash: discrepancy.detailsHash,
              kind: 'DISCREPANCY',
              transferId: discrepancy.transferId,
            }),
            reportedAt: discrepancy.reportedAt,
            resolved: discrepancy.resolved,
            technical: {
              detailsHash: discrepancy.detailsHash,
              evidenceCid: discrepancy.evidenceCid,
              recipientWallet: transfer.recipient,
              senderWallet: transfer.sender,
              transferId: discrepancy.transferId,
            },
          };
        }),
      ),
    };
  }

  async prepareDiscrepancyResolution(sessionId: string | undefined, body: unknown) {
    const session = await this.requireAdmin(sessionId);
    const parsed = resolveDiscrepancyRequestSchema.safeParse(body);
    if (!parsed.success)
      throw new CustodyTransferApiError(
        'INVALID_DISCREPANCY_RESOLUTION',
        'A decision and reason are required.',
        400,
      );
    const transfer = await this.lookupTransfer(parsed.data.transferId);
    if (transfer.status !== DISCREPANCY_REPORTED_STATUS)
      throw new CustodyTransferApiError(
        'DISCREPANCY_NOT_OPEN',
        'This discrepancy is no longer awaiting administrator review.',
        409,
      );
    const discrepancy = await this.dependencies.gateway.getDiscrepancy(parsed.data.transferId);
    if (!discrepancy || discrepancy.resolved)
      throw new CustodyTransferApiError(
        'DISCREPANCY_NOT_OPEN',
        'This discrepancy is no longer awaiting administrator review.',
        409,
      );
    const configuration = this.dependencies.configuration();
    return {
      actorWallet: session.address,
      decision: parsed.data.acceptActual
        ? ('ACCEPT_ACTUAL' as const)
        : ('CANCEL_TRANSFER' as const),
      transaction: this.dependencies.gateway.prepareDiscrepancyResolution({
        acceptActual: parsed.data.acceptActual,
        chainId: configuration.chainId,
        contractAddress: configuration.contractAddress,
        reasonHash: sha256(toUtf8Bytes(canonical({ reason: parsed.data.reason, version: 1 }))),
        transferId: parsed.data.transferId,
      }),
    };
  }

  async getPrivateEvidence(sessionId: string | undefined, parameters: unknown) {
    const session = await this.requireAuthorizedSession(sessionId);
    const transferId = this.transferId(parameters);
    const transfer = await this.lookupTransfer(transferId);
    this.requireParticipantOrAdmin(
      session.address,
      session.onChainAuthorization?.role,
      transfer,
      true,
    );
    const privateDetails = await this.authoritativePrivateDetails(transferId, transfer);
    if (!privateDetails)
      throw new CustodyTransferApiError(
        'RECEIPT_EVIDENCE_NOT_FOUND',
        'No encrypted receipt evidence is available.',
        404,
      );
    return { privateDetails };
  }

  private async authoritativePrivateDetails(transferId: string, transfer: CustodyTransferRecord) {
    let reference: ReceiptWorkflowReference | undefined;
    try {
      if (transfer.status === 2) {
        const receipt = await this.dependencies.gateway.getReceiptEvidenceReference(transferId);
        if (receipt) reference = { ...receipt, kind: 'RECEIPT', transferId };
      } else if (transfer.status === 3) {
        const rejection = await this.dependencies.gateway.getRejectionEvidenceReference(transferId);
        if (rejection) reference = { ...rejection, kind: 'REJECTION', transferId };
      } else if ([1, 4, 5].includes(transfer.status)) {
        const discrepancy = await this.dependencies.gateway.getDiscrepancy(transferId);
        if (discrepancy && (transfer.status !== 1 || discrepancy.resolved)) {
          reference = {
            cid: discrepancy.evidenceCid,
            contentHash: discrepancy.detailsHash,
            kind: 'DISCREPANCY',
            transferId,
          };
        }
      }
    } catch {
      throw new CustodyTransferApiError(
        'RECEIPT_EVIDENCE_LOOKUP_UNAVAILABLE',
        'Authoritative receipt evidence could not be resolved.',
        502,
      );
    }
    return reference ? this.privateDetails(reference) : undefined;
  }

  private async privateDetails(reference: ReceiptWorkflowReference) {
    const contentStore = this.dependencies.contentStore;
    if (!contentStore) return undefined;
    const remote = Boolean(reference.cid && contentStore.retrieveAndDecrypt);
    const record = remote ? undefined : await this.dependencies.receiptRepository?.find(reference);
    if (!record && (!reference.cid || !contentStore.retrieveAndDecrypt)) return undefined;
    try {
      const serialized =
        remote || !record?.payload
          ? await contentStore.retrieveAndDecrypt!(reference.cid!)
          : await contentStore.decrypt(record.payload);
      if (sha256(toUtf8Bytes(serialized)).toLowerCase() !== reference.contentHash.toLowerCase())
        throw new CustodyTransferApiError(
          'RECEIPT_EVIDENCE_INTEGRITY_MISMATCH',
          'The encrypted receipt evidence does not match its blockchain hash.',
          409,
        );
      const value = JSON.parse(serialized) as Record<string, unknown>;
      if (
        typeof value.transferId !== 'string' ||
        value.transferId.toLowerCase() !== reference.transferId.toLowerCase()
      )
        throw new CustodyTransferApiError(
          'RECEIPT_EVIDENCE_BINDING_MISMATCH',
          'The encrypted receipt evidence belongs to a different transfer.',
          409,
        );
      return value;
    } catch (error) {
      if (error instanceof CustodyTransferApiError) throw error;
      throw new CustodyTransferApiError(
        'RECEIPT_EVIDENCE_UNAVAILABLE',
        'The encrypted receipt evidence could not be downloaded or decrypted.',
        503,
      );
    }
  }

  private async storeWorkflow(
    transferId: string,
    actor: string,
    kind: ReceiptWorkflowRecord['kind'],
    serialized: string,
  ): Promise<ReceiptWorkflowRecord> {
    const contentHash = sha256(toUtf8Bytes(serialized));
    const key = `${transferId.toLowerCase()}:${kind}:${contentHash.toLowerCase()}`;
    const active = this.workflowWrites.get(key);
    if (active) {
      await active;
      return this.storeWorkflow(transferId, actor, kind, serialized);
    }
    const write = this.persistWorkflow(transferId, actor, kind, serialized, contentHash);
    this.workflowWrites.set(key, write);
    try {
      return await write;
    } finally {
      if (this.workflowWrites.get(key) === write) this.workflowWrites.delete(key);
    }
  }

  private async persistWorkflow(
    transferId: string,
    actor: string,
    kind: ReceiptWorkflowRecord['kind'],
    serialized: string,
    contentHash: string,
  ) {
    const repository = this.dependencies.receiptRepository;
    const contentStore = this.dependencies.contentStore;
    if (!contentStore)
      throw new CustodyTransferApiError(
        'RECEIPT_STORAGE_UNAVAILABLE',
        'Encrypted receipt storage is unavailable. No transaction was prepared.',
        503,
      );
    const existing = await repository?.find({ contentHash, kind, transferId });
    if (existing) {
      if (!sameAddress(existing.actor, actor))
        throw new CustodyTransferApiError(
          'RECEIPT_WORKFLOW_CONFLICT',
          'This transfer already has different receipt details.',
          409,
        );
      return existing;
    }
    let stored;
    try {
      stored = await contentStore.encryptAndStore(serialized, randomUUID());
    } catch (error) {
      throw new CustodyTransferApiError(
        'RECEIPT_STORAGE_UNAVAILABLE',
        'Encrypted receipt storage is unavailable. No transaction was prepared.',
        503,
      );
    }
    const record: ReceiptWorkflowRecord = {
      actor: getAddress(actor),
      cid: stored.cid,
      contentHash,
      createdAt: this.clock().toISOString(),
      kind,
      ...(contentStore.retrieveAndDecrypt ? {} : { payload: stored.payload }),
      schemaVersion: 2,
      transferId,
    };
    await repository?.save(record);
    return record;
  }

  private async requireAuthorizedSession(sessionId: string | undefined) {
    const session = await this.dependencies.authService.requireSession(sessionId);
    if (session.onChainAuthorization?.status !== 'AUTHORIZED')
      throw new CustodyTransferApiError(
        'ON_CHAIN_AUTHORIZATION_REQUIRED',
        'Current on-chain company authorization is required.',
        403,
      );
    return session;
  }

  private async requireReceiptAuthorizedSession(sessionId: string | undefined) {
    const session = await this.requireAuthorizedSession(sessionId);
    const authorization = session.onChainAuthorization;
    const role = authorization?.role;
    if (
      !authorization?.credentialId ||
      !authorization.credentialHash ||
      (role !== CompanyRole.DISTRIBUTOR && role !== CompanyRole.RETAILER)
    )
      throw new CustodyTransferApiError(
        'RECEIPT_ROLE_REQUIRED',
        'An active Distributor or Retailer Company Role Credential is required.',
        403,
      );
    let hasPermission = true;
    try {
      hasPermission = await this.dependencies.hasReceiptPermission(
        session.address,
        id('RECEIVE_TRANSFER'),
      );
    } catch {
      throw new CustodyTransferApiError(
        'RECEIPT_AUTHORIZATION_UNAVAILABLE',
        'Receipt authorization could not be checked. Try again later.',
        502,
      );
    }
    if (!hasPermission)
      throw new CustodyTransferApiError(
        'RECEIVE_TRANSFER_PERMISSION_REQUIRED',
        'The receiving company does not currently have receipt-confirmation permission.',
        403,
      );
    return session;
  }

  private async requireAdmin(sessionId: string | undefined) {
    const session = await this.requireAuthorizedSession(sessionId);
    if (session.onChainAuthorization?.role !== CompanyRole.SYSTEM_ADMIN)
      throw new CustodyTransferApiError(
        'SYSTEM_ADMIN_REQUIRED',
        'System Admin authorization is required.',
        403,
      );
    return session;
  }

  private async awaitingRecipientTransfer(address: string, transferId: string) {
    const transfer = await this.lookupTransfer(transferId);
    if (transfer.status !== AWAITING_RECEIPT_STATUS)
      throw new CustodyTransferApiError(
        'TRANSFER_NOT_AWAITING_RECEIPT',
        'The custody transfer is not awaiting receipt.',
        409,
      );
    this.requireRecipient(address, transfer.recipient);
    return transfer;
  }

  private async lookupTransfer(transferId: string) {
    try {
      const transfer = await this.dependencies.gateway.getTransfer(transferId);
      if (transfer) return transfer;
    } catch {
      throw new CustodyTransferApiError(
        'TRANSFER_LOOKUP_UNAVAILABLE',
        'The custody transfer could not be retrieved.',
        502,
      );
    }
    throw new CustodyTransferApiError(
      'TRANSFER_NOT_FOUND',
      'The referenced custody transfer does not exist.',
      404,
    );
  }

  private requireRecipient(sessionAddress: string, recipient: string) {
    if (!sameAddress(sessionAddress, recipient))
      throw new CustodyTransferApiError(
        'INTENDED_RECIPIENT_REQUIRED',
        'Only the intended transfer recipient may access this transfer.',
        403,
      );
  }

  private requireParticipantOrAdmin(
    sessionAddress: string,
    role: CompanyRole | undefined,
    transfer: CustodyTransferRecord,
    hidePrivateRecord = false,
  ) {
    if (
      role !== CompanyRole.SYSTEM_ADMIN &&
      !sameAddress(sessionAddress, transfer.sender) &&
      !sameAddress(sessionAddress, transfer.recipient)
    )
      throw new CustodyTransferApiError(
        hidePrivateRecord ? 'RECEIPT_EVIDENCE_NOT_FOUND' : 'TRANSFER_PARTICIPANT_REQUIRED',
        hidePrivateRecord
          ? 'No encrypted receipt evidence is available.'
          : 'Only transfer participants and the System Admin may access this receipt record.',
        hidePrivateRecord ? 404 : 403,
      );
  }

  private transferId(parameters: unknown) {
    const parsed = transferIdParameterSchema.safeParse(parameters);
    if (!parsed.success)
      throw new CustodyTransferApiError('INVALID_REQUEST', 'The transfer ID is invalid.', 400);
    return parsed.data.transferId;
  }

  private async safeSummary(
    transferId: string,
    transfer: CustodyTransferRecord,
    actor?: { actorWallet?: string; actorRole?: CompanyRole },
  ): Promise<CustodyTransferSummary> {
    const [identities, product] = await Promise.all([
      this.dependencies.stakeholderDirectory?.resolveMany([transfer.sender, transfer.recipient]) ??
        Promise.resolve([]),
      this.dependencies.productMetadata?.product(transfer.productBatchId) ??
        Promise.resolve(undefined),
    ]);
    const names = new Map(
      identities.map((identity) => [identity.walletAddress.toLowerCase(), identity.companyName]),
    );
    const resolveCredential = this.dependencies.resolveCompanyCredential;
    const companyCredentials = resolveCredential
      ? (
          await Promise.all([
            resolveCredential(transfer.sender, 'Sender', transfer.senderCredentialId, {
              transferId,
              productBatchId: transfer.productBatchId,
              side: 'sender',
            }),
            resolveCredential(transfer.recipient, 'Recipient', transfer.recipientCredentialId, {
              transferId,
              productBatchId: transfer.productBatchId,
              side: 'recipient',
            }),
          ])
        ).map((credential) => ({
          ...credential,
          // Either party can still attach its own reference to the transfer.
          attachTo: { resourceType: 'CUSTODY_TRANSFER' as const, resourceId: transferId },
        }))
      : undefined;
    const credentialPanel = this.dependencies.buildCredentialPanel
      ? await this.dependencies.buildCredentialPanel({
          transferId,
          productBatchId: transfer.productBatchId,
          sender: transfer.sender,
          recipient: transfer.recipient,
          actorWallet: actor?.actorWallet,
          actorRole: actor?.actorRole,
          companyCredentials,
        })
      : undefined;
    return {
      damaged: transfer.damaged.toString(),
      dispatchedAt: safeTimestamp(transfer.dispatchedAt),
      expectedAt: safeTimestamp(transfer.expectedAt),
      productBatchId: transfer.productBatchId,
      productName: product?.name ?? 'Registered product',
      productReference: product?.reference ?? 'Batch reference unavailable',
      quantity: transfer.quantity.toString(),
      recipient: getAddress(transfer.recipient),
      recipientName: names.get(transfer.recipient.toLowerCase()),
      rejected: transfer.rejected.toString(),
      sender: getAddress(transfer.sender),
      senderName: names.get(transfer.sender.toLowerCase()),
      status: transfer.status,
      transferId,
      usable: transfer.usable.toString(),
      ...(companyCredentials ? { companyCredentials } : {}),
      ...(credentialPanel ? { credentialPanel } : {}),
    };
  }
}

function validateEvidence(evidence: ReceiptEvidenceInput[]) {
  return evidence.map((file) => {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(file.dataBase64))
      throw new CustodyTransferApiError('INVALID_EVIDENCE', 'Evidence data is invalid.', 400);
    const bytes = Buffer.from(file.dataBase64, 'base64');
    if (!bytes.length || bytes.length > MAX_EVIDENCE_BYTES)
      throw new CustodyTransferApiError(
        'INVALID_EVIDENCE',
        'Each evidence file must be 5 MB or smaller.',
        400,
      );
    return { dataBase64: file.dataBase64, mediaType: file.mediaType, size: bytes.length };
  });
}

function discrepancyKind(kind: number) {
  return ['NONE', 'SHORTAGE', 'EXCESS', 'DAMAGE', 'WRONG_PRODUCT', 'OTHER'][kind] ?? 'OTHER';
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

function safeTimestamp(value: bigint) {
  const timestamp = Number(value);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0)
    throw new CustodyTransferApiError(
      'INVALID_TRANSFER_RECORD',
      'The custody transfer record is invalid.',
      502,
    );
  return timestamp;
}

function sameAddress(left: string, right: string) {
  try {
    return getAddress(left) === getAddress(right);
  } catch {
    return false;
  }
}

function transferStatusError(status: number) {
  const states: Record<number, [string, string]> = {
    2: ['TRANSFER_ALREADY_RECEIVED', 'This custody transfer has already been received.'],
    3: ['TRANSFER_REJECTED', 'This custody transfer was rejected.'],
    4: ['TRANSFER_CANCELLED', 'This custody transfer was cancelled.'],
    5: ['TRANSFER_DISCREPANCY_REPORTED', 'This custody transfer has a discrepancy under review.'],
  };
  const [code, message] = states[status] ?? [
    'TRANSFER_NOT_AWAITING_RECEIPT',
    'The custody transfer is not awaiting receipt.',
  ];
  return new CustodyTransferApiError(code, message, 409);
}
