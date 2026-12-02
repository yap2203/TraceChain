import {
  COMPANY_EVIDENCE_CLAIMS,
  COMPANY_REQUIRED_CLAIMS,
  companyDisclosureGroup,
} from '@tracechain/shared';
import {
  classifyEvidenceClaims,
  evidenceClaimLists,
  EvidenceClaimSelector,
} from './EvidenceClaimSelector';

export function normalizeCompanyRequestFields(required: string[], optional: string[]) {
  const registrationKeys = ['companyRegistrationNumber', 'registrationCountry'];
  const registrationRequired = required.some((key) => registrationKeys.includes(key));
  const registrationOptional =
    !registrationRequired && optional.some((key) => registrationKeys.includes(key));
  const fields = classifyEvidenceClaims(
    COMPANY_EVIDENCE_CLAIMS.map((claim) => claim.id),
    [
      ...COMPANY_REQUIRED_CLAIMS,
      ...required.filter((key) => !registrationKeys.includes(key)),
      ...(registrationRequired ? companyDisclosureGroup(['companyRegistrationNumber']) : []),
    ],
    [
      ...optional.filter((key) => !registrationKeys.includes(key)),
      ...(registrationOptional ? companyDisclosureGroup(['companyRegistrationNumber']) : []),
    ],
  );
  return evidenceClaimLists(fields);
}
export function CompanyRequestFields({
  required,
  optional,
  onChange,
}: {
  required: string[];
  optional: string[];
  onChange: (required: string[], optional: string[]) => void;
}) {
  return (
    <div className="company-request-fields">
      <EvidenceClaimSelector
        catalogue={COMPANY_EVIDENCE_CLAIMS.filter(
          (claim) => !COMPANY_REQUIRED_CLAIMS.includes(claim.id as never),
        )}
        required={required.filter((claim) => !COMPANY_REQUIRED_CLAIMS.includes(claim as never))}
        optional={optional}
        onChange={(nextRequired, nextOptional) => {
          const normalized = normalizeCompanyRequestFields(nextRequired, nextOptional);
          onChange(normalized.required, normalized.optional);
        }}
      />
      <details className="evidence-automatic-fields">
        <summary>Automatically included for verification</summary>
        <p>
          Company name and approved role are always required. Every proof also carries the issuer,
          credential type, validity, status, holder wallet binding, credential reference, request
          ID, verifier, purpose, challenge and deadline, plus the ecosystem on newer proofs. Other
          fields, including wallet address and Subject DID, are requested only if you select them.
          Companies with an older credential share wallet address and Subject DID automatically.
        </p>
      </details>
    </div>
  );
}
