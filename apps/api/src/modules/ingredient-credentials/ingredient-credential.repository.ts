import {
  JsonOrderCredentialRepository,
  type OrderCredentialRecord,
  type OrderCredentialRepository,
} from '../order-credentials/order-credential.repository.js';

export interface IngredientCredentialRecord extends OrderCredentialRecord {
  batchId: string;
}
export type IngredientCredentialRepository = OrderCredentialRepository<IngredientCredentialRecord>;

export class JsonIngredientCredentialRepository extends JsonOrderCredentialRepository<IngredientCredentialRecord> {
  constructor(filePath: string) {
    super(filePath, 'ingredient order credential');
  }
}
