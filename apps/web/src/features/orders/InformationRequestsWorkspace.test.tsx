// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({
  requests: vi.fn(),
  orders: vi.fn(),
  proofStatus: vi.fn(),
  verify: vi.fn(),
  requestProof: vi.fn(),
  details: vi.fn(),
  send: vi.fn(),
  offer: vi.fn(),
  vpList: vi.fn().mockResolvedValue([]),
  vpMaterial: vi.fn(),
  vpRespond: vi.fn(),
  vpReject: vi.fn(),
  vpVerify: vi.fn(),
  vpGet: vi.fn(() => new Promise<unknown>(() => undefined)),
  signVp: vi.fn(),
}));
vi.mock('../production-flow/production-flow.api', () => ({
  getCompanyIdentityProofStatus: api.proofStatus,
  verifyCompanyIdentityProof: api.verify,
  requestCompanyIdentityProof: api.requestProof,
  getEvidenceDetails: api.details,
  listEvidenceRequests: vi.fn().mockResolvedValue({ requests: [] }),
}));
vi.mock('./orders.api', () => ({
  getInformationRequests: api.requests,
  getOrders: api.orders,
  getCustodyOffer: api.offer,
  listCustodyCredentialVpRequests: api.vpList,
  getCustodyCredentialVpMaterial: api.vpMaterial,
  respondCustodyCredentialVp: api.vpRespond,
  rejectCustodyCredentialVp: api.vpReject,
  verifyCustodyCredentialVp: api.vpVerify,
  getCustodyCredentialVpRequest: api.vpGet,
}));
vi.mock('../production-flow/wallet-presentation', () => ({
  createWalletPresentation: api.signVp,
}));
vi.mock('./DeliveryIdentityPanel', () => ({
  DeliveryIdentityPanel: ({
    order,
    requestedBy,
  }: {
    order: { orderId: string };
    requestedBy?: string;
  }) => (
    <p>
      Delivery proof manager: {order.orderId} {requestedBy}
    </p>
  ),
  proofStatusLabel: (status: string) =>
    status === 'VERIFIED'
      ? 'Verified'
      : status === 'UNAVAILABLE'
        ? 'Unavailable'
        : status === 'EXPIRED'
          ? 'Expired'
          : 'Awaiting response',
  proofStatusVariant: (status: string) =>
    status === 'VERIFIED' ? 'verified' : status === 'EXPIRED' ? 'expired' : 'pending',
}));
vi.mock('./OrdersPage', () => ({ OrdersPage: () => <p>Order proof manager</p> }));
vi.mock('../production-flow/CompanyIdentityProofAction', () => ({
  CompanyIdentityProofAction: () => <p>Company presenter</p>,
}));
vi.mock('./ProductPresentation', () => ({
  ProductPresentationDetail: ({ requestId }: { requestId: string }) => (
    <p>Product presenter {requestId}</p>
  ),
  ProductRequestForm: () => null,
}));
import { InformationRequestsWorkspace } from './InformationRequestsWorkspace';
import { IngredientEvidence } from '../workspaces/manufacturer/evidence/IngredientEvidencePage';
import { RetailerEvidenceRequests } from '../workspaces/retailer/evidence/EvidenceRequestsPage';
import { InformationRequests } from '../workspaces/supplier/evidence/InformationRequestsPage';
it('keeps unavailable evidence distinct from an empty request list', async () => {
  api.requests.mockRejectedValueOnce(new Error('Evidence service unavailable'));
  render(
    <MemoryRouter>
      <InformationRequestsWorkspace role="supplier" />
    </MemoryRouter>,
  );
  expect(await screen.findByText('Evidence service unavailable')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Evidence exchange' })).toBeTruthy();
  expect(screen.queryByText('No evidence requests')).toBeNull();
  expect(screen.queryByText('0 requests')).toBeNull();
});
import { ListToolbar } from '../workspaces/shared/ui/ListPage';
import { workspaceNavigation, workspaceNavigationGroups } from '../workspaces/workspace-navigation';
it('places a stable contextual header before evidence category tabs without reloading when switching', async () => {
  render(
    <MemoryRouter>
      <InformationRequestsWorkspace role="supplier">
        <ListToolbar label="Ingredient filters" filters={<p>Ingredient request list</p>} />
      </InformationRequestsWorkspace>
    </MemoryRouter>,
  );
  const heading = screen.getByRole('heading', { name: 'Evidence exchange' });
  const tabs = screen.getByRole('tablist', { name: 'Request direction' });
  expect(heading.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(heading.closest('.workspace-page')).toBeTruthy();
  expect(heading.closest('header')?.contains(screen.getByRole('button', { name: 'Refresh' }))).toBe(
    true,
  );
  await screen.findByRole('button', { name: 'Respond request from Warehouse Company' });
  fireEvent.click(screen.getByRole('button', { name: /^Ingredient evidence/ }));
  expect(await screen.findByText('Ingredient request list')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Evidence exchange' })).toBe(heading);
  expect(
    screen.getByRole('button', { name: /^Ingredient evidence/ }).getAttribute('aria-pressed'),
  ).toBe('true');
  expect(api.requests).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: /^Company identity/ }));
  expect(
    await screen.findByRole('button', { name: 'Respond request from Warehouse Company' }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Closed' }));
  expect(
    screen.queryByRole('button', { name: 'Respond request from Warehouse Company' }),
  ).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /^Ingredient evidence/ }));
  fireEvent.click(screen.getByRole('button', { name: /^Company identity/ }));
  expect(screen.getByRole('button', { name: 'Closed' }).getAttribute('aria-pressed')).toBe('true');
});
const supplier = '0x1000000000000000000000000000000000000001',
  distributor = '0x2000000000000000000000000000000000000002',
  shipment = '0x' + 'a'.repeat(64);
beforeEach(() => {
  api.vpList.mockResolvedValue([]);
  api.requests.mockResolvedValue({
    requests: [
      {
        requestId: 'proof-in',
        referenceId: shipment,
        context: 'delivery',
        direction: 'received',
        company: 'Warehouse Company',
        purpose: 'Confirm Supplier role',
        requestedAt: 1900000000,
        expiresAt: 2000000000,
        status: 'REQUESTED',
      },
      {
        requestId: 'proof-out',
        referenceId: 'order',
        context: 'order',
        direction: 'sent',
        company: 'Manufacturer Company',
        purpose: 'Company evidence for order',
        requestedAt: 1900000000,
        expiresAt: 2000000000,
        status: 'PRESENTED',
      },
    ],
  });
  api.orders.mockResolvedValue({
    actor: supplier,
    role: 'SUPPLIER',
    companies: [
      { wallet: supplier, companyName: 'Rimba Cocoa Ingredients', role: 'SUPPLIER' },
      { wallet: distributor, companyName: 'Warehouse Company', role: 'DISTRIBUTOR' },
      {
        wallet: 'manufacturer',
        companyName: 'Manufacturer Company',
        role: 'MANUFACTURER',
      },
    ],
    catalogue: [],
    locations: [],
    shipments: [],
    orders: [{ orderId: 'order', seller: supplier, buyer: 'manufacturer' }],
    logistics: {
      shipments: [
        {
          shipmentId: shipment,
          leg: 1,
          sender: supplier,
          recipient: distributor,
          delivery: { stage: 2, distributor },
          expiresAt: 2000000000,
        },
      ],
    },
  });
  api.offer.mockResolvedValue({
    offer: {
      offerId: '0x' + 'c'.repeat(64),
      kind: 1,
      batchId: '0x' + 'b'.repeat(64),
      quantity: '8',
      unit: 'kg',
      sender: supplier,
      distributor,
      senderName: 'Rimba Cocoa Ingredients',
      distributorName: 'Bayu Food Logistics',
      itemName: 'Unsweetened Cocoa Powder',
      fromLocation: 'source',
      toLocation: 'warehouse',
      expiresAt: 2000000000,
      status: 'REQUESTED',
    },
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it('loads the information inbox without loading the entire orders workspace', async () => {
  const result = await api.requests();
  api.requests.mockResolvedValue({ ...result, actor: supplier });
  render(
    <MemoryRouter>
      <InformationRequestsWorkspace role="supplier" initialDirection="received" />
    </MemoryRouter>,
  );
  await screen.findByText('Warehouse Company');
  expect(api.orders).not.toHaveBeenCalled();
});
it.each(['received', 'sent'] as const)(
  'keeps the %s sidebar page fixed without embedding the other direction',
  async (direction) => {
    render(
      <MemoryRouter>
        <InformationRequestsWorkspace role="supplier" initialDirection={direction} />
      </MemoryRouter>,
    );
    await screen.findByText(
      direction === 'received' ? 'Warehouse Company' : 'Manufacturer Company',
    );
    expect(
      screen.queryByText(direction === 'received' ? 'Manufacturer Company' : 'Warehouse Company'),
    ).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Evidence request direction' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Requests to me' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Requests I sent' })).toBeNull();
  },
);
it('provides one Evidence exchange navigation entry for participating companies', () => {
  for (const role of ['supplier', 'manufacturer', 'distributor', 'retailer'] as const) {
    expect(workspaceNavigation[role].some(([id]) => id === 'requests')).toBe(true);
    expect(
      workspaceNavigationGroups(role)
        .flatMap((group) => group.items)
        .some(([id]) => id === 'sent-requests'),
    ).toBe(false);
  }
});
it('separates sent and received company proof requests and opens the correct existing manager', async () => {
  render(
    <MemoryRouter>
      <InformationRequestsWorkspace role="supplier" />
    </MemoryRouter>,
  );
  expect(await screen.findByText('Warehouse Company')).toBeTruthy();
  expect(screen.queryByText('Manufacturer Company')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Warehouse Company/ }));
  expect(screen.getByText('Delivery proof manager: ' + shipment)).toBeTruthy();
  // Request details stay visible whatever the status.
  const details = screen.getByRole('complementary', { name: 'Request summary' });
  expect(details.textContent).toContain('Requested by');
  expect(details.textContent).toContain('Confirm Supplier role');
  fireEvent.click(screen.getByRole('link', { name: 'Back to evidence requests' }));
  fireEvent.click(screen.getByRole('tab', { name: /^Sent requests/ }));
  expect(await screen.findByText('Manufacturer Company')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Manufacturer Company/ }));
  expect(screen.getByText('Order proof manager')).toBeTruthy();
});

it('shows one compact row per request with readable status and the action on top', async () => {
  render(
    <MemoryRouter>
      <InformationRequestsWorkspace role="supplier" initialDirection="received">
        <p>Ingredient evidence controls</p>
      </InformationRequestsWorkspace>
    </MemoryRouter>,
  );

  const action = await screen.findByRole('button', {
    name: 'Respond request from Warehouse Company',
  });
  const row = action.closest('tr')!;
  expect(screen.getByRole('columnheader', { name: 'Requested by' })).toBeTruthy();
  expect(row.textContent).toContain('Delivery');
  expect(row.textContent).toContain('Awaiting response');
  expect(row.className).toContain('is-actionable');
  expect(row.textContent).not.toContain('REQUESTED');
  expect(screen.getByRole('navigation', { name: 'Evidence pages' })).toBeTruthy();
  expect(screen.queryByText('Technical details')).toBeNull();
  expect(screen.getByRole('tab', { name: /Received requests/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: /Company identity/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: /Ingredient evidence/ })).toBeTruthy();
});

it('shows one Expired label and no action for a closed request', async () => {
  api.requests.mockResolvedValueOnce({
    requests: [
      {
        requestId: 'expired-proof',
        referenceId: shipment,
        context: 'delivery',
        direction: 'received',
        company: 'Warehouse Company',
        purpose: 'Confirm Supplier role',
        expiresAt: 1,
        status: 'EXPIRED',
      },
    ],
  });
  render(
    <MemoryRouter>
      <InformationRequestsWorkspace role="supplier" initialDirection="received" />
    </MemoryRouter>,
  );

  expect(await screen.findByText('Expired')).toBeTruthy();
  const row = screen
    .getByRole('button', { name: 'View request from Warehouse Company' })
    .closest('tr')!;
  expect(row.textContent?.match(/Expired/g)).toHaveLength(1);
  expect(row.textContent).not.toContain('EXPIRED');
  expect(row.textContent).toContain('Closed');
  expect(row.className).not.toContain('is-actionable');
});
it('denies an unrelated delivery reference in a direct URL', async () => {
  render(
    <MemoryRouter
      initialEntries={['/supplier/information-requests?context=delivery&referenceId=foreign']}
    >
      <InformationRequestsWorkspace role="supplier" />
    </MemoryRouter>,
  );
  expect(await screen.findByText(/not available to your company/)).toBeTruthy();
  expect(screen.queryByText(/Delivery proof manager/)).toBeNull();
});
it('preserves the existing ingredient-evidence workflow under its own category', async () => {
  render(
    <MemoryRouter>
      <InformationRequestsWorkspace role="supplier">
        <p>Existing ingredient request controls</p>
      </InformationRequestsWorkspace>
    </MemoryRouter>,
  );
  await screen.findByText('Warehouse Company');
  fireEvent.click(screen.getByRole('button', { name: /Ingredient evidence/ }));
  expect(screen.getByText('Existing ingredient request controls')).toBeTruthy();
});
it('keeps company and ingredient evidence as compact tabs on the sent-request route', async () => {
  render(
    <MemoryRouter>
      <InformationRequestsWorkspace role="retailer" initialDirection="sent">
        <p>Retailer ingredient evidence controls</p>
      </InformationRequestsWorkspace>
    </MemoryRouter>,
  );
  await screen.findByText('Manufacturer Company');
  expect(screen.getByRole('button', { name: /Company identity/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Ingredient evidence/ }));
  expect(screen.getByText('Retailer ingredient evidence controls')).toBeTruthy();
  expect(screen.queryByText('Manufacturer Company')).toBeNull();
});
it('verifies an ingredient-linked company proof only after explicit action and shows check results', async () => {
  api.proofStatus.mockResolvedValue({
    status: 'PRESENTED',
    requestId: 'ingredient-proof',
    credential: { companyName: 'Disclosed company' },
    verification: { state: 'PASSED' },
  });
  api.verify.mockResolvedValue({
    status: 'VERIFIED',
    checks: ['Signature and holder checks passed'],
    verifiedAt: '2026-11-15T10:00:00Z',
  });
  render(
    <MemoryRouter
      initialEntries={[
        '/supplier/information-requests?context=ingredient&referenceId=ingredient-proof',
      ]}
    >
      <InformationRequestsWorkspace role="supplier" />
    </MemoryRouter>,
  );
  const button = await screen.findByRole('button', { name: 'Accept evidence' });
  expect(await screen.findByText('Disclosed company')).toBeTruthy();
  expect(screen.getByText('Verification passed')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Reject…' })).toBeTruthy();
  expect(api.verify).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(await screen.findByText(/Signature and holder checks passed/)).toBeTruthy();
  expect(api.verify).toHaveBeenCalledWith('ingredient-proof');
  expect(api.send).not.toHaveBeenCalled();
});

it('shows a compact custody-offer context strip and collapsed technical details', async () => {
  const offerId = '0x' + 'c'.repeat(64);
  render(
    <MemoryRouter
      initialEntries={[`/supplier/information-requests?context=custody&referenceId=${offerId}`]}
    >
      <InformationRequestsWorkspace role="supplier" initialDirection="received">
        <p>Ingredient evidence controls</p>
      </InformationRequestsWorkspace>
    </MemoryRouter>,
  );
  expect(await screen.findByRole('heading', { name: 'Request company evidence' })).toBeTruthy();
  expect(
    screen.getByRole('link', { name: 'Back to evidence requests' }).getAttribute('href'),
  ).toContain('direction=sent');
  expect(await screen.findByText('Unsweetened Cocoa Powder')).toBeTruthy();
  expect(screen.getByText(/Delivery proof manager: .* Bayu Food Logistics/)).toBeTruthy();
  expect(screen.getByText('8 kg')).toBeTruthy();
  expect(screen.getAllByText('Awaiting acceptance').length).toBeGreaterThan(0);
  expect(screen.getByRole('link', { name: 'View custody offer' }).getAttribute('href')).toContain(
    '/supplier/transfers?offerId=',
  );
  // Category tabs belong to the list, not to a single request.
  expect(screen.queryByRole('tab', { name: /Ingredient evidence/ })).toBeNull();
  const technical = screen.getAllByText('Technical details')[0]!.closest('details');
  expect(technical?.hasAttribute('open')).toBe(false);
  expect(screen.queryByRole('button', { name: 'Back to company requests' })).toBeNull();
});

it('labels product and unreadable rows and keeps company rows on the company flow', async () => {
  const row = (id: string, context: string, company: string, status = 'REQUESTED') => ({
    sharedReference: true,
    direction: 'sent',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    purpose: 'Audit',
    requestId: id,
    referenceId: id,
    context,
    company,
    status,
  });
  api.requests.mockResolvedValue({
    actor: 'me',
    unavailableCount: 1,
    retryableCount: 1,
    requests: [
      row('p', 'product', 'Shop'),
      row('u', 'unavailable', 'Lost', 'UNAVAILABLE'),
      row('c', 'order', 'Firm'),
      row('r', 'retry', 'Later', 'RETRYABLE'),
    ],
  });
  api.proofStatus.mockResolvedValue({ status: 'REQUESTED' });
  cleanup();
  render(
    <MemoryRouter>
      <InformationRequestsWorkspace role="supplier" initialDirection="sent" />
    </MemoryRouter>,
  );
  expect(await screen.findByText('Product Credential fields')).toBeTruthy();
  expect(screen.getByText('Unreadable request')).toBeTruthy();
  expect(screen.queryByText('Ingredient information')).toBeNull();
  expect(screen.getByText('Request not loaded yet')).toBeTruthy();
  expect(screen.getByText(/1 shared request is not loaded yet/)).toBeTruthy();
  expect(screen.getByText(/1 shared request could not be read/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /request from Firm/ }));
  expect(await screen.findByText('Waiting for Firm to respond.')).toBeTruthy();
  expect(api.proofStatus).toHaveBeenCalledWith('c');
});

it.each(['sent', 'received'] as const)(
  'routes a %s product row to the product view, not the company proof',
  async (direction) => {
    cleanup();
    api.proofStatus.mockClear();
    api.requests.mockResolvedValue({
      actor: 'me',
      requests: [
        {
          sharedReference: true,
          direction,
          requestId: 'p',
          referenceId: 'p',
          context: 'product',
          company: 'Shop',
          status: 'REQUESTED',
          purpose: 'Audit',
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        },
      ],
    });
    render(
      <MemoryRouter>
        <InformationRequestsWorkspace role="supplier" initialDirection={direction} />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /request from Shop/ }));
    expect(await screen.findByText('Product presenter p')).toBeTruthy();
    expect(api.proofStatus).not.toHaveBeenCalled();
  },
);

it('lists an ingredient credential request under Ingredient evidence, not Company identity', async () => {
  cleanup();
  const supplier = '0x1111111111111111111111111111111111111111';
  api.requests.mockResolvedValue({ actor: supplier, requests: [] });
  api.vpList.mockResolvedValue([
    {
      requestId: '0x' + 'ab'.repeat(32),
      status: 'REQUESTED',
      resourceType: 'CUSTODY_OFFER',
      resourceId: '0x' + 'cd'.repeat(32),
      credentialKind: 'INGREDIENT_BATCH',
      batchId: '0x' + 'ef'.repeat(32),
      requester: '0x2222222222222222222222222222222222222222',
      requesterRole: 'MANUFACTURER',
      holderWallet: supplier,
      holderRole: 'SUPPLIER',
      purpose: 'Verify ingredient provenance',
      requestedClaims: ['countryOfOrigin'],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    },
  ]);
  render(
    <MemoryRouter>
      <InformationRequestsWorkspace role="supplier">
        <InformationRequests onRespond={vi.fn()} initialDirection="received" hideDirection />
      </InformationRequestsWorkspace>
    </MemoryRouter>,
  );
  await screen.findByRole('button', { name: /^Ingredient evidence/ });
  expect(await screen.findByText('Verify ingredient provenance')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /^Company identity/ }));
  expect(screen.queryByText('Verify ingredient provenance')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /^Ingredient evidence/ }));
  expect(await screen.findByText('Verify ingredient provenance')).toBeTruthy();
  expect(screen.getAllByRole('group', { name: /filters$/ })).toHaveLength(1);
  expect(screen.queryByText('No ingredient evidence requests')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Closed' }));
  expect(screen.queryByText('Verify ingredient provenance')).toBeNull();
});

it.each([
  ['manufacturer', <IngredientEvidence key="m" onNav={vi.fn()} hideComposer />],
  ['retailer', <RetailerEvidenceRequests key="r" embedded />],
])('keeps the %s ingredient list quiet beside a listed credential request', async (role, child) => {
  cleanup();
  const actor = '0x2222222222222222222222222222222222222222';
  api.requests.mockResolvedValue({ actor, requests: [] });
  api.vpList.mockResolvedValue([
    {
      requestId: '0x' + 'ab'.repeat(32),
      status: 'REQUESTED',
      resourceType: 'CUSTODY_OFFER',
      resourceId: '0x' + 'cd'.repeat(32),
      credentialKind: 'INGREDIENT_BATCH',
      batchId: '0x' + 'ef'.repeat(32),
      requester: actor,
      requesterRole: role.toUpperCase(),
      holderWallet: '0x1111111111111111111111111111111111111111',
      holderRole: 'SUPPLIER',
      purpose: 'Verify ingredient provenance',
      requestedClaims: ['countryOfOrigin'],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    },
  ]);
  render(
    <MemoryRouter initialEntries={['/?direction=sent&tab=evidence']}>
      <InformationRequestsWorkspace role={role as 'manufacturer' | 'retailer'}>
        {child}
      </InformationRequestsWorkspace>
    </MemoryRouter>,
  );
  expect(await screen.findByText('Verify ingredient provenance')).toBeTruthy();
  expect(screen.queryByText(/No ingredient evidence requests/)).toBeNull();
  expect(screen.queryByText(/Loading ingredient evidence/)).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Closed' })).toHaveLength(1);
});

it('lets a Supplier review, selectively disclose, and approve or reject Custody VP requests', async () => {
  cleanup();
  const supplier = '0x1111111111111111111111111111111111111111';
  const distributor = '0x2222222222222222222222222222222222222222';
  const requestId = '0x' + 'ab'.repeat(32);

  api.requests.mockResolvedValue({ actor: supplier, requests: [] });
  api.vpList.mockResolvedValue([
    {
      requestId,
      status: 'REQUESTED',
      resourceType: 'CUSTODY_OFFER',
      resourceId: '0x' + 'cd'.repeat(32),
      credentialKind: 'INGREDIENT_BATCH',
      batchId: '0x' + 'ef'.repeat(32),
      requester: distributor,
      requesterRole: 'DISTRIBUTOR',
      holderWallet: supplier,
      holderRole: 'SUPPLIER',
      purpose: 'Verify origin before custody intake',
      requestedClaims: ['countryOfOrigin'],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    },
  ]);
  api.vpMaterial.mockResolvedValue({
    requestId,
    credentialKind: 'INGREDIENT_BATCH',
    sdJwt: 'sd-jwt-token',
    requestedClaims: ['countryOfOrigin'],
    claims: {
      countryOfOrigin: 'Ghana',
      allergenDeclaration: 'None',
    },
    walletContext: {
      chainId: 31337,
      verifyingContract: '0x3333333333333333333333333333333333333333',
      holder: supplier,
      verifier: distributor,
      challenge: 'challenge-1',
      requestId,
      purpose: 'Verify origin before custody intake',
      batchId: '0x' + 'ef'.repeat(32),
      issuedAt: 1000,
      expiresAt: 2000,
    },
  });
  api.signVp.mockResolvedValue('signed-wallet-vp');
  api.vpRespond.mockResolvedValue({ requestId });
  api.vpReject.mockResolvedValue({ requestId });

  const inbox = (
    <MemoryRouter>
      <InformationRequestsWorkspace role="supplier" initialDirection="received" />
    </MemoryRouter>
  );
  render(inbox);

  expect(await screen.findByText('Ingredient batch credential')).toBeTruthy();
  expect(screen.getByText('Verify origin before custody intake')).toBeTruthy();
  expect(screen.getByText('Request pending')).toBeTruthy();
  const table = screen.getByRole('table', { name: 'Evidence requests' });
  expect(table.textContent).toContain('Verify origin before custody intake');
  expect(screen.queryByText(/Custody & Ingredient VP Requests/i)).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: /Review custody VP request/ }));
  expect(await screen.findByText('Select claims to disclose')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Back to evidence requests' })).toBeTruthy();

  // Toggle requested claim (countryOfOrigin) off and back on using ClaimRow switch
  const originSwitch = screen.getByRole('switch', { name: /Share Country of origin/i });
  expect(originSwitch.getAttribute('aria-checked')).toBe('true');
  // Unrequested / internal claims are excluded from the selectable list
  expect(screen.queryByRole('switch', { name: /Share Allergen declaration/i })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: /Approve & disclose/i }));
  expect(await screen.findByText('Verifiable presentation signed and submitted.')).toBeTruthy();
  expect(api.signVp).toHaveBeenCalledWith(
    'sd-jwt-token',
    ['countryOfOrigin'],
    expect.objectContaining({ holder: supplier }),
  );
  expect(api.vpRespond).toHaveBeenCalledWith(requestId, 'signed-wallet-vp', supplier, undefined);

  // The list still answers REQUESTED, but the confirmed response is shown and not offered again.
  await waitFor(() => expect(api.vpList.mock.calls.length).toBeGreaterThan(1));
  expect(screen.getAllByText('Submitted').length).toBeGreaterThan(0);
  expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();

  // Now verify Reject flow on a fresh visit to the still-open request.
  cleanup();
  render(inbox);
  fireEvent.click(await screen.findByRole('button', { name: /Review custody VP request/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
  expect(await screen.findByText('Credential presentation request rejected.')).toBeTruthy();
  expect(api.vpReject).toHaveBeenCalledWith(requestId, supplier);
  expect(screen.getAllByText('Rejected').length).toBeGreaterThan(0);
});

it('surfaces Custody VP list errors and formats structured claims, friendly labels, and locked mandatory claims', async () => {
  cleanup();
  const requestId = '0x' + 'cd'.repeat(32);

  api.requests.mockResolvedValue({ actor: supplier, requests: [] });
  api.vpList.mockRejectedValueOnce(new Error('VP index unavailable'));

  render(
    <MemoryRouter>
      <InformationRequestsWorkspace role="supplier" initialDirection="received" />
    </MemoryRouter>,
  );

  expect(await screen.findByText('VP index unavailable')).toBeTruthy();

  cleanup();
  api.vpList.mockResolvedValue([
    {
      requestId,
      status: 'REQUESTED',
      resourceType: 'CUSTODY_OFFER',
      resourceId: '0x' + 'ee'.repeat(32),
      credentialKind: 'INGREDIENT_BATCH',
      requester: distributor,
      requesterRole: 'DISTRIBUTOR',
      holderWallet: supplier,
      holderRole: 'SUPPLIER',
      purpose: 'Inspect batch allergens and certs',
      requestedClaims: ['countryOfOrigin', 'allergenDeclaration', 'certifications'],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    },
    {
      requestId: '0x' + 'ef'.repeat(32),
      status: 'EXPIRED',
      resourceType: 'ORDER',
      resourceId: '0x' + '11'.repeat(32),
      credentialKind: 'COMPANY_ROLE',
      requester: distributor,
      requesterRole: 'DISTRIBUTOR',
      holderWallet: supplier,
      holderRole: 'SUPPLIER',
      purpose: 'Expired check',
      requestedClaims: [],
      expiresAt: Math.floor(Date.now() / 1000) - 60,
    },
  ]);
  api.vpMaterial.mockResolvedValue({
    requestId,
    credentialKind: 'INGREDIENT_BATCH',
    sdJwt: 'sd-jwt-token',
    requestedClaims: ['countryOfOrigin', 'allergenDeclaration', 'certifications'],
    claims: {
      ingredientName: 'Cocoa Beans',
      countryOfOrigin: 'Ghana',
      allergenDeclaration: { kind: 'declaresNone', details: 'Nut-free facility' },
      certification_a1b2: { name: 'Fair Trade', issuer: 'FT Cert', reference: 'FT-1' },
    },
    walletContext: {
      chainId: 31337,
      verifyingContract: '0x3333333333333333333333333333333333333333',
      holder: supplier,
      verifier: distributor,
      challenge: 'challenge-2',
      requestId,
      purpose: 'Inspect batch allergens and certs',
      issuedAt: 1000,
      expiresAt: 2000,
    },
  });

  render(
    <MemoryRouter>
      <InformationRequestsWorkspace role="supplier" initialDirection="received" />
    </MemoryRouter>,
  );

  expect(await screen.findByText('Ingredient batch credential')).toBeTruthy();
  expect(screen.getByText('Company credential')).toBeTruthy();
  expect(screen.getByText('Request pending')).toBeTruthy();
  expect(screen.getByText('Expired')).toBeTruthy();
  expect(screen.getByRole('button', { name: /Open custody VP request/ })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: /Review custody VP request/ }));
  expect(await screen.findByText('Select claims to disclose')).toBeTruthy();

  // Mandatory always-claims (ingredientName) are shown as locked required switches
  const ingredientSwitch = screen.getByRole('switch', {
    name: /Share Ingredient name/i,
  }) as HTMLButtonElement;
  expect(ingredientSwitch.disabled).toBe(true);
  expect(ingredientSwitch.getAttribute('aria-checked')).toBe('true');
  expect(
    screen.getByRole('switch', { name: /Share Country of origin/i }).getAttribute('aria-checked'),
  ).toBe('true');

  // Structured claims are formatted cleanly without [object Object]
  expect(screen.getByText(/No allergens declared \(Nut-free facility\)/)).toBeTruthy();
  expect(screen.getByText(/Fair Trade by FT Cert \(FT-1\)/)).toBeTruthy();
  expect(screen.queryByText(/\[object Object\]/)).toBeNull();
});

it('lets a requester filter, open, and verify a submitted Custody VP request from the unified table', async () => {
  cleanup();
  const requestId = '0x' + '99'.repeat(32);
  api.requests.mockResolvedValue({ actor: distributor, requests: [] });
  api.vpList.mockResolvedValue([
    {
      requestId,
      status: 'SUBMITTED',
      resourceType: 'CUSTODY_OFFER',
      resourceId: '0x' + '88'.repeat(32),
      credentialKind: 'COMPANY_ROLE',
      requester: distributor,
      requesterRole: 'DISTRIBUTOR',
      holderWallet: supplier,
      holderRole: 'SUPPLIER',
      purpose: 'Verify supplier license before intake',
      requestedClaims: ['companyName'],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    },
  ]);
  api.vpVerify.mockResolvedValue({ status: 'VERIFIED' });

  render(
    <MemoryRouter>
      <InformationRequestsWorkspace role="distributor" initialDirection="sent" />
    </MemoryRouter>,
  );

  expect(await screen.findByText('Company credential')).toBeTruthy();
  expect(screen.getByText('Submitted')).toBeTruthy();

  // Filter by "Needs your action" — submitted sent request needs requester verification
  fireEvent.click(screen.getByRole('button', { name: /Needs your action/ }));
  expect(screen.getByText('Verify supplier license before intake')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: /Review custody VP request/ }));
  expect(await screen.findByRole('button', { name: 'Reject' })).toBeTruthy();
  const verifyBtn = await screen.findByRole('button', { name: 'Verify & approve' });
  fireEvent.click(verifyBtn);
  expect(await screen.findByText('Verifiable presentation verified.')).toBeTruthy();
  expect(api.vpVerify).toHaveBeenCalledWith(requestId, distributor);
});

it('replaces the confirmed Custody VP status with the server status for that record', async () => {
  cleanup();
  const requestId = '0x' + '99'.repeat(32);
  api.requests.mockResolvedValue({ actor: distributor, requests: [] });
  const row = {
    requestId,
    status: 'SUBMITTED',
    resourceType: 'CUSTODY_OFFER',
    resourceId: '0x' + '88'.repeat(32),
    credentialKind: 'COMPANY_ROLE',
    requester: distributor,
    requesterRole: 'DISTRIBUTOR',
    holderWallet: supplier,
    holderRole: 'SUPPLIER',
    purpose: 'Verify supplier license before intake',
    requestedClaims: ['companyName'],
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  };
  api.vpList.mockResolvedValue([row]);
  api.vpVerify.mockResolvedValue({ status: 'VERIFIED' });
  api.vpGet.mockResolvedValueOnce({ ...row, status: 'REVOKED' });

  render(
    <MemoryRouter>
      <InformationRequestsWorkspace role="distributor" initialDirection="sent" />
    </MemoryRouter>,
  );

  expect(await screen.findByText('Company credential')).toBeTruthy();
  expect(screen.getByText('Submitted')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: /Review custody VP request/ }));
  expect(await screen.findByRole('button', { name: 'Reject' })).toBeTruthy();
  const verifyBtn = await screen.findByRole('button', { name: 'Verify & approve' });
  fireEvent.click(verifyBtn);
  expect((await screen.findAllByText('Revoked')).length).toBeGreaterThan(0);
  expect(api.vpGet).toHaveBeenCalledWith(requestId, expect.any(AbortSignal));
  expect(screen.queryByText('Verifiable presentation verified.')).toBeNull();
});
