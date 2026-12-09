// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CredentialDocumentModal } from './CredentialDocumentModal';
import {
  CredentialAttachmentPanel,
  OptionalCompanyVcSection,
  OptionalCompanyVcSelector,
  type CredentialAttachmentItem,
} from './OptionalCompanyVcSection';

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
const DISTRIBUTOR = '0x3333333333333333333333333333333333333333';
const CRED_ID = '0x' + 'ab'.repeat(32);

describe('OptionalCompanyVcSection', () => {
  it('lets the user attach or skip their Company credential during creation without showing raw JWT', async () => {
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
    expect(screen.getByText('Optional. Attach to share identity; skip anytime.')).toBeTruthy();
    expect(screen.queryByText('REG-9988')).toBeNull();
    expect(screen.queryByText(/eyJ/)).toBeNull();

    const toggle = screen.getByRole('switch', { name: 'Attach company credential' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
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

    expect(screen.getByText('Company identity')).toBeTruthy();
    expect(screen.getByText('No credential attached')).toBeTruthy();
    expect(screen.getByText('Nordic Farms Ltd')).toBeTruthy();

    const requestVpBtn = screen.getByRole('button', { name: 'Request details' });
    expect(requestVpBtn.parentElement?.className).toContain('cred-card__actions');
    fireEvent.click(requestVpBtn);
    expect(onRequestVp).toHaveBeenCalledWith(SUPPLIER);

    const attachBtn = await screen.findByRole('switch', {
      name: 'Attach my company credential (optional)',
    });
    expect(attachBtn.closest('.cred-card__actions')).toBeTruthy();
    fireEvent.click(attachBtn);
    expect(api.attachCompanyCredential).toHaveBeenCalledWith({
      target: 0,
      resourceId: '0x' + '11'.repeat(32),
      credentialId: CRED_ID,
      actor: MANUFACTURER,
    });
  });
});

describe('CredentialAttachmentPanel & CredentialDocumentModal', () => {
  it('renders summary counts, VP status badges, action buttons, and opens document-style preview with only disclosed claims', () => {
    const onAttachCompanyRole = vi.fn();
    const onRequestVp = vi.fn();

    const items: CredentialAttachmentItem[] = [
      {
        id: 'company-supplier',
        credentialType: 'COMPANY_ROLE',
        required: false,
        roleLabel: 'Supplier',
        wallet: SUPPLIER,
        holderName: 'Nordic Farms Ltd',
        issuer: 'TraceChain Authority',
        credentialId: CRED_ID,
        attached: true,
        vpStatus: 'VERIFIED',
        verifiedDocument: {
          title: 'Nordic Farms Ltd',
          companyName: 'Nordic Farms Ltd',
          companyRole: 'SUPPLIER',
          issuer: 'TraceChain Authority',
          status: 'ACTIVE',
          verifiedAt: '2026-04-01T10:00:00.000Z',
          // Simulate raw JWT accidentally present in disclosedClaims — must never be shown
          disclosedClaims: {
            rawJwt: 'eyJhbGciOiJFUzI1NiJ9.payload.sig',
          },
        },
      },
      {
        id: 'batch-1',
        credentialType: 'INGREDIENT_BATCH',
        required: true,
        roleLabel: 'Raw Cocoa Batch',
        wallet: SUPPLIER,
        holderName: 'Nordic Farms Ltd',
        issuer: 'Origin Certifier',
        credentialId: '0x' + 'cd'.repeat(32),
        attached: true,
        vpStatus: 'REQUEST_PENDING',
      },
      {
        id: 'company-distributor',
        credentialType: 'COMPANY_ROLE',
        required: false,
        roleLabel: 'Distributor',
        wallet: DISTRIBUTOR,
        holderName: 'EuroLogistics',
        issuer: 'TraceChain Authority',
        attached: true,
        vpStatus: 'NOT_DISCLOSED',
      },
      {
        id: 'company-manufacturer',
        credentialType: 'COMPANY_ROLE',
        required: false,
        roleLabel: 'Manufacturer',
        wallet: MANUFACTURER,
        attached: false,
      },
    ];

    render(
      <CredentialAttachmentPanel
        actor={MANUFACTURER}
        items={items}
        onAttachCompanyRole={onAttachCompanyRole}
        onRequestVp={onRequestVp}
      />,
    );

    expect(screen.getByText('3 attached')).toBeTruthy();
    expect(screen.getByText('1 pending')).toBeTruthy();
    expect(screen.getByText('1 verified')).toBeTruthy();

    expect(screen.getByText('Batch evidence')).toBeTruthy();
    expect(screen.getByText('Mandatory')).toBeTruthy();
    expect(screen.getByText('Company identity')).toBeTruthy();
    expect(screen.getByText('Optional')).toBeTruthy();

    expect(screen.getAllByText('Company credential')).toHaveLength(3);
    expect(screen.getByText('Ingredient batch credential')).toBeTruthy();
    expect(screen.getByText('Verified')).toBeTruthy();
    expect(screen.getByText('Request pending')).toBeTruthy();
    expect(screen.getByText('Not disclosed')).toBeTruthy();

    const attachBtn = screen.getByRole('switch', {
      name: 'Attach my company credential (optional)',
    });
    expect(attachBtn.closest('.cred-card__actions')).toBeTruthy();
    fireEvent.click(attachBtn);
    expect(onAttachCompanyRole).toHaveBeenCalledWith(items[3]);

    const requestVpBtn = screen.getByRole('button', { name: 'Request details' });
    expect(requestVpBtn.parentElement?.className).toContain('cred-card__actions');
    fireEvent.click(requestVpBtn);
    expect(onRequestVp).toHaveBeenCalledWith(items[2]);

    const previewBtn = screen.getByRole('button', { name: 'View details' });
    expect(previewBtn.parentElement?.className).toContain('cred-card__actions');
    fireEvent.click(previewBtn);
    expect(screen.getByText('Verified Credential Document')).toBeTruthy();
    expect(screen.getByText('Disclosed company identity')).toBeTruthy();
    expect(screen.queryByText('Registration no.')).toBeNull();
    expect(screen.queryByText(/eyJhbGci/)).toBeNull();
  });

  it('renders INGREDIENT_BATCH document layout with only disclosed ingredient claims', () => {
    render(
      <CredentialDocumentModal
        open
        onClose={vi.fn()}
        document={{
          credentialType: 'INGREDIENT_BATCH',
          batchId: 'BATCH-2026-09',
          ingredientName: 'Organic Oat Flour',
          countryOfOrigin: 'Finland',
          allergenDeclaration: 'Contains gluten',
          certificationDetails: 'EU Organic #FI-882',
          issuer: 'Nordic Lab Cert',
          issuedAt: '2026-02-15T00:00:00.000Z',
        }}
      />,
    );

    expect(screen.getByText('Ingredient Batch Credential')).toBeTruthy();
    expect(screen.getByText('BATCH-2026-09')).toBeTruthy();
    expect(screen.getByText('Organic Oat Flour')).toBeTruthy();
    expect(screen.getByText('Finland')).toBeTruthy();
    expect(screen.getByText('Contains gluten')).toBeTruthy();
    expect(screen.getByText('EU Organic #FI-882')).toBeTruthy();
    expect(screen.queryByText('Quality test summary')).toBeNull();
    expect(screen.queryByText('Origin region')).toBeNull();
  });

  it('formats structured v2 allergenDeclaration and certification_<hex> claims while rejecting raw VC envelopes', () => {
    render(
      <CredentialDocumentModal
        open
        onClose={vi.fn()}
        document={{
          credentialType: 'INGREDIENT_BATCH',
          status: 'ACTIVE',
          disclosedClaims: {
            batchId: 'BATCH-V2-01',
            ingredientName: 'Raw Cocoa',
            allergenDeclaration: { kind: 'contains', details: 'Tree nuts' },
            certification_a1b2c3d4: {
              name: 'Rainforest Alliance',
              issuer: 'RA Global',
              reference: 'RA-900',
              scope: 'This batch',
            },
            rawEnvelope: {
              '@context': ['https://www.w3.org/2018/credentials/v1'],
              credentialSubject: { secret: 'should-not-appear' },
            },
          },
        }}
      />,
    );

    expect(screen.getAllByText('Active').length).toBeGreaterThan(0);
    expect(screen.queryByText('ACTIVE')).toBeNull();
    expect(screen.getByText('Contains: Tree nuts')).toBeTruthy();
    expect(screen.getByText('Rainforest Alliance by RA Global (RA-900) [This batch]')).toBeTruthy();
    expect(screen.queryByText(/should-not-appear/)).toBeNull();
    expect(screen.queryByText(/\[object Object\]/)).toBeNull();
  });

  it('hides Request details button when canRequestVp is false', () => {
    const items: CredentialAttachmentItem[] = [
      {
        id: 'company-supplier',
        credentialType: 'COMPANY_ROLE',
        required: false,
        roleLabel: 'Supplier',
        wallet: SUPPLIER,
        holderName: 'Nordic Farms Ltd',
        attached: true,
        vpStatus: 'NOT_DISCLOSED',
        canRequestVp: false,
      },
    ];

    render(<CredentialAttachmentPanel actor={DISTRIBUTOR} items={items} onRequestVp={vi.fn()} />);

    expect(screen.queryByRole('button', { name: 'Request details' })).toBeNull();
  });

  it('renders PRODUCT_BATCH under Batch evidence and previews Unix timestamps, quality, and ingredientLinks without JWTs', () => {
    const producedAtSec = 1767225600; // 2026-01-01T00:00:00Z
    const expiresAtSec = 1798761600; // 2027-01-01T00:00:00Z
    const expectedProduced = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(
      new Date(producedAtSec * 1000),
    );
    const expectedExpires = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(
      new Date(expiresAtSec * 1000),
    );

    const items: CredentialAttachmentItem[] = [
      {
        id: 'product-batch-1',
        credentialType: 'PRODUCT_BATCH',
        required: true,
        roleLabel: 'Dark Chocolate Bar 70%',
        wallet: MANUFACTURER,
        holderName: 'Alpine Foods',
        issuer: 'Food Safety Authority',
        credentialId: '0x' + 'ef'.repeat(32),
        attached: true,
        vpStatus: 'VERIFIED',
        verifiedDocument: {
          status: 'ACTIVE',
          disclosedClaims: {
            name: 'Dark Chocolate Bar 70%',
            batchReference: 'PROD-2026-42',
            category: 'Confectionery',
            productionLocationName: 'Zurich Plant A',
            totalRegisteredQuantity: 2500,
            unit: 'kg',
            producedAt: producedAtSec,
            expiresAt: expiresAtSec,
            quality: {
              status: 'PASSED',
              tests: [{ name: 'Microbial', result: 'Negative', laboratoryName: 'SwissLab' }],
            },
            certifications: [{ name: 'ISO 22000', issuer: 'ISO Cert', reference: 'ISO-441' }],
            ingredientLinks: [
              {
                ingredientName: 'Raw Cocoa',
                batchId: 'ING-001',
                quantity: 1200,
                unit: 'kg',
              },
            ],
            rawJwt: 'eyJhbGciOiJFUzI1NiJ9.secret.sig',
          },
        },
      },
    ];

    render(<CredentialAttachmentPanel actor={DISTRIBUTOR} items={items} />);

    expect(screen.getByText('Batch evidence')).toBeTruthy();
    expect(screen.getByText('Mandatory')).toBeTruthy();
    expect(screen.getByText('Product batch credential')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'View details' }));

    expect(screen.getByText('Product Batch Credential')).toBeTruthy();
    expect(screen.getByText('Disclosed product batch')).toBeTruthy();
    expect(screen.getByText('Quality, certifications & ingredients')).toBeTruthy();
    expect(screen.getByText('PROD-2026-42')).toBeTruthy();
    expect(screen.getByText('Confectionery')).toBeTruthy();
    expect(screen.getByText('Zurich Plant A')).toBeTruthy();
    expect(screen.getByText('2500')).toBeTruthy();
    expect(screen.getByText('kg')).toBeTruthy();
    expect(screen.getByText(expectedProduced)).toBeTruthy();
    expect(screen.getByText(expectedExpires)).toBeTruthy();
    expect(screen.getByText('PASSED (Microbial · SwissLab · Negative)')).toBeTruthy();
    expect(screen.getByText('ISO 22000 by ISO Cert (ISO-441)')).toBeTruthy();
    expect(screen.getByText('Raw Cocoa · ING-001 · 1200 kg')).toBeTruthy();
    expect(screen.queryByText(/eyJhbGci/)).toBeNull();
  });

  it('shows Reject submission only for the requester on SUBMITTED items and never for the holder', () => {
    const onRejectVp = vi.fn();
    const submittedItem: CredentialAttachmentItem = {
      id: 'ing-submitted',
      credentialType: 'INGREDIENT_BATCH',
      required: true,
      roleLabel: 'Supplier Batch',
      wallet: SUPPLIER,
      attached: true,
      vpStatus: 'SUBMITTED',
      vpRequestId: '0x' + 'aa'.repeat(32),
    };

    const view = render(
      <CredentialAttachmentPanel
        actor={DISTRIBUTOR}
        items={[submittedItem]}
        onVerifyVp={vi.fn()}
        onRejectVp={onRejectVp}
      />,
    );
    const rejectBtn = screen.getByRole('button', { name: 'Reject submission' });
    fireEvent.click(rejectBtn);
    expect(onRejectVp).toHaveBeenCalledWith(submittedItem);

    // Holder (SUPPLIER) must never see Reject submission or Verify details.
    view.rerender(
      <CredentialAttachmentPanel
        actor={SUPPLIER}
        items={[submittedItem]}
        onVerifyVp={vi.fn()}
        onRejectVp={onRejectVp}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Reject submission' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Verify details' })).toBeNull();
  });
});
