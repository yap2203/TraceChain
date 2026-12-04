import { describe, expect, it, vi } from 'vitest';
import { ZeroHash } from 'ethers';
import { createCompanyCredentialResolver } from './company-credential-attachment.js';
import { CustodyTransferService } from '../custody-transfers/custody-transfer.service.js';

const SUPPLIER = '0x1111111111111111111111111111111111111111';
const MANUFACTURER = '0x2222222222222222222222222222222222222222';
const OUTSIDER = '0x3333333333333333333333333333333333333333';
const CRED_ID = '0x' + 'ab'.repeat(32);
const TRANSFER_ID = '0x' + 'cd'.repeat(32);
const BATCH_ID = '0x' + 'ef'.repeat(32);

describe('Optional Company Role VC attachment', () => {
  it('returns unattached view when credentialId is zero', async () => {
    const gateway = { read: vi.fn() };
    const resolve = createCompanyCredentialResolver(gateway);
    const result = await resolve(SUPPLIER, 'Supplier', ZeroHash);

    expect(result).toEqual({
      wallet: SUPPLIER,
      roleLabel: 'Supplier',
      credentialId: null,
      attached: false,
      status: null,
    });
    expect(gateway.read).not.toHaveBeenCalled();
  });

  it('resolves public on-chain metadata without decrypting or leaking off-chain VC fields', async () => {
    const now = Math.floor(Date.now() / 1000);
    const vcPayload = {
      '@context': [
        'https://www.w3.org/2018/credentials/v1',
        'https://tracechain.example/contexts/company-role-v1.jsonld',
      ],
      id: 'urn:uuid:cred-1',
      type: ['VerifiableCredential', 'CompanyRoleCredential'],
      issuer: {
        id: `did:ethr:sepolia:${OUTSIDER}`,
        name: 'TraceChain Demo Authority',
        blockchainAccountId: `eip155:11155111:${OUTSIDER}`,
      },
      issuanceDate: '2026-01-01T00:00:00.000Z',
      expirationDate: '2028-01-01T00:00:00.000Z',
      credentialSchema: {
        id: 'urn:tracechain:schema:company-role:v1',
        type: 'JsonSchema',
      },
      credentialStatus: {
        id: 'urn:status:1',
        status: 'ACTIVE',
        type: 'TraceChainCredentialStatus',
      },
      credentialSubject: {
        id: `did:ethr:sepolia:${SUPPLIER}`,
        applicationReference: '0x' + '12'.repeat(32),
        companyId: 'comp-1',
        companyName: 'Nordic Farms Ltd',
        companyRegistrationNumber: 'REG-9988',
        role: 'SUPPLIER',
        walletAddress: SUPPLIER,
      },
      proof: {
        jwt: 'eyJhbGciOiJFUzI1NksifQ.eyJzdWIiOiJkaWQ6ZXRocjpzZXBvbGlhOjB4MSJ9.sig',
        type: 'JwtProof2020',
      },
    };

    const gateway = {
      read: vi.fn(async (_contract: string, method: string) => {
        if (method === 'getCredential') {
          return {
            status: 1,
            issuedAt: now - 100,
            expiresAt: now + 3600,
            issuer: OUTSIDER,
            encryptedCid: 'ipfs://cid-1',
          };
        }
        if (method === 'isCredentialValid') return true;
        throw new Error(`unexpected ${method}`);
      }),
    };
    const store = {
      retrieveAndDecrypt: vi.fn(async () => JSON.stringify(vcPayload)),
    };

    const resolve = createCompanyCredentialResolver(gateway, store);
    const result = await resolve(SUPPLIER, 'Supplier', CRED_ID);

    expect(store.retrieveAndDecrypt).not.toHaveBeenCalled();
    expect(result).toEqual({
      wallet: SUPPLIER,
      roleLabel: 'Supplier',
      credentialId: CRED_ID,
      attached: true,
      status: 'ACTIVE',
      issuer: OUTSIDER,
      issuedAt: new Date((now - 100) * 1000).toISOString(),
      expiresAt: new Date((now + 3600) * 1000).toISOString(),
    });
    expect((result as unknown as Record<string, unknown>).registrationNumber).toBeUndefined();
    expect((result as unknown as Record<string, unknown>).did).toBeUndefined();
    expect((result as unknown as Record<string, unknown>).companyRole).toBeUndefined();
    expect((result as unknown as Record<string, unknown>).companyName).toBeUndefined();
  });

  it('reflects REVOKED status from CredentialRegistry while preserving attachment reference', async () => {
    const now = Math.floor(Date.now() / 1000);
    const gateway = {
      read: vi.fn(async (_contract: string, method: string) => {
        if (method === 'getCredential') {
          return {
            status: 3,
            issuedAt: now - 100,
            expiresAt: now + 3600,
            issuer: OUTSIDER,
            encryptedCid: '',
          };
        }
        if (method === 'isCredentialValid') return false;
        return null;
      }),
    };
    const resolve = createCompanyCredentialResolver(gateway);
    const result = await resolve(SUPPLIER, 'Supplier', CRED_ID);

    expect(result.attached).toBe(true);
    expect(result.credentialId).toBe(CRED_ID);
    expect(result.status).toBe('REVOKED');
  });

  it('prepares CustodyTransfer credential attachment only for valid participating company', async () => {
    const prepareAttachCredential = vi.fn(() => ({
      chainId: 11155111,
      to: '0x4444444444444444444444444444444444444444',
      data: '0x1234',
      value: '0x0',
    }));
    let sessionAddress = SUPPLIER;
    const service = new CustodyTransferService({
      authService: {
        requireSession: async () => ({ address: sessionAddress, role: 'MANUFACTURER' }) as any,
      } as any,
      configuration: () => ({
        chainId: 11155111,
        contractAddress: '0x4444444444444444444444444444444444444444',
        publicAppUrl: 'http://localhost:5173',
      }),
      gateway: {
        getTransfer: async () => ({
          productBatchId: BATCH_ID,
          sender: SUPPLIER,
          recipient: MANUFACTURER,
          quantity: 10n,
          dispatchedAt: 100n,
          expectedAt: 200n,
          status: 1,
          usable: 0n,
          damaged: 0n,
          rejected: 0n,
        }),
        getDiscrepancy: async () => null,
        listDiscrepancies: async () => [],
        getReceiptEvidenceReference: async () => null,
        getRejectionEvidenceReference: async () => null,
        prepareReceiptConfirmation: vi.fn() as any,
        prepareDiscrepancyReport: vi.fn() as any,
        prepareRejection: vi.fn() as any,
        prepareDiscrepancyResolution: vi.fn() as any,
        prepareAttachCredential,
      },
      hasReceiptPermission: async () => true,
      isValidCompanyRoleCredential: async (_id, subject) => subject === SUPPLIER,
    });

    const prepared = await service.prepareAttachCredential('sess-1', {
      transferId: TRANSFER_ID,
      credentialId: CRED_ID,
    });
    expect(prepared.action).toBe('ATTACH_COMPANY_CREDENTIAL');
    expect(prepareAttachCredential).toHaveBeenCalledWith({
      chainId: 11155111,
      contractAddress: '0x4444444444444444444444444444444444444444',
      credentialId: CRED_ID,
      transferId: TRANSFER_ID,
    });

    sessionAddress = OUTSIDER;
    await expect(
      service.prepareAttachCredential('sess-2', {
        transferId: TRANSFER_ID,
        credentialId: CRED_ID,
      }),
    ).rejects.toMatchObject({ code: 'TRANSFER_PARTICIPANT_REQUIRED', status: 403 });

    sessionAddress = MANUFACTURER;
    await expect(
      service.prepareAttachCredential('sess-3', {
        transferId: TRANSFER_ID,
        credentialId: CRED_ID,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_COMPANY_CREDENTIAL', status: 400 });
  });
});
