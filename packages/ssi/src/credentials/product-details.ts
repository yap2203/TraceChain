import { z } from 'zod';
import {
  ingredientCertificationSchema,
  ingredientQualityTestSchema,
} from './ingredient-details.js';
const text = (maximum: number) => z.string().trim().min(1).max(maximum);

// Product certifications carry no documents; the shared entry rules are applied with an empty list.
export const certificationWithoutDocuments = z
  .record(z.string(), z.unknown())
  .refine(
    (entry) =>
      !('documents' in entry) &&
      ingredientCertificationSchema.safeParse({ ...entry, documents: [] }).success,
    'Invalid certification entry.',
  );

/**
 * UTF-8 bytes of the serialized quality. With every other claim disclosed, the presentation stays
 * inside the API's 60,000-character limit.
 */
export const PRODUCT_QUALITY_MAX_BYTES = 24_000;
export const productQualitySchema = z
  .object({
    status: text(120),
    tests: z.array(ingredientQualityTestSchema.omit({ documents: true })).max(10),
  })
  .strict()
  .refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).length <= PRODUCT_QUALITY_MAX_BYTES,
    { message: `Quality details exceed ${PRODUCT_QUALITY_MAX_BYTES} bytes.` },
  );

/** Request field names mapped to the original Product Batch VC by BatchRuntime. */
export const PRODUCT_SELECTIVE_CLAIMS = [
  'batchReference',
  'productName',
  'quantity',
  'unit',
  'manufacturingDate',
  'expiryDate',
  'ingredientBatchIds',
  'productionLocationName',
  'category',
  'quality',
  'certifications',
] as const;
