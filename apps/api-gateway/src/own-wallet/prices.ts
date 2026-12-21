import type { RedisClient } from '../redis/client';
import type { FxSource } from './fx';

/**
 * Dollar prices of the chains' own coins (XLM, SOL, ETH), for showing worth and
 * the $3 first-deposit rule only; nothing is ever bought or sold at them.
 * CoinGecko's public price, asked at most every 5 minutes; a price outside a
 * sane band is not believed (then that coin shows no naira figure).
 */

type Fetch = typeof fetch;
export type NativeCoin = 'XLM' | 'SOL' | 'ETH';

export interface CoinPrices {
  usd(): Promise<Partial<Record<NativeCoin, number>>>;
}

const URL = 'https://api.coingecko.com/api/v3/simple/price?ids=stellar,solana,ethereum&vs_currencies=usd';
const IDS: Record<NativeCoin, string> = { XLM: 'stellar', SOL: 'solana', ETH: 'ethereum' };
const SANE: Record<NativeCoin, [number, number]> = { XLM: [0.01, 50], SOL: [1, 10_000], ETH: [50, 100_000] };
const FRESH_MS = 5 * 60_000;

export function createCoinPrices(opts: { fetch?: Fetch; now?: () => number } = {}): CoinPrices {
  const get = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  let last: { value: Partial<Record<NativeCoin, number>>; at: number } | null = null;
  return {
    async usd() {
      if (last && now() - last.at < FRESH_MS) return last.value;
      const value: Partial<Record<NativeCoin, number>> = {};
      try {
        const res = await get(URL, { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });
        const body = (res.ok ? await res.json() : null) as Record<string, { usd?: number }> | null;
        for (const coin of Object.keys(IDS) as NativeCoin[]) {
          const v = Number(body?.[IDS[coin]]?.usd);
          if (Number.isFinite(v) && v >= SANE[coin][0] && v <= SANE[coin][1]) value[coin] = v;
        }
      } catch (error) {
        console.warn('[own-wallet] coin prices failed', { error: error instanceof Error ? error.message : String(error) });
      }
      // A failed read is kept for a minute only, so the next try comes soon.
      last = { value, at: Object.keys(value).length ? now() : now() - FRESH_MS + 60_000 };
      return value;
    },
  };
}

/** Ride prices in USDC hold for 30 minutes, the same for every rider. */
export const USDC_RATE_WINDOW_MS = 30 * 60 * 1000;
const RATE_KEEP_MS = 2 * 3600 * 1000;
export type Rate = { ngnPerUsd: number; at: number };

export function createWindowRate(deps: { fx: FxSource; redis: RedisClient; now?: () => Date }) {
  const now = deps.now ?? (() => new Date());
  const read = async (k: string): Promise<Rate | null> => {
    const raw = await deps.redis.get(k).catch(() => null);
    if (!raw) return null;
    try {
      const r = JSON.parse(raw) as Rate;
      return Number.isFinite(r.ngnPerUsd) && r.ngnPerUsd > 0 ? r : null;
    } catch {
      return null;
    }
  };
  // Keys carry the source, so switching source (Quidax → Linq) never serves the old one's kept rate.
  const prefix = deps.fx.source ? `own-wallet:usdc-rate:${deps.fx.source}:` : 'own-wallet:usdc-rate:';
  const lastKey = `${prefix}last`;
  return async function windowRate(): Promise<Rate | null> {
    const t = now().getTime();
    const windowStart = Math.floor(t / USDC_RATE_WINDOW_MS) * USDC_RATE_WINDOW_MS;
    const key = `${prefix}${windowStart}`;
    const set = await read(key);
    if (set) return set;
    const ngnPerUsd = await deps.fx.ngnPerUsd().catch(() => null);
    if (ngnPerUsd) {
      const fresh: Rate = { ngnPerUsd, at: windowStart };
      if (await deps.redis.setIfNotExists(key, JSON.stringify(fresh), Math.ceil(RATE_KEEP_MS / 1000))) {
        await deps.redis.set(lastKey, JSON.stringify(fresh), Math.ceil(RATE_KEEP_MS / 1000)).catch(() => undefined);
      }
      return (await read(key)) ?? fresh;
    }
    const last = await read(lastKey);
    return last && t - last.at < RATE_KEEP_MS ? last : null;
  };
}
