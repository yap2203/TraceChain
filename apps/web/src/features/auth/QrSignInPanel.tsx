import { Link } from 'react-router-dom';
import { Alert, Btn, Card } from '../workspaces/shared/ui';
import { LoadingIndicator } from '../../components/ui/LoadingIndicator';
import type { useWalletAuthentication } from './useWalletAuthentication';
import { getConnectedWalletProvider } from './metamask-connection';
import { isPhoneBrowser, metaMaskRecordLink } from './qr-navigation';
import '../workspaces/workspace.css';

type Authentication = ReturnType<typeof useWalletAuthentication>;

export function MobileWalletLink({ destination }: { destination: string }) {
  if (!isPhoneBrowser() || getConnectedWalletProvider()) return null;
  try {
    return (
      <a
        className="ui-button ui-button--primary ui-button--medium"
        href={metaMaskRecordLink(destination)}
      >
        Open in MetaMask
      </a>
    );
  } catch {
    return (
      <p className="text-ws-text2">
        Open the deployed HTTPS receipt link in MetaMask’s browser to sign.
      </p>
    );
  }
}

/** Same wallet/session machinery as desktop; only the phone-facing choices are shared here. */
export function QrSignInPanel({
  auth,
  returnTo,
  title,
}: {
  auth: Authentication;
  returnTo: string;
  title: string;
}) {
  const pending = ['restoring', 'connecting', 'mobile_connecting', 'signing', 'verifying'].includes(
    auth.state.phase,
  );
  const authenticated = auth.state.phase === 'authenticated';
  return (
    <Card className="grid gap-[12px]">
      <h2>{title}</h2>
      <p>
        {authenticated
          ? auth.state.authorizationReady
            ? 'This wallet is not eligible for this action. Switch to the intended company wallet.'
            : 'Company authorization is required before continuing.'
          : 'Sign in with the company wallet responsible for this record.'}
      </p>
      {pending ? (
        <LoadingIndicator label={auth.state.message || 'Continue in MetaMask'} />
      ) : (
        <>
          {!authenticated && auth.state.phase !== 'switch_required' && (
            <div className="action-row">
              <Btn onClick={() => void auth.connect()}>Connect MetaMask & sign in</Btn>
              <Btn variant="outline" onClick={() => void auth.connectMobile()}>
                {isPhoneBrowser() ? 'Open MetaMask Mobile' : 'Use MetaMask Mobile'}
              </Btn>
              <MobileWalletLink destination={returnTo} />
            </div>
          )}
          {auth.state.phase === 'switch_required' && (
            <Btn onClick={() => void auth.switchToTargetNetwork()}>Switch network</Btn>
          )}
          {authenticated && (
            <div className="action-row">
              {!auth.state.authorizationReady && (
                <Btn onClick={() => void auth.refreshSession()}>Retry authorization check</Btn>
              )}
              <Btn variant="outline" onClick={() => void auth.logout()}>
                Switch wallet
              </Btn>
            </div>
          )}
          {auth.state.message && auth.state.phase !== 'idle' && (
            <Alert
              type={
                ['error', 'rejected', 'unavailable'].includes(auth.state.phase) ? 'error' : 'info'
              }
              message={auth.state.message}
            />
          )}
        </>
      )}
      {['connecting', 'mobile_connecting'].includes(auth.state.phase) && (
        <Btn variant="outline" onClick={() => void auth.cancelConnection()}>
          Cancel connection
        </Btn>
      )}
      <Link to={`/login?returnTo=${encodeURIComponent(returnTo)}`}>Continue on sign-in page</Link>
    </Card>
  );
}
