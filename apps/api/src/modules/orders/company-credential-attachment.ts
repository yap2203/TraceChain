import { getAddress, ZeroHash } from 'ethers';
import type { CredentialContentStore } from '../ssi/encrypted-credential.store.js';
import type { OrdersGateway } from './orders.gateway.js';

export type AttachedCredentialStatus =
  | 'ACTIVE'
  | 'SUSPENDED'
  | 'REVOKED'
  | 'EXPIRED'
  | 'UNAVAILABLE';

export interface AttachedCompanyCredentialView {
  wallet: string;
  roleLabel: string;
  credentialId: string | null;
  attached: boolean;
  status: AttachedCredentialStatus | null;
  issuer?: string;
  issuedAt?: string;
  expiresAt?: string;
}

const ZERO_BYTES32 = ZeroHash.toLowerCase();

function mapOnChainStatus(
  statusNum: number,
  expiresAt: number,
  valid: boolean,
  nowSeconds: number,
): AttachedCredentialStatus {
  if (statusNum === 3) return 'REVOKED';
  if (statusNum === 2) return 'SUSPENDED';
  if (expiresAt > 0 && nowSeconds > expiresAt) return 'EXPIRED';
  if (statusNum === 1) return valid ? 'ACTIVE' : 'SUSPENDED';
  return 'UNAVAILABLE';
}

export function createCompanyCredentialResolver(
  gateway: Pick<OrdersGateway, 'read'>,
  _store?: Pick<CredentialContentStore, 'retrieveAndDecrypt'>,
) {
  const cache = new Map<string, Promise<AttachedCompanyCredentialView>>();

  return async (
    wallet: string,
    roleLabel: string,
    credentialId: string | undefined | null,
  ): Promise<AttachedCompanyCredentialView> => {
    let normalizedWallet = wallet;
    try {
      normalizedWallet = getAddress(wallet);
    } catch {
      normalizedWallet = wallet;
    }

    if (!credentialId || credentialId.toLowerCase() === ZERO_BYTES32) {
      return {
        wallet: normalizedWallet,
        roleLabel,
        credentialId: null,
        attached: false,
        status: null,
      };
    }

    const key = `${normalizedWallet.toLowerCase()}:${roleLabel}:${credentialId.toLowerCase()}`;
    const existing = cache.get(key);
    if (existing) return existing;

    const task = (async (): Promise<AttachedCompanyCredentialView> => {
      try {
        const record = await gateway.read('credentials', 'getCredential', [credentialId]);
        const valid = await gateway
          .read('credentials', 'isCredentialValid', [credentialId])
          .then((v) => Boolean(v))
          .catch(() => false);
        const nowSeconds = Math.floor(Date.now() / 1000);
        const expiresAtNum = Number(record.expiresAt ?? 0);
        const issuedAtNum = Number(record.issuedAt ?? 0);
        const status = mapOnChainStatus(
          Number(record.status ?? 0),
          expiresAtNum,
          valid,
          nowSeconds,
        );

        const issuer = typeof record.issuer === 'string' ? record.issuer : undefined;
        const issuedAt = issuedAtNum > 0 ? new Date(issuedAtNum * 1000).toISOString() : undefined;
        const expiresAt = expiresAtNum > 0 ? new Date(expiresAtNum * 1000).toISOString() : undefined;

        return {
          wallet: normalizedWallet,
          roleLabel,
          credentialId,
          attached: true,
          status,
          ...(issuer ? { issuer } : {}),
          ...(issuedAt ? { issuedAt } : {}),
          ...(expiresAt ? { expiresAt } : {}),
        };
      } catch {
        return {
          wallet: normalizedWallet,
          roleLabel,
          credentialId,
          attached: true,
          status: 'UNAVAILABLE',
        };
      }
    })();

    cache.set(key, task);
    return task;
  };
}
