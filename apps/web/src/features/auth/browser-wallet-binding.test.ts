// @vitest-environment jsdom
import { beforeEach, expect, it } from 'vitest';
import { bindBrowserWallet, browserWalletConflict } from './browser-wallet-binding';

const first = '0x1111111111111111111111111111111111111111';
const second = '0x2222222222222222222222222222222222222222';

beforeEach(() => window.localStorage.clear());

it('lets one browser use only the first wallet address in production', () => {
  expect(browserWalletConflict(first, true)).toBeUndefined();
  bindBrowserWallet(first, true);
  expect(browserWalletConflict(first.toUpperCase().replace('0X', '0x'), true)).toBeUndefined();
  expect(browserWalletConflict(second, true)).toMatch(/already used/);
  bindBrowserWallet(second, true);
  expect(browserWalletConflict(second, true)).toMatch(/already used/);
});

it('does not restrict by default or in development/test use', () => {
  bindBrowserWallet(first);
  expect(browserWalletConflict(second)).toBeUndefined();
  bindBrowserWallet(first, false);
  expect(browserWalletConflict(second, false)).toBeUndefined();
  expect(window.localStorage.getItem('tracechain.browserWallet')).toBeNull();
});
