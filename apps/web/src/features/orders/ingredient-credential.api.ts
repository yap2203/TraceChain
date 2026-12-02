import { orderCredentialApi } from './order-credential.api';

export const {
  get: getIngredientCredential,
  register: registerIngredientCredential,
  revoke: revokeIngredientCredential,
  awaitingConfirmation: awaitingIngredientConfirmation,
} = orderCredentialApi('ingredient-credentials', 'Ingredient Credential');
