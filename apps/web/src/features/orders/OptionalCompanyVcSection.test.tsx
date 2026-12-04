// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OptionalCompanyVcSection, OptionalCompanyVcSelector } from './OptionalCompanyVcSection';

const api = vi.hoisted(() => ({
  getMyCompanyIdentity: vi.fn(),
  attachCompanyCredential: vi.fn(),
}));

vi.mock('../auth/auth.api', () => ({
  getMyCompanyIdentity: api.getMyCompanyIdentity,
}));

vi.mock('./orders.api', () => ({
  attachCompanyCredential: api.attachCompanyCredential,
  attachTransferCompanyCredential: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const SUPPLIER = '0x1111111111111111111111111111111111111111';
const MANUFACTURER = '0x2222222222222222222222222222222222222222';
const CRED_ID = '0x' + 'ab'.repeat(32);

describe('OptionalCompanyVcSection', () => {
  it('lets the user attach or skip their Company Role VC during creation without showing raw JWT', async () => {
    api.getMyCompanyIdentity.mockResolvedValue({
      identity: {
        associatedWallet: SUPPLIER,
        companyName: 'Nordic Farms Ltd',
        companyRegistrationNumber: 'REG-9988',
        role: 'SUPPLIER',
        issuerName: 'TraceChain Authority',
        issuerDid: 'did:ethr:sepolia:0x9999',
        issuedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2028-01-01T00:00:00.000Z',
        lifecycleStatus: 'ACTIVE',
        registryCredentialId: CRED_ID,
        subjectDid: `did:ethr:sepolia:${SUPPLIER}`,
      },
    });
    const onChange = vi.fn();

    render(<OptionalCompanyVcSelector attach={false} onChange={onChange} />);

    expect(await screen.findByText('Nordic Farms Ltd (SUPPLIER)')).toBeTruthy();
    expect(screen.getByText('REG-9988')).toBeTruthy();
    expect(screen.queryByText(/eyJ/)).toBeNull();

    fireEvent.click(screen.getByLabelText('Attach Company Role VC'));
    expect(onChange).toHaveBeenCalledWith(true, CRED_ID);
  });

  it('displays No credential attached when zero and allows participating company to attach optionally', async () => {
    api.getMyCompanyIdentity.mockResolvedValue({
      identity: {
        associatedWallet: MANUFACTURER,
        companyName: 'Alpine Foods',
        companyRegistrationNumber: 'MFG-101',
        role: 'MANUFACTURER',
        issuerName: 'TraceChain Authority',
        issuerDid: 'did:ethr:sepolia:0x9999',
        issuedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2028-01-01T00:00:00.000Z',
        lifecycleStatus: 'ACTIVE',
        registryCredentialId: CRED_ID,
        subjectDid: `did:ethr:sepolia:${MANUFACTURER}`,
      },
    });
    api.attachCompanyCredential.mockResolvedValue({});
    const onRequestVp = vi.fn();

    render(
      <OptionalCompanyVcSection
        resourceType="ORDER"
        resourceId={'0x' + '11'.repeat(32)}
        actor={MANUFACTURER}
        credentials={[
          {
            wallet: SUPPLIER,
            roleLabel: 'Supplier',
            credentialId: CRED_ID,
            attached: true,
            status: 'ACTIVE',
            companyName: 'Nordic Farms Ltd',
            registrationNumber: 'REG-9988',
            companyRole: 'SUPPLIER',
          },
          {
            wallet: MANUFACTURER,
            roleLabel: 'Manufacturer',
            credentialId: null,
            attached: false,
            status: null,
          },
        ]}
        onRequestVp={onRequestVp}
      />,
    );

    expect(screen.getByText('No credential attached')).toBeTruthy();
    expect(screen.getByText('Nordic Farms Ltd')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Request VP disclosure' }));
    expect(onRequestVp).toHaveBeenCalledWith(SUPPLIER);

    const attachBtn = await screen.findByRole('button', {
      name: 'Attach my Company Role VC (optional)',
    });
    fireEvent.click(attachBtn);
    expect(api.attachCompanyCredential).toHaveBeenCalledWith({
      target: 0,
      resourceId: '0x' + '11'.repeat(32),
      credentialId: CRED_ID,
      actor: MANUFACTURER,
    });
  });
});
