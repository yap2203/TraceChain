import type { BatchRuntime } from '../order-credentials/batch-runtime.js';
import { OrderCredentialService } from '../order-credentials/order-credential.service.js';

export { OrderCredentialError as ProductCredentialError } from '../order-credentials/order-credential.service.js';

export class ProductCredentialService extends OrderCredentialService {
  constructor(runtime: BatchRuntime) {
    super(runtime, 'product');
  }
}
