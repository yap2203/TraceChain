import express from 'express';
import request from 'supertest';
import { StakeholderDirectoryController } from './stakeholder-directory.controller.js';
import { createStakeholderDirectoryRouter } from './stakeholder-directory.routes.js';
import { CompanyRole } from '@tracechain/shared';
import { describe, expect, it, vi } from 'vitest';

import type { OnChainAuthorizationSummary } from '../auth/auth.types.js';
import type { LoginAuthorizationResolver } from '../blockchain/login-authorization.service.js';
import {
  VerifiedStakeholderDirectory,
  type ApplicationIdentitySource,
} from './stakeholder-directory.service.js';

const WALLETS = [
  '0x1000000000000000000000000000000000000001',
  '0x2000000000000000000000000000000000000002',
  '0x3000000000000000000000000000000000000003',
] as const;

function record(wallet: string, companyName: string | undefined, role = CompanyRole.DISTRIBUTOR) {
  return {
    walletAddress: wallet,
    applicationId: `0x${wallet.slice(2).padEnd(64, '0')}`,
    companyName: companyName ?? '',
    role,
  };
}

function applications(
  records: Awaited<ReturnType<ApplicationIdentitySource['list']>>,
): ApplicationIdentitySource {
  return { list: async () => records };
}

function resolver(
  statusByWallet: Record<string, OnChainAuthorizationSummary['status']> = {},
): LoginAuthorizationResolver {
  return {
    resolve: async (walletAddress) => ({
      checkedAt: new Date(),
      credentialId: `0x${'11'.repeat(32)}`,
      role: CompanyRole.DISTRIBUTOR,
      status: statusByWallet[walletAddress.toLowerCase()] ?? 'AUTHORIZED',
    }),
  };
}

describe('verified stakeholder directory', () => {
  it('does not authorize unrelated wallets or request unrelated profiles for a single identity', async () => {
    const authorization = {
      checkedAt: new Date(),
      credentialId: `0x${'11'.repeat(32)}`,
      role: CompanyRole.DISTRIBUTOR,
      status: 'AUTHORIZED' as const,
    };
    const resolve = vi.fn(async () => authorization);
    const list = vi.fn(async () => []);
    const directory = new VerifiedStakeholderDirectory({ resolve }, { list });
    await directory.resolve(WALLETS[0], authorization);
    expect(resolve).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledWith([WALLETS[0]]);
    await directory.resolve(WALLETS[1]);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(WALLETS[1]);
  });
  it('resolves a verified wallet to its confirmed manifest company name', async () => {
    const directory = new VerifiedStakeholderDirectory(
      resolver(),
      applications([record(WALLETS[0], 'Swift Distribution Sdn. Bhd.')]),
    );
    await expect(directory.resolve(WALLETS[0])).resolves.toEqual({
      active: true,
      applicationId: record(WALLETS[0], 'Swift Distribution Sdn. Bhd.').applicationId,
      companyName: 'Swift Distribution Sdn. Bhd.',
      role: CompanyRole.DISTRIBUTOR,
      walletAddress: WALLETS[0],
    });
  });

  it('excludes a revoked on-chain stakeholder', async () => {
    const directory = new VerifiedStakeholderDirectory(
      resolver({ [WALLETS[0].toLowerCase()]: 'REVOKED' }),
      applications([record(WALLETS[0], 'Revoked Company')]),
    );
    await expect(directory.list()).resolves.toEqual([]);
  });

  it('uses a safe role fallback when the confirmed profile has no usable display name', async () => {
    const directory = new VerifiedStakeholderDirectory(
      resolver(),
      applications([record(WALLETS[0], undefined)]),
    );
    await expect(directory.resolve(WALLETS[0])).resolves.toMatchObject({
      companyName: 'Verified Distributor',
    });
  });

  it('adds shortened wallets when active companies share a display name', async () => {
    const directory = new VerifiedStakeholderDirectory(
      resolver(),
      applications([
        record(WALLETS[0], 'Shared Name Sdn. Bhd.'),
        record(WALLETS[1], 'Shared Name Sdn. Bhd.'),
      ]),
    );
    const entries = await directory.list();
    expect(entries.map((entry) => entry.companyName)).toEqual([
      'Shared Name Sdn. Bhd. (0x1000...0001)',
      'Shared Name Sdn. Bhd. (0x2000...0002)',
    ]);
  });

  it('discovers an approved company identity without any local issuance repository', async () => {
    const application = {
      applicationId: `0x${'44'.repeat(32)}`,
      companyName: 'Remote Manifest Company',
      role: CompanyRole.DISTRIBUTOR,
      walletAddress: WALLETS[2],
    };
    const directory = new VerifiedStakeholderDirectory(resolver(), {
      list: async () => [application],
    });

    await expect(directory.resolve(WALLETS[2])).resolves.toEqual({
      active: true,
      ...application,
    });
  });
});

it('does not hide a failed authoritative manifest listing behind an issuance journal', async () => {
  const source = { list: vi.fn().mockRejectedValue(new Error('Manifest source unavailable')) };
  const directory = new VerifiedStakeholderDirectory(resolver(), source);
  await expect(directory.list()).rejects.toThrow('Manifest source unavailable');
  await expect(directory.resolve(WALLETS[0])).rejects.toThrow('Manifest source unavailable');
  await expect(directory.resolveMany([WALLETS[0]])).rejects.toThrow('Manifest source unavailable');
});

it('returns a safe retryable HTTP failure rather than a successful empty directory on source failure', async () => {
  const directory = new VerifiedStakeholderDirectory(resolver(), {
    list: async () => {
      throw new Error('private RPC URL or document');
    },
  });
  const controller = new StakeholderDirectoryController(
    { requireSession: async () => ({ onChainAuthorization: { status: 'AUTHORIZED' } }) } as never,
    directory,
    'session',
  );
  const app = express().use(createStakeholderDirectoryRouter(controller));
  const response = await request(app).get('/').expect(503);
  expect(response.body.error.code).toBe('STAKEHOLDER_DIRECTORY_UNAVAILABLE');
  expect(JSON.stringify(response.body)).not.toContain('private RPC');
  expect(response.body).not.toHaveProperty('stakeholders');
});

it('reports an IPFS or issuer-key outage from the actual application manifest source', async () => {
  const { ApplicationManifestService } = await import('../blockchain/application-manifest.js');
  const resolve = vi
    .spyOn(ApplicationManifestService.prototype, 'resolve')
    .mockRejectedValue(new Error('Private content provider unavailable'));
  try {
    const { createApp } = await import('../../app.js');
    const app = createApp({
      authService: {
        requireSession: async () => ({ onChainAuthorization: { status: 'AUTHORIZED' } }),
      } as never,
      blockchainGateway: {
        getRegistryReferences: () => ({
          stakeholderRegistry: WALLETS[0],
          credentialRegistry: WALLETS[1],
        }),
        listApplications: async () => [
          {
            id: 'approved-application',
            applicant: WALLETS[0],
            requestedRole: 'Distributor',
            status: 'approved',
            encryptedProfileCid: 'ipfs://confirmed-manifest',
          },
        ],
      } as never,
    });
    const response = await request(app).get('/api/stakeholders').expect(503);
    expect(response.body.error.code).toBe('STAKEHOLDER_DIRECTORY_UNAVAILABLE');
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(response.body)).not.toContain('Private content');
  } finally {
    resolve.mockRestore();
  }
});

it('reuses a recent AUTHORIZED result for display names but always re-reads other statuses', async () => {
  let status: OnChainAuthorizationSummary['status'] = 'AUTHORIZED';
  const resolve = vi.fn(async () => ({
    checkedAt: new Date(),
    credentialId: `0x${'11'.repeat(32)}`,
    role: CompanyRole.DISTRIBUTOR,
    status,
  }));
  const directory = new VerifiedStakeholderDirectory(
    { resolve },
    applications([record(WALLETS[0], 'North Logistics')]),
  );
  await directory.resolveMany([WALLETS[0]]);
  await directory.resolveMany([WALLETS[0]]);
  expect(resolve).toHaveBeenCalledTimes(1);
  // A single-wallet resolve (used for authorization decisions) is never served from this cache.
  await directory.resolve(WALLETS[0]);
  expect(resolve).toHaveBeenCalledTimes(2);
  status = 'SUSPENDED';
  vi.useFakeTimers();
  vi.setSystemTime(Date.now() + 11_000);
  await expect(directory.resolveMany([WALLETS[0]])).resolves.toEqual([]);
  vi.useRealTimers();
});
