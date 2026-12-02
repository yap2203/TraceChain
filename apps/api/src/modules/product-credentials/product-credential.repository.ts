import {
  JsonOrderCredentialRepository,
  type OrderCredentialRecord,
  type OrderCredentialRepository,
  type OrderCredentialStatus,
} from '../order-credentials/order-credential.repository.js';

export type ProductCredentialStatus = OrderCredentialStatus;
export interface ProductCredentialRecord extends OrderCredentialRecord {
  productBatchId: string;
}
export type ProductCredentialRepository = OrderCredentialRepository<ProductCredentialRecord>;

export class JsonProductCredentialRepository extends JsonOrderCredentialRepository<ProductCredentialRecord> {
  constructor(filePath: string) {
    super(filePath, 'product credential');
  }
}
