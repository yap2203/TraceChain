import { apiErrorMessage, readableError } from '../../components/ui/feedback';
import { authRequestScope } from '../auth/auth-request-scope';
import { deduplicatedRead } from '../workspaces/shared/read-cache';
import { timedFetch } from '../blockchain/transaction-timing';

/** Existing batch evidence attached to an order; issuance belongs to the batch. */
export interface OrderCredentialDetail {
  model?: 'batch-v1';
  attached?: boolean;
  attachmentPending?: boolean;
  orderedQuantity?: string;
  issuerWallet?: string;
  holderWallet?: string;
  batchValid?: boolean;
  orderId: string;
  supported: boolean;
  /** The server may add statuses; any not listed here gets no action. */
  status: 'NOT_ISSUED' | 'PENDING' | 'REGISTERED' | 'REVOKED' | 'SUSPENDED';
  credentialId?: string;
  validUntil?: number;
  expired?: boolean;
  orderDead: boolean;
  /** Product only; both omitted when the order has no batch. */
  productStatus?: 'NONE' | 'ACTIVE' | 'SUSPENDED' | 'RECALLED';
  productTransferable?: boolean;
  /** Ingredient only. */
  ingredientSourceValid?: boolean;
  verification: null | {
    verified: boolean;
    checks: Record<
      'hashMatches' | 'credentialValid' | 'signedClaimsValid' | 'orderActive',
      boolean
    >;
  };
  /** Permitted business summary; signing material uses separate holder-controlled routes. */
  credential?: { claims: Record<string, unknown> };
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
  async function request<T>(orderId: string): Promise<T> {
    return deduplicatedRead(
      'order-credential',
      `${authRequestScope()}:${segment}:${orderId}`,
      async () => {
        const response = await timedFetch(
          `${apiBase}/api/${segment}/${encodeURIComponent(orderId)}`,
          {
            method: 'GET',
            credentials: 'include',
          },
        );
        if (!response.ok) await failRequest(response, `The ${label} service is unavailable.`);
        return response.json() as Promise<T>;
      },
    );
  }

  return {
    get: async (orderId: string) => {
      const detail = await request<OrderCredentialDetail>(orderId);
      return detail.credential
        ? { ...detail, credential: { claims: detail.credential.claims } }
        : detail;
    },
  };
}
