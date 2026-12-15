import { COINS, type CoinCode } from './config';
import type { MainnetNetwork } from './network';

/**
 * Market prices, from what Stellar's market actually gives (its best route,
 * the same one a swap takes): 10 XLM in USDC, and 10 USDC in NGNC. Not the
 * middle of one order book: the direct USDC/NGNC book is thin and sits far
 * from what a swap gets (15 Dec 2026: ₦1,110 there, ₦1,447 by the route).
 * Only for showing worth and counting the daily limit; a swap goes at what
 * the market gives then, checked by Stellar against its minimum. Asked again
 * after a minute.
 */

export interface MainnetPrices {
  usdPerXlm: number;
  ngnPerUsd: number;
  at: string;
}

const FRESH_MS = 60_000;
/** A price is only believed inside a sane band. */
const saneUsdPerXlm = (v: number) => Number.isFinite(v) && v > 0.001 && v < 100;
const saneNgnPerUsd = (v: number) => Number.isFinite(v) && v > 100 && v < 100_000;

export function createMainnetPrices(network: Pick<MainnetNetwork, 'strictSendPaths'>, now: () => number = Date.now) {
  let last: MainnetPrices | null = null;
  let inflight: Promise<MainnetPrices | null> | null = null;

  async function refresh(): Promise<MainnetPrices | null> {
    try {
      const [xlmPaths, usdcPaths] = await Promise.all([
        network.strictSendPaths(COINS.XLM, '10', COINS.USDC),
        network.strictSendPaths(COINS.USDC, '10', COINS.NGNC),
      ]);
      const usdPerXlm = xlmPaths[0] ? Number(xlmPaths[0].destinationAmount) / 10 : NaN;
      const ngnPerUsd = usdcPaths[0] ? Number(usdcPaths[0].destinationAmount) / 10 : NaN;
      if (!saneUsdPerXlm(usdPerXlm) || !saneNgnPerUsd(ngnPerUsd)) {
        throw new Error(`implausible prices ${usdPerXlm} USD/XLM, ${ngnPerUsd} NGN/USD`);
      }
      last = { usdPerXlm, ngnPerUsd, at: new Date(now()).toISOString() };
      return last;
    } catch (error) {
      console.warn('[stellar-mainnet] prices failed', { error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  return {
    /** The prices now, or the last ones for up to an hour, or null. */
    async current(): Promise<MainnetPrices | null> {
      const age = last ? now() - Date.parse(last.at) : Infinity;
      if (last && age < FRESH_MS) return last;
      inflight ??= refresh().finally(() => { inflight = null; });
      const fresh = await inflight;
      if (fresh) return fresh;
      return last && age < 60 * 60_000 ? last : null;
    },
  };
}

export type MainnetPriceProvider = ReturnType<typeof createMainnetPrices>;

export function usdOf(coin: CoinCode, amount: number, p: MainnetPrices): number {
  if (coin === 'USDC') return amount;
  if (coin === 'XLM') return amount * p.usdPerXlm;
  return amount / p.ngnPerUsd;
}

export function ngnOf(coin: CoinCode, amount: number, p: MainnetPrices): number {
  if (coin === 'NGNC') return amount;
  return usdOf(coin, amount, p) * p.ngnPerUsd;
}
