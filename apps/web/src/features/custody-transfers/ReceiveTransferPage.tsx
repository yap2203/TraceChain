import { QrSignInPanel, MobileWalletLink } from '../auth/QrSignInPanel';
import { CompanyRole, decodeTransferQrPayload, TransferQrError } from '@tracechain/shared';
import { AlertTriangle, ShieldCheck } from 'lucide-react';
import { useMemo } from 'react';

import { Brand } from '../../components/brand/Brand';
import { useWalletAuthentication } from '../auth/useWalletAuthentication';
import { TransferQrScanner } from './TransferQrScanner';
import { loadTransferQrConfiguration } from './transfer-qr';
import './receive-transfer.css';

export function safeReceiptReturnTo(value: string, publicAppUrl: string) {
  try {
    const origin = new URL(publicAppUrl).origin;
    const url = new URL(value, origin);
    decodeTransferQrPayload(url.href, { publicAppUrl });
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

export function isMobileBrowser(userAgent = navigator.userAgent) {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent);
}

export function ReceiveTransferPage() {
  const auth = useWalletAuthentication();
  const validation = useMemo(() => {
    try {
      const configuration = loadTransferQrConfiguration();
      const currentUrl = window.location.href;
      const payload = decodeTransferQrPayload(currentUrl, {
        publicAppUrl: configuration.publicAppUrl,
      });
      if (payload.chainId !== configuration.chainId)
        return { error: 'This shipment link is for a different blockchain network.' };
      if (payload.custodyTransferAddress !== configuration.contractAddress)
        return { error: 'This shipment link belongs to a different TraceChain deployment.' };
      return { currentUrl };
    } catch (error) {
      return {
        error:
          error instanceof TransferQrError && error.code === 'PUBLIC_APP_ORIGIN_MISMATCH'
            ? 'This shipment link belongs to a different TraceChain deployment.'
            : 'This receipt-confirmation link is invalid or incomplete.',
      };
    }
  }, []);

  const allowedRole =
    auth.state.role === CompanyRole.DISTRIBUTOR || auth.state.role === CompanyRole.RETAILER;
  const authorized =
    auth.state.phase === 'authenticated' && auth.state.authorizationReady && allowedRole;
  const returnTo = validation.currentUrl
    ? new URL(validation.currentUrl).pathname + new URL(validation.currentUrl).search
    : '';
  return (
    <main className="workspace-ui receive-transfer-page">
      <header className="receive-transfer-header">
        <Brand />
      </header>
      <div className="receive-transfer-shell">
        <section className="receive-transfer-intro">
          <span className="receive-transfer-kicker">
            <ShieldCheck size={16} /> Secure recipient action
          </span>
          <h1>Shipment receipt confirmation</h1>
          <p>Review the shipment before confirming physical receipt.</p>
        </section>
        {validation.error ? (
          <section className="receive-transfer-state" role="alert">
            <AlertTriangle size={24} />
            <div>
              <h2>Link cannot be opened</h2>
              <p>{validation.error}</p>
            </div>
          </section>
        ) : authorized ? (
          <>
            <MobileWalletLink destination={returnTo} />
            <TransferQrScanner initialPayload={validation.currentUrl} />
          </>
        ) : auth.state.phase === 'authenticated' &&
          auth.state.authorizationReady &&
          !allowedRole ? (
          <section className="receive-transfer-state" role="alert">
            <h2>Recipient authorization required</h2>
            <p>Only an authorized Distributor or Retailer can confirm this custody transfer.</p>
            <button
              type="button"
              className="transfer-qr-secondary"
              onClick={() => void auth.logout()}
            >
              Switch wallet
            </button>
          </section>
        ) : (
          <QrSignInPanel auth={auth} returnTo={returnTo} title="Custody transfer receipt" />
        )}
      </div>
    </main>
  );
}
