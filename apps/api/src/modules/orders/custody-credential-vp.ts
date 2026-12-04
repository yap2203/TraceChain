import { createHash, randomBytes } from 'node:crypto';
import { decodeBytes32String, getAddress, hexlify, id, ZeroAddress, ZeroHash } from 'ethers';
import { z } from 'zod';
import {
  BATCH_DISPLAY_FIELDS,
  companyDisclosureGroup,
  CompanyRole,
  expandIngredientRequestedClaims,
  parseWalletPresentation,
  verifyWalletPresentation,
  type AttachedCompanyCredentialView,
  type AttachedCredentialStatus,
  type CredentialActorRole,
  type CredentialPanelData,
  type CredentialPanelItem,
  type CredentialPanelProvider,
  type CredentialVpKind,
  type CredentialVpRequestView,
  type CredentialVpResourceType,
  type CredentialVpStatus,
} from '@tracechain/shared';
import {
  COMPANY_IDENTITY_BINDING_CLAIMS,
  COMPANY_IDENTITY_SD_VCT_V4,
  companyRoleCredentialSchema,
  findManufacturerIssuerDid,
  findSupplierIssuerDid,
  presentBatchSdJwt,
  presentIngredientSdJwt,
  readIngredientSdJwtClaims,
  verifyBatchDisclosure,
  verifyCompanyIdentitySdJwt,
  verifyCompanyRoleCredential,
  verifyIngredientSdJwtPresentation,
  type BatchCredentialClaims,
  type CompanyRoleCredential,
} from '@tracechain/ssi';
import { assertAuthorizationAvailable, type AuthService } from '../auth/auth.service.js';
import type { IngredientBatchWorkflowRepository } from '../ingredient-batches/ingredient-batch.repository.js';
import type {
  CompanyProofReference,
  CompanyProofReferences,
} from '../production-flow/company-proof.gateway.js';
import { ensureCompanyWalletAttestation } from '../production-flow/company-wallet-attestation.js';
import type { ProductionFlowRepository } from '../production-flow/production-flow.repository.js';
import type { CredentialContentStore } from '../ssi/encrypted-credential.store.js';
import type { CompanyRoleIssuanceRepository } from '../ssi/issuance.repository.js';
import type { TraceChainAgentProvider } from '../ssi/ssi.service.js';
import type { OrdersGateway } from './orders.gateway.js';

export const CUSTODY_CREDENTIAL_VP_KIND = 'custody-credential-vp' as const;

const DAY = 24 * 60 * 60;
const ZERO_BYTES32 = ZeroHash.toLowerCase();
const ROLE_NUMBERS = {
  SUPPLIER: 2,
  MANUFACTURER: 3,
  DISTRIBUTOR: 4,
  RETAILER: 5,
} as const;

const INGREDIENT_METADATA_KEYS = new Set([
  'iss',
  'iat',
  'exp',
  'nbf',
  'sub',
  'jti',
  'cnf',
  '_sd',
  '_sd_alg',
  'vct',
]);

const COMPANY_METADATA_KEYS = new Set([
  'iss',
  'iat',
  'exp',
  'nbf',
  'sub',
  'jti',
  'cnf',
  '_sd',
  '_sd_alg',
  'vct',
  'sourceCredentialHash',
  'sourceCredentialId',
  'sourceCredentialIssuedAt',
  'sourceCredentialExpiresAt',
  'policyVersion',
]);

export type {
  AttachedCompanyCredentialView,
  AttachedCredentialStatus,
  CredentialActorRole,
  CredentialPanelData,
  CredentialPanelItem,
  CredentialPanelProvider,
  CredentialVpKind,
  CredentialVpRequestView,
  CredentialVpResourceType,
  CredentialVpStatus,
};

export type CustodyVpResourceType = CredentialVpResourceType;

export type CustodyVpCredentialKind = CredentialVpKind;

export type CustodyVpStatus = CredentialVpStatus;

export class CustodyCredentialVpError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 409,
  ) {
    super(message);
    this.name = 'CustodyCredentialVpError';
  }
}

export const createCustodyVpRequestSchema = z
  .object({
    resourceType: z.enum([
      'CUSTODY_OFFER',
      'SHIPMENT',
      'CUSTODY_POSITION',
      'ORDER',
      'CUSTODY_TRANSFER',
    ]),
    resourceId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
    holderWallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    credentialKind: z.enum(['COMPANY_ROLE', 'INGREDIENT_BATCH', 'PRODUCT_BATCH']),
    batchId: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/)
      .optional(),
    purpose: z.string().trim().min(1).max(500),
    requestedClaims: z.array(z.string().trim().min(1).max(120)).max(32),
    expiresAt: z.number().int().positive().optional(),
  })
  .strict();

export const respondCustodyVpSchema = z
  .object({
    presentation: z.string().min(20).max(300_000),
  })
  .strict();

export type CreateCustodyVpRequestInput = z.infer<typeof createCustodyVpRequestSchema>;

const storedRequestSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal(CUSTODY_CREDENTIAL_VP_KIND),
    chainId: z.number().int(),
    registry: z.string().min(1),
    requestId: z.string().min(1),
    requester: z.string().min(1),
    requesterRole: z.enum(['SUPPLIER', 'DISTRIBUTOR', 'MANUFACTURER', 'RETAILER']),
    holderWallet: z.string().min(1),
    holderRole: z.enum(['SUPPLIER', 'DISTRIBUTOR', 'MANUFACTURER', 'RETAILER']),
    resourceType: z.enum([
      'CUSTODY_OFFER',
      'SHIPMENT',
      'CUSTODY_POSITION',
      'ORDER',
      'CUSTODY_TRANSFER',
    ]),
    resourceId: z.string().min(1),
    credentialKind: z.enum(['COMPANY_ROLE', 'INGREDIENT_BATCH', 'PRODUCT_BATCH']),
    batchId: z.string().optional(),
    purpose: z.string().min(1),
    requestedClaims: z.array(z.string()),
    challenge: z.string().min(1),
    expiresAt: z.number().int(),
    createdAt: z.number().int().optional(),
  })
  .strict();

export type StoredCustodyVpRequest = z.infer<typeof storedRequestSchema>;

export type CustodyVpRequestSummary = CredentialVpRequestView;

export interface IngredientCredentialView {
  batchId: string;
  credentialId: string | null;
  attached: boolean;
  status: AttachedCredentialStatus | null;
  valid: boolean;
  issuer?: string;
  issuedAt?: string;
  expiresAt?: string;
}

export interface ProductCredentialView {
  batchId: string;
  credentialId: string | null;
  attached: boolean;
  status: AttachedCredentialStatus | null;
  valid: boolean;
  issuer?: string;
  issuedAt?: string;
  expiresAt?: string;
}

export type CredentialPanel = CredentialPanelData;

export interface CustodyCredentialVpDependencies {
  authService: Pick<AuthService, 'getSession'>;
  gateway: Pick<OrdersGateway, 'read' | 'chainId' | 'address'>;
  contentStore: Pick<CredentialContentStore, 'encryptAndStore' | 'decrypt' | 'retrieveAndDecrypt'>;
  repository?: Pick<ProductionFlowRepository, 'findPrivate'>;
  ingredientRecords?: Pick<IngredientBatchWorkflowRepository, 'find'>;
  companyRoleRepository?: Pick<CompanyRoleIssuanceRepository, 'list'>;
  references?: () => CompanyProofReferences;
  agentProvider?: TraceChainAgentProvider;
  trustedAuthorityDid?: () => Promise<string>;
  ecosystemId?: () => string;
  clock?: () => Date;
}

const same = (a?: string | null, b?: string | null) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

const sha256 = (value: string) => `0x${createHash('sha256').update(value, 'utf8').digest('hex')}`;

const normalizeHash = (value: string) => value.replace(/^0x/i, '').toLowerCase();

function mapOnChainCredentialStatus(
  statusNum: number,
  expiresAt: number,
  valid: boolean,
  nowSeconds: number,
): AttachedCredentialStatus {
  if (statusNum === 3) return 'REVOKED';
  if (statusNum === 2) return 'SUSPENDED';
  if (expiresAt > 0 && nowSeconds > expiresAt) return 'EXPIRED';
  if (statusNum === 1) return valid ? 'ACTIVE' : 'SUSPENDED';
  return 'UNAVAILABLE';
}

function mapRegistryStatus(reference: CompanyProofReference, nowSeconds: number): CustodyVpStatus {
  if (reference.status === 0) return 'NOT_REQUESTED';
  if (reference.status === 3) return 'VERIFIED';
  if (reference.status === 4 || reference.status === 5) return 'REJECTED';
  if (reference.expiresAt <= nowSeconds) return 'EXPIRED';
  if (reference.status === 2) return 'SUBMITTED';
  return 'REQUESTED';
}

function extractDisclosedClaims(
  payload: Record<string, unknown>,
  excludedKeys: Set<string>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (!excludedKeys.has(key) && value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

export async function resolveIngredientCredential(
  gateway: Pick<OrdersGateway, 'read'>,
  batchId: string | undefined,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<IngredientCredentialView | undefined> {
  if (!batchId || same(batchId, ZeroHash)) return undefined;
  let batch: Record<string, unknown> | undefined;
  try {
    batch = await gateway.read('ingredients', 'getBatch', [batchId]);
  } catch {
    return undefined;
  }
  const credentialId = typeof batch?.credentialId === 'string' ? batch.credentialId : undefined;
  if (!credentialId || credentialId.toLowerCase() === ZERO_BYTES32) {
    return {
      batchId,
      credentialId: null,
      attached: false,
      status: null,
      valid: false,
    };
  }
  try {
    const [record, valid] = await Promise.all([
      gateway.read('credentials', 'getCredential', [credentialId]),
      gateway
        .read('credentials', 'isCredentialValid', [credentialId])
        .then((v) => Boolean(v))
        .catch(() => false),
    ]);
    const expiresAtNum = Number(record?.expiresAt ?? 0);
    const issuedAtNum = Number(record?.issuedAt ?? 0);
    const status = mapOnChainCredentialStatus(
      Number(record?.status ?? 0),
      expiresAtNum,
      valid,
      nowSeconds,
    );
    return {
      batchId,
      credentialId,
      attached: true,
      status,
      valid,
      ...(typeof record?.issuer === 'string' ? { issuer: record.issuer } : {}),
      ...(issuedAtNum > 0 ? { issuedAt: new Date(issuedAtNum * 1000).toISOString() } : {}),
      ...(expiresAtNum > 0 ? { expiresAt: new Date(expiresAtNum * 1000).toISOString() } : {}),
    };
  } catch {
    return {
      batchId,
      credentialId,
      attached: true,
      status: 'UNAVAILABLE',
      valid: false,
    };
  }
}

export async function resolveProductCredential(
  gateway: Pick<OrdersGateway, 'read'>,
  contentStore: Pick<CredentialContentStore, 'retrieveAndDecrypt'>,
  batchId: string | undefined,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<ProductCredentialView | undefined> {
  if (!batchId || same(batchId, ZeroHash)) return undefined;
  let product: Record<string, unknown> | undefined;
  try {
    product = await gateway.read('products', 'getProduct', [batchId]);
  } catch {
    return undefined;
  }
  if (!product || !product.manufacturer || same(String(product.manufacturer), ZeroAddress)) {
    return undefined;
  }
  const publicCid = typeof product.publicCid === 'string' ? product.publicCid : '';
  const metadataHash = typeof product.metadataHash === 'string' ? product.metadataHash : undefined;
  if (!publicCid || !contentStore.retrieveAndDecrypt) {
    return {
      batchId,
      credentialId: null,
      attached: false,
      status: null,
      valid: false,
    };
  }
  let credentialId: string | undefined;
  try {
    const serialized = await contentStore.retrieveAndDecrypt(publicCid);
    if (!serialized || (metadataHash && !same(sha256(serialized), metadataHash))) {
      return {
        batchId,
        credentialId: null,
        attached: false,
        status: 'UNAVAILABLE',
        valid: false,
      };
    }
    const metadata = JSON.parse(serialized) as {
      batchCredential?: { credentialId?: unknown };
    };
    credentialId =
      typeof metadata?.batchCredential?.credentialId === 'string'
        ? metadata.batchCredential.credentialId
        : undefined;
  } catch {
    return {
      batchId,
      credentialId: null,
      attached: false,
      status: 'UNAVAILABLE',
      valid: false,
    };
  }
  if (!credentialId || same(credentialId, ZeroHash)) {
    return {
      batchId,
      credentialId: null,
      attached: false,
      status: null,
      valid: false,
    };
  }
  try {
    const [record, valid] = await Promise.all([
      gateway.read('credentials', 'getCredential', [credentialId]),
      gateway
        .read('credentials', 'isCredentialValid', [credentialId])
        .then((v) => Boolean(v))
        .catch(() => false),
    ]);
    const expiresAtNum = Number(record?.expiresAt ?? 0);
    const issuedAtNum = Number(record?.issuedAt ?? 0);
    const status = mapOnChainCredentialStatus(
      Number(record?.status ?? 0),
      expiresAtNum,
      valid,
      nowSeconds,
    );
    return {
      batchId,
      credentialId,
      attached: true,
      status,
      valid,
      ...(typeof record?.issuer === 'string' ? { issuer: record.issuer } : {}),
      ...(issuedAtNum > 0 ? { issuedAt: new Date(issuedAtNum * 1000).toISOString() } : {}),
      ...(expiresAtNum > 0 ? { expiresAt: new Date(expiresAtNum * 1000).toISOString() } : {}),
    };
  } catch {
    return {
      batchId,
      credentialId,
      attached: true,
      status: 'UNAVAILABLE',
      valid: false,
    };
  }
}

function normalizeActorRole(
  role: CompanyRole | CredentialPanelItem['holderRole'] | 'SYSTEM_ADMIN' | undefined,
): 'SUPPLIER' | 'DISTRIBUTOR' | 'MANUFACTURER' | 'RETAILER' | 'SYSTEM_ADMIN' | undefined {
  if (role === undefined) return undefined;
  if (typeof role === 'number') {
    if (role === CompanyRole.SUPPLIER) return 'SUPPLIER';
    if (role === CompanyRole.DISTRIBUTOR) return 'DISTRIBUTOR';
    if (role === CompanyRole.MANUFACTURER) return 'MANUFACTURER';
    if (role === CompanyRole.RETAILER) return 'RETAILER';
    if (role === CompanyRole.SYSTEM_ADMIN) return 'SYSTEM_ADMIN';
    return undefined;
  }
  return role;
}

function canActorRequestVp(
  actorRole: ReturnType<typeof normalizeActorRole>,
  holderRole: CredentialPanelItem['holderRole'],
  holderWallet: string,
  credentialKind: CustodyVpCredentialKind,
): boolean {
  if (!holderWallet || same(holderWallet, ZeroAddress)) return false;
  if (actorRole === 'DISTRIBUTOR') {
    if (holderRole === 'SUPPLIER') {
      return credentialKind === 'COMPANY_ROLE' || credentialKind === 'INGREDIENT_BATCH';
    }
    if (holderRole === 'MANUFACTURER') {
      return credentialKind === 'COMPANY_ROLE' || credentialKind === 'PRODUCT_BATCH';
    }
    if (holderRole === 'RETAILER') return credentialKind === 'COMPANY_ROLE';
    return false;
  }
  if (actorRole === 'MANUFACTURER') {
    if (holderRole === 'SUPPLIER') {
      return credentialKind === 'COMPANY_ROLE' || credentialKind === 'INGREDIENT_BATCH';
    }
    if (holderRole === 'DISTRIBUTOR' || holderRole === 'RETAILER') {
      return credentialKind === 'COMPANY_ROLE';
    }
    return false;
  }
  if (actorRole === 'SUPPLIER') {
    return holderRole === 'MANUFACTURER' && credentialKind === 'COMPANY_ROLE';
  }
  if (actorRole === 'RETAILER') {
    if (holderRole === 'MANUFACTURER') {
      return credentialKind === 'COMPANY_ROLE' || credentialKind === 'PRODUCT_BATCH';
    }
    if (holderRole === 'DISTRIBUTOR') return credentialKind === 'COMPANY_ROLE';
    return false;
  }
  return false;
}

export function buildCredentialPanel(input: {
  resourceType: CustodyVpResourceType;
  resourceId: string;
  linkedResources?: Array<{ resourceType: CustodyVpResourceType; resourceId: string }>;
  batchId?: string;
  supplierWallet?: string;
  manufacturerWallet?: string;
  actorRole?: CompanyRole | CredentialPanelItem['holderRole'] | 'SYSTEM_ADMIN';
  ingredientCredential?: IngredientCredentialView;
  productCredential?: ProductCredentialView;
  companyCredentials?: AttachedCompanyCredentialView[];
  vpRequests?: CustodyVpRequestSummary[];
}): CredentialPanel {
  const actorRole = normalizeActorRole(input.actorRole);
  const items: CredentialPanelItem[] = [];
  const matchesResource = (vp: CustodyVpRequestSummary) =>
    (vp.resourceType === input.resourceType && same(vp.resourceId, input.resourceId)) ||
    (input.linkedResources ?? []).some(
      (linked) => vp.resourceType === linked.resourceType && same(vp.resourceId, linked.resourceId),
    );
  const vps = (input.vpRequests ?? []).filter(
    (vp) =>
      matchesResource(vp) ||
      ((vp.credentialKind === 'INGREDIENT_BATCH' || vp.credentialKind === 'PRODUCT_BATCH') &&
        !!input.batchId &&
        !!vp.batchId &&
        same(vp.batchId, input.batchId) &&
        (same(vp.resourceId, input.resourceId) ||
          (input.linkedResources ?? []).some((linked) => same(vp.resourceId, linked.resourceId)))),
  );

  const pickLatestVp = (kind: CustodyVpCredentialKind, holderWallet: string) => {
    const matching = vps.filter(
      (vp) =>
        vp.credentialKind === kind &&
        same(vp.holderWallet, holderWallet) &&
        ((kind !== 'INGREDIENT_BATCH' && kind !== 'PRODUCT_BATCH') ||
          (!!input.batchId && !!vp.batchId && same(vp.batchId, input.batchId))),
    );
    if (!matching.length) return undefined;
    const verified = matching.find((vp) => vp.status === 'VERIFIED');
    if (verified) return verified;
    return [...matching].sort(
      (a, b) => (b.createdAt ?? b.expiresAt) - (a.createdAt ?? a.expiresAt),
    )[0];
  };

  if (input.ingredientCredential || (input.batchId && !input.productCredential)) {
    const holder = input.supplierWallet ?? ZeroAddress;
    const vp = pickLatestVp('INGREDIENT_BATCH', holder);
    items.push({
      id: `ingredient:${input.batchId ?? input.resourceId}`,
      credentialKind: 'INGREDIENT_BATCH',
      label: 'Ingredient Batch Credential',
      holderWallet: holder,
      holderRole: 'SUPPLIER',
      mandatory: true,
      attached: Boolean(input.ingredientCredential?.attached),
      credentialId: input.ingredientCredential?.credentialId ?? null,
      attachmentStatus: input.ingredientCredential?.status ?? null,
      ...(vp ? { vpRequestId: vp.requestId } : {}),
      vpStatus: vp?.status ?? 'NOT_REQUESTED',
      canRequestVp: canActorRequestVp(actorRole, 'SUPPLIER', holder, 'INGREDIENT_BATCH'),
      ...(vp?.status === 'VERIFIED' && vp.disclosedClaims
        ? { disclosedClaims: vp.disclosedClaims }
        : {}),
      ...(vp?.expiresAt ? { expiresAt: vp.expiresAt } : {}),
    });
  }

  if (input.productCredential) {
    const holder =
      input.manufacturerWallet ??
      input.companyCredentials?.find((c) => c.roleLabel.toUpperCase() === 'MANUFACTURER')
        ?.wallet ??
      ZeroAddress;
    const batchIdForProduct = input.productCredential.batchId ?? input.batchId;
    const vp = pickLatestVp('PRODUCT_BATCH', holder);
    items.push({
      id: `product:${batchIdForProduct ?? input.resourceId}`,
      credentialKind: 'PRODUCT_BATCH',
      label: 'Product Batch Credential',
      holderWallet: holder,
      holderRole: 'MANUFACTURER',
      mandatory: true,
      attached: Boolean(input.productCredential.attached),
      credentialId: input.productCredential.credentialId ?? null,
      attachmentStatus: input.productCredential.status ?? null,
      ...(vp ? { vpRequestId: vp.requestId } : {}),
      vpStatus: vp?.status ?? 'NOT_REQUESTED',
      canRequestVp: canActorRequestVp(actorRole, 'MANUFACTURER', holder, 'PRODUCT_BATCH'),
      ...(vp?.status === 'VERIFIED' && vp.disclosedClaims
        ? { disclosedClaims: vp.disclosedClaims }
        : {}),
      ...(vp?.expiresAt ? { expiresAt: vp.expiresAt } : {}),
    });
  }

  for (const company of input.companyCredentials ?? []) {
    if (!company.wallet || same(company.wallet, ZeroAddress)) continue;
    const roleUpper = company.roleLabel.toUpperCase();
    const holderRole: CredentialPanelItem['holderRole'] =
      roleUpper === 'DISTRIBUTOR'
        ? 'DISTRIBUTOR'
        : roleUpper === 'MANUFACTURER'
          ? 'MANUFACTURER'
          : roleUpper === 'RETAILER'
            ? 'RETAILER'
            : 'SUPPLIER';
    const vp = pickLatestVp('COMPANY_ROLE', company.wallet);
    items.push({
      id: `company:${company.roleLabel.toLowerCase()}:${company.wallet.toLowerCase()}`,
      credentialKind: 'COMPANY_ROLE',
      label: company.companyName
        ? `${company.roleLabel}: ${company.companyName}`
        : `${company.roleLabel} Company Role`,
      holderWallet: company.wallet,
      holderRole,
      mandatory: false,
      attached: company.attached,
      credentialId: company.credentialId,
      attachmentStatus: company.status,
      ...(vp ? { vpRequestId: vp.requestId } : {}),
      vpStatus: vp?.status ?? 'NOT_REQUESTED',
      canRequestVp: canActorRequestVp(actorRole, holderRole, company.wallet, 'COMPANY_ROLE'),
      ...(vp?.status === 'VERIFIED' && vp.disclosedClaims
        ? { disclosedClaims: vp.disclosedClaims }
        : {}),
      ...(vp?.expiresAt ? { expiresAt: vp.expiresAt } : {}),
    });
  }

  return {
    counts: {
      attached: items.filter((item) => item.attached).length,
      pendingVp: items.filter(
        (item) => item.vpStatus === 'REQUESTED' || item.vpStatus === 'SUBMITTED',
      ).length,
      verified: items.filter((item) => item.vpStatus === 'VERIFIED').length,
    },
    items,
  };
}

export class CustodyCredentialVpService
  implements CredentialPanelProvider<Parameters<typeof buildCredentialPanel>[0]>
{
  constructor(private readonly dependencies: CustodyCredentialVpDependencies) {}

  buildPanel(input: Parameters<typeof buildCredentialPanel>[0]): CredentialPanelData {
    return buildCredentialPanel(input);
  }

  async createRequest(sessionId: string | undefined, rawInput: CreateCustodyVpRequestInput) {
    const input = createCustodyVpRequestSchema.parse(rawInput);
    const session = await this.requireActorSession(sessionId);
    const actor = getAddress(session.address);
    const holderWallet = getAddress(input.holderWallet);
    const references = this.references();

    if (same(actor, holderWallet)) {
      throw new CustodyCredentialVpError(
        'SELF_REQUEST_NOT_ALLOWED',
        'A company cannot request a credential presentation from itself.',
        403,
      );
    }

    const requesterRole = session.role;
    const requesterRoleName = normalizeActorRole(requesterRole);
    if (
      !requesterRoleName ||
      requesterRoleName === 'SYSTEM_ADMIN'
    ) {
      throw new CustodyCredentialVpError(
        'PERMISSION_DENIED',
        'Your role is not permitted to request custody credential presentations.',
        403,
      );
    }

    const { holderRole, resolvedBatchId } = await this.enforcePermissionMatrix({
      actor,
      requesterRole: requesterRole!,
      holderWallet,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      credentialKind: input.credentialKind,
      batchId: input.batchId,
    });

    const now = this.now();
    const existing = await this.listForActor(actor);
    const duplicate = existing.find(
      (vp) =>
        (vp.status === 'REQUESTED' || vp.status === 'SUBMITTED') &&
        vp.expiresAt > now &&
        vp.resourceType === input.resourceType &&
        same(vp.resourceId, input.resourceId) &&
        same(vp.holderWallet, holderWallet) &&
        vp.credentialKind === input.credentialKind &&
        (!resolvedBatchId || !vp.batchId || same(vp.batchId, resolvedBatchId)),
    );
    if (duplicate) {
      throw new CustodyCredentialVpError(
        'VP_REQUEST_ALREADY_PENDING',
        'A verifiable presentation request is already pending or awaiting verification for this credential.',
        409,
      );
    }

    const expiresAt = input.expiresAt ?? now + DAY;
    if (expiresAt <= now || expiresAt > now + 7 * DAY) {
      throw new CustodyCredentialVpError(
        'PRESENTATION_DEADLINE_INVALID',
        'Choose an expiration deadline within the next seven days.',
        400,
      );
    }

    const requestId = hexlify(randomBytes(32));
    const challenge = randomBytes(32).toString('base64url');
    const requestRecord: StoredCustodyVpRequest = {
      version: 1,
      kind: CUSTODY_CREDENTIAL_VP_KIND,
      chainId: references.domain.chainId,
      registry: references.domain.verifyingContract,
      requestId,
      requester: actor,
      requesterRole: requesterRoleName,
      holderWallet,
      holderRole,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      credentialKind: input.credentialKind,
      ...(resolvedBatchId ? { batchId: resolvedBatchId } : {}),
      purpose: input.purpose,
      requestedClaims: [...new Set(input.requestedClaims)],
      challenge,
      expiresAt,
      createdAt: now,
    };

    const serialized = JSON.stringify(requestRecord);
    const requestHash = sha256(serialized);
    const stored = await this.dependencies.contentStore.encryptAndStore(
      serialized,
      `${requestId}-custody-vp-request`,
    );

    return {
      requestId,
      expiresAt,
      transaction: references.prepare('request', [
        requestId,
        holderWallet,
        id(challenge),
        expiresAt,
        requestHash,
        stored.cid,
      ]),
    };
  }

  async listRequests(
    sessionId: string | undefined,
    filter?: {
      resourceType?: CustodyVpResourceType;
      resourceId?: string;
      batchId?: string;
      credentialKind?: CustodyVpCredentialKind;
      role?: 'requester' | 'holder' | 'all';
    },
  ): Promise<{ requests: CustodyVpRequestSummary[] }> {
    const session = await this.requireActorSession(sessionId);
    const actor = getAddress(session.address);
    const requests = await this.listForActor(actor);

    const filtered = requests.filter((req) => {
      if (filter?.resourceType && req.resourceType !== filter.resourceType) return false;
      if (filter?.resourceId && !same(req.resourceId, filter.resourceId)) return false;
      if (filter?.batchId && (!req.batchId || !same(req.batchId, filter.batchId))) return false;
      if (filter?.credentialKind && req.credentialKind !== filter.credentialKind) return false;
      if (filter?.role === 'requester' && !same(req.requester, actor)) return false;
      if (filter?.role === 'holder' && !same(req.holderWallet, actor)) return false;
      return true;
    });

    return { requests: filtered };
  }

  async listForActor(actor: string): Promise<CustodyVpRequestSummary[]> {
    const references = this.dependencies.references?.();
    if (!references) return [];
    const ids = await references.list(actor);
    const now = this.now();
    const authorityDid = await this.trustedAuthorityDid().catch(() => undefined);
    const summaries = await Promise.all(
      ids.map(async (requestId): Promise<CustodyVpRequestSummary | undefined> => {
        try {
          const reference = await references.get(requestId);
          if (!reference) return undefined;
          const serialized = await this.retrieve(reference.requestCid, reference.requestHash);
          const parsed = JSON.parse(serialized);
          if (parsed?.kind !== CUSTODY_CREDENTIAL_VP_KIND) return undefined;
          const request = this.parseRequest(parsed, requestId, reference, references.domain);

          let status = mapRegistryStatus(reference, now);
          let disclosedClaims: Record<string, unknown> | undefined;

          if ((status === 'VERIFIED' || status === 'SUBMITTED') && reference.responseCid) {
            try {
              const presentation = await this.retrieve(
                reference.responseCid,
                reference.responseHash,
              );
              const walletProofNow = Math.min(now, request.expiresAt - 1);
              const verified = await this.verifyPresentationPayload(
                request,
                presentation,
                now,
                walletProofNow,
              );
              if (verified.revoked) {
                status = 'REVOKED';
              } else if (!verified.valid) {
                status = 'VERIFICATION_FAILED';
              } else {
                disclosedClaims = verified.disclosedClaims;
              }
            } catch {
              status = 'VERIFICATION_FAILED';
            }
          }

          const issuer =
            request.credentialKind === 'COMPANY_ROLE' && authorityDid
              ? { did: authorityDid, name: 'TraceChain Demo Authority' }
              : typeof disclosedClaims?.iss === 'string'
                ? { did: disclosedClaims.iss }
                : undefined;

          return {
            requestId: request.requestId,
            status,
            resourceType: request.resourceType,
            resourceId: request.resourceId,
            credentialKind: request.credentialKind,
            ...(request.batchId ? { batchId: request.batchId } : {}),
            requester: request.requester,
            requesterRole: request.requesterRole,
            holderWallet: request.holderWallet,
            holderRole: request.holderRole,
            purpose: request.purpose,
            requestedClaims: request.requestedClaims,
            expiresAt: request.expiresAt,
            ...(request.createdAt ? { createdAt: request.createdAt } : {}),
            ...(issuer ? { issuer } : {}),
            ...((status === 'VERIFIED' || status === 'SUBMITTED') && disclosedClaims
              ? { disclosedClaims }
              : {}),
          };
        } catch {
          return undefined;
        }
      }),
    );
    return summaries.filter((item): item is CustodyVpRequestSummary => item !== undefined);
  }

  async getMaterial(sessionId: string | undefined, requestId: string) {
    const { request, reference, actor } = await this.loadRequest(sessionId, requestId, 'holder');
    this.requireOpen(reference);
    const now = this.now();
    const domain = this.references().domain;

    if (request.credentialKind === 'INGREDIENT_BATCH') {
      const batchId = request.batchId ?? request.resourceId;
      const { fullSdJwt, claims } = await this.loadIngredientBatchSdJwt(batchId, actor);
      const expandedClaims = expandIngredientRequestedClaims(request.requestedClaims, claims);
      const sdJwt = request.requestedClaims.length
        ? await presentIngredientSdJwt(fullSdJwt, expandedClaims)
        : fullSdJwt;
      const disclosed = await readIngredientSdJwtClaims(sdJwt);
      const issuerDid = typeof claims.iss === 'string' ? claims.iss : '';
      return {
        requestId,
        credentialKind: 'INGREDIENT_BATCH' as const,
        sdJwt,
        requestedClaims: request.requestedClaims,
        claims: extractDisclosedClaims(disclosed, INGREDIENT_METADATA_KEYS),
        ...(issuerDid ? { issuer: { did: issuerDid } } : {}),
        walletContext: {
          ...domain,
          holder: actor,
          verifier: request.requester,
          challenge: request.challenge,
          requestId,
          purpose: request.purpose,
          batchId,
          issuedAt: now,
          expiresAt: Number.isFinite(Number(claims.exp))
            ? Math.min(request.expiresAt, Number(claims.exp))
            : request.expiresAt,
        },
        walletDomain: domain,
        rawClaimsCount: Object.keys(claims).length,
      };
    }

    if (request.credentialKind === 'PRODUCT_BATCH') {
      const agent = await this.agent();
      const batchId = request.batchId ?? request.resourceId;
      const { fullSdJwt, claims } = await this.loadProductBatchSdJwt(batchId, actor);
      const unsupported = request.requestedClaims.filter(
        (key) => !(BATCH_DISPLAY_FIELDS as readonly string[]).includes(key),
      );
      if (unsupported.length) {
        throw new CustodyCredentialVpError(
          'PRESENTATION_CLAIMS_UNSUPPORTED',
          `Unsupported product batch disclosure claims: ${unsupported.join(', ')}`,
          400,
        );
      }
      const sdJwt = await presentBatchSdJwt(agent, fullSdJwt, request.requestedClaims);
      const disclosed = await readIngredientSdJwtClaims(sdJwt);
      const issuerDid = typeof claims.iss === 'string' ? claims.iss : '';
      return {
        requestId,
        credentialKind: 'PRODUCT_BATCH' as const,
        sdJwt,
        requestedClaims: request.requestedClaims,
        claims: extractDisclosedClaims(disclosed, INGREDIENT_METADATA_KEYS),
        ...(issuerDid ? { issuer: { did: issuerDid } } : {}),
        walletContext: {
          ...domain,
          holder: actor,
          verifier: request.requester,
          challenge: request.challenge,
          requestId,
          purpose: request.purpose,
          batchId,
          issuedAt: now,
          expiresAt: Number.isFinite(Number(claims.exp))
            ? Math.min(request.expiresAt, Number(claims.exp))
            : request.expiresAt,
        },
        walletDomain: domain,
        rawClaimsCount: Object.keys(claims).length,
      };
    }

    const session = await this.requireActorSession(sessionId);
    const credentialHash =
      ('onChainAuthorization' in session
        ? (session.onChainAuthorization as { credentialHash?: string } | undefined)?.credentialHash
        : undefined) ??
      (await this.dependencies.gateway
        .read('stakeholders', 'credentialHashOf', [actor])
        .then((v) => (typeof v === 'string' && !same(v, ZeroHash) ? v : undefined))
        .catch(() => undefined));
    if (!credentialHash) {
      throw new CustodyCredentialVpError(
        'COMPANY_CREDENTIAL_REQUIRED',
        'An active Company Role Credential is required to present company identity.',
        409,
      );
    }
    const agent = await this.agent();
    const issuerDid = await this.trustedAuthorityDid();
    const credential = await this.loadCompanySource(actor, credentialHash);
    const verified = await verifyCompanyRoleCredential(
      agent,
      credential,
      actor,
      issuerDid,
      new Date(now * 1000),
    );
    if (!verified.verified || normalizeHash(verified.credentialHash!) !== normalizeHash(credentialHash)) {
      throw new CustodyCredentialVpError(
        'COMPANY_CREDENTIAL_INVALID',
        'The current Company Role Credential could not be verified.',
        409,
      );
    }

    const refs = this.references();
    const { sdJwt, attestation, bindingTransaction } = await ensureCompanyWalletAttestation({
      agent,
      refs,
      retrieveEncrypted: (cid) => this.retrieveRaw(cid),
      store: (content, key) => this.dependencies.contentStore.encryptAndStore(content, key),
      wallet: actor,
      credentialHash,
      credential,
      issuerDid,
      now,
      createError: (code, message, status) => new CustodyCredentialVpError(code, message, status),
    });

    const expandedRequestedClaims = companyDisclosureGroup(request.requestedClaims);
    const allowedKeys = new Set([
      ...COMPANY_IDENTITY_BINDING_CLAIMS,
      ...expandedRequestedClaims,
    ]);
    const claims = Object.fromEntries(
      Object.entries(credential.credentialSubject).filter(
        ([key]) => key in attestation && allowedKeys.has(key),
      ),
    );

    return {
      requestId,
      credentialKind: 'COMPANY_ROLE' as const,
      sdJwt,
      ...(bindingTransaction ? { bindingTransaction } : {}),
      requestedClaims: expandedRequestedClaims,
      claims,
      issuer: {
        did: issuerDid,
        name:
          typeof (credential.issuer as { name?: unknown } | undefined)?.name === 'string'
            ? ((credential.issuer as { name: string }).name)
            : 'TraceChain Demo Authority',
      },
      walletContext: {
        ...domain,
        holder: actor,
        verifier: request.requester,
        challenge: request.challenge,
        requestId,
        purpose: request.purpose,
        batchId: request.batchId ?? ZeroHash,
        issuedAt: now,
        expiresAt: Math.min(
          request.expiresAt,
          Math.floor(Date.parse(credential.expirationDate) / 1000),
        ),
      },
      walletDomain: domain,
    };
  }

  async respond(sessionId: string | undefined, requestId: string, presentation: string) {
    const { request, reference } = await this.loadRequest(sessionId, requestId, 'holder');
    this.requireOpen(reference);
    const now = this.now();

    const parsedProof = this.requireWalletPresentation(presentation);
    const signedAt = parsedProof.proof.context.issuedAt;
    if (
      !Number.isSafeInteger(signedAt) ||
      signedAt > now + 60 ||
      signedAt < (request.createdAt ?? 0)
    ) {
      throw new CustodyCredentialVpError(
        'PRESENTATION_INVALID',
        'The presentation timestamp is invalid.',
        400,
      );
    }

    const verification = await this.verifyPresentationPayload(request, presentation, now);
    if (verification.revoked) {
      throw new CustodyCredentialVpError(
        'CREDENTIAL_REVOKED',
        'The underlying credential has been revoked or suspended on-chain.',
        409,
      );
    }
    if (!verification.valid) {
      throw new CustodyCredentialVpError(
        'PRESENTATION_INVALID',
        verification.reason ?? 'The presentation signature or disclosed claims did not verify.',
        400,
      );
    }

    const stored = await this.dependencies.contentStore.encryptAndStore(
      presentation,
      `${requestId}-custody-vp-response`,
    );

    return {
      requestId,
      transaction: this.references().prepare('respond', [
        requestId,
        reference.challengeHash,
        sha256(presentation),
        stored.cid,
      ]),
    };
  }

  async verify(sessionId: string | undefined, requestId: string) {
    const { request, reference } = await this.loadRequest(sessionId, requestId, 'requester');
    if (!reference.responseCid || reference.status === 0 || reference.status === 1) {
      throw new CustodyCredentialVpError(
        'PRESENTATION_NOT_RECEIVED',
        'The holder has not submitted a presentation for this request yet.',
        409,
      );
    }

    const now = this.now();
    if (reference.expiresAt <= now && reference.status !== 3) {
      return {
        requestId,
        status: 'EXPIRED' as const,
        reason: 'The presentation request has expired.',
        transaction: this.references().prepare('review', [requestId, true]),
      };
    }

    let presentation: string;
    try {
      presentation = await this.retrieve(reference.responseCid, reference.responseHash);
    } catch (error) {
      return {
        requestId,
        status: 'VERIFICATION_FAILED' as const,
        reason: error instanceof Error ? error.message : 'Unable to retrieve response payload.',
        transaction: this.references().prepare('review', [requestId, true]),
      };
    }

    const verification = await this.verifyPresentationPayload(request, presentation, now);
    if (verification.revoked) {
      return {
        requestId,
        status: 'REVOKED' as const,
        reason: 'The underlying credential is no longer valid on-chain.',
        transaction: this.references().prepare('review', [requestId, true]),
      };
    }
    if (!verification.valid) {
      return {
        requestId,
        status: 'VERIFICATION_FAILED' as const,
        reason: verification.reason ?? 'Presentation verification failed.',
        transaction: this.references().prepare('review', [requestId, true]),
      };
    }

    return {
      requestId,
      status: 'VERIFIED' as const,
      disclosedClaims: verification.disclosedClaims ?? {},
      transaction: this.references().prepare('review', [requestId, false]),
    };
  }

  async reject(sessionId: string | undefined, requestId: string) {
    const { reference } = await this.loadRequest(sessionId, requestId, 'holder');
    if (reference.status !== 1) {
      throw new CustodyCredentialVpError(
        'PRESENTATION_REQUEST_ANSWERED',
        'This request is not in a pending state that can be rejected.',
        409,
      );
    }
    return {
      requestId,
      transaction: this.references().prepare('review', [requestId, true]),
    };
  }

  private async enforcePermissionMatrix(input: {
    actor: string;
    requesterRole: CompanyRole;
    holderWallet: string;
    resourceType: CustodyVpResourceType;
    resourceId: string;
    credentialKind: CustodyVpCredentialKind;
    batchId?: string;
  }): Promise<{ holderRole: CredentialActorRole; resolvedBatchId?: string }> {
    const { actor, requesterRole, holderWallet, resourceType, resourceId, credentialKind } = input;

    const requireKind = (
      allowed: readonly CustodyVpCredentialKind[],
      message: string,
    ) => {
      if (!allowed.includes(credentialKind)) {
        throw new CustodyCredentialVpError('PERMISSION_DENIED', message, 403);
      }
    };

    if (requesterRole === CompanyRole.DISTRIBUTOR) {
      if (resourceType === 'CUSTODY_OFFER') {
        const offer = await this.readCustodyOffer(resourceId);
        if (!same(offer.distributor, actor) || !same(offer.sender, holderWallet)) {
          throw new CustodyCredentialVpError(
            'PERMISSION_DENIED',
            'You must be the participating Distributor and the holder must be the offering counterparty.',
            403,
          );
        }
        this.assertBatchMatches(input.batchId, offer.batchId);
        if (offer.kind === 2) {
          await this.assertOnChainRole(holderWallet, 'MANUFACTURER');
          requireKind(
            ['COMPANY_ROLE', 'PRODUCT_BATCH'],
            'Only COMPANY_ROLE or PRODUCT_BATCH presentations can be requested for product custody offers.',
          );
          return { holderRole: 'MANUFACTURER', resolvedBatchId: input.batchId ?? offer.batchId };
        }
        await this.assertOnChainRole(holderWallet, 'SUPPLIER');
        requireKind(
          ['COMPANY_ROLE', 'INGREDIENT_BATCH'],
          'Only COMPANY_ROLE or INGREDIENT_BATCH presentations can be requested for ingredient custody offers.',
        );
        return { holderRole: 'SUPPLIER', resolvedBatchId: input.batchId ?? offer.batchId };
      }

      if (resourceType === 'SHIPMENT') {
        const shipment = await this.readShipment(resourceId);
        this.assertBatchMatches(input.batchId, shipment.batchId);
        if (same(shipment.recipient, actor) && same(shipment.sender, holderWallet)) {
          const holderRole = await this.resolveAuthorizedRole(holderWallet, [
            'SUPPLIER',
            'MANUFACTURER',
          ]);
          if (holderRole === 'SUPPLIER') {
            requireKind(
              ['COMPANY_ROLE', 'INGREDIENT_BATCH'],
              'Distributors can only request COMPANY_ROLE or INGREDIENT_BATCH from Suppliers.',
            );
          } else {
            requireKind(
              ['COMPANY_ROLE', 'PRODUCT_BATCH'],
              'Distributors can only request COMPANY_ROLE or PRODUCT_BATCH from Manufacturers.',
            );
          }
          return { holderRole, resolvedBatchId: input.batchId ?? shipment.batchId };
        }
        if (
          (same(shipment.sender, actor) || same(shipment.carrier, actor)) &&
          same(shipment.recipient, holderWallet)
        ) {
          await this.assertOnChainRole(holderWallet, 'RETAILER');
          requireKind(
            ['COMPANY_ROLE'],
            'Distributors can only request COMPANY_ROLE presentations from Retailers.',
          );
          return { holderRole: 'RETAILER', resolvedBatchId: input.batchId ?? shipment.batchId };
        }
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'You are not a participating Distributor for this shipment and holder.',
          403,
        );
      }

      if (resourceType === 'CUSTODY_TRANSFER') {
        const transfer = await this.readCustodyTransfer(resourceId);
        this.assertBatchMatches(input.batchId, transfer.batchId);
        const participating = same(transfer.sender, actor) || same(transfer.recipient, actor);
        if (!participating) {
          throw new CustodyCredentialVpError(
            'PERMISSION_DENIED',
            'You must be a participating Distributor on this custody transfer.',
            403,
          );
        }
        if (same(transfer.sender, actor) && same(transfer.recipient, holderWallet)) {
          await this.assertOnChainRole(holderWallet, 'RETAILER');
          requireKind(
            ['COMPANY_ROLE'],
            'Distributors can only request COMPANY_ROLE presentations from Retailers.',
          );
          return { holderRole: 'RETAILER', resolvedBatchId: input.batchId ?? transfer.batchId };
        }
        const productManufacturer = await this.readProductManufacturer(
          input.batchId ?? transfer.batchId,
        );
        if (
          (same(transfer.recipient, actor) && same(transfer.sender, holderWallet)) ||
          (productManufacturer && same(productManufacturer, holderWallet))
        ) {
          await this.assertOnChainRole(holderWallet, 'MANUFACTURER');
          requireKind(
            ['COMPANY_ROLE', 'PRODUCT_BATCH'],
            'Distributors can only request COMPANY_ROLE or PRODUCT_BATCH from Manufacturers.',
          );
          return {
            holderRole: 'MANUFACTURER',
            resolvedBatchId: input.batchId ?? transfer.batchId,
          };
        }
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'The requested holder is not a Manufacturer or Retailer counterparty on this transfer.',
          403,
        );
      }

      if (resourceType === 'ORDER') {
        const orderContext = await this.readOrderParticipants(resourceId);
        this.assertBatchMatches(input.batchId, orderContext.batchId);
        if (
          (same(orderContext.buyer, actor) || same(orderContext.distributor, actor)) &&
          same(orderContext.supplier, holderWallet)
        ) {
          await this.assertOnChainRole(holderWallet, 'MANUFACTURER');
          requireKind(
            ['COMPANY_ROLE', 'PRODUCT_BATCH'],
            'Distributors can only request COMPANY_ROLE or PRODUCT_BATCH from Manufacturers.',
          );
          return {
            holderRole: 'MANUFACTURER',
            resolvedBatchId: input.batchId ?? orderContext.batchId,
          };
        }
        if (
          (same(orderContext.supplier, actor) || same(orderContext.distributor, actor)) &&
          same(orderContext.buyer, holderWallet)
        ) {
          await this.assertOnChainRole(holderWallet, 'RETAILER');
          requireKind(
            ['COMPANY_ROLE'],
            'Distributors can only request COMPANY_ROLE presentations from Retailers.',
          );
          return { holderRole: 'RETAILER', resolvedBatchId: input.batchId ?? orderContext.batchId };
        }
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'You are not a participating Distributor for this order and holder.',
          403,
        );
      }

      // CUSTODY_POSITION
      const ingredientPos = await this.tryReadCustodyPosition(resourceId);
      if (ingredientPos) {
        if (!same(ingredientPos.distributor, actor)) {
          throw new CustodyCredentialVpError(
            'PERMISSION_DENIED',
            'You must be the custody Distributor for this position.',
            403,
          );
        }
        this.assertBatchMatches(input.batchId, ingredientPos.batchId);
        if (same(ingredientPos.supplier, holderWallet)) {
          await this.assertOnChainRole(holderWallet, 'SUPPLIER');
          requireKind(
            ['COMPANY_ROLE', 'INGREDIENT_BATCH'],
            'Distributors can only request COMPANY_ROLE or INGREDIENT_BATCH from Suppliers.',
          );
          return {
            holderRole: 'SUPPLIER',
            resolvedBatchId: input.batchId ?? ingredientPos.batchId,
          };
        }
        if (await this.manufacturerHasOrderForPosition(holderWallet, resourceId)) {
          await this.assertOnChainRole(holderWallet, 'MANUFACTURER');
          requireKind(
            ['COMPANY_ROLE'],
            'Distributors can only request COMPANY_ROLE from ordering Manufacturers on ingredient positions.',
          );
          return {
            holderRole: 'MANUFACTURER',
            resolvedBatchId: input.batchId ?? ingredientPos.batchId,
          };
        }
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'The requested holder is not the position Supplier or an ordering Manufacturer.',
          403,
        );
      }

      const productPos = await this.readProductPosition(resourceId, input.batchId);
      if (!same(productPos.manufacturer, holderWallet)) {
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'The requested holder is not the product Manufacturer.',
          403,
        );
      }
      await this.assertOnChainRole(holderWallet, 'MANUFACTURER');
      const distributorHasStock = await this.hasProductStock(
        productPos.batchId,
        actor,
        productPos.location,
      );
      if (!distributorHasStock && productPos.totalQuantity <= 0n) {
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'No active product position stock found for this Distributor.',
          403,
        );
      }
      requireKind(
        ['COMPANY_ROLE', 'PRODUCT_BATCH'],
        'Distributors can only request COMPANY_ROLE or PRODUCT_BATCH from Manufacturers.',
      );
      return { holderRole: 'MANUFACTURER', resolvedBatchId: productPos.batchId };
    }

    if (requesterRole === CompanyRole.MANUFACTURER) {
      if (!['CUSTODY_POSITION', 'ORDER', 'CUSTODY_TRANSFER', 'SHIPMENT'].includes(resourceType)) {
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'Manufacturers can only request presentations for custody positions, orders, transfers, or shipments.',
          403,
        );
      }

      if (resourceType === 'CUSTODY_POSITION') {
        const position = await this.readCustodyPosition(resourceId);
        const hasOrderableStock = position.quantity > 0n && position.available > 0n;
        if (!hasOrderableStock && !(await this.manufacturerHasOrderForPosition(actor, resourceId))) {
          throw new CustodyCredentialVpError(
            'PERMISSION_DENIED',
            'Manufacturers can only request presentations for custody positions with active orderable stock or an associated order.',
            403,
          );
        }
        this.assertBatchMatches(input.batchId, position.batchId);
        if (same(position.supplier, holderWallet)) {
          await this.assertOnChainRole(holderWallet, 'SUPPLIER');
          requireKind(
            ['COMPANY_ROLE', 'INGREDIENT_BATCH'],
            'Manufacturers can only request COMPANY_ROLE or INGREDIENT_BATCH from Suppliers.',
          );
          return { holderRole: 'SUPPLIER', resolvedBatchId: input.batchId ?? position.batchId };
        }
        if (same(position.distributor, holderWallet)) {
          await this.assertOnChainRole(holderWallet, 'DISTRIBUTOR');
          requireKind(
            ['COMPANY_ROLE'],
            'Manufacturers can only request COMPANY_ROLE presentations from Distributors.',
          );
          return { holderRole: 'DISTRIBUTOR', resolvedBatchId: input.batchId ?? position.batchId };
        }
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'The requested holder is not a participant in this custody position.',
          403,
        );
      }

      if (resourceType === 'CUSTODY_TRANSFER') {
        const transfer = await this.readCustodyTransfer(resourceId);
        this.assertBatchMatches(input.batchId, transfer.batchId);
        const participating = same(transfer.sender, actor) || same(transfer.recipient, actor);
        if (!participating) {
          throw new CustodyCredentialVpError(
            'PERMISSION_DENIED',
            'You must be a participating Manufacturer on this custody transfer.',
            403,
          );
        }
        const isCounterparty =
          (same(transfer.sender, actor) && same(transfer.recipient, holderWallet)) ||
          (same(transfer.recipient, actor) && same(transfer.sender, holderWallet));
        if (!isCounterparty) {
          throw new CustodyCredentialVpError(
            'PERMISSION_DENIED',
            'The requested holder is not the counterparty on this custody transfer.',
            403,
          );
        }
        const holderRole = await this.resolveAuthorizedRole(holderWallet, [
          'DISTRIBUTOR',
          'RETAILER',
        ]);
        requireKind(
          ['COMPANY_ROLE'],
          'Manufacturers can only request COMPANY_ROLE presentations on custody transfers.',
        );
        return { holderRole, resolvedBatchId: input.batchId ?? transfer.batchId };
      }

      if (resourceType === 'SHIPMENT') {
        const shipment = await this.readShipment(resourceId);
        this.assertBatchMatches(input.batchId, shipment.batchId);
        if (!same(shipment.sender, actor) || !same(shipment.recipient, holderWallet)) {
          throw new CustodyCredentialVpError(
            'PERMISSION_DENIED',
            'You must be the sending Manufacturer and the holder must be the receiving Retailer.',
            403,
          );
        }
        await this.assertOnChainRole(holderWallet, 'RETAILER');
        requireKind(
          ['COMPANY_ROLE'],
          'Manufacturers can only request COMPANY_ROLE presentations from Retailers.',
        );
        return { holderRole: 'RETAILER', resolvedBatchId: input.batchId ?? shipment.batchId };
      }

      // ORDER
      const orderContext = await this.readOrderParticipants(resourceId);
      this.assertBatchMatches(input.batchId, orderContext.batchId);
      if (same(orderContext.buyer, actor)) {
        if (same(orderContext.supplier, holderWallet)) {
          await this.assertOnChainRole(holderWallet, 'SUPPLIER');
          requireKind(
            ['COMPANY_ROLE', 'INGREDIENT_BATCH'],
            'Manufacturers can only request COMPANY_ROLE or INGREDIENT_BATCH from Suppliers.',
          );
          return { holderRole: 'SUPPLIER', resolvedBatchId: input.batchId ?? orderContext.batchId };
        }
        if (orderContext.distributor && same(orderContext.distributor, holderWallet)) {
          await this.assertOnChainRole(holderWallet, 'DISTRIBUTOR');
          requireKind(
            ['COMPANY_ROLE'],
            'Manufacturers can only request COMPANY_ROLE presentations from Distributors.',
          );
          return {
            holderRole: 'DISTRIBUTOR',
            resolvedBatchId: input.batchId ?? orderContext.batchId,
          };
        }
      }
      if (same(orderContext.supplier, actor)) {
        if (orderContext.distributor && same(orderContext.distributor, holderWallet)) {
          await this.assertOnChainRole(holderWallet, 'DISTRIBUTOR');
          requireKind(
            ['COMPANY_ROLE'],
            'Manufacturers can only request COMPANY_ROLE presentations from Distributors.',
          );
          return {
            holderRole: 'DISTRIBUTOR',
            resolvedBatchId: input.batchId ?? orderContext.batchId,
          };
        }
        if (same(orderContext.buyer, holderWallet)) {
          const holderRole = await this.resolveAuthorizedRole(holderWallet, [
            'RETAILER',
            'DISTRIBUTOR',
          ]);
          requireKind(
            ['COMPANY_ROLE'],
            'Manufacturers can only request COMPANY_ROLE presentations from order buyers.',
          );
          return { holderRole, resolvedBatchId: input.batchId ?? orderContext.batchId };
        }
      }
      throw new CustodyCredentialVpError(
        'PERMISSION_DENIED',
        'You are not a participating Manufacturer for this order and holder.',
        403,
      );
    }

    if (requesterRole === CompanyRole.SUPPLIER) {
      if (!['ORDER', 'SHIPMENT', 'CUSTODY_POSITION'].includes(resourceType)) {
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'Suppliers can only request presentations for orders, shipments, or custody positions.',
          403,
        );
      }
      await this.assertOnChainRole(holderWallet, 'MANUFACTURER');
      requireKind(
        ['COMPANY_ROLE'],
        'Suppliers can only request COMPANY_ROLE presentations from Manufacturers.',
      );

      if (resourceType === 'ORDER') {
        const orderContext = await this.readOrderParticipants(resourceId);
        if (!same(orderContext.supplier, actor) || !same(orderContext.buyer, holderWallet)) {
          throw new CustodyCredentialVpError(
            'PERMISSION_DENIED',
            'You must be the selling Supplier and the holder must be the buying Manufacturer.',
            403,
          );
        }
        this.assertBatchMatches(input.batchId, orderContext.batchId);
        return {
          holderRole: 'MANUFACTURER',
          resolvedBatchId: input.batchId ?? orderContext.batchId,
        };
      }

      if (resourceType === 'SHIPMENT') {
        const shipment = await this.readShipment(resourceId);
        if (!same(shipment.sender, actor) || !same(shipment.recipient, holderWallet)) {
          throw new CustodyCredentialVpError(
            'PERMISSION_DENIED',
            'You must be the sending Supplier and the holder must be the receiving Manufacturer.',
            403,
          );
        }
        this.assertBatchMatches(input.batchId, shipment.batchId);
        return {
          holderRole: 'MANUFACTURER',
          resolvedBatchId: input.batchId ?? shipment.batchId,
        };
      }

      // CUSTODY_POSITION
      const position = await this.readCustodyPosition(resourceId);
      if (
        !same(position.supplier, actor) ||
        !(await this.manufacturerHasOrderForPosition(holderWallet, resourceId))
      ) {
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'You must be the position Supplier and the Manufacturer must have an order for this position.',
          403,
        );
      }
      this.assertBatchMatches(input.batchId, position.batchId);
      return { holderRole: 'MANUFACTURER', resolvedBatchId: input.batchId ?? position.batchId };
    }

    if (requesterRole === CompanyRole.RETAILER) {
      if (!['ORDER', 'SHIPMENT', 'CUSTODY_TRANSFER', 'CUSTODY_POSITION'].includes(resourceType)) {
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'Retailers can only request presentations for orders, shipments, custody transfers, or custody positions.',
          403,
        );
      }

      if (resourceType === 'ORDER') {
        const orderContext = await this.readOrderParticipants(resourceId);
        if (!same(orderContext.buyer, actor)) {
          throw new CustodyCredentialVpError(
            'PERMISSION_DENIED',
            'Only the buying Retailer can request presentations for this order.',
            403,
          );
        }
        this.assertBatchMatches(input.batchId, orderContext.batchId);
        const batchId = input.batchId ?? orderContext.batchId;
        const productManufacturer = await this.readProductManufacturer(batchId);
        if (orderContext.distributor && same(orderContext.distributor, holderWallet)) {
          await this.assertOnChainRole(holderWallet, 'DISTRIBUTOR');
          requireKind(
            ['COMPANY_ROLE'],
            'Retailers can only request COMPANY_ROLE presentations from Distributors.',
          );
          return { holderRole: 'DISTRIBUTOR', resolvedBatchId: batchId };
        }
        if (same(orderContext.supplier, holderWallet)) {
          const holderRole = await this.resolveAuthorizedRole(holderWallet, [
            'MANUFACTURER',
            'DISTRIBUTOR',
          ]);
          if (holderRole === 'DISTRIBUTOR') {
            requireKind(
              ['COMPANY_ROLE'],
              'Retailers can only request COMPANY_ROLE presentations from Distributors.',
            );
          } else {
            requireKind(
              ['COMPANY_ROLE', 'PRODUCT_BATCH'],
              'Retailers can only request COMPANY_ROLE or PRODUCT_BATCH from Manufacturers.',
            );
          }
          return { holderRole, resolvedBatchId: batchId };
        }
        if (productManufacturer && same(productManufacturer, holderWallet)) {
          await this.assertOnChainRole(holderWallet, 'MANUFACTURER');
          requireKind(
            ['COMPANY_ROLE', 'PRODUCT_BATCH'],
            'Retailers can only request COMPANY_ROLE or PRODUCT_BATCH from Manufacturers.',
          );
          return { holderRole: 'MANUFACTURER', resolvedBatchId: batchId };
        }
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'The requested holder is not a Manufacturer or Distributor on this order.',
          403,
        );
      }

      if (resourceType === 'SHIPMENT') {
        const shipment = await this.readShipment(resourceId);
        if (!same(shipment.recipient, actor)) {
          throw new CustodyCredentialVpError(
            'PERMISSION_DENIED',
            'Only the receiving Retailer can request presentations for this shipment.',
            403,
          );
        }
        this.assertBatchMatches(input.batchId, shipment.batchId);
        const batchId = input.batchId ?? shipment.batchId;
        const productManufacturer = await this.readProductManufacturer(batchId);
        if (same(shipment.carrier, holderWallet)) {
          await this.assertOnChainRole(holderWallet, 'DISTRIBUTOR');
          requireKind(
            ['COMPANY_ROLE'],
            'Retailers can only request COMPANY_ROLE presentations from Distributors.',
          );
          return { holderRole: 'DISTRIBUTOR', resolvedBatchId: batchId };
        }
        if (same(shipment.sender, holderWallet)) {
          const holderRole = await this.resolveAuthorizedRole(holderWallet, [
            'MANUFACTURER',
            'DISTRIBUTOR',
          ]);
          if (holderRole === 'DISTRIBUTOR') {
            requireKind(
              ['COMPANY_ROLE'],
              'Retailers can only request COMPANY_ROLE presentations from Distributors.',
            );
          } else {
            requireKind(
              ['COMPANY_ROLE', 'PRODUCT_BATCH'],
              'Retailers can only request COMPANY_ROLE or PRODUCT_BATCH from Manufacturers.',
            );
          }
          return { holderRole, resolvedBatchId: batchId };
        }
        if (productManufacturer && same(productManufacturer, holderWallet)) {
          await this.assertOnChainRole(holderWallet, 'MANUFACTURER');
          requireKind(
            ['COMPANY_ROLE', 'PRODUCT_BATCH'],
            'Retailers can only request COMPANY_ROLE or PRODUCT_BATCH from Manufacturers.',
          );
          return { holderRole: 'MANUFACTURER', resolvedBatchId: batchId };
        }
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'The requested holder is not a Manufacturer or Distributor on this shipment.',
          403,
        );
      }

      if (resourceType === 'CUSTODY_TRANSFER') {
        const transfer = await this.readCustodyTransfer(resourceId);
        if (!same(transfer.recipient, actor) && !same(transfer.sender, actor)) {
          throw new CustodyCredentialVpError(
            'PERMISSION_DENIED',
            'Only a participating Retailer can request presentations for this custody transfer.',
            403,
          );
        }
        this.assertBatchMatches(input.batchId, transfer.batchId);
        const batchId = input.batchId ?? transfer.batchId;
        const productManufacturer = await this.readProductManufacturer(batchId);
        if (same(transfer.sender, holderWallet)) {
          const holderRole = await this.resolveAuthorizedRole(holderWallet, [
            'MANUFACTURER',
            'DISTRIBUTOR',
          ]);
          if (holderRole === 'DISTRIBUTOR') {
            requireKind(
              ['COMPANY_ROLE'],
              'Retailers can only request COMPANY_ROLE presentations from Distributors.',
            );
          } else {
            requireKind(
              ['COMPANY_ROLE', 'PRODUCT_BATCH'],
              'Retailers can only request COMPANY_ROLE or PRODUCT_BATCH from Manufacturers.',
            );
          }
          return { holderRole, resolvedBatchId: batchId };
        }
        if (productManufacturer && same(productManufacturer, holderWallet)) {
          await this.assertOnChainRole(holderWallet, 'MANUFACTURER');
          requireKind(
            ['COMPANY_ROLE', 'PRODUCT_BATCH'],
            'Retailers can only request COMPANY_ROLE or PRODUCT_BATCH from Manufacturers.',
          );
          return { holderRole: 'MANUFACTURER', resolvedBatchId: batchId };
        }
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'The requested holder is not a Manufacturer or Distributor on this custody transfer.',
          403,
        );
      }

      // CUSTODY_POSITION (product position)
      const productPos = await this.readProductPosition(resourceId, input.batchId);
      if (same(productPos.manufacturer, holderWallet)) {
        await this.assertOnChainRole(holderWallet, 'MANUFACTURER');
        requireKind(
          ['COMPANY_ROLE', 'PRODUCT_BATCH'],
          'Retailers can only request COMPANY_ROLE or PRODUCT_BATCH from Manufacturers.',
        );
        return { holderRole: 'MANUFACTURER', resolvedBatchId: productPos.batchId };
      }
      await this.assertOnChainRole(holderWallet, 'DISTRIBUTOR');
      const distributorHasStock = await this.hasProductStock(
        productPos.batchId,
        holderWallet,
        productPos.location,
      );
      if (!distributorHasStock) {
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'The requested Distributor has no active stock for this product position.',
          403,
        );
      }
      requireKind(
        ['COMPANY_ROLE'],
        'Retailers can only request COMPANY_ROLE presentations from Distributors.',
      );
      return { holderRole: 'DISTRIBUTOR', resolvedBatchId: productPos.batchId };
    }

    throw new CustodyCredentialVpError(
      'PERMISSION_DENIED',
      'Your role is not permitted to request custody credential presentations.',
      403,
    );
  }

  private async resolveAuthorizedRole<T extends CredentialActorRole>(
    wallet: string,
    candidates: readonly T[],
  ): Promise<T> {
    for (const candidate of candidates) {
      const authorized = await this.dependencies.gateway
        .read('stakeholders', 'isAuthorized', [wallet, ROLE_NUMBERS[candidate]])
        .then((v) => Boolean(v))
        .catch(() => false);
      if (authorized) return candidate;
    }
    throw new CustodyCredentialVpError(
      'PERMISSION_DENIED',
      `The target holder wallet is not an active ${candidates.join(' or ')}.`,
      403,
    );
  }

  private async assertOnChainRole(wallet: string, expectedRole: CredentialActorRole) {
    const authorized = await this.dependencies.gateway
      .read('stakeholders', 'isAuthorized', [wallet, ROLE_NUMBERS[expectedRole]])
      .then((v) => Boolean(v))
      .catch(() => false);
    if (!authorized) {
      throw new CustodyCredentialVpError(
        'PERMISSION_DENIED',
        `The target holder wallet is not an active ${expectedRole}.`,
        403,
      );
    }
  }

  private assertBatchMatches(
    inputBatchId: string | undefined,
    resourceBatchId: string | undefined,
  ) {
    if (!inputBatchId) return;
    if (
      !resourceBatchId ||
      same(resourceBatchId, ZeroHash) ||
      !same(inputBatchId, resourceBatchId)
    ) {
      throw new CustodyCredentialVpError(
        'BATCH_MISMATCH',
        'The requested batchId does not match the authoritative resource batch.',
        400,
      );
    }
  }

  private async manufacturerHasOrderForPosition(actor: string, positionId: string) {
    const gatewayWithEvents = this.dependencies.gateway as Partial<Pick<OrdersGateway, 'events'>>;
    if (!gatewayWithEvents.events) return false;
    const orderEvents = await gatewayWithEvents
      .events('orders', 'OrderRequested')
      .catch(() => []);
    for (const event of orderEvents) {
      if (!same(String(event.buyer ?? ''), actor) || !event.orderId) continue;
      const custodyOrder = await this.dependencies.gateway
        .read('delivery', 'custodyOrders', [event.orderId])
        .catch(() => undefined);
      if (custodyOrder?.positionId && same(String(custodyOrder.positionId), positionId)) {
        return true;
      }
    }
    return false;
  }

  private async readCustodyOffer(offerId: string) {
    const record = await this.dependencies.repository?.findPrivate('transfers', offerId);
    if (record) {
      const decrypted = await this.dependencies.contentStore.decrypt(record.payload);
      const parsed = JSON.parse(decrypted) as {
        kind?: number;
        sender?: string;
        distributor?: string;
        batchId?: string;
      };
      if (parsed.sender && parsed.distributor) {
        return {
          kind: parsed.kind !== undefined ? Number(parsed.kind) : undefined,
          sender: parsed.sender,
          distributor: parsed.distributor,
          batchId: parsed.batchId,
        };
      }
    }
    throw new CustodyCredentialVpError('RESOURCE_NOT_FOUND', 'Custody offer not found.', 404);
  }

  private async readShipment(shipmentId: string) {
    const road = await this.dependencies.gateway
      .read('delivery', 'getRoadShipment', [shipmentId])
      .catch(() => undefined);
    if (road?.sender && road?.recipient) {
      return {
        sender: String(road.sender),
        recipient: String(road.recipient),
        carrier: undefined as string | undefined,
        batchId: typeof road.batchId === 'string' ? road.batchId : undefined,
      };
    }
    const direct = await this.dependencies.gateway
      .read('orders', 'getShipment', [shipmentId])
      .catch(() => undefined);
    if (direct?.sender && direct?.recipient) {
      return {
        sender: String(direct.sender),
        recipient: String(direct.recipient),
        carrier: undefined as string | undefined,
        batchId: typeof direct.batchId === 'string' ? direct.batchId : undefined,
      };
    }
    const pd = await this.dependencies.gateway
      .read('productDelivery', 'get', [shipmentId])
      .catch(() => undefined);
    if (pd && Number(pd.mode) > 0) {
      const order = await this.dependencies.gateway
        .read('orders', 'getOrder', [shipmentId])
        .catch(() => undefined);
      if (order?.buyer && order?.seller && !same(order.buyer, ZeroAddress)) {
        const requestedBatch = await this.dependencies.gateway
          .read('orders', 'requestedBatch', [shipmentId])
          .catch(() => undefined);
        const batchId =
          typeof requestedBatch === 'string' && !same(requestedBatch, ZeroHash)
            ? requestedBatch
            : typeof order.proposedBatch === 'string' && !same(order.proposedBatch, ZeroHash)
              ? order.proposedBatch
              : undefined;
        return {
          sender: String(order.seller),
          recipient: String(order.buyer),
          carrier:
            typeof pd.distributor === 'string' && !same(pd.distributor, ZeroAddress)
              ? String(pd.distributor)
              : undefined,
          batchId,
        };
      }
    }
    const transfer = await this.dependencies.gateway
      .read('custody', 'getTransfer', [shipmentId])
      .catch(() => undefined);
    if (transfer?.sender && transfer?.recipient && !same(transfer.sender, ZeroAddress)) {
      return {
        sender: String(transfer.sender),
        recipient: String(transfer.recipient),
        carrier: undefined as string | undefined,
        batchId: typeof transfer.productBatchId === 'string' ? transfer.productBatchId : undefined,
      };
    }
    throw new CustodyCredentialVpError('RESOURCE_NOT_FOUND', 'Shipment not found.', 404);
  }

  private async readCustodyTransfer(transferId: string) {
    const transfer = await this.dependencies.gateway
      .read('custody', 'getTransfer', [transferId])
      .catch(() => undefined);
    if (!transfer?.sender || !transfer?.recipient || same(transfer.sender, ZeroAddress)) {
      throw new CustodyCredentialVpError('RESOURCE_NOT_FOUND', 'Custody transfer not found.', 404);
    }
    return {
      sender: String(transfer.sender),
      recipient: String(transfer.recipient),
      batchId: typeof transfer.productBatchId === 'string' ? transfer.productBatchId : undefined,
    };
  }

  private async tryReadCustodyPosition(positionId: string) {
    const raw = await this.dependencies.gateway
      .read('delivery', 'getPosition', [positionId])
      .catch(() => undefined);
    const pos = raw?.position ?? raw;
    if (!pos?.supplier || !pos?.distributor || same(pos.supplier, ZeroAddress)) {
      return undefined;
    }
    const quantity = pos.quantity !== undefined ? BigInt(pos.quantity) : 0n;
    const available = raw?.available !== undefined ? BigInt(raw.available) : quantity;
    return {
      supplier: String(pos.supplier),
      distributor: String(pos.distributor),
      batchId: typeof pos.batchId === 'string' ? pos.batchId : undefined,
      quantity,
      available,
    };
  }

  private async readCustodyPosition(positionId: string) {
    const pos = await this.tryReadCustodyPosition(positionId);
    if (!pos) {
      throw new CustodyCredentialVpError('RESOURCE_NOT_FOUND', 'Custody position not found.', 404);
    }
    return pos;
  }

  private async readProductManufacturer(batchId: string | undefined) {
    if (!batchId || same(batchId, ZeroHash)) return undefined;
    const product = await this.dependencies.gateway
      .read('products', 'getProduct', [batchId])
      .catch(() => undefined);
    if (!product?.manufacturer || same(String(product.manufacturer), ZeroAddress)) {
      return undefined;
    }
    return String(product.manufacturer);
  }

  private async readProductPosition(resourceId: string, batchId?: string) {
    const productBatchId = batchId ?? resourceId;
    const product = await this.dependencies.gateway
      .read('products', 'getProduct', [productBatchId])
      .catch(() => undefined);
    if (!product?.manufacturer || same(String(product.manufacturer), ZeroAddress)) {
      throw new CustodyCredentialVpError('RESOURCE_NOT_FOUND', 'Custody position not found.', 404);
    }
    return {
      batchId: productBatchId,
      manufacturer: String(product.manufacturer),
      totalQuantity: product.totalQuantity !== undefined ? BigInt(product.totalQuantity) : 0n,
      location: !same(resourceId, productBatchId) ? resourceId : undefined,
    };
  }

  private async hasProductStock(batchId: string, holder: string, location?: string) {
    if (location) {
      const stock = await this.dependencies.gateway
        .read('custody', 'locationStock', [batchId, holder, location])
        .catch(() => 0n);
      if (BigInt(stock ?? 0) > 0n) return true;
    }
    const inv = await this.dependencies.gateway
      .read('custody', 'getInventory', [batchId, holder])
      .catch(() => undefined);
    return BigInt(inv?.available ?? 0) > 0n || BigInt(inv?.reserved ?? 0) > 0n;
  }

  private async readOrderParticipants(orderId: string) {
    const order = await this.dependencies.gateway
      .read('orders', 'getOrder', [orderId])
      .catch(() => undefined);
    if (!order?.buyer || !order?.seller || same(order.buyer, ZeroAddress)) {
      throw new CustodyCredentialVpError('RESOURCE_NOT_FOUND', 'Order not found.', 404);
    }
    const requestedBatch = await this.dependencies.gateway
      .read('orders', 'requestedBatch', [orderId])
      .catch(() => undefined);
    const batchId =
      typeof requestedBatch === 'string' && !same(requestedBatch, ZeroHash)
        ? requestedBatch
        : typeof order.proposedBatch === 'string' && !same(order.proposedBatch, ZeroHash)
          ? order.proposedBatch
          : undefined;
    const delivery = await this.dependencies.gateway
      .read('delivery', 'get', [orderId])
      .catch(() => undefined);
    let distributor: string | undefined =
      typeof delivery?.distributor === 'string' && !same(delivery.distributor, ZeroAddress)
        ? delivery.distributor
        : undefined;
    if (!distributor) {
      const productDelivery = await this.dependencies.gateway
        .read('productDelivery', 'get', [orderId])
        .catch(() => undefined);
      if (
        typeof productDelivery?.distributor === 'string' &&
        !same(productDelivery.distributor, ZeroAddress)
      ) {
        distributor = productDelivery.distributor;
      }
    }
    if (!distributor) {
      const custodyOrder = await this.dependencies.gateway
        .read('delivery', 'custodyOrders', [orderId])
        .catch(() => undefined);
      if (custodyOrder?.positionId && !same(custodyOrder.positionId, ZeroHash)) {
        const pos = await this.tryReadCustodyPosition(String(custodyOrder.positionId));
        distributor = pos?.distributor;
      }
    }
    return {
      buyer: String(order.buyer),
      supplier: String(order.seller),
      distributor,
      batchId,
    };
  }

  private async verifyPresentationPayload(
    request: StoredCustodyVpRequest,
    presentation: string,
    now: number,
    walletProofNow = now,
  ): Promise<{
    valid: boolean;
    revoked?: boolean;
    reason?: string;
    disclosedClaims?: Record<string, unknown>;
  }> {
    const domain = this.references().domain;
    let parsedProof;
    try {
      parsedProof = this.requireWalletPresentation(presentation);
      verifyWalletPresentation(parsedProof, {
        chainId: domain.chainId,
        verifyingContract: domain.verifyingContract,
        requestId: request.requestId,
        verifier: request.requester,
        holder: request.holderWallet,
        purpose: request.purpose,
        challenge: request.challenge,
        batchId: request.batchId ?? ZeroHash,
        now: walletProofNow,
        expiresAt: request.expiresAt,
      });
    } catch (error) {
      return {
        valid: false,
        reason: error instanceof Error ? error.message : 'Wallet proof verification failed.',
      };
    }

    const agent = await this.agent();
    const expectedEcosystemId = this.dependencies.ecosystemId?.();

    if (request.credentialKind === 'INGREDIENT_BATCH') {
      const batchId = request.batchId ?? request.resourceId;
      const batch = await this.dependencies.gateway
        .read('ingredients', 'getBatch', [batchId])
        .catch(() => undefined);
      if (!batch || !batch.supplier || !same(String(batch.supplier), request.holderWallet)) {
        return {
          valid: false,
          revoked: true,
          reason: 'Ingredient batch is missing or not owned by the holder.',
        };
      }
      const credentialId = typeof batch.credentialId === 'string' ? batch.credentialId : undefined;
      if (!credentialId || same(credentialId, ZeroHash)) {
        return {
          valid: false,
          revoked: true,
          reason: 'Ingredient credential is not registered on-chain.',
        };
      }
      const onChainValid = await this.dependencies.gateway
        .read('credentials', 'isCredentialValid', [credentialId])
        .catch(() => false);
      if (onChainValid !== true) {
        return { valid: false, revoked: true, reason: 'Ingredient credential is revoked.' };
      }

      const issuerDid = await findSupplierIssuerDid(agent, request.holderWallet);
      if (!issuerDid) {
        return { valid: false, reason: 'Supplier issuer DID could not be resolved.' };
      }

      try {
        const verified = await verifyIngredientSdJwtPresentation(agent, presentation, {
          audience: request.requester,
          batchId,
          issuerDid,
          nonce: request.challenge,
          now: walletProofNow,
          requiredClaims: request.requestedClaims,
          supplierWallet: request.holderWallet,
          context: {
            requestId: request.requestId,
            purpose: request.purpose,
            expiresAt: request.expiresAt,
          },
          walletDomain: domain,
        });
        const credExp = Number(verified.payload.exp);
        if (!Number.isFinite(credExp) || credExp <= now) {
          return { valid: false, reason: 'Ingredient credential has expired.' };
        }
        if (Number(verified.payload.chainId) !== domain.chainId) {
          return { valid: false, reason: 'Ingredient credential chainId mismatch.' };
        }
        if (expectedEcosystemId && verified.payload.ecosystemId !== expectedEcosystemId) {
          return { valid: false, reason: 'Ingredient credential ecosystemId mismatch.' };
        }
        return {
          valid: true,
          disclosedClaims: extractDisclosedClaims(verified.payload, INGREDIENT_METADATA_KEYS),
        };
      } catch (error) {
        return {
          valid: false,
          reason:
            error instanceof Error
              ? error.message
              : 'Ingredient SD-JWT presentation verification failed.',
        };
      }
    }

    if (request.credentialKind === 'PRODUCT_BATCH') {
      const batchId = request.batchId ?? request.resourceId;
      const product = await this.dependencies.gateway
        .read('products', 'getProduct', [batchId])
        .catch(() => undefined);
      if (
        !product ||
        !product.manufacturer ||
        !same(String(product.manufacturer), request.holderWallet)
      ) {
        return {
          valid: false,
          revoked: true,
          reason: 'Product batch is missing or not owned by the holder.',
        };
      }
      const transferable = await this.dependencies.gateway
        .read('products', 'isTransferable', [batchId])
        .catch(() => false);
      if (transferable !== true) {
        return {
          valid: false,
          revoked: true,
          reason: 'Product batch is not transferable on-chain.',
        };
      }
      const { metadata, batchCredential } = await this.readVerifiedProductMetadata(product).catch(
        (error) => ({
          metadata: undefined,
          batchCredential: undefined,
          error: error instanceof Error ? error.message : 'Product metadata is unavailable.',
        }),
      );
      const credentialId =
        typeof batchCredential?.credentialId === 'string'
          ? batchCredential.credentialId
          : undefined;
      if (!metadata || !batchCredential || !credentialId || same(credentialId, ZeroHash)) {
        return {
          valid: false,
          revoked: true,
          reason: 'Product batch credential is not registered in verified metadata.',
        };
      }
      const onChainValid = await this.dependencies.gateway
        .read('credentials', 'isCredentialValid', [credentialId])
        .catch(() => false);
      if (onChainValid !== true) {
        return {
          valid: false,
          revoked: true,
          reason: 'Product batch credential is revoked or no longer valid on-chain.',
        };
      }
      const issuerDid = await findManufacturerIssuerDid(agent, request.holderWallet);
      if (!issuerDid) {
        return { valid: false, reason: 'Manufacturer issuer DID could not be resolved.' };
      }
      try {
        const sdJwtPayload = JSON.parse(
          Buffer.from(parsedProof.presentation.split('.')[1] ?? '', 'base64url').toString('utf8'),
        ) as Record<string, unknown>;
        const batchRegistry =
          (await this.dependencies.gateway
            .read('orders', 'products')
            .then((v) => (typeof v === 'string' && !same(v, ZeroAddress) ? v : undefined))
            .catch(() => undefined)) ?? String(sdJwtPayload.batchRegistry ?? '');
        const credentialRegistry =
          typeof batchCredential.credentialRegistry === 'string'
            ? batchCredential.credentialRegistry
            : String(sdJwtPayload.credentialRegistry ?? '');
        const onChainLinks = await this.dependencies.gateway
          .read('products', 'getIngredientLinks', [batchId])
          .catch(() => undefined);
        const ingredientLinks = Array.isArray(onChainLinks)
          ? onChainLinks.map((link: Record<string, unknown>) => ({
              batchId: String(link.batchId),
              quantity: String(link.quantity),
            }))
          : Array.isArray(metadata.ingredientLinks)
            ? (metadata.ingredientLinks as Array<{ batchId: string; quantity: string }>)
            : undefined;
        const rawUnit = String(product.unit ?? metadata.unit ?? '');
        const unit = /^0x[0-9a-fA-F]{64}$/.test(rawUnit)
          ? decodeBytes32String(rawUnit)
          : rawUnit;
        const ecosystemId = expectedEcosystemId ?? String(sdJwtPayload.ecosystemId ?? '');
        if (expectedEcosystemId && sdJwtPayload.ecosystemId !== expectedEcosystemId) {
          return { valid: false, reason: 'Product batch credential ecosystemId mismatch.' };
        }
        const expectedClaims: BatchCredentialClaims = {
          ...(metadata.category ? { category: String(metadata.category) } : {}),
          ...(metadata.productionLocationName
            ? { productionLocationName: String(metadata.productionLocationName) }
            : {}),
          ...(metadata.quality ? { quality: metadata.quality as BatchCredentialClaims['quality'] } : {}),
          ...(Array.isArray(metadata.certifications)
            ? { certifications: metadata.certifications as BatchCredentialClaims['certifications'] }
            : {}),
          ...(ingredientLinks ? { ingredientLinks } : {}),
          credentialId,
          credentialModel: 'batch-v1',
          ecosystemId,
          chainId: domain.chainId,
          credentialRegistry,
          batchRegistry,
          batchKind: 'product',
          batchId,
          issuerWallet: getAddress(String(product.manufacturer)),
          batchReference: String(metadata.batchReference ?? ''),
          name: String(metadata.productName ?? metadata.name ?? ''),
          totalRegisteredQuantity: String(product.totalQuantity ?? ''),
          unit,
          producedAt: Number(product.producedAt ?? 0),
          expiresAt: Number(product.expiresAt ?? 0),
        };
        if (!Number.isFinite(expectedClaims.expiresAt) || expectedClaims.expiresAt <= now) {
          return { valid: false, reason: 'Product batch credential has expired.' };
        }
        const disclosed = await verifyBatchDisclosure(agent, parsedProof.presentation, {
          claims: expectedClaims,
          issuerDid,
          now: walletProofNow,
          fields: request.requestedClaims,
        });
        return {
          valid: true,
          disclosedClaims: extractDisclosedClaims(disclosed, INGREDIENT_METADATA_KEYS),
        };
      } catch (error) {
        return {
          valid: false,
          reason:
            error instanceof Error
              ? error.message
              : 'Product batch SD-JWT presentation verification failed.',
        };
      }
    }

    // COMPANY_ROLE
    const issuerDid = await this.trustedAuthorityDid();
    try {
      const verified = await verifyCompanyIdentitySdJwt(agent, presentation, {
        walletDomain: domain,
        wallet: request.holderWallet,
        batchId: request.batchId ?? ZeroHash,
        expiresAt: request.expiresAt,
        audience: request.requester,
        challenge: request.challenge,
        requestId: request.requestId,
        issuerDid,
        purpose: request.purpose,
        now: walletProofNow,
        requiredClaims: request.requestedClaims,
      });

      const credExp = Number(verified.payload.exp);
      if (!Number.isFinite(credExp) || credExp <= now) {
        return { valid: false, reason: 'Company identity credential has expired.' };
      }
      if (
        verified.payload.chainId !== undefined &&
        Number(verified.payload.chainId) !== domain.chainId
      ) {
        return { valid: false, reason: 'Company identity credential chainId mismatch.' };
      }
      if (expectedEcosystemId && verified.payload.ecosystemId !== expectedEcosystemId) {
        return { valid: false, reason: 'Company identity credential ecosystemId mismatch.' };
      }

      const sourceCredentialHash = String(verified.payload.sourceCredentialHash ?? '');
      if (!sourceCredentialHash || same(sourceCredentialHash, ZeroHash)) {
        return {
          valid: false,
          revoked: true,
          reason: 'Company role credential hash is missing.',
        };
      }
      const credentialId = await this.dependencies.gateway
        .read('credentials', 'credentialIdByHash', [sourceCredentialHash])
        .then((v) => (typeof v === 'string' ? v : undefined))
        .catch(() => undefined);
      if (!credentialId || same(credentialId, ZeroHash)) {
        return {
          valid: false,
          revoked: true,
          reason: 'Company role credential is not registered on-chain.',
        };
      }
      const onChainValid = await this.dependencies.gateway
        .read('credentials', 'isCredentialValid', [credentialId])
        .catch(() => false);
      if (onChainValid !== true) {
        return {
          valid: false,
          revoked: true,
          reason: 'Company role credential is no longer valid on-chain.',
        };
      }

      return {
        valid: true,
        disclosedClaims: extractDisclosedClaims(verified.payload, COMPANY_METADATA_KEYS),
      };
    } catch (error) {
      return {
        valid: false,
        reason:
          error instanceof Error
            ? error.message
            : 'Company identity SD-JWT presentation verification failed.',
      };
    }
  }

  private async loadIngredientBatchSdJwt(batchId: string, supplierWallet: string) {
    const localRecord = await this.dependencies.ingredientRecords?.find(batchId);
    if (localRecord?.encryptedPayload) {
      const decrypted = await this.dependencies.contentStore.decrypt(localRecord.encryptedPayload);
      const parsed = JSON.parse(decrypted) as { sdJwt?: string };
      if (parsed.sdJwt) {
        const claims = await readIngredientSdJwtClaims(parsed.sdJwt);
        return { fullSdJwt: parsed.sdJwt, claims };
      }
    }

    const batch = await this.dependencies.gateway
      .read('ingredients', 'getBatch', [batchId])
      .catch(() => undefined);
    if (!batch || !same(String(batch.supplier), supplierWallet)) {
      throw new CustodyCredentialVpError(
        'INGREDIENT_CREDENTIAL_NOT_FOUND',
        'The Supplier ingredient batch credential could not be found.',
        404,
      );
    }
    const credential = await this.dependencies.gateway
      .read('credentials', 'getCredential', [batch.credentialId])
      .catch(() => undefined);
    const cid = typeof credential?.encryptedCid === 'string' ? credential.encryptedCid : '';
    if (!cid) {
      throw new CustodyCredentialVpError(
        'INGREDIENT_CREDENTIAL_NOT_FOUND',
        'No encrypted ingredient credential is stored for this batch.',
        404,
      );
    }
    const raw = await this.retrieveRaw(cid);
    const parsed = JSON.parse(raw) as { sdJwt?: string };
    if (!parsed.sdJwt) {
      throw new CustodyCredentialVpError(
        'INGREDIENT_CREDENTIAL_FORMAT_UNSUPPORTED',
        'The stored ingredient credential is not an SD-JWT.',
        409,
      );
    }
    const claims = await readIngredientSdJwtClaims(parsed.sdJwt);
    return { fullSdJwt: parsed.sdJwt, claims };
  }

  private async readVerifiedProductMetadata(product: Record<string, unknown>) {
    const publicCid = typeof product.publicCid === 'string' ? product.publicCid : '';
    const metadataHash = typeof product.metadataHash === 'string' ? product.metadataHash : undefined;
    if (!publicCid) {
      throw new CustodyCredentialVpError(
        'PRODUCT_CREDENTIAL_NOT_FOUND',
        'No public metadata CID is stored for this product batch.',
        404,
      );
    }
    const serialized = await this.retrieveRaw(publicCid);
    if (metadataHash && !same(sha256(serialized), metadataHash)) {
      throw new CustodyCredentialVpError(
        'CONTENT_HASH_MISMATCH',
        'The product metadata hash does not match the on-chain commitment.',
        409,
      );
    }
    const metadata = JSON.parse(serialized) as Record<string, unknown>;
    const batchCredential =
      metadata.batchCredential && typeof metadata.batchCredential === 'object'
        ? (metadata.batchCredential as Record<string, unknown>)
        : undefined;
    return { metadata, batchCredential };
  }

  private async loadProductBatchSdJwt(batchId: string, manufacturerWallet: string) {
    const product = await this.dependencies.gateway
      .read('products', 'getProduct', [batchId])
      .catch(() => undefined);
    if (!product || !same(String(product.manufacturer), manufacturerWallet)) {
      throw new CustodyCredentialVpError(
        'PRODUCT_CREDENTIAL_NOT_FOUND',
        'The Manufacturer product batch credential could not be found.',
        404,
      );
    }
    const { batchCredential } = await this.readVerifiedProductMetadata(product);
    const cid =
      typeof batchCredential?.encryptedCredentialCid === 'string'
        ? batchCredential.encryptedCredentialCid
        : '';
    if (!cid) {
      throw new CustodyCredentialVpError(
        'PRODUCT_CREDENTIAL_NOT_FOUND',
        'No encrypted product batch credential is stored for this batch.',
        404,
      );
    }
    const raw = await this.retrieveRaw(cid);
    const parsed = JSON.parse(raw) as { sdJwt?: string };
    if (!parsed.sdJwt) {
      throw new CustodyCredentialVpError(
        'PRODUCT_CREDENTIAL_FORMAT_UNSUPPORTED',
        'The stored product batch credential is not an SD-JWT.',
        409,
      );
    }
    if (
      typeof batchCredential?.credentialHash === 'string' &&
      !same(sha256(parsed.sdJwt), batchCredential.credentialHash)
    ) {
      throw new CustodyCredentialVpError(
        'CONTENT_HASH_MISMATCH',
        'The product batch credential hash does not match the verified metadata.',
        409,
      );
    }
    const claims = await readIngredientSdJwtClaims(parsed.sdJwt);
    return { fullSdJwt: parsed.sdJwt, claims };
  }

  private async loadCompanySource(
    wallet: string,
    expectedHash: string,
  ): Promise<CompanyRoleCredential> {
    const credentialId = await this.dependencies.gateway
      .read('credentials', 'credentialIdByHash', [expectedHash])
      .then((v) => (typeof v === 'string' && !same(v, ZeroHash) ? v : undefined))
      .catch(() => undefined);
    if (!credentialId) {
      throw new CustodyCredentialVpError(
        'COMPANY_CREDENTIAL_REVOKED',
        'The Company Role Credential is not registered on-chain.',
        409,
      );
    }
    const onChainValid = await this.dependencies.gateway
      .read('credentials', 'isCredentialValid', [credentialId])
      .catch(() => false);
    if (onChainValid !== true) {
      throw new CustodyCredentialVpError(
        'COMPANY_CREDENTIAL_REVOKED',
        'The Company Role Credential is revoked or no longer valid on-chain.',
        409,
      );
    }
    const onChain = await this.dependencies.gateway
      .read('credentials', 'getCredential', [credentialId])
      .catch(() => undefined);
    if (onChain?.encryptedCid) {
      const raw = await this.retrieveRaw(String(onChain.encryptedCid));
      return companyRoleCredentialSchema.parse(JSON.parse(raw));
    }
    const records = await this.dependencies.companyRoleRepository?.list();
    const record = records?.find(
      (r) =>
        same(r.applicantWallet, wallet) &&
        normalizeHash(r.credentialHash) === normalizeHash(expectedHash),
    );
    if (!record) {
      throw new CustodyCredentialVpError(
        'COMPANY_CREDENTIAL_NOT_FOUND',
        'The Company Role Credential source could not be found.',
        404,
      );
    }
    const decrypted = await this.dependencies.contentStore.decrypt(record.encryptedPayload);
    return companyRoleCredentialSchema.parse(JSON.parse(decrypted));
  }

  private requireWalletPresentation(presentation: string) {
    let parsed;
    try {
      parsed = parseWalletPresentation(presentation);
    } catch {
      throw new CustodyCredentialVpError(
        'PRESENTATION_INVALID',
        'The presentation must be a valid TRACECHAIN_EIP712_VP_V1 envelope.',
        400,
      );
    }
    if (!parsed) {
      throw new CustodyCredentialVpError(
        'PRESENTATION_INVALID',
        'The presentation must be wrapped in TRACECHAIN_EIP712_VP_V1.',
        400,
      );
    }
    return parsed;
  }

  private async loadRequest(
    sessionId: string | undefined,
    requestId: string,
    only?: 'holder' | 'requester',
  ) {
    const session = await this.requireActorSession(sessionId);
    const actor = getAddress(session.address);
    const references = this.references();
    const reference = await references.get(requestId);
    if (!reference) {
      throw new CustodyCredentialVpError(
        'VP_REQUEST_NOT_FOUND',
        'The credential presentation request was not found.',
        404,
      );
    }
    const isHolder = same(actor, reference.presenter);
    const isRequester = same(actor, reference.verifier);
    if (!isHolder && !isRequester) {
      throw new CustodyCredentialVpError(
        'VP_REQUEST_FORBIDDEN',
        'You are not a participant in this credential presentation request.',
        403,
      );
    }
    if (only === 'holder' && !isHolder) {
      throw new CustodyCredentialVpError(
        'HOLDER_ONLY',
        'Only the credential holder can perform this action.',
        403,
      );
    }
    if (only === 'requester' && !isRequester) {
      throw new CustodyCredentialVpError(
        'REQUESTER_ONLY',
        'Only the requesting company can verify this presentation.',
        403,
      );
    }
    const serialized = await this.retrieve(reference.requestCid, reference.requestHash);
    const request = this.parseRequest(
      JSON.parse(serialized),
      requestId,
      reference,
      references.domain,
    );
    return { request, reference, actor };
  }

  private parseRequest(
    value: unknown,
    requestId: string,
    reference: CompanyProofReference,
    domain: { chainId: number; verifyingContract: string },
  ): StoredCustodyVpRequest {
    const request = storedRequestSchema.parse(value);
    if (
      request.chainId !== domain.chainId ||
      !same(request.registry, domain.verifyingContract) ||
      !same(request.requestId, requestId) ||
      !same(request.holderWallet, reference.presenter) ||
      !same(request.requester, reference.verifier) ||
      id(request.challenge) !== reference.challengeHash ||
      request.expiresAt !== reference.expiresAt
    ) {
      throw new CustodyCredentialVpError(
        'ON_CHAIN_RECORD_MISMATCH',
        'The custody credential request differs from its on-chain reference.',
        409,
      );
    }
    return request;
  }

  private requireOpen(reference: CompanyProofReference) {
    if (reference.status !== 1) {
      throw new CustodyCredentialVpError(
        'PRESENTATION_REQUEST_ANSWERED',
        'This request is not in a pending state.',
        409,
      );
    }
    if (reference.expiresAt <= this.now()) {
      throw new CustodyCredentialVpError(
        'PRESENTATION_REQUEST_EXPIRED',
        'This request has expired.',
        409,
      );
    }
  }

  private async retrieve(cid: string, expectedHash: string) {
    const content = await this.retrieveRaw(cid);
    if (!same(sha256(content), expectedHash)) {
      throw new CustodyCredentialVpError(
        'CONTENT_HASH_MISMATCH',
        'The encrypted content hash does not match the on-chain commitment.',
        409,
      );
    }
    return content;
  }

  private async retrieveRaw(cid: string) {
    const content = await this.dependencies.contentStore.retrieveAndDecrypt?.(cid);
    if (!content) {
      throw new CustodyCredentialVpError(
        'CONTENT_UNAVAILABLE',
        'The encrypted credential content could not be retrieved.',
        503,
      );
    }
    return content;
  }

  private async requireActorSession(sessionId: string | undefined) {
    const session = await this.dependencies.authService.getSession(sessionId, {
      includeCompanyIdentity: false,
    });
    assertAuthorizationAvailable(session);
    if (!session.authenticated || !session.authorizationReady || !session.address) {
      throw new CustodyCredentialVpError(
        'AUTHORIZATION_REQUIRED',
        'Sign in with an active authorized company wallet.',
        403,
      );
    }
    return session;
  }

  private references() {
    const refs = this.dependencies.references?.();
    if (!refs) {
      throw new CustodyCredentialVpError(
        'COMPANY_PROOF_REGISTRY_REQUIRED',
        'CompanyProofRegistry is not configured.',
        503,
      );
    }
    return refs;
  }

  private async agent() {
    if (!this.dependencies.agentProvider) {
      throw new CustodyCredentialVpError(
        'SSI_AGENT_UNAVAILABLE',
        'The SSI verification agent is not configured.',
        503,
      );
    }
    return this.dependencies.agentProvider();
  }

  private async trustedAuthorityDid() {
    const did = await this.dependencies.trustedAuthorityDid?.().catch(() => undefined);
    if (!did) {
      throw new CustodyCredentialVpError(
        'AUTHORITY_DID_UNAVAILABLE',
        'The TraceChain authority identity is not configured.',
        503,
      );
    }
    return did;
  }

  private now() {
    return Math.floor((this.dependencies.clock?.() ?? new Date()).getTime() / 1000);
  }
}
