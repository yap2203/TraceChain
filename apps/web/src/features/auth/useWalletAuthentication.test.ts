// @vitest-environment jsdom

import { createElement, StrictMode, type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { getAddress } from 'ethers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TARGET_CHAIN_HEX, WalletConnectionError, type TraceChainWalletProvider, type WalletConnectionAdapter, type WalletConnectionResult } from './metamask-connection';
import { authRequestScope } from './auth-request-scope';
import { useWalletAuthentication } from './useWalletAuthentication';

const ACCOUNT = '0x1000000000000000000000000000000000000001';
const OTHER_ACCOUNT = '0x2000000000000000000000000000000000000002';

const authMocks = vi.hoisted(() => ({
  deleteAuthSession: vi.fn(),
  getAuthSession: vi.fn(),
  requestNonce: vi.fn(),
  verifyCompanyRoleCredential: vi.fn(),
  verifySiweMessage: vi.fn(),
}));

vi.mock('./auth.api', () => ({
  AuthApiError: class AuthApiError extends Error {},
  ...authMocks,
}));

vi.mock('ethers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ethers')>();
  return {
    ...actual,
    BrowserProvider: class BrowserProvider {
      constructor(private readonly provider: TraceChainWalletProvider) {}

      async getSigner(address: string) {
        return {
          signMessage: (message: string) =>
            this.provider.request({
              method: 'personal_sign',
              params: [message, address],
            }),
        };
      }
    },
  };
});

vi.mock('siwe', () => ({
  SiweMessage: class SiweMessage {
    constructor(private readonly fields: { address: string; statement: string }) {}

    prepareMessage() {
      return `${this.fields.statement}\n${this.fields.address}`;
    }
  },
}));

class MockProvider implements TraceChainWalletProvider {
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  readonly request = vi.fn().mockImplementation(({ method }: { method: string }) => {
    if (method === 'personal_sign') return Promise.resolve('0xsigned');
    return Promise.resolve(null);
  });

  on(
    event: 'accountsChanged' | 'chainChanged' | 'disconnect',
    listener: (...args: unknown[]) => void,
  ) {
    const listeners = this.listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.listeners.set(event, listeners);
  }

  removeListener(
    event: 'accountsChanged' | 'chainChanged' | 'disconnect',
    listener: (...args: unknown[]) => void,
  ) {
    this.listeners.get(event)?.delete(listener);
  }

  emit(event: 'accountsChanged' | 'chainChanged' | 'disconnect', value?: unknown) {
    this.listeners.get(event)?.forEach((listener) => listener(value));
  }

  listenerCount(event: 'accountsChanged' | 'chainChanged' | 'disconnect') {
    return this.listeners.get(event)?.size ?? 0;
  }
}

function setupAdapter(chainId: string = TARGET_CHAIN_HEX) {
  const provider = new MockProvider();
  const adapter: WalletConnectionAdapter = {
    connect: vi.fn().mockResolvedValue({ accounts: [ACCOUNT], chainId, provider }),
    disconnect: vi.fn().mockResolvedValue(undefined),
    switchToTargetNetwork: vi.fn().mockResolvedValue(undefined),
  };
  return { adapter, provider };
}

const authenticatedSession = {
  address: getAddress(ACCOUNT),
  authenticated: true as const,
  authorizationReady: false as const,
  authorizationStatus: 'UNAVAILABLE' as const,
  credentialVerified: false as const,
  expiresAt: '2026-11-05T00:00:00.000Z',
  locallyVerified: false as const,
  message: 'Wallet verified. Company Role Credential verification is required.' as const,
  onChainStatusChecked: false as const,
};

describe('wallet authentication with MetaMask Connect', () => {
  it('uses the server-verified authorization for a registered wallet after mobile login', async () => {
    authMocks.verifySiweMessage.mockResolvedValue({
      ...authenticatedSession,
      authorizationStatus: 'AUTHORIZED',
      authorizationReady: true,
      onChainStatusChecked: true,
      credentialVerified: true,
      role: 'MANUFACTURER',
    });
    const { adapter, provider } = setupAdapter();
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    await act(() => result.current.connectMobile());
    expect(result.current.state.phase).toBe('authenticated');
    expect(result.current.state.authorizationReady).toBe(true);
    expect(result.current.state.role).toBe('MANUFACTURER');
    expect(provider.request).toHaveBeenCalledOnce();
    expect(authMocks.verifySiweMessage).toHaveBeenCalledOnce();
  });

  it('authenticates an unregistered wallet without assigning company access', async () => {
    authMocks.verifySiweMessage.mockResolvedValue({
      ...authenticatedSession,
      authorizationStatus: 'UNREGISTERED',
    });
    const { adapter } = setupAdapter();
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    await act(() => result.current.connectMobile());
    expect(result.current.state.phase).toBe('authenticated');
    expect(result.current.state.authorizationStatus).toBe('UNREGISTERED');
    expect(result.current.state.authorizationReady).toBe(false);
    expect(result.current.state.role).toBeUndefined();
  });

  it('deduplicates network-switch clicks through the login signature', async () => {
    const { adapter, provider } = setupAdapter('0x1');
    let release!: () => void;
    vi.mocked(adapter.switchToTargetNetwork).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    await act(() => result.current.connectMobile());
    let switching!: Promise<void>;
    act(() => {
      switching = result.current.switchToTargetNetwork();
    });
    await act(() => result.current.switchToTargetNetwork());
    await act(async () => {
      release();
      await switching;
    });
    expect(adapter.switchToTargetNetwork).toHaveBeenCalledOnce();
    expect(provider.request).toHaveBeenCalledOnce();
  });

  it('ignores a signature completed after cancellation and does not verify it', async () => {
    const { adapter, provider } = setupAdapter();
    let release!: (signature: string) => void;
    provider.request.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    let connecting!: Promise<void>;
    act(() => {
      connecting = result.current.connectMobile();
    });
    await waitFor(() => expect(result.current.state.phase).toBe('signing'));
    await act(() => result.current.connectMobile());
    expect(provider.request).toHaveBeenCalledOnce();
    await act(() => result.current.cancelConnection());
    await act(async () => {
      release('0xlate');
      await connecting;
    });
    expect(authMocks.verifySiweMessage).not.toHaveBeenCalled();
    expect(result.current.state.phase).toBe('idle');
  });

  it('does not resend personal_sign while MetaMask reports an existing pending signature', async () => {
    const { adapter, provider } = setupAdapter();
    provider.request.mockRejectedValue({
      code: -32002,
      message: "Request of type 'personal_sign' already pending",
    });
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    await act(() => result.current.connectMobile());
    expect(result.current.state.message).toMatch(/already open in MetaMask/);
    await act(() => result.current.connectMobile());
    expect(provider.request).toHaveBeenCalledOnce();
    expect(authMocks.verifySiweMessage).not.toHaveBeenCalled();
    expect(result.current.state.authorizationReady).toBe(false);
    await act(() => result.current.cancelConnection());
    provider.request.mockResolvedValue('0xsigned');
    await act(() => result.current.connectMobile());
    expect(result.current.state.phase).toBe('authenticated');
    expect(result.current.state.authorizationReady).toBe(false);
  });

  it('reattaches the existing Mobile provider after login navigation without reconnecting or signing', async () => {
    const { adapter, provider } = setupAdapter();
    adapter.getConnectedProvider = () => provider;
    authMocks.getAuthSession.mockResolvedValue(authenticatedSession);
    const { result, unmount } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('authenticated'));
    expect(adapter.connect).not.toHaveBeenCalled();
    expect(provider.request).not.toHaveBeenCalled();
    expect(provider.listenerCount('accountsChanged')).toBe(1);
    expect(provider.listenerCount('chainChanged')).toBe(1);
    unmount();
    expect(provider.listenerCount('accountsChanged')).toBe(0);
    expect(provider.listenerCount('chainChanged')).toBe(0);
  });
  beforeEach(() => {
    Object.values(authMocks).forEach((mock) => mock.mockReset());
    authMocks.deleteAuthSession.mockResolvedValue(undefined);
    authMocks.getAuthSession.mockResolvedValue({ authenticated: false });
    authMocks.requestNonce.mockResolvedValue({
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      nonce: 'a'.repeat(32),
    });
    authMocks.verifySiweMessage.mockResolvedValue(authenticatedSession);
  });

  it('restores the TraceChain session without initializing or connecting the wallet', async () => {
    authMocks.getAuthSession.mockResolvedValue(authenticatedSession);
    const { adapter } = setupAdapter();
    const { result } = renderHook(() => useWalletAuthentication(adapter));

    await waitFor(() => expect(result.current.state.phase).toBe('authenticated'));

    expect(adapter.connect).not.toHaveBeenCalled();
    expect(result.current.state.address).toBe(getAddress(ACCOUNT));
  });

  it('continues a connected account through nonce, SIWE signing, and API verification', async () => {
    const { adapter, provider } = setupAdapter();
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));

    await act(() => result.current.connect());

    expect(authMocks.requestNonce).toHaveBeenCalledWith(getAddress(ACCOUNT));
    expect(provider.request).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'personal_sign' }),
    );
    expect(authMocks.verifySiweMessage).toHaveBeenCalledWith(
      expect.stringContaining('Sign in to TraceChain'),
      '0xsigned',
    );
    expect(result.current.state.phase).toBe('authenticated');
  });

  it('prevents repeated connect clicks from starting duplicate attempts', async () => {
    const { adapter } = setupAdapter();
    vi.mocked(adapter.connect).mockReturnValue(new Promise(() => undefined));
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));

    act(() => {
      void result.current.connect();
      void result.current.connect();
    });

    expect(adapter.connect).toHaveBeenCalledOnce();
    await act(() => result.current.cancelConnection());
    expect(result.current.state.phase).toBe('idle');
  });

  it('requests the official mobile transport when the QR alternative is selected', async () => {
    const { adapter } = setupAdapter();
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));

    await act(() => result.current.connectMobile());

    expect(adapter.connect).toHaveBeenCalledWith(expect.any(Object), 'mobile');
    expect(result.current.state.phase).toBe('authenticated');
  });

  it('requires the configured network before starting SIWE', async () => {
    const { adapter } = setupAdapter('0x1');
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));

    await act(() => result.current.connect());
    expect(result.current.state.phase).toBe('switch_required');
    expect(authMocks.requestNonce).not.toHaveBeenCalled();

    await act(() => result.current.switchToTargetNetwork());
    expect(adapter.switchToTargetNetwork).toHaveBeenCalledOnce();
    expect(result.current.state.phase).toBe('authenticated');
  });

  it('handles a rejected wallet connection', async () => {
    const { adapter } = setupAdapter();
    vi.mocked(adapter.connect).mockRejectedValueOnce(
      new WalletConnectionError('CONNECTION_REJECTED', 'Connection rejected.'),
    );
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));

    await act(() => result.current.connect());

    expect(result.current.state.phase).toBe('rejected');
    expect(result.current.state.message).toBe('Connection rejected.');
  });

  it('always exits connecting state after a connection timeout', async () => {
    const { adapter } = setupAdapter();
    vi.mocked(adapter.connect).mockRejectedValueOnce(
      new WalletConnectionError(
        'CONNECTION_TIMEOUT',
        'MetaMask did not respond in time. Cancel or try the connection again.',
      ),
    );
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));

    await act(() => result.current.connect());

    expect(result.current.state.phase).toBe('error');
    expect(result.current.state.message).toContain('try the connection again');
  });

  it('shows and cancels a pending desktop QR connection', async () => {
    const { adapter, provider } = setupAdapter();
    let finishConnection: ((value: WalletConnectionResult) => void) | undefined;
    vi.mocked(adapter.connect).mockImplementationOnce(
      (callbacks) =>
        new Promise((resolve) => {
          finishConnection = resolve;
          callbacks?.onMobileConnection?.('qr');
        }) as ReturnType<WalletConnectionAdapter['connect']>,
    );
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));

    act(() => void result.current.connect());
    await waitFor(() => expect(result.current.state.phase).toBe('mobile_connecting'));
    expect(result.current.state.mobileConnectionMode).toBe('qr');

    await act(() => result.current.cancelConnection());
    expect(adapter.disconnect).toHaveBeenCalledOnce();
    expect(result.current.state.phase).toBe('idle');

    finishConnection?.({ accounts: [ACCOUNT], chainId: TARGET_CHAIN_HEX, provider });
  });

  it('handles a rejected SIWE signature separately from wallet connection', async () => {
    const { adapter, provider } = setupAdapter();
    provider.request.mockRejectedValueOnce({ code: 4001 });
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));

    await act(() => result.current.connect());

    expect(result.current.state.phase).toBe('rejected');
    expect(result.current.state.message).toContain('login signature was rejected');
    expect(authMocks.verifySiweMessage).not.toHaveBeenCalled();
  });

  it('clears the authenticated session when the connected account changes', async () => {
    const { adapter, provider } = setupAdapter();
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    await act(() => result.current.connect());

    act(() => provider.emit('accountsChanged', [OTHER_ACCOUNT]));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));

    expect(authMocks.deleteAuthSession).toHaveBeenCalledOnce();
    expect(adapter.disconnect).toHaveBeenCalledOnce();
    expect(result.current.state.message).toContain('account changed');
  });

  it('clears the authenticated session when the wallet leaves the target network', async () => {
    const { adapter, provider } = setupAdapter();
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    await act(() => result.current.connect());

    act(() => provider.emit('chainChanged', '0x1'));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));

    expect(authMocks.deleteAuthSession).toHaveBeenCalledOnce();
    expect(adapter.disconnect).toHaveBeenCalledOnce();
    expect(result.current.state.message).toContain('network changed');
  });

  it('clears the authenticated session when the provider disconnects', async () => {
    const { adapter, provider } = setupAdapter();
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    await act(() => result.current.connect());

    act(() => provider.emit('disconnect'));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));

    expect(authMocks.deleteAuthSession).toHaveBeenCalledOnce();
    expect(result.current.state.message).toContain('Wallet disconnected');
  });

  it('keeps the authenticated session on transient provider disconnect when the same account remains connected', async () => {
    const { adapter, provider } = setupAdapter();
    provider.request.mockImplementation(({ method }: { method: string }) => {
      if (method === 'personal_sign') return Promise.resolve('0xsigned');
      if (method === 'eth_accounts') return Promise.resolve([ACCOUNT]);
      return Promise.resolve(null);
    });
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    await act(() => result.current.connect());

    await act(async () => {
      provider.emit('disconnect');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.state.phase).toBe('authenticated');
    expect(authMocks.deleteAuthSession).not.toHaveBeenCalled();
  });

  it('clears the authenticated session on provider disconnect when eth_accounts rejects', async () => {
    const { adapter, provider } = setupAdapter();
    provider.request.mockImplementation(({ method }: { method: string }) => {
      if (method === 'personal_sign') return Promise.resolve('0xsigned');
      if (method === 'eth_accounts') return Promise.reject(new Error('Provider unavailable'));
      return Promise.resolve(null);
    });
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    await act(() => result.current.connect());

    act(() => provider.emit('disconnect'));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));

    expect(authMocks.deleteAuthSession).toHaveBeenCalledOnce();
    expect(result.current.state.message).toContain('Wallet disconnected');
  });

  it('ignores numeric chainChanged events for the target network', async () => {
    const { adapter, provider } = setupAdapter();
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    await act(() => result.current.connect());

    act(() => provider.emit('chainChanged', Number(TARGET_CHAIN_HEX)));

    expect(result.current.state.phase).toBe('authenticated');
    expect(authMocks.deleteAuthSession).not.toHaveBeenCalled();
  });

  it('does not duplicate provider listeners when mounted in React StrictMode', async () => {
    const { adapter, provider } = setupAdapter();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(StrictMode, null, children);
    const { result } = renderHook(() => useWalletAuthentication(adapter), { wrapper });
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));

    await act(() => result.current.connect());

    expect(provider.listenerCount('accountsChanged')).toBe(1);
    expect(provider.listenerCount('chainChanged')).toBe(1);
    expect(provider.listenerCount('disconnect')).toBe(1);
  });

  it('removes provider listeners when the hook unmounts', async () => {
    const { adapter, provider } = setupAdapter();
    const { result, unmount } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    await act(() => result.current.connect());

    unmount();

    expect(provider.listenerCount('accountsChanged')).toBe(0);
    expect(provider.listenerCount('chainChanged')).toBe(0);
    expect(provider.listenerCount('disconnect')).toBe(0);
  });

  it('waits for deleteAuthSession before setting phase to idle and invalidates request scope', async () => {
    let resolveDelete: (() => void) | undefined;
    authMocks.deleteAuthSession.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const { adapter, provider } = setupAdapter();
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    await act(() => result.current.connect());
    const scopeBefore = authRequestScope();

    act(() => provider.emit('accountsChanged', [OTHER_ACCOUNT]));

    expect(authRequestScope()).not.toBe(scopeBefore);
    expect(result.current.state.phase).toBe('authenticated');

    await act(async () => {
      resolveDelete?.();
    });
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
  });

  it('rejects explicit logout when deleteAuthSession fails without transitioning to idle', async () => {
    authMocks.deleteAuthSession.mockRejectedValueOnce(new Error('Logout failed'));
    const { adapter } = setupAdapter();
    const { result } = renderHook(() => useWalletAuthentication(adapter));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    await act(() => result.current.connect());

    await expect(act(() => result.current.logout())).rejects.toThrow('Logout failed');
    expect(result.current.state.phase).toBe('authenticated');
  });
});
