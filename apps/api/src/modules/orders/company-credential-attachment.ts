import { companyRoleCredentialSchema } from '@tracechain/ssi';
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
  companyName?: string;
  registrationNumber?: string;
  companyRole?: string;
  issuer?: string;
  issuedAt?: string;
  expiresAt?: string;
  did?: string;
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
  store?: Pick<CredentialContentStore, 'retrieveAndDecrypt'>,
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

        let companyName: string | undefined;
        let registrationNumber: string | undefined;
        let companyRole: string | undefined;
        let issuer = typeof record.issuer === 'string' ? record.issuer : undefined;
        let issuedAt = issuedAtNum > 0 ? new Date(issuedAtNum * 1000).toISOString() : undefined;
        let expiresAt = expiresAtNum > 0 ? new Date(expiresAtNum * 1000).toISOString() : undefined;
        let did: string | undefined;

        const cid = typeof record.encryptedCid === 'string' ? record.encryptedCid.trim() : '';
        if (cid && store?.retrieveAndDecrypt) {
          try {
            const decrypted = await store.retrieveAndDecrypt(cid);
            const parsed = companyRoleCredentialSchema.safeParse(JSON.parse(decrypted));
            if (parsed.success) {
              const vc = parsed.data;
              companyName = vc.credentialSubject.companyName;
              registrationNumber = vc.credentialSubject.companyRegistrationNumber;
              companyRole = vc.credentialSubject.role;
              did = vc.credentialSubject.id;
              issuer =
                typeof vc.issuer === 'string'
                  ? vc.issuer
                  : `${vc.issuer.name} (${vc.issuer.id})`;
              issuedAt = vc.issuanceDate;
              expiresAt = vc.expirationDate;
            }
          } catch {
            // Keep on-chain metadata when encrypted VC payload cannot be decrypted.
          }
        }

        return {
          wallet: normalizedWallet,
          roleLabel,
          credentialId,
          attached: true,
          status,
          ...(companyName ? { companyName } : {}),
          ...(registrationNumber ? { registrationNumber } : {}),
          ...(companyRole ? { companyRole } : {}),
          ...(issuer ? { issuer } : {}),
          ...(issuedAt ? { issuedAt } : {}),
          ...(expiresAt ? { expiresAt } : {}),
          ...(did ? { did } : {}),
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
