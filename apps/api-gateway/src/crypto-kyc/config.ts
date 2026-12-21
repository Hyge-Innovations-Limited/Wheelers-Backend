import { phoneKey } from '../own-wallet/config';

/**
 * The crypto identity check (plan: memory/plans/2026-12-20-linq-crypto-kyc.md, 21 Dec 2026). Riders only.
 * Prembly runs it as a workflow built in its dashboard: BVN (set by our server, the rider cannot change it),
 * live selfie, face match against the BVN photo, and the sanctions and PEP screen. Our server starts the
 * session, and only Prembly's own answer, fetched with our secret key, decides anything.
 *
 *   CRYPTO_KYC=off|testers|on          off (the default): nothing at all, and the wallet works as before
 *   CRYPTO_KYC_TESTERS=<phones>        who sees it while "testers" (empty: the crypto wallet's testers)
 *   PREMBLY_API_KEY                    the secret key (already set for the driver checks)
 *   PREMBLY_ORG_ID                     optional: the organisation ID, sent on the session lookup only when set
 *                                      (Prembly's API reference asks for the secret key alone; the dashboard does not show it)
 *   PREMBLY_KYC_WORKFLOW_ID            the workflow above
 *   PREMBLY_PUBLIC_KEYS                the public keys (test_pk_..., live_pk_...), comma-separated: Prembly signs its
 *                                      webhooks with them. A matching signature only says the body was not changed;
 *                                      anyone with a public key can sign, so the webhook never decides anything.
 *   PREMBLY_WEBHOOK_TOKEN              a long random word in the webhook's address (Prembly's advice); 32+ characters
 *   CRYPTO_KYC_REVIEW_EMAILS           who is emailed when a check needs a person (Timi and Ike, D5)
 *   CRYPTO_KYC_REVIEW_BELOW            optional: a face score under this goes to a person, even when Prembly passed it
 *
 * A wrong or missing setting turns the check off and says so in the log; it never stops the gateway.
 */
export type CryptoKycMode = 'testers' | 'on';

export interface CryptoKycConfig {
  mode: CryptoKycMode;
  testers: ReadonlySet<string>;
  apiKey: string;
  /** Empty when not set: the lookup then sends no x-organisation-id header. */
  orgId: string;
  workflowId: string;
  publicKeys: string[];
  webhookToken: string;
  baseUrl: string;
  reviewEmails: string[];
  reviewBelow: number | null;
  /** Where Prembly sends the rider when the check ends (the app closes the page there). */
  doneUrl: string;
  timeoutMs: number;
}

export const KYC_ATTEMPTS_PER_DAY = 3;
/** Crypto moves a verified rider may make a day, all together (Timi, 20 Dec 2026). */
export const KYC_DAILY_LIMIT_NGN = 75_000;

export function cryptoKycConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CryptoKycConfig | null {
  const raw = (env.CRYPTO_KYC ?? 'off').trim().toLowerCase();
  if (raw === 'off' || raw === '') return null;
  const off = (why: string) => {
    console.error(`[crypto-kyc] off: ${why}`);
    return null;
  };
  if (raw !== 'testers' && raw !== 'on') return off(`CRYPTO_KYC=${raw} (use off, testers or on)`);
  const need = (name: string): string | null => {
    const value = (env[name] ?? '').trim();
    return value || null;
  };
  const apiKey = need('PREMBLY_API_KEY');
  if (!apiKey) return off('PREMBLY_API_KEY is not set');
  const orgId = need('PREMBLY_ORG_ID') ?? '';
  const workflowId = need('PREMBLY_KYC_WORKFLOW_ID');
  if (!workflowId) return off('PREMBLY_KYC_WORKFLOW_ID is not set');
  const publicKeys = (env.PREMBLY_PUBLIC_KEYS ?? '').split(/[,\s]+/).map((k) => k.trim()).filter(Boolean);
  if (!publicKeys.length) return off('PREMBLY_PUBLIC_KEYS is not set');
  if (publicKeys.some((k) => !/^(test|live)_pk_/.test(k))) return off('PREMBLY_PUBLIC_KEYS must be public keys (test_pk_... or live_pk_...), never the secret key');
  const webhookToken = need('PREMBLY_WEBHOOK_TOKEN');
  if (!webhookToken || webhookToken.length < 32 || !/^[A-Za-z0-9_-]+$/.test(webhookToken)) return off('PREMBLY_WEBHOOK_TOKEN must be 32+ letters, digits, - or _');
  const below = (env.CRYPTO_KYC_REVIEW_BELOW ?? '').trim();
  const reviewBelow = below ? Number(below) : null;
  if (reviewBelow !== null && (!Number.isFinite(reviewBelow) || reviewBelow < 0 || reviewBelow > 100)) return off('CRYPTO_KYC_REVIEW_BELOW must be a number from 0 to 100');
  const testersRaw = (env.CRYPTO_KYC_TESTERS ?? '').trim() || (env.CRYPTO_OWN_KEYS_TESTERS ?? '');
  const appBase = (env.APP_BASE_URL ?? 'https://app.wheelersng.com').trim().replace(/\/+$/, '');
  return {
    mode: raw,
    testers: new Set(testersRaw.split(/[,\s]+/).filter(Boolean).map(phoneKey)),
    apiKey,
    orgId,
    workflowId,
    publicKeys,
    webhookToken,
    baseUrl: (env.PREMBLY_BASE_URL?.trim() || 'https://api.prembly.com').replace(/\/+$/, ''),
    reviewEmails: (env.CRYPTO_KYC_REVIEW_EMAILS ?? '').split(/[,\s]+/).map((e) => e.trim()).filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)),
    reviewBelow,
    doneUrl: `${appBase}/crypto-kyc/done`,
    timeoutMs: 20_000,
  };
}

/** Whether this rider is in: everyone when "on", the named phones when "testers". */
export function kycAllowed(config: CryptoKycConfig | null, user: { phone?: string | null; role?: string | null }): boolean {
  if (!config) return false;
  // Drivers see no crypto (Timi, 19 Dec 2026); a rider who also drives (BOTH) is still a rider.
  if (user.role === 'DRIVER') return false;
  if (config.mode === 'on') return true;
  return Boolean(user.phone && config.testers.has(phoneKey(user.phone)));
}
