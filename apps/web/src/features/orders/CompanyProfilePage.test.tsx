// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { resetAuthRequestScope } from '../auth/auth-request-scope';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({
  get: vi.fn(),
  rename: vi.fn(),
  location: vi.fn(),
  warehouse: vi.fn(),
  sign: vi.fn(),
  confirmed: vi.fn(),
  invalidate: vi.fn(),
}));
vi.mock('./orders.api', () => ({
  getCompanyProfile: api.get,
  updateLocationLabel: api.rename,
  prepareOrder: api.location,
  prepareLogistics: api.warehouse,
  getConfirmedCompanyLocation: api.confirmed,
  invalidateLocationCaches: api.invalidate,
}));
vi.mock('../production-flow/production-flow.transaction', () => ({
  submitProductionTransaction: api.sign,
}));
vi.mock('../registration/ApplicationDocumentsPanel', () => ({
  ApplicationDocumentsPanel: () => (
    <details data-testid="registration-documents">
      <summary>Registration documents (3)</summary>
    </details>
  ),
}));
import { CompanyProfilePage } from './CompanyProfilePage';
beforeEach(() => {
  window.history.replaceState({}, '', '/supplier/profile');
  api.get.mockResolvedValue({
    wallet: 'actual-wallet',
    role: 'SUPPLIER',
    locations: [
      {
        location: 'actual-location',
        contentHash: '0x' + '11'.repeat(32),
        label: 'Actual warehouse',
        registeredLabel: 'Original name',
        address: '10 Original Road',
        warehouse: false,
      },
    ],
  });
  api.rename.mockResolvedValue({});
  api.location.mockResolvedValue({
    resultId: 'new-location',
    transaction: { to: 'registry', chainId: 31337 },
  });
  api.warehouse.mockResolvedValue({ transaction: { to: 'warehouse-registry' } });
  api.sign.mockResolvedValue({ hash: 'receipt-hash', status: 1 });
  api.confirmed.mockReset().mockImplementation(async (_location, _hash, warehouse) => ({
    wallet: 'actual-wallet',
    chainId: 31337,
    contractAddress: 'registry',
    location: {
      location: 'new-location',
      label: api.location.mock.calls.at(-1)?.[0]?.label ?? 'New location',
      registeredLabel: 'New location',
      address: api.location.mock.calls.at(-1)?.[0]?.address ?? 'Address',
      warehouse: Boolean(warehouse),
    },
  }));
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});
it('changes a company location display name through its owner-checked endpoint', async () => {
  render(<CompanyProfilePage role="supplier" />);
  await screen.findByText('Actual warehouse');
  fireEvent.click(screen.getByRole('button', { name: 'Edit location' }));
  fireEvent.change(await screen.findByLabelText(/^Display name/), {
    target: { value: 'Updated name' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save location with MetaMask' }));
  await waitFor(() =>
    expect(api.rename).toHaveBeenCalledWith(
      'actual-location',
      '0x' + '11'.repeat(32),
      'Updated name',
      '10 Original Road',
    ),
  );
  expect(api.sign).not.toHaveBeenCalled();
});
it('keeps documents after locations and opens the add form only after an explicit action', async () => {
  render(<CompanyProfilePage role="supplier" />);
  const locations = await screen.findByLabelText('Your registered locations');
  expect(screen.queryByLabelText(/^Location name/)).toBeNull();
  const documents = screen.getByTestId('registration-documents');
  expect(locations.compareDocumentPosition(documents) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Add location' }));
  expect(await screen.findByLabelText(/^Location name/)).toBeTruthy();
});
it('requires a physical address when registering a location and renders the refreshed card', async () => {
  const initial = await api.get();
  api.get.mockReset();
  api.get.mockResolvedValueOnce(initial).mockResolvedValue({
    ...initial,
    locations: [
      ...initial.locations,
      {
        location: 'new-location',
        label: 'Dispatch depot',
        registeredLabel: 'Dispatch depot',
        address: '25 Depot Road, Malaysia',
        warehouse: false,
      },
    ],
  });
  render(<CompanyProfilePage role="supplier" />);
  await screen.findByText('Actual warehouse');
  fireEvent.click(screen.getByRole('button', { name: 'Add location' }));
  fireEvent.change(screen.getByLabelText(/^Location name/), {
    target: { value: 'Dispatch depot' },
  });
  const register = screen.getByRole('button', { name: 'Save location' }) as HTMLButtonElement;
  expect(register.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText(/^Dispatch \/ receiving address/), {
    target: { value: '25 Depot Road, Malaysia' },
  });
  fireEvent.click(register);
  await waitFor(() =>
    expect(api.location).toHaveBeenCalledWith(
      expect.objectContaining({ label: 'Dispatch depot', address: '25 Depot Road, Malaysia' }),
    ),
  );
  expect(await screen.findByRole('heading', { name: 'Dispatch depot' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Save location' })).toBeNull();
});
it('uses the registration location draft and completes two explicit warehouse confirmations', async () => {
  api.get.mockResolvedValue({
    wallet: 'actual-wallet',
    role: 'DISTRIBUTOR',
    locations: [],
    initialLocationName: 'Registered warehouse draft',
    initialLocationAddress: '20 Warehouse Street',
  });
  render(<CompanyProfilePage role="distributor" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Add location' }));
  await screen.findByDisplayValue('Registered warehouse draft');
  fireEvent.click(screen.getByRole('button', { name: 'Save location' }));
  await waitFor(() => expect(api.sign).toHaveBeenCalledTimes(2));
  expect(api.warehouse).toHaveBeenCalledWith(
    expect.objectContaining({
      action: 'warehouse',
      location: 'new-location',
      name: 'Registered warehouse draft',
    }),
  );
});

it('shows compact loading, empty and retry states', async () => {
  let resolveProfile: ((value: unknown) => void) | undefined;
  api.get.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveProfile = resolve;
    }),
  );
  const view = render(<CompanyProfilePage role="retailer" />);
  expect(screen.getByLabelText('Loading company profile')).toBeTruthy();
  resolveProfile?.({ wallet: 'retailer', role: 'RETAILER', locations: [] });
  expect(await screen.findByText('No registered locations')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Add your first location' })).toBeTruthy();
  view.unmount();

  api.get.mockRejectedValueOnce(new Error('RPC unavailable'));
  render(<CompanyProfilePage role="retailer" />);
  expect(await screen.findByText('Locations could not be loaded')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
});

it.each([
  ['supplier', 'Supplier location'],
  ['manufacturer', 'Production location'],
  ['distributor', 'Company location'],
  ['retailer', 'Retail location'],
] as const)('shares the location-card layout for the %s workspace', async (role, type) => {
  render(<CompanyProfilePage role={role} />);
  expect(await screen.findByText(type)).toBeTruthy();
});

const verifiedLocation = (warehouse = false) => ({
  wallet: 'actual-wallet',
  chainId: 31337,
  contractAddress: 'registry',
  location: {
    location: 'new-location',
    registeredLabel: 'Confirmed depot',
    label: 'Confirmed depot',
    address: '10 Depot Road',
    warehouse,
  },
});
function fillLocation(role: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Add location' }));
  fireEvent.change(
    screen.getByLabelText(role === 'distributor' ? /^Warehouse name/ : /^Location name/),
    { target: { value: 'Depot' } },
  );
  fireEvent.change(screen.getByLabelText(/^Dispatch \/ receiving address/), {
    target: { value: '10 Depot Road' },
  });
  return screen.getByRole('button', { name: 'Save location' });
}
it.each(['supplier', 'manufacturer', 'distributor', 'retailer'] as const)(
  'keeps %s registration pending until the exact location is verified and prevents duplicate clicks',
  async (role) => {
    api.get.mockResolvedValue({ wallet: 'actual-wallet', role, locations: [] });
    let finish!: (result: ReturnType<typeof verifiedLocation>) => void;
    api.confirmed.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(<CompanyProfilePage role={role} />);
    await screen.findByText('No registered locations');
    const save = fillLocation(role);
    fireEvent.click(save);
    fireEvent.click(save);
    await screen.findByText('Location confirmed. Updating your locations…');
    expect(screen.queryByText('No registered locations')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add your first location' })).toBeNull();
    expect(screen.getByLabelText('Location summary').textContent).not.toContain('0');
    expect(api.location).toHaveBeenCalledTimes(1);
    expect(api.sign).toHaveBeenCalledTimes(role === 'distributor' ? 2 : 1);
    await act(async () => finish(verifiedLocation(role === 'distributor')));
    await screen.findByRole('heading', { name: 'Confirmed depot' });
    expect(screen.getByText('Location registered successfully.')).toBeTruthy();
    expect(api.invalidate).toHaveBeenCalled();
  },
);
it('times out safely on RPC failure and retries only loading while keeping existing locations visible', async () => {
  vi.useFakeTimers();
  api.confirmed.mockRejectedValue({ status: 503 });
  render(<CompanyProfilePage role="supplier" />);
  await act(async () => {});
  fireEvent.click(fillLocation('supplier'));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByText('Actual warehouse')).toBeTruthy();
  expect(
    (screen.getByRole('button', { name: 'Edit location' }) as HTMLButtonElement).disabled,
  ).toBe(false);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(screen.getByText(/location is confirmed on the blockchain/)).toBeTruthy();
  expect(api.confirmed).toHaveBeenCalledTimes(8);
  expect(screen.queryByLabelText('Loading Total locations')).toBeNull();
  api.confirmed.mockResolvedValue(verifiedLocation());
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByRole('heading', { name: 'Confirmed depot' })).toBeTruthy();
  expect(api.location).toHaveBeenCalledTimes(1);
  expect(api.sign).toHaveBeenCalledTimes(1);
});
it('recovers a reload from public transaction references in StrictMode without registering again', async () => {
  const wallet = `0x${'1'.repeat(40)}`,
    contractAddress = `0x${'2'.repeat(40)}`;
  const location = `0x${'3'.repeat(64)}`,
    transactionHash = `0x${'4'.repeat(64)}`;
  const pending = {
    wallet,
    contractAddress,
    location,
    transactionHash,
    chainId: 31337,
    confirmed: true,
  };
  const url = new URL(window.location.href);
  url.searchParams.set('locationUpdate', JSON.stringify(pending));
  window.history.replaceState({}, '', url);
  api.get.mockResolvedValue({ wallet, role: 'SUPPLIER', locations: [] });
  api.confirmed.mockResolvedValue({
    ...verifiedLocation(),
    wallet,
    contractAddress,
    location: { ...verifiedLocation().location, location },
  });
  render(
    <StrictMode>
      <CompanyProfilePage role="supplier" />
    </StrictMode>,
  );
  await screen.findByRole('heading', { name: 'Confirmed depot' });
  expect(api.location).not.toHaveBeenCalled();
  expect(api.sign).not.toHaveBeenCalled();
  expect(new URL(window.location.href).searchParams.has('locationUpdate')).toBe(false);
});
it('ignores late reconciliation responses after a wallet/network session change', async () => {
  api.get.mockResolvedValue({ wallet: 'actual-wallet', role: 'SUPPLIER', locations: [] });
  let finish!: (value: ReturnType<typeof verifiedLocation>) => void;
  api.confirmed.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  render(<CompanyProfilePage role="supplier" />);
  await screen.findByText('No registered locations');
  fireEvent.click(fillLocation('supplier'));
  await screen.findByText('Location confirmed. Updating your locations…');
  api.get.mockResolvedValue({ wallet: 'different-wallet', role: 'SUPPLIER', locations: [] });
  await act(async () => resetAuthRequestScope());
  await screen.findByText('No registered locations');
  await act(async () => finish(verifiedLocation()));
  expect(screen.queryByRole('heading', { name: 'Confirmed depot' })).toBeNull();
  expect(new URL(window.location.href).searchParams.has('locationUpdate')).toBe(false);
});
it('preserves a confirmed Distributor location when warehouse approval is rejected and resumes only warehouse setup', async () => {
  api.get.mockResolvedValue({
    wallet: 'actual-wallet',
    role: 'DISTRIBUTOR',
    chainId: 31337,
    contractAddress: 'registry',
    locations: [],
  });
  api.sign
    .mockResolvedValueOnce({ hash: 'location-tx', status: 1 })
    .mockRejectedValueOnce({ code: 'REJECTED' })
    .mockResolvedValueOnce({ hash: 'warehouse-tx', status: 1 });
  render(<CompanyProfilePage role="distributor" />);
  await screen.findByText('No registered locations');
  fireEvent.click(fillLocation('distributor'));
  const finish = await screen.findByRole('button', { name: 'Complete warehouse setup' });
  expect(
    screen.getByText('Location confirmed. Complete warehouse setup on its card.'),
  ).toBeTruthy();
  fireEvent.click(finish);
  await screen.findByText('Location registered successfully.');
  expect(api.location).toHaveBeenCalledTimes(1);
  expect(api.warehouse).toHaveBeenCalledTimes(2);
  expect(api.sign).toHaveBeenCalledTimes(3);
});
it('does not retain a pending confirmed record when the submitted location transaction definitively reverts', async () => {
  api.sign.mockImplementationOnce(async (_transaction, _wallet, options) => {
    options.onSubmitted('failed-transaction');
    throw Object.assign(new Error('Transaction reverted'), { code: 'REVERTED' });
  });
  render(<CompanyProfilePage role="supplier" />);
  await screen.findByText('Actual warehouse');
  fireEvent.click(fillLocation('supplier'));
  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: 'Save location' }) as HTMLButtonElement).disabled,
    ).toBe(false),
  );
  expect(api.confirmed).not.toHaveBeenCalled();
  expect(new URL(window.location.href).searchParams.has('locationUpdate')).toBe(false);
});

it('refreshes a mined location edit without requesting a second wallet transaction', async () => {
  api.rename.mockRejectedValueOnce(
    Object.assign(new Error('Confirmed, records still updating'), { confirmationSucceeded: true }),
  );
  render(<CompanyProfilePage role="supplier" />);
  await screen.findByText('Actual warehouse');
  fireEvent.click(screen.getByRole('button', { name: 'Edit location' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Save location with MetaMask' }));
  const refresh = await screen.findByRole('button', { name: 'Refresh saved location' });
  expect(
    (screen.getByRole('button', { name: 'Save location with MetaMask' }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  fireEvent.click(refresh);
  await screen.findByText('Location records refreshed.');
  expect(api.rename).toHaveBeenCalledTimes(1);
});

it('shows a saved location edit at once and keeps it over a profile answer that predates it', async () => {
  const stale = await api.get();
  api.get.mockReset().mockResolvedValueOnce(stale);
  let answer!: (value: unknown) => void;
  api.get.mockImplementation(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  api.rename.mockResolvedValue({ label: 'Updated name', address: '10 Original Road' });
  render(<CompanyProfilePage role="supplier" />);
  await screen.findByText('Actual warehouse');
  fireEvent.click(screen.getByRole('button', { name: 'Edit location' }));
  fireEvent.change(await screen.findByLabelText(/^Display name/), {
    target: { value: 'Updated name' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save location with MetaMask' }));

  // The profile reload is still running: the row and the page are already usable.
  await screen.findByRole('heading', { name: 'Updated name' });
  const edit = () => screen.getByRole('button', { name: 'Edit location' }) as HTMLButtonElement;
  expect(screen.queryByRole('dialog')).toBeNull();
  expect((screen.getByRole('button', { name: 'Add location' }) as HTMLButtonElement).disabled).toBe(
    false,
  );

  await act(async () => answer(stale));
  expect(screen.getByRole('heading', { name: 'Updated name' })).toBeTruthy();
  expect(edit().disabled).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await act(async () =>
    answer({
      ...stale,
      locations: [
        { ...stale.locations[0], label: 'Updated name', contentHash: '0x' + '22'.repeat(32) },
      ],
    }),
  );
  expect(edit().disabled).toBe(false);
});

it('takes the new content hash from the one edited location, so the next save uses it', async () => {
  const stale = await api.get();
  api.get.mockReset().mockResolvedValueOnce(stale);
  let answer!: (value: unknown) => void;
  api.get.mockImplementation(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  const next = '0x' + '22'.repeat(32);
  api.rename.mockResolvedValue({ label: 'Updated name', address: '10 Original Road' });
  api.confirmed.mockResolvedValue({
    wallet: 'actual-wallet',
    location: { ...stale.locations[0], label: 'Updated name', contentHash: next },
  });
  render(<CompanyProfilePage role="supplier" />);
  await screen.findByText('Actual warehouse');
  const edit = () => screen.getByRole('button', { name: 'Edit location' }) as HTMLButtonElement;
  const save = async () => {
    fireEvent.click(edit());
    fireEvent.click(await screen.findByRole('button', { name: 'Save location with MetaMask' }));
  };
  fireEvent.click(edit());
  fireEvent.change(await screen.findByLabelText(/^Display name/), {
    target: { value: 'Updated name' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save location with MetaMask' }));

  // The profile reload has not answered; the single read is enough to edit again.
  await screen.findByRole('heading', { name: 'Updated name' });
  await waitFor(() => expect(edit().disabled).toBe(false));
  expect(api.confirmed).toHaveBeenCalledWith(
    'actual-location',
    undefined,
    undefined,
    expect.any(AbortSignal),
  );
  await act(async () => answer(stale));
  expect(screen.getByRole('heading', { name: 'Updated name' })).toBeTruthy();
  await save();
  await waitFor(() => expect(api.rename).toHaveBeenCalledTimes(2));
  expect(api.rename.mock.calls[1]![1]).toBe(next);
});
