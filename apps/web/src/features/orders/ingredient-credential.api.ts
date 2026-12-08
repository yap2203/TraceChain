import { orderCredentialApi } from './order-credential.api';

export const { get: getIngredientCredential } = orderCredentialApi(
  'ingredient-credentials',
  'Ingredient Credential',
);
