import { phoneKey } from '../own-wallet/config';

/**
 * Naira → crypto through Linq (plan memory/plans/2026-12-20-linq-crypto-kyc.md §10, Timi 21 Dec 2026).
 * The rider pays naira into an account Linq gives them; Linq sends USDC on Stellar to the rider's own address.
 * Linq runs on mainnet only, so this needs the crypto wallet on mainnet.
 *
 *   LINQ=off|testers|on          off (the default): no Naira box anywhere
 *   LINQ_TESTERS=<phones>        who sees it while "testers" (empty: CRYPTO_KYC_TESTERS, then the wallet's testers)
 *   LINQ_API_KEY                 the business key (X-API-Key)
 *   LINQ_WEBHOOK_SECRET          optional: signs Linq's webhooks; without it the job checks open orders every minute
 *   LINQ_BASE_URL                optional: Linq's API (the address in Linq's docs by default)
 *   LINQ_MIN_USDC                optional: the least a rider may buy, in USDC (1 by default)
 *
 * A wrong or missing setting turns it off and says so in the log; it never stops the gateway.
 */
export type LinqMode = 'testers' | 'on';

export interface LinqConfig {
  mode: LinqMode;
  testers: ReadonlySet<string>;
  apiKey: string;
  webhookSecret: string;
  baseUrl: string;
  minUsdc: number;
  timeoutMs: number;
}

export const LINQ_DEFAULT_BASE_URL = 'https://confidential-brianna-uselinq-52e2b233.koyeb.app';

export function linqConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LinqConfig | null {
  const raw = (env.LINQ ?? 'off').trim().toLowerCase();
  if (raw === 'off' || raw === '') return null;
  const off = (why: string) => {
    console.error(`[linq] off: ${why}`);
    return null;
  };
  if (raw !== 'testers' && raw !== 'on') return off(`LINQ=${raw} (use off, testers or on)`);
  const apiKey = (env.LINQ_API_KEY ?? '').trim();
  if (!apiKey) return off('LINQ_API_KEY is not set');
  const baseUrl = (env.LINQ_BASE_URL ?? '').trim().replace(/\/+$/, '') || LINQ_DEFAULT_BASE_URL;
  if (!/^https:\/\//.test(baseUrl)) return off('LINQ_BASE_URL must start with https://');
  const minRaw = (env.LINQ_MIN_USDC ?? '').trim();
  const minUsdc = minRaw ? Number(minRaw) : 1;
  if (!Number.isFinite(minUsdc) || minUsdc <= 0 || minUsdc > 1000) return off('LINQ_MIN_USDC must be a number above 0');
  const testersRaw = (env.LINQ_TESTERS ?? '').trim() || (env.CRYPTO_KYC_TESTERS ?? '').trim() || (env.CRYPTO_OWN_KEYS_TESTERS ?? '');
  return {
    mode: raw,
    testers: new Set(testersRaw.split(/[,\s]+/).filter(Boolean).map(phoneKey)),
    apiKey,
    webhookSecret: (env.LINQ_WEBHOOK_SECRET ?? '').trim(),
    baseUrl,
    minUsdc,
    timeoutMs: 15_000,
  };
}

/** Riders only (drivers see no crypto); while "testers", only the listed phones. */
export function linqAllowed(config: LinqConfig | null, user: { phone?: string | null; role?: string | null }): boolean {
  if (!config) return false;
  if (user.role === 'DRIVER') return false;
  if (config.mode === 'on') return true;
  return Boolean(user.phone && config.testers.has(phoneKey(user.phone)));
}
