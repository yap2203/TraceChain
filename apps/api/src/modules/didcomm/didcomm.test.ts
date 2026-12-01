import express from 'express';
import request from 'supertest';
import { CompanyRole } from '@tracechain/shared';
import { describe, expect, it, vi } from 'vitest';
import type { AuthService } from '../auth/auth.service.js';
import type { DidCommRepository, MessagingIdentity, RelayEnvelope } from './didcomm.repository.js';
import { createDidCommRouter } from './didcomm.routes.js';
import { DidCommService } from './didcomm.service.js';

const MANUFACTURER = '0x1000000000000000000000000000000000000001';
const SUPPLIER = '0x2000000000000000000000000000000000000002';
const manufacturer: MessagingIdentity = {
  companyName: 'Maker',
  did: 'did:key:manufacturer',
  registeredAt: new Date().toISOString(),
  role: CompanyRole.MANUFACTURER,
  wallet: MANUFACTURER,
};
const supplier: MessagingIdentity = {
  companyName: 'Supplier',
  did: 'did:key:supplier',
  registeredAt: new Date().toISOString(),
  role: CompanyRole.SUPPLIER,
  wallet: SUPPLIER,
};
describe('DIDComm historical read access', () => {
  it('no longer accepts new messaging keys', async () => {
    const app = express().use(createDidCommRouter({} as DidCommService, 'session'));
    await request(app).post('/binding/challenge').expect(404);
    await request(app).post('/binding').expect(404);
  });

  it('lists only participants whose on-chain authorization is still current', async () => {
    const participants = {
      resolve: vi.fn(async (wallet: string) =>
        wallet.toLowerCase() === MANUFACTURER.toLowerCase()
          ? {
              active: true as const,
              companyName: 'Maker',
              role: CompanyRole.MANUFACTURER,
              walletAddress: MANUFACTURER,
            }
          : null,
      ),
    };
    const service = new DidCommService(
      authService(MANUFACTURER, CompanyRole.MANUFACTURER),
      memoryRepository([manufacturer, supplier]),
      participants,
    );
    await expect(service.directory('session')).resolves.toEqual([
      expect.objectContaining({ did: manufacturer.did }),
    ]);
  });

  it('fails closed instead of returning a server error when directory authorization is unavailable', async () => {
    const service = new DidCommService(
      authService(MANUFACTURER, CompanyRole.MANUFACTURER),
      memoryRepository([manufacturer]),
      { resolve: vi.fn().mockRejectedValue(new Error('RPC unavailable')) },
    );

    await expect(service.directory('session')).resolves.toEqual([]);
  });
});

function memoryRepository(initial: MessagingIdentity[]): DidCommRepository {
  const identities = [...initial];
  const envelopes: RelayEnvelope[] = [];
  return {
    findIdentityByDid: async (did) => identities.find((item) => item.did === did),
    findIdentityByWallet: async (wallet) =>
      identities.find((item) => item.wallet.toLowerCase() === wallet.toLowerCase()),
    listIdentities: async () => identities,
    listEnvelopes: async (wallet) => {
      const did = identities.find(
        (item) => item.wallet.toLowerCase() === wallet.toLowerCase(),
      )?.did;
      return envelopes.filter((item) => item.fromDid === did || item.toDid === did);
    },
    saveEnvelope: async (record) => {
      if (envelopes.some((item) => item.id === record.id)) throw new Error('DUPLICATE_MESSAGE');
      envelopes.push(record);
    },
    saveIdentity: async (record) => {
      identities.push(record);
    },
  };
}

function authService(address: string, role: CompanyRole) {
  return {
    getSession: vi.fn().mockResolvedValue(session(address, role)),
  } as unknown as AuthService;
}

function session(address: string, role: CompanyRole) {
  return {
    address,
    authenticated: true as const,
    authorizationReady: true,
    authorizationStatus: 'AUTHORIZED' as const,
    credentialVerified: false as const,
    expiresAt: '2027-01-01T00:00:00Z',
    locallyVerified: false as const,
    message: 'ok',
    onChainStatusChecked: true,
    role,
  };
}
