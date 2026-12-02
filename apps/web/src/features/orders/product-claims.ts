/** Selectable Product Credential fields; mirrors PRODUCT_SELECTIVE_CLAIMS in the SSI package. */
export const PRODUCT_CLAIMS = [
  ['batchReference', 'Batch reference'],
  ['productName', 'Product'],
  ['quantity', 'Quantity'],
  ['unit', 'Unit'],
  ['manufacturingDate', 'Manufactured'],
  ['expiryDate', 'Expires'],
  ['ingredientBatchIds', 'Ingredient batch IDs'],
  ['productionLocationName', 'Production location'],
  ['category', 'Category'],
  ['quality', 'Quality'],
  ['certifications', 'Certifications'],
] as const;

export const productClaimLabel = (claim: string) =>
  PRODUCT_CLAIMS.find(([key]) => key === claim)?.[1] ?? claim;

export const readable = (value: unknown): string =>
  Array.isArray(value)
    ? value.map(readable).join('; ')
    : value && typeof value === 'object'
      ? Object.entries(value)
          .map(([key, entry]) => `${key}: ${readable(entry)}`)
          .join(', ')
      : String(value);

export const productClaimValue = (claim: string, value: unknown) =>
  claim === 'manufacturingDate' || claim === 'expiryDate'
    ? new Date(String(value)).toLocaleDateString()
    : readable(value);
