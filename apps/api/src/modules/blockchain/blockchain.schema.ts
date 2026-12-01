import { applicationDocumentsSchema } from './application-documents.js';
import { z } from 'zod';
import { ingredientCountryCodes } from '@tracechain/shared';
import { catalogueImageSchema } from '../orders/orders.schema.js';

const bytes32Schema = z.string().regex(/^0x[0-9a-fA-F]{64}$/);

export const personalPermissionTransactionSchema = z
  .object({
    account: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    permission: bytes32Schema,
    setting: z.number().int().min(0).max(2),
  })
  .strict();

export const applicationTransactionSchema = z
  .object({
    applicationId: bytes32Schema,
    applicantWallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    // Not needed for a signed encrypted manifest; the legacy format still requires it.
    applicantSignature: z
      .string()
      .regex(/^0x[0-9a-fA-F]{130}$/)
      .optional(),
    companyName: z.string().trim().min(1).max(200),
    companyRegistrationNumber: z.string().trim().min(1).max(120),
    registrationCountry: z
      .string()
      .refine(
        (code) => (ingredientCountryCodes as readonly string[]).includes(code),
        'Select an ISO registration country.',
      )
      .optional(),
    initialLocationName: z.string().trim().min(1).max(160).optional(),
    initialLocationAddress: z.string().trim().min(1).max(1000).optional(),
    encryptedProfileCid: z.string().min(1).max(512),
    previousApplicationId: bytes32Schema,
    profileHash: bytes32Schema,
    requestedRole: z.number().int().min(2).max(5),
    logo: catalogueImageSchema.optional(),
    documents: applicationDocumentsSchema.optional(),
  })
  .strict();

export const rejectionTransactionSchema = z
  .object({
    applicationId: bytes32Schema,
    reasonHash: bytes32Schema,
  })
  .strict();

export const credentialLifecycleTransactionSchema = z
  .object({
    action: z.enum(['suspend', 'reactivate', 'revoke']),
    credentialId: bytes32Schema,
    reasonHash: bytes32Schema.optional(),
  })
  .superRefine((value, context) => {
    if (value.action !== 'reactivate' && !value.reasonHash) {
      context.addIssue({
        code: 'custom',
        message: 'A reason hash is required.',
        path: ['reasonHash'],
      });
    }
  });

export const stakeholderLifecycleTransactionSchema = z
  .object({
    action: z.enum(['suspend', 'reactivate', 'revoke']),
    account: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    reasonHash: bytes32Schema.optional(),
  })
  .superRefine((value, context) => {
    if (value.action !== 'reactivate' && !value.reasonHash)
      context.addIssue({
        code: 'custom',
        message: 'A reason hash is required.',
        path: ['reasonHash'],
      });
  });

export const rolePermissionTransactionSchema = z
  .object({
    allowed: z.boolean(),
    permission: bytes32Schema,
    role: z.number().int().min(2).max(5),
  })
  .strict();
