import { useCallback, useEffect, useRef, useState } from 'react';
import { reportError } from '../../components/ui/feedback';

import type { CompanyRole } from '@tracechain/shared';
import { BrowserProvider, getAddress, isAddress } from 'ethers';

import { chainConfig, targetChainId } from '../../config/network';
import { resetAuthRequestScope } from './auth-request-scope';
import { bindBrowserWallet, browserWalletConflict } from './browser-wallet-binding';
import { clearOperationalDataCache } from '../blockchain/useOperationalData';
import {
  deleteAuthSession,
  getAuthSession,
  requestNonce,
  type AuthenticatedSession,
  type CompanyRoleVerificationResponse,
  type CredentialFailureReason,
  verifyCompanyRoleCredential,
  verifySiweMessage,
} from './auth.api';
import {
  metaMaskConnection,
  type MobileConnectionMode,
  type TraceChainWalletProvider,
  type WalletConnectionAdapter,
  type WalletConnectionPreference,
  WalletConnectionError,
} from './metamask-connection';

export type WalletAuthPhase =
  | 'authenticated'
  | 'connecting'
  | 'error'
  | 'idle'
  | 'mobile_connecting'
  | 'rejected'
  | 'restoring'
  | 'signature_pending'
  | 'signing'
  | 'switch_required'
  | 'unavailable'
  | 'verifying';

export interface WalletAuthState {
  address?: string;
  authorizationReady: boolean;
  authorizationStatus?: AuthenticatedSession['authorizationStatus'];
  applicationId?: string;
  applicationSubmittedAt?: number;
  applicationUpdatedAt?: number;
  credentialId?: string;
  companyName?: string;
  credentialVerified: boolean;
  locallyVerified: boolean;
  message: string;
  mobileConnectionMode?: MobileConnectionMode;
  onChainStatusChecked: boolean;
  phase: WalletAuthPhase;
  role?: CompanyRole;
  verifiedAt?: string;
}

export type CredentialVerificationPhase = 'error' | 'idle' | 'reading' | 'success' | 'verifying';

export interface CredentialVerificationState {
  expirationStatus?: CompanyRoleVerificationResponse['expirationStatus'];
  message: string;
  phase: CredentialVerificationPhase;
  reasons: CredentialFailureReason[];
}

const emptyAuthorization = {
  authorizationReady: false,
  credentialVerified: false,
  locallyVerified: false,
  onChainStatusChecked: false,
} as const;

function stateFromSession(session: AuthenticatedSession): WalletAuthState {
  return {
    address: session.address,
    authorizationReady: session.authorizationReady,
    authorizationStatus: session.authorizationStatus,
    applicationId: session.applicationId,
    applicationSubmittedAt: session.applicationSubmittedAt,
    applicationUpdatedAt: session.applicationUpdatedAt,
    credentialId: session.credentialId,
    companyName: session.companyName,
    credentialVerified: session.credentialVerified,
    locallyVerified: session.locallyVerified,
    message: session.message,
    onChainStatusChecked: session.onChainStatusChecked,
    phase: 'authenticated',
    role: session.role,
    verifiedAt: session.verifiedAt,
  };
}

function isUserRejection(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: number | string; info?: { error?: { code?: number } } };
  return (
    candidate.code === 4001 ||
    candidate.code === 'ACTION_REJECTED' ||
    candidate.info?.error?.code === 4001
  );
}

function isPendingSignature(error: unknown) {
  const candidate = error as {
    code?: number;
    message?: string;
    info?: { error?: { code?: number; message?: string } };
  };
  return (
    candidate?.code === -32002 ||
    candidate?.info?.error?.code === -32002 ||
    /personal_sign.*already pending/i.test(
      candidate?.message ?? candidate?.info?.error?.message ?? '',
    )
  );
}

function errorMessage(error: unknown) {
  return reportError(error, 'Wallet authentication could not be completed.');
}

function chainIdOf(value: string) {
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

export function shortenAddress(address: string) {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function useWalletAuthentication(
  walletConnection: WalletConnectionAdapter = metaMaskConnection,
) {
  const [state, setState] = useState<WalletAuthState>({
    ...emptyAuthorization,
    message: 'Checking for an existing session',
    phase: 'restoring',
  });
  const [credentialState, setCredentialState] = useState<CredentialVerificationState>({
    message: '',
    phase: 'idle',
    reasons: [],
  });
  const [walletProvider, setWalletProvider] = useState<TraceChainWalletProvider | undefined>(() =>
    walletConnection.getConnectedProvider?.(),
  );
  const authenticatedAddress = useRef<string | undefined>(undefined);
  const connectionAttempt = useRef(0);
  const connectionInFlight = useRef(false);
  const signatureBlocked = useRef(false);
  const pendingConnection = useRef<
    | {
        address: string;
        provider: TraceChainWalletProvider;
      }
    | undefined
  >(undefined);

  useEffect(() => {
    return () => {
      connectionAttempt.current += 1;
      connectionInFlight.current = false;
      signatureBlocked.current = false;
    };
  }, []);

  const clearSession = useCallback(
    async (
      message = 'Wallet session ended',
      options: { throwOnDeleteFailure?: boolean } = {},
    ) => {
      const attempt = ++connectionAttempt.current;
      const previousAddress = authenticatedAddress.current;
      connectionInFlight.current = true;
      authenticatedAddress.current = undefined;
      pendingConnection.current = undefined;
      resetAuthRequestScope();
      clearOperationalDataCache();

      const [deleteResult] = await Promise.allSettled([
        deleteAuthSession(),
        walletConnection.disconnect(),
      ]);
      if (options.throwOnDeleteFailure && deleteResult.status === 'rejected') {
        if (attempt === connectionAttempt.current) {
          authenticatedAddress.current = previousAddress;
          connectionInFlight.current = false;
        }
        throw deleteResult.reason;
      }

      if (attempt === connectionAttempt.current) {
        setWalletProvider(undefined);
        setCredentialState({ message: '', phase: 'idle', reasons: [] });
        setState({ ...emptyAuthorization, message, phase: 'idle' });
        connectionInFlight.current = false;
        signatureBlocked.current = false;
      }
    },
    [walletConnection],
  );

  const logout = useCallback(
    (message?: string) => clearSession(message, { throwOnDeleteFailure: true }),
    [clearSession],
  );

  useEffect(() => {
    let active = true;

    void getAuthSession()
      .then((session) => {
        if (!active) return;

        if (session.authenticated) {
          authenticatedAddress.current = session.address;
          setState(stateFromSession(session));
          return;
        }

        setState({ ...emptyAuthorization, message: 'Ready to connect', phase: 'idle' });
      })
      .catch((error: unknown) => {
        if (!active) return;
        setState({ ...emptyAuthorization, message: errorMessage(error), phase: 'error' });
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!walletProvider?.on) return;
    let active = true;

    const handleAccountsChanged = (...args: unknown[]) => {
      const accounts = Array.isArray(args[0]) ? (args[0] as string[]) : [];
      const activeAddress = authenticatedAddress.current;
      const nextAddress = accounts[0] && isAddress(accounts[0]) ? getAddress(accounts[0]) : null;

      if (
        activeAddress &&
        (!nextAddress || nextAddress.toLowerCase() !== activeAddress.toLowerCase())
      ) {
        void clearSession('Wallet account changed. Sign in again to continue.');
      }
    };

    const handleChainChanged = (...args: unknown[]) => {
      const chainId =
        typeof args[0] === 'string' || typeof args[0] === 'number'
          ? chainIdOf(String(args[0]))
          : null;
      if (chainId !== targetChainId && authenticatedAddress.current) {
        void clearSession(
          `Wallet network changed. Return to ${chainConfig.name} and sign in again.`,
        );
      }
    };
    const handleDisconnect = () => {
      const activeAddress = authenticatedAddress.current;
      if (!activeAddress) return;

      // EIP-1193 `disconnect` can fire on transient RPC/extension hiccups while the wallet stays connected.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const accountsCheck = walletProvider
        .request({ method: 'eth_accounts' })
        .then((result) => (Array.isArray(result) ? (result as string[]) : []))
        .catch(() => [] as string[]);
      const timeoutCheck = new Promise<string[]>((resolve) => {
        timer = setTimeout(() => resolve([]), 1_500);
      });

      void Promise.race([accountsCheck, timeoutCheck])
        .finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        })
        .then((accounts) => {
          if (!active || authenticatedAddress.current !== activeAddress) return;
          const nextAddress =
            accounts[0] && isAddress(accounts[0]) ? getAddress(accounts[0]) : null;
          if (nextAddress && nextAddress.toLowerCase() === activeAddress.toLowerCase()) return;
          void clearSession('Wallet disconnected. Sign in again to continue.');
        });
    };

    walletProvider.on('accountsChanged', handleAccountsChanged);
    walletProvider.on('chainChanged', handleChainChanged);
    walletProvider.on('disconnect', handleDisconnect);

    return () => {
      active = false;
      walletProvider.removeListener?.('accountsChanged', handleAccountsChanged);
      walletProvider.removeListener?.('chainChanged', handleChainChanged);
      walletProvider.removeListener?.('disconnect', handleDisconnect);
    };
  }, [clearSession, walletProvider]);

  const signIn = useCallback(
    async (provider: BrowserProvider, address: string, attempt: number) => {
      const conflict = browserWalletConflict(address);
      if (conflict) {
        setState({ ...emptyAuthorization, address, message: conflict, phase: 'error' });
        return;
      }
      try {
        const [challenge, { SiweMessage }] = await Promise.all([
          requestNonce(address),
          import('siwe'),
        ]);
        if (attempt !== connectionAttempt.current) return;
        const siweMessage = new SiweMessage({
          address,
          chainId: chainConfig.chainId,
          domain: window.location.host,
          expirationTime: challenge.expiresAt,
          issuedAt: new Date().toISOString(),
          nonce: challenge.nonce,
          statement: 'Sign in to TraceChain. This proves wallet ownership only.',
          uri: window.location.origin,
          version: '1',
        }).prepareMessage();

        setState({
          ...emptyAuthorization,
          address,
          message: 'Review the sign-in request in MetaMask',
          phase: 'signing',
        });
        const signer = await provider.getSigner(address);
        if (attempt !== connectionAttempt.current) return;
        const signature = await signer.signMessage(siweMessage);
        if (attempt !== connectionAttempt.current) return;

        setState({
          ...emptyAuthorization,
          address,
          message: 'Verifying the wallet and checking company authorization',
          phase: 'verifying',
        });
        const session = await verifySiweMessage(siweMessage, signature);
        if (attempt !== connectionAttempt.current) return;

        bindBrowserWallet(address);
        authenticatedAddress.current = session.address;
        pendingConnection.current = undefined;
        setState(stateFromSession(session));
      } catch (error) {
        if (attempt !== connectionAttempt.current) return;
        if (isPendingSignature(error)) {
          signatureBlocked.current = true;
          setState({
            ...emptyAuthorization,
            address,
            phase: 'signature_pending',
            message:
              'A sign-in request is already open in MetaMask. Approve or reject it there, then cancel here and reconnect.',
          });
          return;
        }
        if (isUserRejection(error)) {
          setState({
            ...emptyAuthorization,
            address,
            message: 'The MetaMask login signature was rejected.',
            phase: 'rejected',
          });
          return;
        }

        setState({ ...emptyAuthorization, address, message: errorMessage(error), phase: 'error' });
      }
    },
    [],
  );

  const connect = useCallback(
    async (preference: WalletConnectionPreference = 'automatic') => {
      if (connectionInFlight.current || signatureBlocked.current) return;
      connectionInFlight.current = true;
      const attempt = ++connectionAttempt.current;

      try {
        setState({
          ...emptyAuthorization,
          message: 'Opening MetaMask connection options',
          phase: 'connecting',
        });
        const connection = await walletConnection.connect(
          {
            onMobileConnection: (mode) => {
              if (attempt !== connectionAttempt.current) return;
              setState({
                ...emptyAuthorization,
                message:
                  mode === 'qr'
                    ? 'Scan with MetaMask Mobile, then approve the connection and login signature on your phone.'
                    : 'Approve the connection and login signature in MetaMask Mobile.',
                mobileConnectionMode: mode,
                phase: 'mobile_connecting',
              });
            },
          },
          preference,
        );
        if (attempt !== connectionAttempt.current) return;

        const address = connection.accounts[0] ? getAddress(connection.accounts[0]) : undefined;
        if (!address) throw new Error('MetaMask did not return a wallet account.');

        setWalletProvider(connection.provider);
        if (chainIdOf(connection.chainId) !== targetChainId) {
          pendingConnection.current = { address, provider: connection.provider };
          setState({
            ...emptyAuthorization,
            address,
            message: `${chainConfig.name} is required. Confirm the network switch to continue.`,
            phase: 'switch_required',
          });
          return;
        }

        await signIn(new BrowserProvider(connection.provider), address, attempt);
      } catch (error) {
        if (attempt !== connectionAttempt.current) return;
        if (error instanceof WalletConnectionError && error.code === 'CONNECTION_REJECTED') {
          setState({ ...emptyAuthorization, message: error.message, phase: 'rejected' });
          return;
        }

        setState({ ...emptyAuthorization, message: errorMessage(error), phase: 'error' });
      } finally {
        if (attempt === connectionAttempt.current) connectionInFlight.current = false;
      }
    },
    [signIn, walletConnection],
  );

  const cancelConnection = useCallback(async () => {
    const attempt = ++connectionAttempt.current;
    connectionInFlight.current = true;
    pendingConnection.current = undefined;
    setWalletProvider(undefined);
    setState({ ...emptyAuthorization, message: 'MetaMask connection cancelled', phase: 'idle' });

    try {
      await walletConnection.disconnect();
    } catch {
      // A pending remote session may already be closed or expired.
    } finally {
      if (attempt === connectionAttempt.current) {
        connectionInFlight.current = false;
        signatureBlocked.current = false;
      }
    }
  }, [walletConnection]);

  const switchToTargetNetwork = useCallback(async () => {
    if (connectionInFlight.current || signatureBlocked.current) return;
    const connection = pendingConnection.current;

    if (!connection) {
      setState({
        ...emptyAuthorization,
        message: 'Reconnect MetaMask before switching networks.',
        phase: 'error',
      });
      return;
    }

    connectionInFlight.current = true;
    const attempt = ++connectionAttempt.current;
    try {
      setState({
        ...emptyAuthorization,
        address: connection.address,
        message: `Waiting for ${chainConfig.name} network confirmation`,
        phase: 'connecting',
      });
      await walletConnection.switchToTargetNetwork();
      if (attempt !== connectionAttempt.current) return;
      await signIn(new BrowserProvider(connection.provider), connection.address, attempt);
    } catch (error) {
      if (attempt !== connectionAttempt.current) return;
      if (isUserRejection(error)) {
        setState({
          ...emptyAuthorization,
          address: connection.address,
          message: `The ${chainConfig.name} network switch was rejected.`,
          phase: 'rejected',
        });
        return;
      }

      setState({
        ...emptyAuthorization,
        address: connection.address,
        message: errorMessage(error),
        phase: 'error',
      });
    } finally {
      if (attempt === connectionAttempt.current) connectionInFlight.current = false;
    }
  }, [signIn, walletConnection]);

  const presentCredential = useCallback(async (credential: Record<string, unknown>) => {
    setCredentialState({ message: 'Verifying credential', phase: 'verifying', reasons: [] });
    try {
      const result = await verifyCompanyRoleCredential(credential);
      if (!result.verified || !result.session) {
        setCredentialState({
          expirationStatus: result.expirationStatus,
          message: 'The credential could not be verified.',
          phase: 'error',
          reasons: result.reasons,
        });
        return;
      }

      setState(stateFromSession(result.session));
      setCredentialState({
        expirationStatus: result.expirationStatus,
        message:
          'Credential verified locally. Blockchain status verification is required before workspace access.',
        phase: 'success',
        reasons: [],
      });
    } catch (error) {
      setCredentialState({ message: errorMessage(error), phase: 'error', reasons: [] });
    }
  }, []);

  const refreshSession = useCallback(async () => {
    try {
      const session = await getAuthSession();
      if (!session.authenticated) {
        setState({
          ...emptyAuthorization,
          message: 'Session expired. Sign in again.',
          phase: 'idle',
        });
        return;
      }
      setState(stateFromSession(session));
    } catch (error) {
      setState((current) => ({ ...current, message: errorMessage(error), phase: 'error' }));
    }
  }, []);

  return {
    cancelConnection,
    connect,
    connectMobile: () => connect('mobile'),
    credentialState,
    logout,
    presentCredential,
    refreshSession,
    state,
    switchToTargetNetwork,
  };
}
