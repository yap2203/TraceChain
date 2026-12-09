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

const RECENT_AUTHORIZATION_MS = 10_000;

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
    // The application listing reads every application from the chain, so display lookups share it too.
    const listKey = wallets
      .map((wallet) => wallet.toLowerCase())
      .sort()
      .join(',');
    let listing = this.recentApplications.get(listKey);
    if (!listing || Date.now() - listing.at >= RECENT_AUTHORIZATION_MS) {
      listing = { at: Date.now(), value: await this.applicationIdentities.list(wallets) };
      if (this.recentApplications.size >= 200) this.recentApplications.clear();
      this.recentApplications.set(listKey, listing);
    }
    const applications = listing.value;
    // Names and roles on display pages: a company seen AUTHORIZED in the last 10 s is not re-read from the
    // chain for every page build. Anything not AUTHORIZED is always read live, and actions check live.
    const now = Date.now();
    const known = new Map<string, OnChainAuthorizationSummary>();
    for (const wallet of wallets) {
      const hit = this.recentAuthorizations.get(wallet.toLowerCase());
      if (hit && now - hit.at < RECENT_AUTHORIZATION_MS) known.set(wallet.toLowerCase(), hit.value);
    }
    return this.resolveCandidates(wallets, known, applications, (wallet, value) => {
      if (this.recentAuthorizations.size >= 500) this.recentAuthorizations.clear();
      this.recentAuthorizations.set(wallet.toLowerCase(), { at: Date.now(), value });
    });
  }
  private readonly recentApplications = new Map<
    string,
    { at: number; value: Awaited<ReturnType<ApplicationIdentitySource['list']>> }
  >();
  private readonly recentAuthorizations = new Map<
    string,
    { at: number; value: OnChainAuthorizationSummary }
  >();

  private async resolveCandidates(
    wallets: string[],
    knownAuthorizations = new Map<string, OnChainAuthorizationSummary>(),
    applications: Awaited<ReturnType<ApplicationIdentitySource['list']>> = [],
    remember?: (wallet: string, value: OnChainAuthorizationSummary) => void,
  ): Promise<StakeholderIdentity[]> {
    const candidates = (
      await Promise.all(
        wallets.map(async (walletAddress) => {
          try {
            const address = getAddress(walletAddress);
            let authorization = knownAuthorizations.get(address.toLowerCase());
            if (!authorization) {
              authorization = await this.authorizationResolver.resolve(address);
              if (authorization.status === 'AUTHORIZED') remember?.(address, authorization);
            }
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
