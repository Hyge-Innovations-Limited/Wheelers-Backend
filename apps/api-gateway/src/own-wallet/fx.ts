/**
 * Naira per dollar as crypto apps price it (Timi, 19 Dec 2026: "use the
 * market rates these apps are using", ₦1,495 not the official ₦1,380): the
 * last USDT/NGN trade on Quidax, a Nigerian exchange. USDT and USDC both hold
 * $1, so this is the rate for USDC too.
 *
 * Only believed when it makes sense: inside the day's low and high, and
 * between 5% below and 35% above the official rate (CoinGecko's USDC/NGN).
 * Otherwise null, and prices show in naira only. One odd trade cannot set a
 * silly price. When the partner is in, its own quote replaces this.
 */

type Fetch = typeof fetch;

export interface FxSource {
  /** Naira per $1 now, or null when it can't be read or doesn't make sense. */
  ngnPerUsd(): Promise<number | null>;
  /** Where the rate comes from (e.g. "linq"); a kept rate is only ever read back from the same source. */
  source?: string;
}

const QUIDAX = 'https://app.quidax.io/api/v1/markets/tickers/usdtngn';
const OFFICIAL = 'https://api.coingecko.com/api/v3/simple/price?ids=usd-coin&vs_currencies=ngn';
const FRESH_MS = 60_000;
const OFFICIAL_FRESH_MS = 30 * 60_000;
// About 1,400 to 1,500 in Dec 2026; ten times off is a broken feed, not the market.
const sane = (v: number) => Number.isFinite(v) && v > 700 && v < 5_000;

export function createFx(opts: { fetch?: Fetch; now?: () => number; log?: (msg: string, data: object) => void } = {}): FxSource {
  const get = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((msg, data) => console.warn(msg, data));
  let last: { value: number | null; at: number } | null = null;
  let official: { value: number | null; at: number } | null = null;

  async function json(url: string): Promise<unknown> {
    const res = await get(url, { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    return res.json();
  }

  async function officialRate(): Promise<number | null> {
    if (official && now() - official.at < OFFICIAL_FRESH_MS) return official.value;
    let value: number | null = null;
    try {
      const j = (await json(OFFICIAL)) as { 'usd-coin'?: { ngn?: number } };
      const v = Number(j['usd-coin']?.ngn);
      value = sane(v) ? v : null;
    } catch (error) {
      log('[own-wallet] official rate failed', { error: error instanceof Error ? error.message : String(error) });
    }
    official = { value, at: now() };
    return value;
  }

  async function read(): Promise<number | null> {
    let t: { last?: string; low?: string; high?: string } | undefined;
    try {
      t = ((await json(QUIDAX)) as { data?: { ticker?: { last?: string; low?: string; high?: string } } }).data?.ticker;
    } catch (error) {
      log('[own-wallet] market rate failed', { error: error instanceof Error ? error.message : String(error) });
      return null;
    }
    const lastTrade = Number(t?.last);
    const low = Number(t?.low);
    const high = Number(t?.high);
    if (!sane(lastTrade)) return null;
    if (sane(low) && sane(high) && (lastTrade < low * 0.98 || lastTrade > high * 1.02)) {
      log('[own-wallet] market rate outside the day', { lastTrade, low, high });
      return null;
    }
    const ref = await officialRate();
    if (ref !== null && (lastTrade < ref * 0.95 || lastTrade > ref * 1.35)) {
      log('[own-wallet] market rate far from official', { lastTrade, official: ref });
      return null;
    }
    return Math.round(lastTrade * 100) / 100;
  }

  return {
    async ngnPerUsd() {
      if (last && now() - last.at < FRESH_MS) return last.value;
      const value = await read();
      last = { value, at: now() };
      return value;
    },
  };
}
