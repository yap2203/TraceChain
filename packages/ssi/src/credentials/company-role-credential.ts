import { CompanyRole, ingredientCountryCodes } from '@tracechain/shared';
import type { VerifiableCredential } from '@veramo/core';
import { z } from 'zod';

export const COMPANY_ROLE_CREDENTIAL_CONTEXT = 'https://www.w3.org/2018/credentials/v1';
export const COMPANY_ROLE_CREDENTIAL_TYPE = 'CompanyRoleCredential';
export const TRACECHAIN_CREDENTIAL_STATUS_TYPE = 'TraceChainCredentialStatus';
export const COMPANY_ROLE_CREDENTIAL_SCHEMA_ID = 'urn:tracechain:schema:company-role:v1';
export const COMPANY_ROLE_CREDENTIAL_SCHEMA_V2 = 'urn:tracechain:schema:company-role:v2';
export const COMPANY_ROLE_CREDENTIAL_SCHEMA_V3 = 'urn:tracechain:schema:company-role:v3';
export const TRACECHAIN_DEMO_AUTHORITY_NAME = 'TraceChain Demo Authority';

export enum CompanyRoleCredentialStatus {
  ACTIVE = 'ACTIVE',
  SUSPENDED = 'SUSPENDED',
  REVOKED = 'REVOKED',
}

const issuerDidEthrSchema = z
  .string()
  .regex(/^did:ethr:sepolia:0x(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{66}|[0-9a-fA-F]{128})$/);
const subjectDidEthrSchema = z.string().regex(/^did:ethr:sepolia:0x[0-9a-fA-F]{40}$/);

export const companyRoleCredentialSchema = z
  .object({
    '@context': z
      .union([z.string(), z.array(z.union([z.string(), z.record(z.string(), z.unknown())]))])
      .refine(
        (context) =>
          (Array.isArray(context) ? context : [context]).includes(COMPANY_ROLE_CREDENTIAL_CONTEXT),
        'Standard Verifiable Credential context is required',
      ),
    credentialStatus: z.object({
      id: z.string().min(1),
      status: z.nativeEnum(CompanyRoleCredentialStatus),
      type: z.literal(TRACECHAIN_CREDENTIAL_STATUS_TYPE),
    }),
    credentialSchema: z.object({
      id: z.enum([
        COMPANY_ROLE_CREDENTIAL_SCHEMA_ID,
        COMPANY_ROLE_CREDENTIAL_SCHEMA_V2,
        COMPANY_ROLE_CREDENTIAL_SCHEMA_V3,
      ]),
      type: z.literal('JsonSchema'),
    }),
    credentialSubject: z.object({
      businessAddress: z.string().min(1).max(1000).optional(),
      ecosystemId: z.string().min(1).max(64).optional(),
      applicationReference: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
      companyId: z.string().min(1),
      companyName: z.string().min(1),
      companyRegistrationNumber: z.string().min(1),
      registrationCountry: z
        .string()
        .refine(
          (code) => (ingredientCountryCodes as readonly string[]).includes(code),
          'Select an ISO registration country.',
        )
        .optional(),
      id: subjectDidEthrSchema,
      role: z.nativeEnum(CompanyRole),
      walletAddress: z.string().min(1),
    }),
    expirationDate: z.string().datetime(),
    id: z.string().min(1),
    issuanceDate: z.string().datetime(),
    issuer: z.union([
      issuerDidEthrSchema,
      z.object({
        blockchainAccountId: z.string().regex(/^eip155:\d+:0x[0-9a-fA-F]{40}$/),
        id: issuerDidEthrSchema,
        name: z.literal(TRACECHAIN_DEMO_AUTHORITY_NAME),
      }),
    ]),
    proof: z.object({
      jwt: z.string().min(1),
      type: z.literal('JwtProof2020'),
    }),
    type: z.union([z.string(), z.array(z.string())]).refine((types) => {
      const normalized = Array.isArray(types) ? types : [types];
      return (
        normalized.includes('VerifiableCredential') &&
        normalized.includes(COMPANY_ROLE_CREDENTIAL_TYPE)
      );
    }, 'CompanyRoleCredential and VerifiableCredential types are required'),
  })
  .superRefine((credential, ctx) => {
    const requiredFields =
      credential.credentialSchema.id === COMPANY_ROLE_CREDENTIAL_SCHEMA_V3
        ? (['registrationCountry', 'businessAddress', 'ecosystemId'] as const)
        : credential.credentialSchema.id === COMPANY_ROLE_CREDENTIAL_SCHEMA_V2
          ? (['registrationCountry'] as const)
          : [];
    for (const field of requiredFields)
      if (!credential.credentialSubject[field])
        ctx.addIssue({
          code: 'custom',
          path: ['credentialSubject', field],
          message: `This credential version requires a signed ${field}.`,
        });
  });

export type CompanyRoleCredential = z.infer<typeof companyRoleCredentialSchema> &
  VerifiableCredential;

export function issuerDidOf(credential: CompanyRoleCredential): string {
  return typeof credential.issuer === 'string' ? credential.issuer : credential.issuer.id;
}
