const STORAGE_KEY = 'tracechain.browserWallet';

// Opt-in only: browser-wallet locking requires `VITE_ENFORCE_BROWSER_WALLET=true` in production
// builds so demo/test environments can switch MetaMask accounts freely by default.
const enforced = () =>
  import.meta.env.MODE === 'production' &&
  import.meta.env.VITE_ENFORCE_BROWSER_WALLET === 'true';

const stored = () => {
  try {
    return window.localStorage.getItem(STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
};

/**
 * In production one browser stays with one wallet address, so one person cannot register or sign in
 * with many accounts of the same MetaMask here. This is a browser-side guard only: another browser
 * or device is a different binding, and the registry still enforces one registration per address.
 */
export function browserWalletConflict(address: string, enforce = enforced()) {
  const bound = stored();
  if (!enforce || !bound || bound.toLowerCase() === address.toLowerCase()) return undefined;
  return `This browser is already used with ${bound.slice(0, 6)}…${bound.slice(-4)}. Switch to that account in MetaMask, or use a different browser or device for another company.`;
}

export function bindBrowserWallet(address: string, enforce = enforced()) {
  if (!enforce || stored()) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, address);
  } catch {
    // Storage blocked: the guard simply does not bind.
  }
}
