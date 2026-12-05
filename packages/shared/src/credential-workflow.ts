export type CredentialVpResourceType =
  | 'CUSTODY_OFFER'
  | 'SHIPMENT'
  | 'CUSTODY_POSITION'
  | 'ORDER'
  | 'CUSTODY_TRANSFER';

export type CredentialVpKind = 'COMPANY_ROLE' | 'INGREDIENT_BATCH' | 'PRODUCT_BATCH';

export type CredentialVpStatus =
  | 'NOT_REQUESTED'
  | 'REQUESTED'
  | 'SUBMITTED'
  | 'VERIFIED'
  | 'REJECTED'
  | 'VERIFICATION_FAILED'
  | 'EXPIRED'
  | 'REVOKED';

export type CredentialActorRole = 'SUPPLIER' | 'DISTRIBUTOR' | 'MANUFACTURER' | 'RETAILER';

export type AttachedCredentialStatus =
  | 'ACTIVE'
  | 'SUSPENDED'
  | 'REVOKED'
  | 'EXPIRED'
  | 'UNAVAILABLE';

export interface AttachedCompanyCredentialView {
  wallet: string;
  roleLabel: string;
  companyName?: string;
  credentialId: string | null;
  attached: boolean;
  status: AttachedCredentialStatus | null;
  issuer?: string;
  issuedAt?: string;
  expiresAt?: string;
  /** Where this holder's own attach transaction is accepted on-chain; absent = cannot attach here. */
  attachTo?: CredentialAttachTarget;
}

export interface CredentialAttachTarget {
  resourceType: CredentialVpResourceType;
  resourceId: string;
}

export interface CredentialPanelItem {
  id: string;
  credentialKind: CredentialVpKind;
  label: string;
  holderWallet: string;
  holderRole: CredentialActorRole;
  mandatory: boolean;
  attached: boolean;
  credentialId: string | null;
  attachmentStatus: AttachedCredentialStatus | null;
  vpRequestId?: string;
  vpStatus: CredentialVpStatus;
  canRequestVp: boolean;
  attachTarget?: CredentialAttachTarget;
  disclosedClaims?: Record<string, unknown>;
  expiresAt?: number;
}

export interface CredentialPanelData {
  counts: {
    attached: number;
    pendingVp: number;
    verified: number;
  };
  items: CredentialPanelItem[];
}

export interface CredentialVpRequestView {
  requestId: string;
  status: CredentialVpStatus;
  resourceType: CredentialVpResourceType;
  resourceId: string;
  credentialKind: CredentialVpKind;
  batchId?: string;
  requester: string;
  requesterRole: CredentialActorRole;
  holderWallet: string;
  holderRole: CredentialActorRole;
  purpose: string;
  requestedClaims: string[];
  expiresAt: number;
  createdAt?: number;
  disclosedClaims?: Record<string, unknown>;
  issuer?: { did: string; name?: string };
}

export interface CredentialPanelProvider<TInput = Record<string, unknown>> {
  buildPanel(input: TInput): CredentialPanelData | Promise<CredentialPanelData>;
}
