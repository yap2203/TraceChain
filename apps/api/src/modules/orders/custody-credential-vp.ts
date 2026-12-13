import { createHash, randomBytes } from 'node:crypto';
import { decodeBytes32String, getAddress, hexlify, id, ZeroAddress, ZeroHash } from 'ethers';
import { z } from 'zod';
import { onEventIndexUpdate } from '../blockchain/contract-events.js';
import {
  BATCH_DISPLAY_FIELDS,
  companyDisclosureGroup,
  CompanyRole,
  expandIngredientRequestedClaims,
  CURRENT_INGREDIENT_REQUEST_CLAIMS,
  COMPANY_EVIDENCE_CLAIMS,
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
  presentBatchSdJwt,
  presentIngredientSdJwt,
  TRACECHAIN_DEMO_AUTHORITY_NAME,
  readIngredientSdJwtClaims,
  verifyBatchDisclosure,
  verifyCompanyIdentitySdJwt,
  verifyCompanyRoleCredential,
  verifyIngredientSdJwtPresentation,
  type BatchCredentialClaims,
  type CompanyRoleCredential,
} from '@tracechain/ssi';
import { assertAuthorizationAvailable, type AuthService } from '../auth/auth.service.js';
import { decodeCertificationFile } from '../ingredient-batches/certification-documents.js';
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
import { tipReadBlock } from '../blockchain/read-timing.js';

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

export const availableRequestClaimsSchema = createCustodyVpRequestSchema.pick({
  resourceType: true,
  resourceId: true,
  holderWallet: true,
  credentialKind: true,
  batchId: true,
});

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

type IssuerView = { did: string; name?: string; role?: 'ECOSYSTEM_ADMIN'; wallet?: string };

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
  /** The on-chain ecosystem administrator wallet, shown beside the authority DID that signs for it. */
  ecosystemAdminWallet?: () => Promise<string | undefined>;
  /** Registered company name for a wallet, when the directory knows it. */
  companyName?: (wallet: string) => Promise<string | undefined>;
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
    return (
      (holderRole === 'MANUFACTURER' || holderRole === 'DISTRIBUTOR') &&
      credentialKind === 'COMPANY_ROLE'
    );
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

  const isProductContext = Boolean(
    input.productCredential ||
    (input.manufacturerWallet && !input.supplierWallet && !input.ingredientCredential),
  );

  if (input.ingredientCredential || (input.batchId && !isProductContext)) {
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

  if (input.productCredential || (input.batchId && isProductContext)) {
    const holder =
      input.manufacturerWallet ??
      input.companyCredentials?.find((c) => c.roleLabel.toUpperCase() === 'MANUFACTURER')?.wallet ??
      ZeroAddress;
    const batchIdForProduct = input.productCredential?.batchId ?? input.batchId;
    const vp = pickLatestVp('PRODUCT_BATCH', holder);
    items.push({
      id: `product:${batchIdForProduct ?? input.resourceId}`,
      credentialKind: 'PRODUCT_BATCH',
      label: 'Product Batch Credential',
      holderWallet: holder,
      holderRole: 'MANUFACTURER',
      mandatory: true,
      attached: Boolean(input.productCredential?.attached),
      credentialId: input.productCredential?.credentialId ?? null,
      attachmentStatus: input.productCredential?.status ?? null,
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
      ...(company.attachTo ? { attachTarget: company.attachTo } : {}),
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

const DISPLAY_VERIFICATION_TTL_MS = 30_000;
const displayVerifications = new Map<
  string,
  {
    result: {
      valid: boolean;
      revoked?: boolean;
      reason?: string;
      disclosedClaims?: Record<string, unknown>;
      presentedIssuer?: string;
    };
    until: number;
  }
>();
/** Drops reused display verifications; a confirmed chain event does this automatically. */
let displayEpoch = 0;

export function clearDisplayVerifications() {
  displayEpoch += 1;
  displayVerifications.clear();
}
// A confirmed event may revoke or change a credential; reset and unreadable updates also clear.
onEventIndexUpdate((update) => {
  if (update.kind !== 'scan' || update.logs.length > 0) clearDisplayVerifications();
});

export class CustodyCredentialVpService implements CredentialPanelProvider<
  Parameters<typeof buildCredentialPanel>[0]
> {
  private readonly rejectionReasons = new Map<string, string>();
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
    if (!requesterRoleName || requesterRoleName === 'SYSTEM_ADMIN') {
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

    const unavailable = await this.unavailableRequestClaims(
      input.credentialKind,
      holderWallet,
      resolvedBatchId ?? input.batchId,
    );
    const impossible = input.requestedClaims.filter((claim) => unavailable?.includes(claim));
    if (impossible.length)
      throw new CustodyCredentialVpError(
        'REQUESTED_CLAIMS_UNAVAILABLE',
        'This credential does not contain every requested field. Remove the unavailable fields and try again.',
        409,
      );

    const now = this.now();
    const existing = await this.listForActor(actor, true);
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

  /**
   * Request claims the holder's credential has no value for, so the requester is never offered
   * (or allowed to send) a field nobody can disclose. Undetermined (null) means "do not restrict".
   */
  private async unavailableRequestClaims(
    kind: CustodyVpCredentialKind,
    holderWallet: string,
    batchId?: string,
  ): Promise<string[] | null> {
    try {
      if (kind === 'INGREDIENT_BATCH') {
        if (!batchId) return null;
        const { claims } = await this.loadIngredientBatchSdJwt(batchId, holderWallet);
        const keys = Object.keys(claims);
        return CURRENT_INGREDIENT_REQUEST_CLAIMS.map(([id]) => id as string).filter(
          (claim) =>
            !(claim === 'certifications'
              ? keys.some((key) => key.startsWith('certification_'))
              : claim === 'certificationDocuments'
                ? keys.some((key) => key.startsWith('certificationDocuments_'))
                : keys.includes(claim)),
        );
      }
      if (kind === 'PRODUCT_BATCH') {
        if (!batchId) return null;
        const { claims } = await this.loadProductBatchSdJwt(batchId, holderWallet);
        const keys = Object.keys(claims);
        return (BATCH_DISPLAY_FIELDS as readonly string[]).filter((claim) => !keys.includes(claim));
      }
      if (kind === 'COMPANY_ROLE') {
        const hash = await this.readChain('stakeholders', 'credentialHashOf', [holderWallet]);
        if (typeof hash !== 'string' || same(hash, ZeroHash)) return null;
        const subject = (await this.loadCompanySource(holderWallet, hash))
          .credentialSubject as Record<string, unknown>;
        return COMPANY_EVIDENCE_CLAIMS.filter((claim) => {
          const value = subject[claim.credentialPath.split('.').pop()!];
          return value === undefined || value === null || value === '';
        }).map((claim) => claim.id);
      }
    } catch {
      // The credential could not be read right now; the holder's own response still enforces what exists.
    }
    return null;
  }

  /**
   * Ingredient fields the supplier's batch credential has no value for, for requesters who ask
   * from the catalogue (no custody resource). Same role gate as a VP request; nothing else is read.
   */
  async availableIngredientClaims(sessionId: string | undefined, rawInput: unknown) {
    const input = z
      .object({
        batchId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
        holderWallet: z.string().trim().min(1).max(64),
      })
      .parse(rawInput);
    const session = await this.requireActorSession(sessionId);
    const holderWallet = getAddress(input.holderWallet);
    const role = normalizeActorRole(session.role);
    if (same(getAddress(session.address), holderWallet) || !role || role === 'SYSTEM_ADMIN')
      throw new CustodyCredentialVpError(
        'PERMISSION_DENIED',
        'Your role is not permitted to request ingredient evidence.',
        403,
      );
    return {
      unavailable:
        (await this.unavailableRequestClaims('INGREDIENT_BATCH', holderWallet, input.batchId)) ??
        [],
    };
  }

  async availableRequestClaims(sessionId: string | undefined, rawInput: unknown) {
    const input = availableRequestClaimsSchema.parse(rawInput);
    const session = await this.requireActorSession(sessionId);
    const actor = getAddress(session.address);
    const holderWallet = getAddress(input.holderWallet);
    const requesterRole = session.role;
    const requesterRoleName = normalizeActorRole(requesterRole);
    if (same(actor, holderWallet) || !requesterRoleName || requesterRoleName === 'SYSTEM_ADMIN')
      throw new CustodyCredentialVpError(
        'PERMISSION_DENIED',
        'Your role is not permitted to request custody credential presentations.',
        403,
      );
    const { resolvedBatchId } = await this.enforcePermissionMatrix({
      actor,
      requesterRole: requesterRole!,
      holderWallet,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      credentialKind: input.credentialKind,
      batchId: input.batchId,
    });
    return {
      unavailable:
        (await this.unavailableRequestClaims(
          input.credentialKind,
          holderWallet,
          resolvedBatchId ?? input.batchId,
        )) ?? [],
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

  /**
   * Display-only verification, reused briefly per (request, response hash). Only definite outcomes
   * (valid, or revoked/invalid) are kept; transient failures never are. Any confirmed on-chain event
   * clears it, a credential's own expiry is re-checked on each hit, and verify()/respond() never use
   * it, so every security decision rests on a fresh verification. The duplicate-pending check in
   * createRequest passes fresh=true so a memoized status never blocks a new request.
   */
  private async verifyForDisplay(
    request: StoredCustodyVpRequest,
    reference: { responseCid?: string; responseHash?: string },
    now: number,
    fresh = false,
  ) {
    const key =
      `${request.requestId}:${reference.responseCid}:${reference.responseHash}`.toLowerCase();
    const memo = fresh ? undefined : displayVerifications.get(key);
    if (memo && memo.until > Date.now()) {
      const exp = Number(memo.result.disclosedClaims?.exp);
      if (!Number.isFinite(exp) || exp > now) return memo.result;
    }
    displayVerifications.delete(key);
    const epoch = displayEpoch;
    const presentation = await this.retrieve(reference.responseCid!, reference.responseHash!);
    const result = await this.verifyPresentationPayload(
      request,
      presentation,
      now,
      Math.min(now, request.expiresAt - 1),
    );
    // A tip read pins checks to a block the event index has not scanned, so it must not be reused.
    if (
      tipReadBlock() === undefined &&
      epoch === displayEpoch &&
      (result.valid || result.revoked === true)
    ) {
      displayVerifications.set(key, { result, until: Date.now() + DISPLAY_VERIFICATION_TTL_MS });
      while (displayVerifications.size > 500)
        displayVerifications.delete(displayVerifications.keys().next().value!);
    }
    return result;
  }

  async listForActor(actor: string, fresh = false): Promise<CustodyVpRequestSummary[]> {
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
          return await this.summarize(requestId, reference, now, authorityDid, fresh);
        } catch {
          return undefined;
        }
      }),
    );
    return summaries.filter((item): item is CustodyVpRequestSummary => item !== undefined);
  }

  /** One request for its requester or holder, verified as the list verifies it. */
  async getRequest(
    sessionId: string | undefined,
    requestId: string,
    fresh = false,
  ): Promise<CustodyVpRequestSummary> {
    const session = await this.requireActorSession(sessionId);
    const actor = getAddress(session.address);
    const reference = await this.references().get(requestId);
    // One answer for "missing" and "not yours", so an outsider learns nothing.
    const summary =
      reference && (same(actor, reference.presenter) || same(actor, reference.verifier))
        ? await this.summarize(
            requestId,
            reference,
            this.now(),
            await this.trustedAuthorityDid().catch(() => undefined),
            fresh,
          )
        : undefined;
    if (!summary)
      throw new CustodyCredentialVpError(
        'VP_REQUEST_NOT_FOUND',
        'This credential request is not available to your company. Refresh your requests.',
        404,
      );
    return summary;
  }

  /** `undefined` when the reference belongs to another kind of presentation. Throws when unreadable. */
  private async summarize(
    requestId: string,
    reference: CompanyProofReference,
    now: number,
    authorityDid: string | undefined,
    fresh: boolean,
  ): Promise<CustodyVpRequestSummary | undefined> {
    const references = this.references();
    const serialized = await this.retrieve(reference.requestCid, reference.requestHash);
    const parsed = JSON.parse(serialized);
    if (parsed?.kind !== CUSTODY_CREDENTIAL_VP_KIND) return undefined;
    const request = this.parseRequest(parsed, requestId, reference, references.domain);

    let status = mapRegistryStatus(reference, now);
    let disclosedClaims: Record<string, unknown> | undefined;
    let presentedIssuer: string | undefined;

    if ((status === 'VERIFIED' || status === 'SUBMITTED') && reference.responseCid) {
      try {
        const verified = await this.verifyForDisplay(request, reference, now, fresh);
        if (verified.revoked) {
          status = 'REVOKED';
        } else if (!verified.valid) {
          status = 'VERIFICATION_FAILED';
        } else {
          disclosedClaims = verified.disclosedClaims;
          presentedIssuer = 'presentedIssuer' in verified ? verified.presentedIssuer : undefined;
        }
      } catch {
        status = 'VERIFICATION_FAILED';
      }
    }

    let issuer: IssuerView | undefined;
    if (request.credentialKind === 'COMPANY_ROLE') {
      const issDid = typeof disclosedClaims?.iss === 'string' ? disclosedClaims.iss : authorityDid;
      if (issDid) {
        issuer = await this.describeIssuer(issDid, authorityDid);
        if (typeof disclosedClaims?.issuerName === 'string') {
          issuer = { ...issuer, name: disclosedClaims.issuerName };
        }
      }
    } else if (presentedIssuer ?? disclosedClaims?.iss) {
      issuer = await this.describeIssuer(
        String(presentedIssuer ?? disclosedClaims?.iss),
        authorityDid,
        request.holderWallet,
      );
    }

    const reason =
      status === 'REJECTED' ? this.rejectionReasons.get(requestId.toLowerCase()) : undefined;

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
      ...(reason ? { reason } : {}),
      ...((status === 'VERIFIED' || status === 'SUBMITTED') && disclosedClaims
        ? { disclosedClaims }
        : {}),
    };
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
        ...(issuerDid ? { issuer: await this.describeIssuer(issuerDid, undefined, actor) } : {}),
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
        ...(issuerDid ? { issuer: await this.describeIssuer(issuerDid, undefined, actor) } : {}),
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
      (await this.readChain('stakeholders', 'credentialHashOf', [actor]).then((v) =>
        typeof v === 'string' && !same(v, ZeroHash) ? v : undefined,
      ));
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
    if (
      !verified.verified ||
      normalizeHash(verified.credentialHash!) !== normalizeHash(credentialHash)
    ) {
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
    const allowedKeys = new Set([...COMPANY_IDENTITY_BINDING_CLAIMS, ...expandedRequestedClaims]);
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
        did:
          typeof (credential.issuer as { id?: unknown } | string | undefined) === 'string'
            ? (credential.issuer as string)
            : typeof (credential.issuer as { id?: unknown } | undefined)?.id === 'string'
              ? (credential.issuer as { id: string }).id
              : issuerDid,
        ...(typeof (credential.issuer as { name?: unknown } | undefined)?.name === 'string'
          ? { name: (credential.issuer as { name: string }).name }
          : {}),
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
      };
    }

    const verification = await this.verifyPresentationPayload(request, presentation, now);
    if (verification.revoked) {
      return {
        requestId,
        status: 'REVOKED' as const,
        reason: 'The underlying credential is no longer valid on-chain.',
      };
    }
    if (!verification.valid) {
      return {
        requestId,
        status: 'VERIFICATION_FAILED' as const,
        reason: verification.reason ?? 'Presentation verification failed.',
      };
    }

    return {
      requestId,
      status: 'VERIFIED' as const,
      disclosedClaims: verification.disclosedClaims ?? {},
      transaction: this.references().prepare('review', [requestId, false]),
    };
  }

  /** Requester-only: serves a document only if this exact verified presentation disclosed it. */
  async getSharedDocument(sessionId: string | undefined, requestId: string, documentId: string) {
    const { request, reference } = await this.loadRequest(sessionId, requestId, 'requester');
    const now = this.now();
    if (
      !reference.responseCid ||
      reference.status === 0 ||
      reference.status === 1 ||
      (reference.expiresAt <= now && reference.status !== 3)
    ) {
      throw new CustodyCredentialVpError(
        'PRESENTATION_NOT_AVAILABLE',
        'There is no active shared presentation for this request.',
        409,
      );
    }
    const verification = await this.verifyPresentationPayload(
      request,
      await this.retrieve(reference.responseCid, reference.responseHash),
      now,
    );
    if (!verification.valid || verification.revoked) {
      throw new CustodyCredentialVpError(
        'PRESENTATION_NOT_VALID',
        'The shared presentation is not valid, so its documents cannot be opened.',
        409,
      );
    }
    const allowed = Object.entries(verification.disclosedClaims ?? {})
      .filter(([key]) => /^(certification|quality)Documents_/.test(key))
      .flatMap(([, value]) => (value as { documents?: unknown[] } | null)?.documents ?? [])
      .find((file) => (file as { id?: unknown })?.id === documentId) as
      { sha256?: string; cid?: string } | undefined;
    if (!allowed?.cid || !allowed.sha256) {
      throw new CustodyCredentialVpError(
        'DOCUMENT_ACCESS_DENIED',
        'This document was not shared in this presentation.',
        403,
      );
    }
    const value = JSON.parse(await this.retrieveRaw(allowed.cid));
    let actualHash: string;
    try {
      actualHash = decodeCertificationFile(value).sha256;
    } catch {
      actualHash = 'invalid';
    }
    if (actualHash !== allowed.sha256) {
      throw new CustodyCredentialVpError(
        'DOCUMENT_HASH_MISMATCH',
        'Document integrity verification failed.',
        409,
      );
    }
    return { fileName: value.fileName, mimeType: value.mimeType, data: value.data };
  }

  async reject(sessionId: string | undefined, requestId: string, reason?: string) {
    const { request, reference, actor } = await this.loadRequest(sessionId, requestId);
    if (reference.status === 1) {
      if (!same(actor, request.holderWallet)) {
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'Only the requested holder can decline a pending presentation request.',
          403,
        );
      }
      return {
        requestId,
        transaction: this.references().prepare('review', [requestId, true]),
      };
    }
    if (reference.status === 2) {
      if (!same(actor, request.requester)) {
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'Only the requester can reject a submitted presentation.',
          403,
        );
      }
      const trimmedReason = reason?.trim() || 'Rejected by requester';
      this.rejectionReasons.set(requestId.toLowerCase(), trimmedReason);
      return {
        requestId,
        transaction: this.references().prepare('reject', [requestId, id(trimmedReason)]),
      };
    }
    throw new CustodyCredentialVpError(
      'PRESENTATION_REQUEST_ANSWERED',
      'This request is not in a state that can be rejected.',
      409,
    );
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

    const requireKind = (allowed: readonly CustodyVpCredentialKind[], message: string) => {
      if (!allowed.includes(credentialKind)) {
        throw new CustodyCredentialVpError('PERMISSION_DENIED', message, 403);
      }
    };

    if (resourceType !== 'CUSTODY_POSITION') return this.enforceParticipantMatrix(input);

    if (requesterRole === CompanyRole.DISTRIBUTOR) {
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
      if (resourceType === 'CUSTODY_POSITION') {
        const position = await this.readCustodyPosition(resourceId);
        const hasOrderableStock = position.quantity > 0n && position.available > 0n;
        if (
          !hasOrderableStock &&
          !(await this.manufacturerHasOrderForPosition(actor, resourceId))
        ) {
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
    }

    if (requesterRole === CompanyRole.SUPPLIER) {
      const holderRole = await this.resolveAuthorizedRole(holderWallet, [
        'MANUFACTURER',
        'DISTRIBUTOR',
      ]);
      requireKind(['COMPANY_ROLE'], 'Suppliers can only request COMPANY_ROLE presentations.');

      // CUSTODY_POSITION
      const position = await this.readCustodyPosition(resourceId);
      if (
        !same(position.supplier, actor) ||
        !(holderRole === 'DISTRIBUTOR'
          ? same(position.distributor, holderWallet)
          : await this.manufacturerHasOrderForPosition(holderWallet, resourceId))
      ) {
        throw new CustodyCredentialVpError(
          'PERMISSION_DENIED',
          'You must be the position Supplier and the holder must take part in this position.',
          403,
        );
      }
      this.assertBatchMatches(input.batchId, position.batchId);
      return { holderRole, resolvedBatchId: input.batchId ?? position.batchId };
    }

    if (requesterRole === CompanyRole.RETAILER) {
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

  /** Orders, offers and shipments: any participant may ask another, limited by the role matrix. */
  private async enforceParticipantMatrix(input: {
    actor: string;
    requesterRole: CompanyRole;
    holderWallet: string;
    resourceType: CustodyVpResourceType;
    resourceId: string;
    credentialKind: CustodyVpCredentialKind;
    batchId?: string;
  }): Promise<{ holderRole: CredentialActorRole; resolvedBatchId?: string }> {
    const { actor, holderWallet, resourceType, resourceId, credentialKind } = input;
    const { wallets, producer, batchId } = await this.readParticipants(resourceType, resourceId);
    const takesPart = (wallet: string) => wallets.some((entry) => same(entry, wallet));
    const denied = () =>
      new CustodyCredentialVpError(
        'PERMISSION_DENIED',
        'Your company may not request this credential from this company here.',
        403,
      );
    // The product's Manufacturer can be asked, but only a party to the record may ask.
    if (!takesPart(actor) || !(takesPart(holderWallet) || same(producer, holderWallet)))
      throw denied();
    this.assertBatchMatches(input.batchId, batchId);
    const holderRole = await this.resolveAuthorizedRole(holderWallet, [
      'SUPPLIER',
      'MANUFACTURER',
      'DISTRIBUTOR',
      'RETAILER',
    ]);
    if (
      !canActorRequestVp(
        normalizeActorRole(input.requesterRole),
        holderRole,
        holderWallet,
        credentialKind,
      )
    )
      throw denied();
    return { holderRole, resolvedBatchId: input.batchId ?? batchId };
  }

  private async readParticipants(
    resourceType: CustodyVpResourceType,
    resourceId: string,
  ): Promise<{ wallets: Array<string | undefined>; producer?: string; batchId?: string }> {
    if (resourceType === 'CUSTODY_OFFER') {
      const offer = await this.readCustodyOffer(resourceId);
      return { wallets: [offer.sender, offer.distributor], batchId: offer.batchId };
    }
    if (resourceType === 'ORDER') {
      const order = await this.readOrderParticipants(resourceId);
      return {
        wallets: [order.buyer, order.supplier, order.distributor],
        producer: await this.readProductManufacturer(order.batchId),
        batchId: order.batchId,
      };
    }
    if (resourceType === 'CUSTODY_TRANSFER') {
      const transfer = await this.readCustodyTransfer(resourceId);
      const carrier = await this.readChain('custody', 'productDeliveryCarrier', [resourceId]);
      const orderId = await this.readChain('custody', 'transferOrder', [resourceId]);
      const seller =
        typeof orderId === 'string' && orderId !== ZeroHash
          ? await this.readChain('orders', 'getOrder', [orderId]).then((order) =>
              order ? String((order as { seller?: unknown }).seller ?? '') : undefined,
            )
          : undefined;
      return {
        wallets: [
          transfer.sender,
          transfer.recipient,
          typeof carrier === 'string' ? carrier : undefined,
          seller,
        ],
        producer: await this.readProductManufacturer(transfer.batchId),
        batchId: transfer.batchId,
      };
    }
    const shipment = await this.readShipment(resourceId);
    return {
      wallets: [shipment.sender, shipment.recipient, shipment.carrier, shipment.supplier],
      batchId: shipment.batchId,
    };
  }

  private async resolveAuthorizedRole<T extends CredentialActorRole>(
    wallet: string,
    candidates: readonly T[],
  ): Promise<T> {
    for (const candidate of candidates) {
      const authorized = await this.readChain('stakeholders', 'isAuthorized', [
        wallet,
        ROLE_NUMBERS[candidate],
      ]).then((v) => Boolean(v));
      if (authorized) return candidate;
    }
    throw new CustodyCredentialVpError(
      'PERMISSION_DENIED',
      `The target holder wallet is not an active ${candidates.join(' or ')}.`,
      403,
    );
  }

  private async assertOnChainRole(wallet: string, expectedRole: CredentialActorRole) {
    const authorized = await this.readChain('stakeholders', 'isAuthorized', [
      wallet,
      ROLE_NUMBERS[expectedRole],
    ]).then((v) => Boolean(v));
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
    const orderEvents = await gatewayWithEvents.events('orders', 'OrderRequested').catch(() => []);
    for (const event of orderEvents) {
      if (!same(String(event.buyer ?? ''), actor) || !event.orderId) continue;
      const custodyOrder = await this.readChain('delivery', 'custodyOrders', [event.orderId]);
      if (custodyOrder?.positionId && same(String(custodyOrder.positionId), positionId)) {
        return true;
      }
    }
    return false;
  }

  /** A reverted or empty read means the record does not exist; any other failure is a temporary outage. */
  private async readChain(contract: string, method: string, args: unknown[] = []) {
    try {
      return await this.dependencies.gateway.read(contract, method, args);
    } catch (cause) {
      const error = cause as { code?: string };
      if (error.code === 'CALL_EXCEPTION' || error.code === 'BAD_DATA') return undefined;
      throw new CustodyCredentialVpError(
        'CHAIN_UNAVAILABLE',
        'The blockchain could not be read right now. Try again shortly.',
        503,
      );
    }
  }

  private async readCustodyOffer(offerId: string) {
    // On-chain offers hold their participants in the registry; the local journal is only a legacy path.
    const chainOffer = await this.readChain('custodyOffers', 'getOffer', [offerId]);
    if (chainOffer && Number(chainOffer.status ?? 0) !== 0 && chainOffer.sender) {
      return {
        kind: chainOffer.kind !== undefined ? Number(chainOffer.kind) : undefined,
        sender: String(chainOffer.sender),
        distributor: String(chainOffer.distributor),
        batchId: chainOffer.batchId !== undefined ? String(chainOffer.batchId) : undefined,
      };
    }
    const record = await this.dependencies.repository?.findPrivate('transfers', offerId);
    if (record) {
      const decrypted = record.payload
        ? await this.dependencies.contentStore.decrypt(record.payload)
        : await this.dependencies.contentStore.retrieveAndDecrypt!(record.cid);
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
    const road = await this.readChain('delivery', 'getRoadShipment', [shipmentId]);
    if (road?.sender && road?.recipient) {
      // The final leg runs Distributor to Manufacturer; the order's Supplier still takes part.
      const supplier =
        Number(road.leg) === 2
          ? (await this.readOrderParticipants(String(road.orderId))).supplier
          : undefined;
      return {
        supplier,
        sender: String(road.sender),
        recipient: String(road.recipient),
        carrier: undefined as string | undefined,
        batchId: typeof road.batchId === 'string' ? road.batchId : undefined,
      };
    }
    const direct = await this.readChain('orders', 'getShipment', [shipmentId]);
    if (direct?.sender && direct?.recipient) {
      return {
        supplier: undefined as string | undefined,
        sender: String(direct.sender),
        recipient: String(direct.recipient),
        carrier: undefined as string | undefined,
        batchId: typeof direct.batchId === 'string' ? direct.batchId : undefined,
      };
    }
    const pd = await this.readChain('productDelivery', 'get', [shipmentId]);
    if (pd && Number(pd.mode) > 0) {
      const order = await this.readChain('orders', 'getOrder', [shipmentId]);
      if (order?.buyer && order?.seller && !same(order.buyer, ZeroAddress)) {
        const requestedBatch = await this.readChain('orders', 'requestedBatch', [shipmentId]);
        const batchId =
          typeof requestedBatch === 'string' && !same(requestedBatch, ZeroHash)
            ? requestedBatch
            : typeof order.proposedBatch === 'string' && !same(order.proposedBatch, ZeroHash)
              ? order.proposedBatch
              : undefined;
        return {
          supplier: undefined as string | undefined,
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
    const transfer = await this.readChain('custody', 'getTransfer', [shipmentId]);
    if (transfer?.sender && transfer?.recipient && !same(transfer.sender, ZeroAddress)) {
      return {
        supplier: undefined as string | undefined,
        sender: String(transfer.sender),
        recipient: String(transfer.recipient),
        carrier: undefined as string | undefined,
        batchId: typeof transfer.productBatchId === 'string' ? transfer.productBatchId : undefined,
      };
    }
    throw new CustodyCredentialVpError('RESOURCE_NOT_FOUND', 'Shipment not found.', 404);
  }

  private async readCustodyTransfer(transferId: string) {
    const transfer = await this.readChain('custody', 'getTransfer', [transferId]);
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
    const raw = await this.readChain('delivery', 'getPosition', [positionId]);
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
    const product = await this.readChain('products', 'getProduct', [batchId]);
    if (!product?.manufacturer || same(String(product.manufacturer), ZeroAddress)) {
      return undefined;
    }
    return String(product.manufacturer);
  }

  private async readProductPosition(resourceId: string, batchId?: string) {
    const productBatchId = batchId ?? resourceId;
    const product = await this.readChain('products', 'getProduct', [productBatchId]);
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
      const stock = await this.readChain('custody', 'locationStock', [batchId, holder, location]);
      if (BigInt(stock ?? 0) > 0n) return true;
    }
    const inv = await this.readChain('custody', 'getInventory', [batchId, holder]);
    return BigInt(inv?.available ?? 0) > 0n || BigInt(inv?.reserved ?? 0) > 0n;
  }

  private async readOrderParticipants(orderId: string) {
    const order = await this.readChain('orders', 'getOrder', [orderId]);
    if (!order?.buyer || !order?.seller || same(order.buyer, ZeroAddress)) {
      throw new CustodyCredentialVpError('RESOURCE_NOT_FOUND', 'Order not found.', 404);
    }
    const requestedBatch = await this.readChain('orders', 'requestedBatch', [orderId]);
    const batchId =
      typeof requestedBatch === 'string' && !same(requestedBatch, ZeroHash)
        ? requestedBatch
        : typeof order.proposedBatch === 'string' && !same(order.proposedBatch, ZeroHash)
          ? order.proposedBatch
          : undefined;
    const delivery = await this.readChain('delivery', 'get', [orderId]);
    let distributor: string | undefined =
      typeof delivery?.distributor === 'string' && !same(delivery.distributor, ZeroAddress)
        ? delivery.distributor
        : undefined;
    if (!distributor) {
      const productDelivery = await this.readChain('productDelivery', 'get', [orderId]);
      if (
        typeof productDelivery?.distributor === 'string' &&
        !same(productDelivery.distributor, ZeroAddress)
      ) {
        distributor = productDelivery.distributor;
      }
    }
    if (!distributor) {
      const custodyOrder = await this.readChain('delivery', 'custodyOrders', [orderId]);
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
    /** The issuer DID the presentation was signed under; batch claims are shown without it. */
    presentedIssuer?: string;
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
      const batch = await this.readChain('ingredients', 'getBatch', [batchId]);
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
      const onChainValid = await this.readChain('credentials', 'isCredentialValid', [credentialId]);
      if (onChainValid !== true) {
        return { valid: false, revoked: true, reason: 'Ingredient credential is revoked.' };
      }

      let registered: Record<string, unknown> | undefined;
      try {
        registered = await this.dependencies.gateway.read('credentials', 'getCredential', [
          credentialId,
        ]);
      } catch {
        return {
          valid: false,
          reason: 'Ingredient credential verification is temporarily unavailable.',
        };
      }
      if (
        !registered ||
        typeof registered.credentialHash !== 'string' ||
        same(registered.credentialHash, ZeroHash)
      ) {
        return {
          valid: false,
          reason: 'Ingredient credential verification is temporarily unavailable.',
        };
      }
      if (
        (registered.issuer &&
          !same(String(registered.issuer), ZeroAddress) &&
          !same(String(registered.issuer), String(batch.supplier))) ||
        (registered.subject &&
          !same(String(registered.subject), ZeroAddress) &&
          !same(String(registered.subject), String(batch.supplier))) ||
        (registered.credentialType !== undefined &&
          Number(registered.credentialType) !== 0 &&
          Number(registered.credentialType) !== 2)
      ) {
        return {
          valid: false,
          revoked: true,
          reason: 'Ingredient credential registration does not match on-chain batch bindings.',
        };
      }

      let registeredSdJwt: string | undefined;
      const registeredCid =
        typeof registered?.encryptedCid === 'string' && registered.encryptedCid
          ? registered.encryptedCid
          : '';
      if (registeredCid) {
        try {
          const parsedRegistered = JSON.parse(await this.retrieveRaw(registeredCid)) as {
            sdJwt?: unknown;
          };
          if (typeof parsedRegistered?.sdJwt === 'string' && parsedRegistered.sdJwt) {
            registeredSdJwt = parsedRegistered.sdJwt;
          }
        } catch {
          return {
            valid: false,
            reason: 'Stored ingredient credential could not be retrieved.',
          };
        }
      } else {
        const localRecord = await this.dependencies.ingredientRecords?.find(batchId);
        if (localRecord?.encryptedPayload) {
          try {
            const decrypted = await this.dependencies.contentStore.decrypt(
              localRecord.encryptedPayload,
            );
            const parsedLocal = JSON.parse(decrypted) as { sdJwt?: unknown };
            if (typeof parsedLocal?.sdJwt === 'string' && parsedLocal.sdJwt) {
              registeredSdJwt = parsedLocal.sdJwt;
            }
          } catch {
            return {
              valid: false,
              reason: 'Stored ingredient credential could not be decrypted.',
            };
          }
        }
      }
      if (!registeredSdJwt) {
        return {
          valid: false,
          reason: 'Stored ingredient credential is missing or not an SD-JWT.',
        };
      }
      if (!same(sha256(registeredSdJwt), String(registered.credentialHash))) {
        return {
          valid: false,
          reason: 'Stored ingredient credential hash does not match on-chain commitment.',
        };
      }
      if (parsedProof.presentation.split('~')[0] !== registeredSdJwt.split('~')[0]) {
        return {
          valid: false,
          reason:
            'Presented ingredient batch credential does not match the registered on-chain batch credential.',
        };
      }
      const registeredPayload = JSON.parse(
        Buffer.from(registeredSdJwt.split('.')[1] ?? '', 'base64url').toString('utf8'),
      ) as Record<string, unknown>;
      const issuerDid = registeredPayload.iss;
      if (
        typeof issuerDid !== 'string' ||
        !/^did:ethr:sepolia:0x[0-9a-fA-F]{40,66}$/.test(issuerDid)
      ) {
        return { valid: false, reason: 'Supplier issuer DID could not be resolved.' };
      }

      try {
        const verified = await verifyIngredientSdJwtPresentation(agent, presentation, {
          audience: request.requester,
          batchId,
          issuerDid,
          nonce: request.challenge,
          now: walletProofNow,
          // Withheld requested claims make the share incomplete (reported as missing), not invalid.
          requiredClaims: [],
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
          presentedIssuer:
            typeof verified.payload.iss === 'string' ? verified.payload.iss : undefined,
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
      const product = await this.readChain('products', 'getProduct', [batchId]);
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
      const transferable = await this.readChain('products', 'isTransferable', [batchId]);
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
      const onChainValid = await this.readChain('credentials', 'isCredentialValid', [credentialId]);
      if (onChainValid !== true) {
        return {
          valid: false,
          revoked: true,
          reason: 'Product batch credential is revoked or no longer valid on-chain.',
        };
      }
      let registered: Record<string, unknown> | undefined;
      try {
        registered = await this.dependencies.gateway.read('credentials', 'getCredential', [
          credentialId,
        ]);
      } catch {
        return {
          valid: false,
          reason: 'Product batch credential verification is temporarily unavailable.',
        };
      }
      if (!registered) {
        return {
          valid: false,
          reason: 'Product batch credential verification is temporarily unavailable.',
        };
      }
      if (
        (registered.issuer &&
          !same(String(registered.issuer), ZeroAddress) &&
          !same(String(registered.issuer), String(product.manufacturer))) ||
        (registered.subject &&
          !same(String(registered.subject), ZeroAddress) &&
          !same(String(registered.subject), String(product.manufacturer))) ||
        (registered.credentialType !== undefined &&
          Number(registered.credentialType) !== 0 &&
          Number(registered.credentialType) !== 4) ||
        (registered.credentialHash &&
          !same(String(registered.credentialHash), ZeroHash) &&
          typeof batchCredential.credentialHash === 'string' &&
          !same(String(registered.credentialHash), batchCredential.credentialHash)) ||
        (typeof registered.encryptedCid === 'string' &&
          registered.encryptedCid &&
          typeof batchCredential.encryptedCredentialCid === 'string' &&
          batchCredential.encryptedCredentialCid &&
          registered.encryptedCid !== batchCredential.encryptedCredentialCid)
      ) {
        return {
          valid: false,
          revoked: true,
          reason: 'Product batch credential registration does not match on-chain batch bindings.',
        };
      }
      const registeredCid =
        (typeof registered?.encryptedCid === 'string' && registered.encryptedCid) ||
        (typeof batchCredential.encryptedCredentialCid === 'string'
          ? batchCredential.encryptedCredentialCid
          : '');
      if (!registeredCid) {
        return {
          valid: false,
          reason: 'Product batch credential storage reference is missing.',
        };
      }
      let registeredSdJwt: string;
      try {
        const parsedRegistered = JSON.parse(await this.retrieveRaw(registeredCid)) as {
          sdJwt?: unknown;
        };
        if (typeof parsedRegistered?.sdJwt !== 'string' || !parsedRegistered.sdJwt) {
          return { valid: false, reason: 'Stored product batch credential is not an SD-JWT.' };
        }
        registeredSdJwt = parsedRegistered.sdJwt;
      } catch {
        return { valid: false, reason: 'Stored product batch credential could not be retrieved.' };
      }
      const expectedHash =
        registered?.credentialHash && !same(String(registered.credentialHash), ZeroHash)
          ? String(registered.credentialHash)
          : typeof batchCredential.credentialHash === 'string'
            ? batchCredential.credentialHash
            : undefined;
      if (!expectedHash || !same(sha256(registeredSdJwt), expectedHash)) {
        return {
          valid: false,
          reason: 'Stored product batch credential hash does not match on-chain commitment.',
        };
      }
      if (parsedProof.presentation.split('~')[0] !== registeredSdJwt.split('~')[0]) {
        return {
          valid: false,
          reason:
            'Presented product batch credential does not match the registered on-chain batch credential.',
        };
      }
      try {
        const sdJwtPayload = JSON.parse(
          Buffer.from(parsedProof.presentation.split('.')[1] ?? '', 'base64url').toString('utf8'),
        ) as Record<string, unknown>;
        const issuerDid = sdJwtPayload.iss;
        if (
          typeof issuerDid !== 'string' ||
          !/^did:ethr:sepolia:0x[0-9a-fA-F]{40,66}$/.test(issuerDid)
        ) {
          return { valid: false, reason: 'Manufacturer issuer DID could not be resolved.' };
        }
        const batchRegistry =
          (await this.readChain('orders', 'products').then((v) =>
            typeof v === 'string' && !same(v, ZeroAddress) ? v : undefined,
          )) ?? String(sdJwtPayload.batchRegistry ?? '');
        const credentialRegistry =
          typeof batchCredential.credentialRegistry === 'string'
            ? batchCredential.credentialRegistry
            : String(sdJwtPayload.credentialRegistry ?? '');
        const onChainLinks = await this.readChain('products', 'getIngredientLinks', [batchId]);
        const ingredientLinks = Array.isArray(onChainLinks)
          ? onChainLinks.map((link: Record<string, unknown>) => ({
              batchId: String(link.batchId),
              quantity: String(link.quantity),
            }))
          : Array.isArray(metadata.ingredientLinks)
            ? (metadata.ingredientLinks as Array<{ batchId: string; quantity: string }>)
            : undefined;
        const rawUnit = String(product.unit ?? metadata.unit ?? '');
        const unit = /^0x[0-9a-fA-F]{64}$/.test(rawUnit) ? decodeBytes32String(rawUnit) : rawUnit;
        const ecosystemId = expectedEcosystemId ?? String(sdJwtPayload.ecosystemId ?? '');
        if (expectedEcosystemId && sdJwtPayload.ecosystemId !== expectedEcosystemId) {
          return { valid: false, reason: 'Product batch credential ecosystemId mismatch.' };
        }
        const expectedClaims: BatchCredentialClaims = {
          ...(metadata.category ? { category: String(metadata.category) } : {}),
          ...(metadata.productionLocationName
            ? { productionLocationName: String(metadata.productionLocationName) }
            : {}),
          ...(metadata.quality
            ? { quality: metadata.quality as BatchCredentialClaims['quality'] }
            : {}),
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
          presentedIssuer: issuerDid,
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
      const credentialId = await this.readChain('credentials', 'credentialIdByHash', [
        sourceCredentialHash,
      ]).then((v) => (typeof v === 'string' ? v : undefined));
      if (!credentialId || same(credentialId, ZeroHash)) {
        return {
          valid: false,
          revoked: true,
          reason: 'Company role credential is not registered on-chain.',
        };
      }
      const onChainValid = await this.readChain('credentials', 'isCredentialValid', [credentialId]);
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
    if (!this.dependencies.contentStore.retrieveAndDecrypt) {
      const localRecord = await this.dependencies.ingredientRecords?.find(batchId);
      if (localRecord?.encryptedPayload) {
        const decrypted = await this.dependencies.contentStore.decrypt(
          localRecord.encryptedPayload,
        );
        const parsed = JSON.parse(decrypted) as { sdJwt?: string };
        if (parsed.sdJwt) {
          const claims = await readIngredientSdJwtClaims(parsed.sdJwt);
          return { fullSdJwt: parsed.sdJwt, claims };
        }
      }
    }

    const batch = await this.readChain('ingredients', 'getBatch', [batchId]);
    if (!batch || !same(String(batch.supplier), supplierWallet)) {
      throw new CustodyCredentialVpError(
        'INGREDIENT_CREDENTIAL_NOT_FOUND',
        'The Supplier ingredient batch credential could not be found.',
        404,
      );
    }
    const credential = await this.readChain('credentials', 'getCredential', [batch.credentialId]);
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
    const metadataHash =
      typeof product.metadataHash === 'string' ? product.metadataHash : undefined;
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
    const product = await this.readChain('products', 'getProduct', [batchId]);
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
    const credentialId = await this.readChain('credentials', 'credentialIdByHash', [
      expectedHash,
    ]).then((v) => (typeof v === 'string' && !same(v, ZeroHash) ? v : undefined));
    if (!credentialId) {
      throw new CustodyCredentialVpError(
        'COMPANY_CREDENTIAL_REVOKED',
        'The Company Role Credential is not registered on-chain.',
        409,
      );
    }
    const onChainValid = await this.readChain('credentials', 'isCredentialValid', [credentialId]);
    if (onChainValid !== true) {
      throw new CustodyCredentialVpError(
        'COMPANY_CREDENTIAL_REVOKED',
        'The Company Role Credential is revoked or no longer valid on-chain.',
        409,
      );
    }
    const onChain = await this.readChain('credentials', 'getCredential', [credentialId]);
    if (!onChain?.encryptedCid) {
      throw new CustodyCredentialVpError(
        'COMPANY_CREDENTIAL_NOT_FOUND',
        'The Company Role Credential has no on-chain content reference.',
        409,
      );
    }
    const raw = await this.retrieveRaw(String(onChain.encryptedCid));
    return companyRoleCredentialSchema.parse(JSON.parse(raw));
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

  /** The ecosystem admin's DID is the authority; a company issuer is named from the directory. */
  private async describeIssuer(
    did: string,
    knownAuthorityDid?: string,
    ownerWallet?: string,
  ): Promise<IssuerView> {
    const authorityDid =
      knownAuthorityDid ?? (await this.trustedAuthorityDid().catch(() => undefined));
    if (same(did, authorityDid)) {
      const wallet = await this.dependencies.ecosystemAdminWallet?.().catch(() => undefined);
      return {
        did,
        name: TRACECHAIN_DEMO_AUTHORITY_NAME,
        role: 'ECOSYSTEM_ADMIN',
        ...(wallet ? { wallet } : {}),
      };
    }
    // Batch credentials are signed by the owner's server-managed DID, so the owner is the issuer.
    const wallet = ownerWallet ?? /0x[0-9a-fA-F]{40}$/.exec(did)?.[0];
    const name = wallet
      ? await this.dependencies.companyName?.(wallet).catch(() => undefined)
      : undefined;
    return { did, ...(name ? { name } : {}) };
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
