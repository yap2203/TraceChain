import type { BatchRuntime } from '../order-credentials/batch-runtime.js';
import { OrderCredentialService } from '../order-credentials/order-credential.service.js';

export class IngredientCredentialService extends OrderCredentialService {
  constructor(runtime: BatchRuntime) {
    super(runtime, 'ingredient');
  }
}
