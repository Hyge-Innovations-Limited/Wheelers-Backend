import type { PaymentBank, PaymentsClient } from '@wheleers/payments';
import type { RedisClient } from '../redis/client';

/**
 * How old the kept list may be before it is fetched again. The fetch happens behind the request that noticed:
 * that request is answered from the kept list at once.
 */
const BANKS_FRESH_MS = 6 * 60 * 60 * 1000;
/** How long a list is kept. Long, so nobody waits on Paystack for a list that rarely changes. */
const BANKS_KEEP_SECONDS = 30 * 24 * 60 * 60;

/**
 * Versioned on purpose. The previous provider cached its own bank ids under a
 * different key; a new key means an app can never be handed an id the current
 * provider does not understand.
 */
// v2: the full list (v1 held only the first 100 banks).
export const BANKS_CACHE_KEY = 'payments:banks:v2:NG';

/** One fetch at a time in this process: everyone asking meanwhile shares it. */
let fetching: Promise<PaymentBank[]> | null = null;

function fetchAndKeep(paymentsClient: PaymentsClient, redisClient?: RedisClient | null): Promise<PaymentBank[]> {
  fetching ??= (async () => {
    const banks = await paymentsClient.listBanks();
    if (redisClient && banks.length > 0) {
      await redisClient
        .set(BANKS_CACHE_KEY, JSON.stringify({ banks, at: Date.now() }), BANKS_KEEP_SECONDS)
        .catch(() => undefined);
    }
    return banks;
  })().finally(() => {
    fetching = null;
  });
  return fetching;
}

/**
 * Nigerian banks that can receive a transfer, kept in Redis since the list rarely changes.
 *
 * The wallet screen asks for this on every open (to name the bank of the last payout account), and Paystack's list
 * is several pages: 6 Dec 2026, the Health page showed the wallet waiting 291 ms on Paystack per open, two calls
 * each, because with few people the six-hour copy had usually run out. So a kept list is always what is answered
 * with; one older than six hours is fetched again behind that answer. Only a server with no list at all waits.
 */
export async function getBanks(
  paymentsClient: PaymentsClient,
  redisClient?: RedisClient | null,
): Promise<PaymentBank[]> {
  if (redisClient) {
    const cached = await redisClient.get(BANKS_CACHE_KEY).catch(() => null);
    if (cached) {
      try {
        // `at` is missing on a copy kept before 6 Dec 2026: old enough to fetch again.
        const parsed = JSON.parse(cached) as { banks?: PaymentBank[]; at?: number };
        if (Array.isArray(parsed.banks) && parsed.banks.length > 0) {
          const fresh = typeof parsed.at === 'number' && Date.now() - parsed.at < BANKS_FRESH_MS;
          // A failed fetch changes nothing: the kept list stays, and the next ask tries again.
          if (!fresh) void fetchAndKeep(paymentsClient, redisClient).catch(() => undefined);
          return parsed.banks;
        }
      } catch {
        // fall through to the provider
      }
    }
  }

  return fetchAndKeep(paymentsClient, redisClient);
}
