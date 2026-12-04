import {
  JsonOrderCredentialRepository,
  type OrderCredentialRepository,
} from '../order-credentials/order-credential.repository.js';

/** The Manufacturer's grant to one order's Distributor. Validity is derived from the chain. */
export interface ProductAccessGrant {
  version: 1 | 2;
  credentialModel?: 'batch-v1';
  credentialHash?: string;
  chainId?: number;
  ordersContract?: string;
  grantId: string;
  grantorWallet: string;
  granteeWallet: string;
  orderId: string;
  credentialId: string;
  /** Transaction that assigned the carrier; a later assignment ends the grant. */
  assignment: string;
  claims: string[];
  revokedAt: number | null;
  createdAt: number;
  updatedAt: number;
}
export type ProductAccessRepository = OrderCredentialRepository<ProductAccessGrant>;

export class JsonProductAccessRepository extends JsonOrderCredentialRepository<ProductAccessGrant> {
  constructor(filePath: string) {
    super(filePath, 'access grant');
  }

  protected override token(grant: ProductAccessGrant) {
    return grant.grantId;
  }
}
