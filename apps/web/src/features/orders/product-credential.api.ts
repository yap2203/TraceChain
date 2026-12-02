import { apiErrorMessage } from '../../components/ui/feedback';
import type { PreparedTransaction } from '../blockchain/blockchain.api';
import { completePreparedWorkflow } from '../production-flow/production-flow.transaction';

export interface ProductCredentialDetail {
  orderId: string;
  supported: boolean;
  /** The server may add statuses; any not listed here gets no action. */
  status: 'NOT_ISSUED' | 'PENDING' | 'REGISTERED' | 'REVOKED' | 'SUSPENDED';
  credentialId?: string;
  orderDead: boolean;
  revocationRequired: boolean;
  /** Both omitted when the order has no batch. */
  productStatus?: 'NONE' | 'ACTIVE' | 'SUSPENDED' | 'RECALLED';
  productTransferable?: boolean;
  /** A revoked credential on a live order; the same prepare call issues the new one. */
  replacementAvailable?: boolean;
  verification: null | {
    verified: boolean;
    checks: Record<
      'hashMatches' | 'credentialValid' | 'signedClaimsValid' | 'orderActive',
      boolean
    >;
  };
  /** Buyer only. The SD-JWT is never displayed. */
  credential?: { sdJwt: string; claims: Record<string, unknown> };
}
interface Prepared {
  state: 'REGISTRATION_REQUIRED' | 'REVOCATION_REQUIRED' | 'REGISTERED' | 'REVOKED';
  credentialId: string;
  transaction?: PreparedTransaction;
}

const base = (import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
async function request<T>(orderId: string, path = '', method = 'GET'): Promise<T> {
  const response = await fetch(
    `${base}/api/product-credentials/${encodeURIComponent(orderId)}${path}`,
    {
      method,
      credentials: 'include',
      ...(method === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}),
    },
  );
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw Object.assign(
      new Error(
        apiErrorMessage(error.error?.message, 'The Product Credential service is unavailable.'),
      ),
      { code: error.error?.code as string | undefined },
    );
  }
  return response.json();
}

export const getProductCredential = (orderId: string) => request<ProductCredentialDetail>(orderId);

// Mined but not yet visible to the API: these must not be offered for signing again.
const mined = new Set<string>();
export function awaitingConfirmation(orderId: string, status: ProductCredentialDetail['status']) {
  // Forget a mark once the server shows its result, so a later replacement is not blocked by it.
  if (status === 'REGISTERED') mined.delete(`${orderId}/prepare`);
  if (status === 'REVOKED') mined.delete(`${orderId}/revoke/prepare`);
  return mined.has(`${orderId}${status === 'REGISTERED' ? '/revoke' : ''}/prepare`);
}

/** At most one wallet request; the second prepare call only confirms it. */
async function complete(
  orderId: string,
  path: string,
  actorWallet: string,
  done: Prepared['state'][],
) {
  try {
    await completePreparedWorkflow(async () => {
      const result = await request<Prepared>(orderId, path, 'POST');
      return {
        actorWallet,
        transaction: result.transaction,
        state: done.includes(result.state) ? 'COMPLETE' : result.state,
      };
    });
  } catch (cause) {
    if ((cause as { confirmationSucceeded?: boolean }).confirmationSucceeded)
      mined.add(`${orderId}${path}`);
    throw cause;
  }
}

export const registerProductCredential = (orderId: string, actorWallet: string) =>
  complete(orderId, '/prepare', actorWallet, ['REGISTERED', 'REVOKED']);
export const revokeProductCredential = (orderId: string, actorWallet: string) =>
  complete(orderId, '/revoke/prepare', actorWallet, ['REVOKED']);
