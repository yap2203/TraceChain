import { Building2, FileCheck2, PackageCheck, ShieldCheck } from 'lucide-react';
import { Badge, Btn, Modal } from '../workspaces/shared/ui';
import type { BadgeVariant } from '../workspaces/shared/ui/Badge';
import './credential-ui.css';

export type CredentialDocumentType = 'COMPANY_ROLE' | 'INGREDIENT_BATCH' | 'PRODUCT_BATCH';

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
  name?: string | null;
  batchReference?: string | null;
  category?: string | null;
  productionLocationName?: string | null;
  totalRegisteredQuantity?: string | number | null;
  unit?: string | null;
  producedAt?: string | number | null;
  quality?: string | Record<string, unknown> | null;
  certifications?: string | unknown[] | Record<string, unknown> | null;
  ingredientLinks?: string | unknown[] | Record<string, unknown> | null;
  issuer?: string | null;
  issuedAt?: string | null;
  expiresAt?: string | number | null;
  wallet?: string | null;
  did?: string | null;
  disclosedClaims?: Record<string, unknown>;
}

interface ClaimField {
  label: string;
  value: string;
  monospace?: boolean;
}

const DATE_KEYS = new Set([
  'issuedAt',
  'expiresAt',
  'verifiedAt',
  'productionDate',
  'expiryDate',
  'producedAt',
]);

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

function formatDate(raw: unknown): string | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const ms = raw < 1e12 ? raw * 1000 : raw;
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(ms));
  }
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || looksLikeJwt(text)) return null;
  if (/^\d+$/.test(text)) {
    const num = Number(text);
    if (Number.isFinite(num) && num > 0) {
      const ms = num < 1e12 ? num * 1000 : num;
      return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(ms));
    }
  }
  const parsed = Date.parse(text);
  if (!Number.isNaN(parsed)) {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(parsed));
  }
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
  const name = safeString(obj.name) ?? safeString(obj.testName);
  const lab = safeString(obj.laboratoryName);
  const report = safeString(obj.reportNumber);
  const status = safeString(obj.status);
  const results = safeString(obj.results) ?? safeString(obj.result);
  const parts = [name, lab, report ? `#${report}` : null, status, results].filter(
    (p): p is string => Boolean(p),
  );
  return parts.length ? parts.join(' · ') : null;
}

function formatQualityObject(obj: Record<string, unknown>): string | null {
  const status = safeString(obj.status);
  const testsRaw = Array.isArray(obj.tests) ? obj.tests : null;
  const testsSummary = testsRaw
    ? testsRaw
        .map((entry) => {
          if (typeof entry === 'string') return safeString(entry);
          if (entry && typeof entry === 'object') {
            const testObj = entry as Record<string, unknown>;
            if (isRawVcEnvelope(testObj)) return null;
            return formatQualityTestObject(testObj);
          }
          return null;
        })
        .filter((item): item is string => Boolean(item))
        .join('; ')
    : null;

  if (status && testsSummary) return `${status} (${testsSummary})`;
  if (status) return status;
  if (testsSummary) return testsSummary;
  return null;
}

function formatIngredientLinkObject(obj: Record<string, unknown>): string | null {
  if (isRawVcEnvelope(obj)) return null;
  const name = safeString(obj.ingredientName) ?? safeString(obj.name);
  const batchId =
    safeString(obj.batchId) ?? safeString(obj.ingredientBatchId) ?? safeString(obj.batchReference);
  const supplier = safeString(obj.supplierName);
  const qty =
    obj.quantity !== undefined && obj.quantity !== null && !Number.isNaN(Number(obj.quantity))
      ? String(obj.quantity)
      : safeString(obj.quantity);
  const unit = safeString(obj.unit);
  const quantityPart = qty ? (unit ? `${qty} ${unit}` : qty) : null;

  const parts = [name, batchId, supplier, quantityPart].filter((p): p is string => Boolean(p));
  if (parts.length > 0) return parts.join(' · ');

  const fallback = Object.entries(obj)
    .map(([k, v]) => {
      if (v === null || v === undefined || typeof v === 'object') return null;
      const val = String(v).trim();
      if (!val || looksLikeJwt(val)) return null;
      return `${k}: ${val}`;
    })
    .filter((entry): entry is string => Boolean(entry));
  return fallback.length ? fallback.join(', ') : null;
}

export function formatStructuredClaimValue(key: string, raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;

  if (DATE_KEYS.has(key) && (typeof raw === 'number' || typeof raw === 'string')) {
    return formatDate(raw);
  }

  if (typeof raw === 'object') {
    if (Array.isArray(raw)) {
      const items = raw
        .map((entry) => formatStructuredClaimValue(key, entry))
        .filter((entry): entry is string => Boolean(entry));
      return items.length ? items.join(', ') : null;
    }
    const obj = raw as Record<string, unknown>;
    if (isRawVcEnvelope(obj)) return null;

    if (key === 'quality') {
      const formatted = formatQualityObject(obj);
      if (formatted) return formatted;
    }
    if (key === 'ingredientLinks') {
      const formatted = formatIngredientLinkObject(obj);
      if (formatted) return formatted;
    }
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
          doc && typeof doc === 'object'
            ? safeString((doc as Record<string, unknown>).fileName)
            : null,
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
  if (normalized === 'REJECTED') return 'rejected';
  if (normalized === 'INVALID' || normalized === 'VERIFICATION_FAILED') return 'invalid';
  return 'default';
}

function ClaimGrid({ title, fields }: { title: string; fields: ClaimField[] }) {
  if (fields.length === 0) return null;

  return (
    <section className="cred-doc__section">
      <h4 className="cred-doc__section-title">{title}</h4>
      <dl className="cred-doc__grid">
        {fields.map((field) => (
          <div key={field.label} className="cred-doc__field">
            <dt className="cred-doc__label">{field.label}</dt>
            <dd className={`cred-doc__value${field.monospace ? ' cred-doc__value--mono' : ''}`}>
              {field.value}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

type FieldSpec = Array<[string, keyof CredentialPreviewDocument, string[], boolean?]>;

function collectClaimFields(doc: CredentialPreviewDocument, specs: FieldSpec): ClaimField[] {
  return specs.reduce<ClaimField[]>((acc, [label, key, aliases, monospace]) => {
    const raw = readDisclosedValue(doc, key, ...aliases);
    const value = key === 'status' ? friendlyCredentialStatus(raw) : raw;
    if (value) acc.push({ label, value, monospace });
    return acc;
  }, []);
}

const METADATA_SPEC: FieldSpec = [
  ['Issuer', 'issuer', ['issuerName', 'issuerDid']],
  ['Issued at', 'issuedAt', []],
  ['Expires at', 'expiresAt', []],
  ['Credential ID', 'credentialId', ['registryCredentialId'], true],
  ['Status', 'status', ['lifecycleStatus']],
  ['Verified at', 'verifiedAt', []],
];

function buildCompanyRoleSections(doc: CredentialPreviewDocument): {
  primaryFields: ClaimField[];
  metadataFields: ClaimField[];
} {
  const primarySpec: FieldSpec = [
    ['Company name', 'companyName', ['legalName', 'organizationName']],
    ['Registration no.', 'registrationNumber', ['companyRegistrationNumber']],
    ['Company role', 'companyRole', ['role']],
    ['Wallet', 'wallet', ['associatedWallet', 'holderWallet'], true],
    ['DID', 'did', ['subjectDid', 'holderDid'], true],
  ];

  return {
    primaryFields: collectClaimFields(doc, primarySpec),
    metadataFields: collectClaimFields(doc, METADATA_SPEC),
  };
}

function buildIngredientBatchSections(doc: CredentialPreviewDocument): {
  batchFields: ClaimField[];
  complianceFields: ClaimField[];
  metadataFields: ClaimField[];
} {
  const batchSpec: FieldSpec = [
    ['Batch ID', 'batchId', [], true],
    ['Ingredient name', 'ingredientName', ['ingredient', 'materialName']],
    ['Origin', 'origin', ['originLocation']],
    ['Country of origin', 'countryOfOrigin', ['originCountry']],
    ['Origin region', 'originRegion', ['region']],
  ];

  const complianceSpec: FieldSpec = [
    ['Production date', 'productionDate', ['harvestDate', 'manufacturedAt']],
    ['Expiry date', 'expiryDate', ['bestBeforeDate']],
    ['Allergen declaration', 'allergenDeclaration', ['allergens']],
    ['Certification details', 'certificationDetails', ['certification', 'certifications']],
    ['Quality test summary', 'qualityTestSummary', ['qualitySummary', 'labSummary']],
  ];

  const complianceFields = collectClaimFields(doc, complianceSpec);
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
    batchFields: collectClaimFields(doc, batchSpec),
    complianceFields,
    metadataFields: collectClaimFields(doc, METADATA_SPEC),
  };
}

function buildProductBatchSections(doc: CredentialPreviewDocument): {
  batchFields: ClaimField[];
  evidenceFields: ClaimField[];
  metadataFields: ClaimField[];
} {
  const batchSpec: FieldSpec = [
    ['Product name', 'name', ['productName']],
    ['Batch reference', 'batchReference', ['batchId'], true],
    ['Category', 'category', []],
    ['Production location', 'productionLocationName', ['productionLocation']],
    ['Registered quantity', 'totalRegisteredQuantity', ['quantity']],
    ['Unit', 'unit', []],
    ['Produced at', 'producedAt', []],
    ['Expires at', 'expiresAt', []],
  ];

  const evidenceSpec: FieldSpec = [
    ['Quality', 'quality', []],
    ['Certifications', 'certifications', []],
    ['Ingredient links', 'ingredientLinks', []],
  ];

  return {
    batchFields: collectClaimFields(doc, batchSpec),
    evidenceFields: collectClaimFields(doc, evidenceSpec),
    metadataFields: collectClaimFields(
      doc,
      METADATA_SPEC.filter(([, key]) => key !== 'expiresAt'),
    ),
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
  const isProductBatch = document.credentialType === 'PRODUCT_BATCH';
  const documentTitle =
    document.title ??
    (isCompanyRole
      ? 'Company Role Credential'
      : isProductBatch
        ? 'Product Batch Credential'
        : 'Ingredient Batch Credential');
  const HeaderIcon = isCompanyRole ? Building2 : PackageCheck;
  const statusRaw = readDisclosedValue(document, 'status', 'lifecycleStatus');
  const statusLabel = friendlyCredentialStatus(statusRaw);
  const verifiedAtLabel = readDisclosedValue(document, 'verifiedAt');

  const companySections = isCompanyRole ? buildCompanyRoleSections(document) : null;
  const productSections = isProductBatch ? buildProductBatchSections(document) : null;
  const ingredientSections =
    !isCompanyRole && !isProductBatch ? buildIngredientBatchSections(document) : null;

  const hasAnyClaims = isCompanyRole
    ? (companySections?.primaryFields.length ?? 0) + (companySections?.metadataFields.length ?? 0) >
      0
    : isProductBatch
      ? (productSections?.batchFields.length ?? 0) +
          (productSections?.evidenceFields.length ?? 0) +
          (productSections?.metadataFields.length ?? 0) >
        0
      : (ingredientSections?.batchFields.length ?? 0) +
          (ingredientSections?.complianceFields.length ?? 0) +
          (ingredientSections?.metadataFields.length ?? 0) >
        0;

  return (
    <Modal
      title={
        <span className="cred-doc__modal-title">
          <FileCheck2 size={18} aria-hidden="true" className="cred-icon" />
          <span>Verified Credential Document</span>
        </span>
      }
      onClose={onClose}
      width={640}
      footer={
        <div className="cred-doc__modal-footer">
          <Btn variant="outline" onClick={onClose}>
            Close
          </Btn>
        </div>
      }
    >
      <div className="cred-doc">
        <div className="cred-doc__hero">
          <div className="cred-doc__hero-main">
            <div className="cred-doc__title">
              <HeaderIcon size={18} aria-hidden="true" className="cred-icon" />
              <span>{documentTitle}</span>
            </div>
            {document.subtitle && <p className="cred-doc__subtitle">{document.subtitle}</p>}
            <p className="cred-doc__notice">
              <ShieldCheck size={14} aria-hidden="true" className="cred-icon" />
              Showing only claims disclosed in the verified presentation
              {verifiedAtLabel ? ` · Verified ${verifiedAtLabel}` : ''}
            </p>
          </div>
          <div className="cred-doc__badges">
            <Badge variant="verified" label="Verified VP" />
            {statusLabel && statusRaw && (
              <Badge variant={statusBadgeVariant(statusRaw)} label={statusLabel} />
            )}
          </div>
        </div>

        {!hasAnyClaims ? (
          <p className="cred-doc__empty">
            No disclosed claims were included in this verified presentation.
          </p>
        ) : isCompanyRole && companySections ? (
          <>
            <ClaimGrid title="Disclosed Company Identity" fields={companySections.primaryFields} />
            <ClaimGrid title="Issuance & Verification" fields={companySections.metadataFields} />
          </>
        ) : isProductBatch && productSections ? (
          <>
            <ClaimGrid title="Disclosed Product Batch" fields={productSections.batchFields} />
            <ClaimGrid
              title="Quality, Certifications & Ingredients"
              fields={productSections.evidenceFields}
            />
            <ClaimGrid title="Issuance & Verification" fields={productSections.metadataFields} />
          </>
        ) : (
          ingredientSections && (
            <>
              <ClaimGrid title="Disclosed Batch & Origin" fields={ingredientSections.batchFields} />
              <ClaimGrid
                title="Quality, Allergens & Certifications"
                fields={ingredientSections.complianceFields}
              />
              <ClaimGrid
                title="Issuance & Verification"
                fields={ingredientSections.metadataFields}
              />
            </>
          )
        )}
      </div>
    </Modal>
  );
}
