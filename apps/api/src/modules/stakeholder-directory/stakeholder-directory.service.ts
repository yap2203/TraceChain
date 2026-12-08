import { CompanyRole } from '@tracechain/shared';
import { getAddress } from 'ethers';

import type { OnChainAuthorizationSummary } from '../auth/auth.types.js';
import type { LoginAuthorizationResolver } from '../blockchain/login-authorization.service.js';

export interface StakeholderIdentity {
  active: true;
  applicationId?: string;
  companyName: string;
  role: CompanyRole;
  walletAddress: string;
}

export interface StakeholderDirectory {
  list(): Promise<StakeholderIdentity[]>;
  resolve(
    walletAddress: string,
    authorization?: OnChainAuthorizationSummary,
  ): Promise<StakeholderIdentity | null>;
  resolveMany(walletAddresses: string[]): Promise<StakeholderIdentity[]>;
}

export interface ApplicationIdentitySource {
  list(walletAddresses?: string[]): Promise<
    Array<{
      applicationId: string;
      companyName: string;
      role: CompanyRole;
      walletAddress: string;
    }>
  >;
}

export class VerifiedStakeholderDirectory implements StakeholderDirectory {
  constructor(
    private readonly authorizationResolver: LoginAuthorizationResolver,
    private readonly applicationIdentities: ApplicationIdentitySource,
  ) {}

  async list() {
    const applications = await this.applicationIdentities.list();
    return this.resolveCandidates(
      uniqueAddresses(applications.map((item) => item.walletAddress)),
      new Map(),
      applications,
    );
  }

  async resolve(walletAddress: string, authorization?: OnChainAuthorizationSummary) {
    const address = getAddress(walletAddress);
    const applications = await this.applicationIdentities.list([address]);
    const authorizations = new Map<string, OnChainAuthorizationSummary>();
    if (authorization) authorizations.set(address.toLowerCase(), authorization);
    const identities = await this.resolveCandidates([address], authorizations, applications);
    return identities.find((identity) => sameAddress(identity.walletAddress, address)) ?? null;
  }

  async resolveMany(walletAddresses: string[]) {
    if (!walletAddresses.length) return [];
    const wallets = uniqueAddresses(walletAddresses);
    const applications = await this.applicationIdentities.list(wallets);
    return this.resolveCandidates(wallets, new Map(), applications);
  }

  private async resolveCandidates(
    wallets: string[],
    knownAuthorizations = new Map<string, OnChainAuthorizationSummary>(),
    applications: Awaited<ReturnType<ApplicationIdentitySource['list']>> = [],
  ): Promise<StakeholderIdentity[]> {
    const candidates = (
      await Promise.all(
        wallets.map(async (walletAddress) => {
          try {
            const address = getAddress(walletAddress);
            const authorization =
              knownAuthorizations.get(address.toLowerCase()) ??
              (await this.authorizationResolver.resolve(address));
            if (authorization.status !== 'AUTHORIZED' || !authorization.role) return null;

            const application = applications.find(
              (item) =>
                sameAddress(item.walletAddress, address) && item.role === authorization.role,
            );
            const companyName =
              cleanName(application?.companyName) ?? fallbackName(authorization.role);
            return {
              active: true as const,
              ...(application?.applicationId ? { applicationId: application.applicationId } : {}),
              companyName,
              role: authorization.role,
              walletAddress: address,
            };
          } catch {
            return null;
          }
        }),
      )
    ).filter((identity): identity is StakeholderIdentity => identity !== null);

    const nameCounts = new Map<string, number>();
    for (const candidate of candidates) {
      const key = candidate.companyName.toLocaleLowerCase();
      nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
    }
    return candidates.map((candidate) =>
      (nameCounts.get(candidate.companyName.toLocaleLowerCase()) ?? 0) > 1
        ? {
            ...candidate,
            companyName: `${candidate.companyName} (${shortWallet(candidate.walletAddress)})`,
          }
        : candidate,
    );
  }
}

function uniqueAddresses(values: string[]) {
  const result = new Map<string, string>();
  for (const value of values) {
    try {
      const address = getAddress(value);
      result.set(address.toLowerCase(), address);
    } catch {
      // Invalid records are ignored.
    }
  }
  return [...result.values()];
}

function sameAddress(left: string, right: string) {
  try {
    return getAddress(left) === getAddress(right);
  } catch {
    return false;
  }
}

function cleanName(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  return name || undefined;
}

function fallbackName(role: CompanyRole) {
  return `Verified ${roleLabel(role)}`;
}

function roleLabel(role: CompanyRole) {
  return role
    .toLowerCase()
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function shortWallet(address: string) {
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}
