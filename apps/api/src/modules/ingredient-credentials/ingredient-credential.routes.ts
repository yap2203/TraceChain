import { createOrderCredentialRouter } from '../order-credentials/order-credential.routes.js';
import type { IngredientCredentialService } from './ingredient-credential.service.js';

export function createIngredientCredentialRouter(
  resolve: () => IngredientCredentialService,
  cookieName: string,
) {
  return createOrderCredentialRouter(resolve, cookieName, {
    code: 'INGREDIENT_CREDENTIAL_UNAVAILABLE',
    message: 'The Ingredient Credential service is unavailable. Retry.',
  });
}
