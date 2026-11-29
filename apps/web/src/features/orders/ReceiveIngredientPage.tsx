import { QrSignInPanel, MobileWalletLink } from '../auth/QrSignInPanel';
import { safeQrReturnTo } from '../auth/qr-navigation';
import { shipmentAppOrigin } from './shipment-receipt-link';
import { useLocation } from 'react-router-dom';
import { LoadingIndicator } from '../../components/ui/LoadingIndicator';
import { useCallback, useEffect, useState } from 'react';
import { CompanyRole, decodeIngredientDeliveryQr } from '@tracechain/shared';
import { useWalletAuthentication } from '../auth/useWalletAuthentication';
import { getOrders, type OrdersState } from './orders.api';
import { IngredientDeliveryPanel } from './IngredientDeliveryPanel';
import { Alert, Btn, Card } from '../workspaces/shared/ui';
import { Brand } from '../../components/brand/Brand';
import '../workspaces/workspace.css';

/** A locator may be opened publicly; all records and actions require current SIWE authorization. */
export function ReceiveIngredientPage() {
  const auth = useWalletAuthentication();
  const location = useLocation();
  const qrUrl = window.location.origin + location.pathname + location.search + location.hash;
  const returnTo = safeQrReturnTo(qrUrl);
  const [data, setData] = useState<OrdersState>(),
    [orderId, setOrderId] = useState(''),
    [error, setError] = useState('');
  const allowed =
    auth.state.phase === 'authenticated' &&
    auth.state.authorizationReady &&
    [CompanyRole.SUPPLIER, CompanyRole.DISTRIBUTOR, CompanyRole.MANUFACTURER].includes(
      auth.state.role as CompanyRole,
    );
  const load = useCallback(async () => {
    if (!returnTo) throw new Error('This ingredient delivery link is invalid or incomplete.');
    const result = await getOrders();
    if (result.actor.toLowerCase() !== auth.state.address?.toLowerCase())
      throw new Error('Your wallet session changed. Sign in with the intended company wallet.');
    if (!result.ingredientDeliverySupported)
      throw new Error(
        'This deployment does not support ingredient delivery labels. Deploy the updated suite.',
      );
    const decoded = decodeIngredientDeliveryQr(qrUrl, {
      chainId: result.chainId!,
      ordersAddress: result.ordersAddress!,
      publicAppUrl: shipmentAppOrigin(),
    });
    if (
      !result.orders.some(
        (entry) => entry.orderId.toLowerCase() === decoded.orderId.toLowerCase() && entry.delivery,
      )
    )
      throw new Error('This delivery was not found or does not belong to your company.');
    setData(result);
    setOrderId(decoded.orderId);
    setError('');
  }, [returnTo, auth.state.address, qrUrl]);
  useEffect(() => {
    if (!allowed) {
      setData(undefined);
      return;
    }
    if (returnTo) void load().catch((cause) => setError(cause.message));
  }, [allowed, auth.state.address, load, returnTo]);
  const order = data?.orders.find((entry) => entry.orderId.toLowerCase() === orderId.toLowerCase());
  return (
    <main className="workspace-ui min-h-screen w-full p-[20px]">
      <div className="grid w-full gap-[20px]">
        <header>
          <Brand />
        </header>
        <Card>
          <h1>Ingredient delivery receipt</h1>
          <p>
            Supplier → Distributor → Manufacturer. Sign in with the company wallet responsible for
            this handoff.
          </p>
          {!returnTo && (
            <Alert type="error" message="This ingredient delivery link is invalid or incomplete." />
          )}
          {!allowed && returnTo && (
            <QrSignInPanel auth={auth} returnTo={returnTo} title="Ingredient delivery receipt" />
          )}
          {allowed && returnTo && <MobileWalletLink destination={returnTo} />}
          {error && <Alert type="error" message={error} />}
          {allowed && returnTo && !data && !error && (
            <LoadingIndicator
              page
              label="Checking the delivery against the configured blockchain…"
            />
          )}
          {allowed &&
            data &&
            order &&
            data.actor.toLowerCase() === auth.state.address?.toLowerCase() && (
              <IngredientDeliveryPanel
                key={order.orderId}
                data={data}
                order={order}
                item={data.catalogue.find((entry) => entry.itemId === order.itemId)}
                onChanged={load}
                initialQr={qrUrl}
              />
            )}
        </Card>
      </div>
    </main>
  );
}
