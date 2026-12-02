import { apiErrorMessage, readableError } from '../../components/ui/feedback';
import type { PreparedTransaction } from '../blockchain/blockchain.api';
import { completePreparedWorkflow } from '../production-flow/production-flow.transaction';

/** Fields shared by the per-order Product and Ingredient Credential detail responses. */
export interface OrderCredentialDetail {
  orderId: string;
  supported: boolean;
  /** The server may add statuses; any not listed here gets no action. */
  status: 'NOT_ISSUED' | 'PENDING' | 'REGISTERED' | 'REVOKED' | 'SUSPENDED';
  credentialId?: string;
  orderDead: boolean;
  revocationRequired: boolean;
  /** Product only; both omitted when the order has no batch. */
  productStatus?: 'NONE' | 'ACTIVE' | 'SUSPENDED' | 'RECALLED';
  productTransferable?: boolean;
  /** Ingredient only. */
  ingredientSourceValid?: boolean;
  /** A revoked credential on a live order; the same prepare call issues the new one. */
  replacementAvailable?: boolean;
  /** Why a revoked credential cannot be replaced. */
  replacementBlockedReason?: string | null;
  verification: null | {
    verified: boolean;
    checks: Record<
      'hashMatches' | 'credentialValid' | 'signedClaimsValid' | 'orderActive',
      boolean
    >;
  };
  /** Holder (buyer) only. The SD-JWT is never displayed. */
  credential?: { sdJwt: string; claims: Record<string, unknown> };
}
interface Prepared {
  state: 'REGISTRATION_REQUIRED' | 'REVOCATION_REQUIRED' | 'REGISTERED' | 'SUSPENDED' | 'REVOKED';
  credentialId: string;
  transaction?: PreparedTransaction;
}

export const apiBase = (import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:3000').replace(
  /\/$/,
  '',
);

export async function failRequest(response: Response, fallback: string): Promise<never> {
  const error = await response.json().catch(() => ({}));
  const code = error.error?.code as string | undefined;
  // The API can lag one block behind an approval; that is retried, so it must not toast an error.
  const report = code === 'ORDER_NOT_APPROVED' ? readableError : apiErrorMessage;
  throw Object.assign(new Error(report(error.error?.message, fallback)), { code });
}

export function orderCredentialApi(segment: string, label: string) {
  async function request<T>(orderId: string, path = '', method = 'GET'): Promise<T> {
    const response = await fetch(
      `${apiBase}/api/${segment}/${encodeURIComponent(orderId)}${path}`,
      {
        method,
        credentials: 'include',
        ...(method === 'POST'
          ? { headers: { 'Content-Type': 'application/json' }, body: '{}' }
          : {}),
      },
    );
    if (!response.ok) await failRequest(response, `The ${label} service is unavailable.`);
    return response.json();
  }

  // Mined but not yet visible to the API: these must not be offered for signing again.
  const mined = new Set<string>();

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

  return {
    get: (orderId: string) => request<OrderCredentialDetail>(orderId),
    awaitingConfirmation(orderId: string, status: OrderCredentialDetail['status']) {
      // Forget a mark once the server shows its result, so a later replacement is not blocked by it.
      if (status === 'REGISTERED') mined.delete(`${orderId}/prepare`);
      if (status === 'REVOKED') mined.delete(`${orderId}/revoke/prepare`);
      return mined.has(`${orderId}${status === 'REGISTERED' ? '/revoke' : ''}/prepare`);
    },
    register: (orderId: string, actorWallet: string) =>
      complete(orderId, '/prepare', actorWallet, ['REGISTERED', 'SUSPENDED', 'REVOKED']),
    revoke: (orderId: string, actorWallet: string) =>
      complete(orderId, '/revoke/prepare', actorWallet, ['REVOKED']),
  };
}
