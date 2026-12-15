import type { MainnetWallet } from './service';

/**
 * The one mainnet wallet of this gateway, for the ride paths (the accept, the trip's end, a cancel)
 * that are far from where it is built. Null while STELLAR_MAINNET is off: those paths do nothing new.
 */
let current: MainnetWallet | null = null;

export function setMainnetWallet(wallet: MainnetWallet | null): void {
  current = wallet;
}

export function mainnetWallet(): MainnetWallet | null {
  return current;
}
