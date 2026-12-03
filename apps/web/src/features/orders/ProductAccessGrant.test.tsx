// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProductAccessGrant, SharedProductDetails } from './ProductAccessGrant';

const reply = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as Response;
const serve = (...responses: Response[]) => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    responses.length > 1 ? responses.shift()! : responses[0],
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
};
const grant = (active: boolean, extra: object = {}) => ({
  available: true,
  grant: {
    grantId: 'grant',
    distributorWallet: '0x2000000000000000000000000000000000000002',
    claims: ['quantity', 'productName'],
    active,
    revokedAt: null,
    ...extra,
  },
});
const manufacturer = () => render(<ProductAccessGrant orderId="order" revision={1} />);
const distributor = () => render(<SharedProductDetails orderId="order" revision={1} />);
const box = (name: RegExp) => screen.getByRole('checkbox', { name }) as HTMLInputElement;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Manufacturer carrier access', () => {
  it('keeps compact field management closed without changing mandatory fields or making another request', async () => {
    const fetch = serve(reply(grant(true)));
    render(<ProductAccessGrant compact orderId="order" revision={1} />);
    await screen.findByText(/can currently see: Quantity, Product/);
    const toggle = screen.getByText('Manage shared fields');
    expect(toggle.closest('details')?.open).toBe(false);
    expect(toggle.closest('details')?.querySelector('fieldset')).toBeTruthy();
    fireEvent.click(toggle);
    expect(box(/^Quantity/).checked).toBe(true);
    expect(box(/^Quantity/).disabled).toBe(true);
    expect(box(/^Unit/).checked).toBe(true);
    expect(box(/^Unit/).disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Revoke access' })).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('names the assigned recipient, lists shared fields and explains fixed bindings', async () => {
    const value = grant(true);
    serve(reply({ ...value, assignedDistributorWallet: value.grant.distributorWallet }));
    render(
      <ProductAccessGrant
        orderId="order"
        revision={{
          companies: [
            { walletAddress: value.grant.distributorWallet, companyName: 'Carrier Logistics' },
          ],
        }}
      />,
    );
    await screen.findByText(/Manufacturer → Carrier Logistics/);
    expect(screen.getByText(/can currently see: Quantity, Product/)).toBeTruthy();
    expect(box(/^Quantity/).disabled).toBe(true);
    expect(box(/^Unit/).disabled).toBe(true);
    expect(screen.getByText(/cannot be unchecked/)).toBeTruthy();
  });
  it('distinguishes an expired access window from revocation', async () => {
    serve(reply(grant(false, { accessUntil: 1_000_000_000 })));
    manufacturer();
    await screen.findByText('Expired');
    expect(screen.queryByText('Revoked')).toBeNull();
  });
  it.each([
    ['unavailable', reply({ available: false, grant: null })],
    ['unsupported', reply({}, 404)],
  ])('shows nothing when %s', async (_name, response) => {
    const fetch = serve(response);
    const view = manufacturer();
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await new Promise((done) => setTimeout(done));
    expect(view.container.innerHTML).toBe('');
  });

  it('preselects only quantity and unit and sends exactly the chosen fields', async () => {
    const fetch = serve(reply({ available: true, grant: null }), reply(grant(true)));
    manufacturer();
    await screen.findByText('Not shared');
    expect(box(/Quantity/).checked).toBe(true);
    expect(box(/Quantity/).disabled).toBe(true);
    expect(screen.getAllByRole<HTMLInputElement>('checkbox').filter((c) => c.checked)).toHaveLength(
      2,
    );
    expect(box(/Unit/).disabled).toBe(true);
    fireEvent.click(box(/^Product$/));
    fireEvent.click(screen.getByRole('button', { name: 'Share with carrier' }));
    expect(await screen.findByText('Shared')).toBeTruthy();
    expect(JSON.parse(String(fetch.mock.calls[1]![1].body))).toEqual({
      claims: ['productName', 'quantity', 'unit'],
    });
  });

  it('revokes only after confirmation', async () => {
    const fetch = serve(reply(grant(true)), reply(grant(false, { revokedAt: 1_800_000_000 })));
    manufacturer();
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke access' }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/cannot recall data already seen/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm revocation' }));
    expect(await screen.findByText('Revoked')).toBeTruthy();
    expect(fetch.mock.calls[1]![0]).toMatch(/\/order\/access-grant\/revoke$/);
    expect(box(/^Product$/).checked).toBe(false);
  });
});

describe('Carrier access refusals and ended grants', () => {
  it.each([
    ['DISTRIBUTOR_NOT_AUTHORIZED', 'The assigned Distributor is not currently authorized.'],
    ['ASSIGNMENT_NOT_CONFIRMED', 'The assignment is not confirmed yet. Retry shortly.'],
  ])('explains %s and keeps the selection', async (code, message) => {
    serve(
      reply({ available: true, grant: null }),
      reply({ error: { code, message } }, 409),
      reply({ available: true, grant: null }),
    );
    manufacturer();
    await screen.findByText('Not shared');
    fireEvent.click(box(/^Product$/));
    fireEvent.click(screen.getByRole('button', { name: 'Share with carrier' }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(!!screen.queryByRole('alert')).toBe(code === 'DISTRIBUTOR_NOT_AUTHORIZED');
    expect(box(/^Product$/).checked).toBe(true);
  });

  it('keeps Revoke access on an ended grant that was never revoked', async () => {
    serve(reply({ ...grant(false), available: false }));
    manufacturer();
    expect(await screen.findByText('Ended')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Revoke access' })).toBeTruthy();
  });
});

describe('Distributor shared details', () => {
  it('reports credential expiry and product recall separately from registration and receipt', async () => {
    serve(
      reply({
        orderId: 'order',
        productBatchId: 'batch',
        status: 'REGISTERED',
        expired: true,
        validUntil: 1_000_000_000,
        productStatus: 'RECALLED',
        productTransferable: false,
        verification: { verified: false, checks: {} },
      }),
    );
    distributor();
    await screen.findByText('Credential expired');
    expect(screen.getByText('Product recalled.')).toBeTruthy();
    expect(screen.queryByText('Verified')).toBeNull();
    expect(screen.getByText(/does not confirm stock receipt/)).toBeTruthy();
  });
  const shared = (verified: boolean) =>
    reply({
      orderId: 'order',
      productBatchId: 'batch',
      status: 'REGISTERED',
      verification: {
        verified,
        checks: {
          hashMatches: true,
          credentialValid: verified,
          signedClaimsValid: true,
          orderActive: true,
        },
      },
      credential: { sdJwt: 'secret.sd.jwt~', claims: { productName: 'Dark bar', quantity: '10' } },
    });

  it.each([
    [true, 'Verified'],
    [false, 'Checks failed'],
  ])('shows fields and checks when verified is %s', async (verified, badge) => {
    serve(shared(verified));
    distributor();
    expect(await screen.findByText(badge)).toBeTruthy();
    expect(screen.getByText('Dark bar')).toBeTruthy();
    expect(screen.getAllByText('Passed')).toHaveLength(verified ? 4 : 3);
    expect(!!screen.queryByText(/Do not rely/)).toBe(!verified);
    expect(document.body.textContent).not.toContain('secret.sd.jwt');
  });

  it.each([
    ['ACCESS_NOT_SHARED', 'Not shared yet'],
    ['ACCESS_ENDED', 'Access ended'],
  ])('shows the %s state', async (code, label) => {
    serve(reply({ error: { code, message: 'Refused.' } }, 403));
    distributor();
    expect(await screen.findByText(label)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('offers retry when the service fails', async () => {
    serve(reply({ error: { code: 'DOWN', message: 'Try later.' } }, 503), shared(true));
    distributor();
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Dark bar')).toBeTruthy();
  });
});
