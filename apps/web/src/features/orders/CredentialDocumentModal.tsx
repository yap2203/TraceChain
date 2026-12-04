import { Building2, FileCheck2, PackageCheck, ShieldCheck } from 'lucide-react';
import { Badge, Btn, Modal } from '../workspaces/shared/ui';
import type { BadgeVariant } from '../workspaces/shared/ui/Badge';

export type CredentialDocumentType = 'COMPANY_ROLE' | 'INGREDIENT_BATCH';

export interface CredentialPreviewDocument {
  credentialType: CredentialDocumentType;
  title?: string;
  subtitle?: string;
  credentialId?: string | null;
  status?: string | null;
  verifiedAt?: string | null;
  companyName?: string | null;
  registrationNumber?: string | null;
  companyRole?: string | null;
  batchId?: string | null;
  ingredientName?: string | null;
  origin?: string | null;
  countryOfOrigin?: string | null;
  originRegion?: string | null;
  productionDate?: string | null;
  expiryDate?: string | null;
  allergenDeclaration?: string | Record<string, unknown> | null;
  certificationDetails?: string | Record<string, unknown> | null;
  qualityTestSummary?: string | Record<string, unknown> | null;
  issuer?: string | null;
  issuedAt?: string | null;
  expiresAt?: string | null;
  wallet?: string | null;
  did?: string | null;
  disclosedClaims?: Record<string, unknown>;
}

interface ClaimField {
  label: string;
  value: string;
  monospace?: boolean;
}

const DATE_KEYS = new Set(['issuedAt', 'expiresAt', 'verifiedAt', 'productionDate', 'expiryDate']);

const VC_ENVELOPE_KEYS = new Set([
  '@context',
  'credentialSubject',
  'verifiableCredential',
  'proof',
  'sdJwt',
  'rawJwt',
  'jwt',
  'vc',
]);

const CREDENTIAL_STATUS_LABELS: Record<string, string> = {
  ACTIVE: 'Active',
  VERIFIED: 'Verified',
  SUSPENDED: 'Suspended',
  REVOKED: 'Revoked',
  EXPIRED: 'Expired',
  INVALID: 'Invalid',
  VERIFICATION_FAILED: 'Verification failed',
  REQUESTED: 'Requested',
  REQUEST_PENDING: 'Request pending',
  SUBMITTED: 'Submitted',
  REJECTED: 'Rejected',
  NOT_DISCLOSED: 'Not disclosed',
  NOT_REQUESTED: 'Not disclosed',
  UNAVAILABLE: 'Unavailable',
};

export function friendlyCredentialStatus(status?: string | null): string | null {
  if (!status) return null;
  const normalized = status.trim().toUpperCase();
  if (!normalized) return null;
  if (CREDENTIAL_STATUS_LABELS[normalized]) return CREDENTIAL_STATUS_LABELS[normalized];
  return normalized.charAt(0) + normalized.slice(1).toLowerCase().replaceAll('_', ' ');
}

function looksLikeJwt(value: string): boolean {
  return /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(value.trim());
}

function isRawVcEnvelope(obj: Record<string, unknown>): boolean {
  return Object.keys(obj).some((k) => VC_ENVELOPE_KEYS.has(k));
}

function safeString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || looksLikeJwt(text)) return null;
  return text;
}

function formatAllergenObject(obj: Record<string, unknown>): string | null {
  const kind = safeString(obj.kind);
  const details = safeString(obj.details);
  if (!kind) return null;
  if (kind === 'contains') return details ? `Contains: ${details}` : 'Contains allergens';
  if (kind === 'mayContain') return details ? `May contain: ${details}` : 'May contain allergens';
  if (kind === 'declaresNone')
    return details ? `No allergens declared (${details})` : 'No allergens declared';
  if (kind === 'unknown')
    return details ? `Allergen status unknown (${details})` : 'Allergen status unknown';
  return details ? `${kind}: ${details}` : kind;
}

function formatCertificationObject(obj: Record<string, unknown>): string | null {
  const name = safeString(obj.name);
  const issuer = safeString(obj.issuer);
  const reference = safeString(obj.reference);
  const scope = safeString(obj.scope);
  if (!name && !issuer && !reference) return null;
  const parts: string[] = [];
  if (name) parts.push(name);
  if (issuer) parts.push(name ? `by ${issuer}` : issuer);
  if (reference) parts.push(`(${reference})`);
  if (scope) parts.push(`[${scope}]`);
  return parts.join(' ');
}

function formatQualityTestObject(obj: Record<string, unknown>): string | null {
  const lab = safeString(obj.laboratoryName);
  const report = safeString(obj.reportNumber);
  const results = safeString(obj.results);
  const parts = [lab, report ? `#${report}` : null, results].filter((p): p is string => Boolean(p));
  return parts.length ? parts.join(' · ') : null;
}

export function formatStructuredClaimValue(key: string, raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'object') {
    if (Array.isArray(raw)) {
      const items = raw
        .map((entry) => formatStructuredClaimValue(key, entry))
        .filter((entry): entry is string => Boolean(entry));
      return items.length ? items.join(', ') : null;
    }
    const obj = raw as Record<string, unknown>;
    if (isRawVcEnvelope(obj)) return null;

    if (key === 'allergenDeclaration' || key === 'allergens' || 'kind' in obj) {
      const formatted = formatAllergenObject(obj);
      if (formatted) return formatted;
    }
    if (
      key.startsWith('certification_') ||
      key === 'certificationDetails' ||
      key === 'certification' ||
      key === 'certifications' ||
      ('name' in obj && ('issuer' in obj || 'reference' in obj || 'scope' in obj))
    ) {
      const formatted = formatCertificationObject(obj);
      if (formatted) return formatted;
    }
    if (key.startsWith('qualityTest_') || 'laboratoryName' in obj || 'reportNumber' in obj) {
      const formatted = formatQualityTestObject(obj);
      if (formatted) return formatted;
    }
    if (
      (key.startsWith('certificationDocuments_') || key.startsWith('qualityDocuments_')) &&
      Array.isArray(obj.documents)
    ) {
      const names = obj.documents
        .map((doc) =>
          doc && typeof doc === 'object' ? safeString((doc as Record<string, unknown>).fileName) : null,
        )
        .filter((name): name is string => Boolean(name));
      return names.length ? names.join(', ') : null;
    }

    const entries = Object.entries(obj)
      .map(([k, v]) => {
        if (v === null || v === undefined || typeof v === 'object') return null;
        const val = String(v).trim();
        if (!val || looksLikeJwt(val)) return null;
        return `${k}: ${val}`;
      })
      .filter((entry): entry is string => Boolean(entry));
    return entries.length ? entries.join(', ') : null;
  }

  const text = String(raw).trim();
  if (!text || looksLikeJwt(text)) return null;

  if (DATE_KEYS.has(key)) {
    const parsed = Date.parse(text);
    if (!Number.isNaN(parsed)) {
      return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(parsed));
    }
  }
  return text;
}

function readDisclosedValue(
  doc: CredentialPreviewDocument,
  key: keyof CredentialPreviewDocument,
  ...aliases: string[]
): string | null {
  const direct = formatStructuredClaimValue(String(key), doc[key]);
  if (direct) return direct;

  if (doc.disclosedClaims) {
    for (const candidate of [String(key), ...aliases]) {
      const fromClaims = formatStructuredClaimValue(candidate, doc.disclosedClaims[candidate]);
      if (fromClaims) return fromClaims;
    }
  }
  return null;
}

function statusBadgeVariant(status?: string | null): BadgeVariant {
  const normalized = status?.toUpperCase();
  if (normalized === 'ACTIVE' || normalized === 'VERIFIED') return 'verified';
  if (normalized === 'REVOKED') return 'revoked';
  if (normalized === 'EXPIRED') return 'expired';
  if (normalized === 'SUSPENDED') return 'suspended';
  if (normalized === 'INVALID' || normalized === 'VERIFICATION_FAILED') return 'invalid';
  return 'default';
}

function ClaimGrid({ title, fields }: { title: string; fields: ClaimField[] }) {
  if (fields.length === 0) return null;

  return (
    <section
      style={{
        border: '1px solid var(--c-border)',
        borderRadius: '10px',
        background: 'var(--c-surface)',
        padding: '0.85rem 1rem',
        display: 'grid',
        gap: '0.6rem',
      }}
    >
      <h4
        style={{
          margin: 0,
          fontSize: 'var(--text-label, 13px)',
          fontWeight: 700,
          letterSpacing: '0.05em',
          textTransform: 'uppercase',
          color: 'var(--c-text2)',
        }}
      >
        {title}
      </h4>
      <dl
        style={{
          margin: 0,
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: '0.65rem 1rem',
        }}
      >
        {fields.map((field) => (
          <div key={field.label} style={{ minWidth: 0 }}>
            <dt style={{ color: 'var(--c-text2)', fontSize: 'var(--text-label, 13px)', marginBottom: '0.15rem' }}>
              {field.label}
            </dt>
            <dd
              style={{
                margin: 0,
                color: 'var(--c-text)',
                fontSize: '0.875rem',
                fontWeight: 500,
                wordBreak: 'break-word',
                fontFamily: field.monospace ? "var(--font-mono, 'JetBrains Mono', monospace)" : undefined,
              }}
            >
              {field.value}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function buildCompanyRoleSections(doc: CredentialPreviewDocument): {
  primaryFields: ClaimField[];
  metadataFields: ClaimField[];
} {
  const primarySpec: Array<[string, keyof CredentialPreviewDocument, string[], boolean?]> = [
    ['Company name', 'companyName', ['legalName', 'organizationName']],
    ['Registration no.', 'registrationNumber', ['companyRegistrationNumber']],
    ['Company role', 'companyRole', ['role']],
    ['Wallet', 'wallet', ['associatedWallet', 'holderWallet'], true],
    ['DID', 'did', ['subjectDid', 'holderDid'], true],
  ];

  const metadataSpec: Array<[string, keyof CredentialPreviewDocument, string[], boolean?]> = [
    ['Issuer', 'issuer', ['issuerName', 'issuerDid']],
    ['Issued at', 'issuedAt', []],
    ['Expires at', 'expiresAt', []],
    ['Credential ID', 'credentialId', ['registryCredentialId'], true],
    ['Status', 'status', ['lifecycleStatus']],
    ['Verified at', 'verifiedAt', []],
  ];

  const collect = (specs: typeof primarySpec) =>
    specs.reduce<ClaimField[]>((acc, [label, key, aliases, monospace]) => {
      const raw = readDisclosedValue(doc, key, ...aliases);
      const value = key === 'status' ? friendlyCredentialStatus(raw) : raw;
      if (value) acc.push({ label, value, monospace });
      return acc;
    }, []);

  return {
    primaryFields: collect(primarySpec),
    metadataFields: collect(metadataSpec),
  };
}

function buildIngredientBatchSections(doc: CredentialPreviewDocument): {
  batchFields: ClaimField[];
  complianceFields: ClaimField[];
  metadataFields: ClaimField[];
} {
  const batchSpec: Array<[string, keyof CredentialPreviewDocument, string[], boolean?]> = [
    ['Batch ID', 'batchId', [], true],
    ['Ingredient name', 'ingredientName', ['ingredient', 'materialName']],
    ['Origin', 'origin', ['originLocation']],
    ['Country of origin', 'countryOfOrigin', ['originCountry']],
    ['Origin region', 'originRegion', ['region']],
  ];

  const complianceSpec: Array<[string, keyof CredentialPreviewDocument, string[], boolean?]> = [
    ['Production date', 'productionDate', ['harvestDate', 'manufacturedAt']],
    ['Expiry date', 'expiryDate', ['bestBeforeDate']],
    ['Allergen declaration', 'allergenDeclaration', ['allergens']],
    ['Certification details', 'certificationDetails', ['certification', 'certifications']],
    ['Quality test summary', 'qualityTestSummary', ['qualitySummary', 'labSummary']],
  ];

  const metadataSpec: Array<[string, keyof CredentialPreviewDocument, string[], boolean?]> = [
    ['Issuer', 'issuer', ['issuerName', 'issuerDid']],
    ['Issued at', 'issuedAt', []],
    ['Expires at', 'expiresAt', []],
    ['Credential ID', 'credentialId', ['registryCredentialId'], true],
    ['Status', 'status', ['lifecycleStatus']],
    ['Verified at', 'verifiedAt', []],
  ];

  const collect = (specs: typeof batchSpec) =>
    specs.reduce<ClaimField[]>((acc, [label, key, aliases, monospace]) => {
      const raw = readDisclosedValue(doc, key, ...aliases);
      const value = key === 'status' ? friendlyCredentialStatus(raw) : raw;
      if (value) acc.push({ label, value, monospace });
      return acc;
    }, []);

  const complianceFields = collect(complianceSpec);
  if (doc.disclosedClaims) {
    for (const [key, raw] of Object.entries(doc.disclosedClaims)) {
      if (key.startsWith('certification_')) {
        const value = formatStructuredClaimValue(key, raw);
        if (value) complianceFields.push({ label: 'Certification', value });
      } else if (key.startsWith('qualityTest_')) {
        const value = formatStructuredClaimValue(key, raw);
        if (value) complianceFields.push({ label: 'Laboratory test', value });
      }
    }
  }

  return {
    batchFields: collect(batchSpec),
    complianceFields,
    metadataFields: collect(metadataSpec),
  };
}

export function CredentialDocumentModal({
  open,
  onClose,
  document,
}: {
  open: boolean;
  onClose: () => void;
  document: CredentialPreviewDocument | null;
}) {
  if (!open || !document) return null;

  const isCompanyRole = document.credentialType === 'COMPANY_ROLE';
  const documentTitle =
    document.title ??
    (isCompanyRole ? 'Company Role Credential' : 'Ingredient Batch Credential');
  const HeaderIcon = isCompanyRole ? Building2 : PackageCheck;
  const statusRaw = readDisclosedValue(document, 'status', 'lifecycleStatus');
  const statusLabel = friendlyCredentialStatus(statusRaw);
  const verifiedAtLabel = readDisclosedValue(document, 'verifiedAt');

  const companySections = isCompanyRole ? buildCompanyRoleSections(document) : null;
  const ingredientSections = !isCompanyRole ? buildIngredientBatchSections(document) : null;

  const hasAnyClaims = isCompanyRole
    ? (companySections?.primaryFields.length ?? 0) + (companySections?.metadataFields.length ?? 0) > 0
    : (ingredientSections?.batchFields.length ?? 0) +
        (ingredientSections?.complianceFields.length ?? 0) +
        (ingredientSections?.metadataFields.length ?? 0) >
      0;

  return (
    <Modal
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
          <FileCheck2 size={18} aria-hidden="true" />
          <span>Verified Credential Document</span>
        </span>
      }
      onClose={onClose}
      width={640}
      footer={
        <div style={{ display: 'flex', justifyContent: 'flex-end', width: '100%' }}>
          <Btn variant="outline" onClick={onClose}>
            Close
          </Btn>
        </div>
      }
    >
      <div style={{ display: 'grid', gap: '0.9rem' }}>
        <div
          style={{
            border: '1px solid var(--c-border)',
            borderRadius: '10px',
            background: 'var(--c-surface2)',
            padding: '0.9rem 1rem',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            gap: '0.75rem',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'grid', gap: '0.25rem' }}>
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.45rem',
                color: 'var(--c-navy)',
                fontWeight: 700,
                fontSize: '1rem',
              }}
            >
              <HeaderIcon size={18} aria-hidden="true" />
              <span>{documentTitle}</span>
            </div>
            {document.subtitle && (
              <p style={{ margin: 0, fontSize: '0.84rem', color: 'var(--c-text2)' }}>
                {document.subtitle}
              </p>
            )}
            <p
              style={{
                margin: 0,
                fontSize: '0.78rem',
                color: 'var(--c-text2)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.35rem',
              }}
            >
              <ShieldCheck size={14} aria-hidden="true" />
              Showing only claims disclosed in the verified presentation
              {verifiedAtLabel ? ` · Verified ${verifiedAtLabel}` : ''}
            </p>
          </div>
          <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <Badge variant="verified" label="Verified VP" />
            {statusLabel && statusRaw && (
              <Badge variant={statusBadgeVariant(statusRaw)} label={statusLabel} />
            )}
          </div>
        </div>

        {!hasAnyClaims ? (
          <p style={{ margin: 0, fontSize: '0.875rem', color: 'var(--c-text2)' }}>
            No disclosed claims were included in this verified presentation.
          </p>
        ) : isCompanyRole && companySections ? (
          <>
            <ClaimGrid title="Disclosed Company Identity" fields={companySections.primaryFields} />
            <ClaimGrid title="Issuance & Verification" fields={companySections.metadataFields} />
          </>
        ) : (
          ingredientSections && (
            <>
              <ClaimGrid title="Disclosed Batch & Origin" fields={ingredientSections.batchFields} />
              <ClaimGrid
                title="Quality, Allergens & Certifications"
                fields={ingredientSections.complianceFields}
              />
              <ClaimGrid title="Issuance & Verification" fields={ingredientSections.metadataFields} />
            </>
          )
        )}
      </div>
    </Modal>
  );
}
