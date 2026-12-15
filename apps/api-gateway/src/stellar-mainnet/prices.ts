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
 *
 * A ride in USDC is priced from this, so one reading never sets it alone: each
 * reading asks the route for 100 (10 when the market cannot take 100), and the
 * price is the middle of the last five readings of the past 15 minutes, taken
 * every minute (keepWarm). One order placed for a minute on a thin market moves
 * one reading, not the price; a ride in USDC waits for three readings.
 */

export interface MainnetPrices {
  usdPerXlm: number;
  ngnPerUsd: number;
  at: string;
  /** How many readings the middle is taken from (a ride in USDC needs 3). */
  readings: number;
}

const FRESH_MS = 60_000;
const KEEP_READINGS = 5;
const READINGS_FOR_MS = 15 * 60_000;
const PROBES = ['100', '10'];

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
/** A price is only believed inside a sane band. */
const saneUsdPerXlm = (v: number) => Number.isFinite(v) && v > 0.001 && v < 100;
// Naira to the dollar: about 1,450 in Dec 2026. A reading ten times off is someone's offer, not the market.
const saneNgnPerUsd = (v: number) => Number.isFinite(v) && v > 700 && v < 5_000;

export function createMainnetPrices(network: Pick<MainnetNetwork, 'strictSendPaths'>, now: () => number = Date.now) {
  let last: MainnetPrices | null = null;
  let inflight: Promise<MainnetPrices | null> | null = null;
  const readings: Array<{ usdPerXlm: number; ngnPerUsd: number; at: number }> = [];

  /** What `amount` of `from` gets in `to`, per unit: the largest probe the market answers. */
  async function per(from: (typeof COINS)[CoinCode], to: (typeof COINS)[CoinCode]): Promise<number> {
    for (const amount of PROBES) {
      const paths = await network.strictSendPaths(from, amount, to);
      if (paths[0]) return Number(paths[0].destinationAmount) / Number(amount);
    }
    return NaN;
  }

  async function refresh(): Promise<MainnetPrices | null> {
    try {
      const [usdPerXlm, ngnPerUsd] = await Promise.all([per(COINS.XLM, COINS.USDC), per(COINS.USDC, COINS.NGNC)]);
      if (!saneUsdPerXlm(usdPerXlm) || !saneNgnPerUsd(ngnPerUsd)) {
        throw new Error(`implausible prices ${usdPerXlm} USD/XLM, ${ngnPerUsd} NGN/USD`);
      }
      const at = now();
      readings.push({ usdPerXlm, ngnPerUsd, at });
      while (readings.length > KEEP_READINGS || (readings.length && at - readings[0].at > READINGS_FOR_MS)) readings.shift();
      last = {
        usdPerXlm: median(readings.map((r) => r.usdPerXlm)),
        ngnPerUsd: median(readings.map((r) => r.ngnPerUsd)),
        at: new Date(at).toISOString(),
        readings: readings.length,
      };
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
    /** A reading every minute in this process, used or not, so the middle is never one reading after a quiet spell. */
    keepWarm(everyMs = FRESH_MS): () => void {
      const timer = setInterval(() => { void this.current().catch(() => null); }, everyMs);
      timer.unref?.();
      return () => clearInterval(timer);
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
