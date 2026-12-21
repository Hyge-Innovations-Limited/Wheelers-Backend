import { createHmac, timingSafeEqual } from 'node:crypto';
import type { LinqConfig } from './config';

/**
 * Linq's API as its docs say on 21 Dec 2026 (plan §10). Every call has a time limit; creates are never retried.
 *   GET  /onramprate                         public: NGN per USD for buying (a bare number)
 *   POST /b2b/customers                      once per rider: customerRef, name, email (real), phone
 *   POST /b2b/customers/kyc                  { customerRef, nin } → verified at once (Smile ID)
 *   GET  /b2b/stellar/trustline?address=     can this Stellar address take USDC
 *   POST /b2b/onramp                         the order: Linq's bank account, amount and expiry
 *   GET  /b2b/onramp/status?customerRef=&orderId=
 * Webhooks: X-Linq-Signature = "sha256=" + hex HMAC-SHA256 of the raw body with the webhook secret.
 */

export type LinqAnswer<T> = { ok: true; data: T } | { ok: false; status: number | null; detail: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null);

async function call(config: LinqConfig, path: string, init: { method: 'GET' | 'POST'; body?: unknown; auth?: boolean }, fetchImpl: typeof fetch): Promise<LinqAnswer<unknown>> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (init.auth !== false) headers['x-api-key'] = config.apiKey;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetchImpl(`${config.baseUrl}${path}`, {
      method: init.method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return { ok: false, status: null, detail: timedOut ? 'No answer from Linq in time.' : 'Could not reach Linq.' };
  }
  const text = await res.text().catch(() => '');
  let raw: unknown = null;
  try {
    raw = text ? JSON.parse(text) : null;
  } catch {
    raw = null;
  }
  if (!res.ok) {
    const message = isObject(raw) ? str(raw.message) ?? str(raw.error) : null;
    // A long number in Linq's words (a NIN, an account) never reaches our logs.
    return { ok: false, status: res.status, detail: (message ?? `Linq answered ${res.status}.`).replace(/\d{7,}/g, '[number]').slice(0, 300) };
  }
  return { ok: true, data: raw };
}

/** NGN per USD for buying (USDC is NGN per USDC). Linq's endpoint returns a bare number. */
export async function onrampRate(config: LinqConfig, fetchImpl: typeof fetch = fetch): Promise<LinqAnswer<number>> {
  const a = await call(config, '/onramprate', { method: 'GET', auth: false }, fetchImpl);
  if (!a.ok) return a;
  const rate = num(isObject(a.data) ? a.data.rate : a.data);
  if (rate === null || rate < 100 || rate > 100_000) return { ok: false, status: null, detail: 'Linq gave no usable rate.' };
  return { ok: true, data: rate };
}

export async function provisionCustomer(
  config: LinqConfig,
  customer: { customerRef: string; firstName: string; lastName: string; email: string; phone: string },
  fetchImpl: typeof fetch = fetch,
): Promise<LinqAnswer<{ verified: boolean }>> {
  const a = await call(config, '/b2b/customers', { method: 'POST', body: customer }, fetchImpl);
  if (!a.ok) return a;
  return { ok: true, data: { verified: isObject(a.data) && a.data.verified === true } };
}

export async function verifyCustomerNin(config: LinqConfig, customerRef: string, nin: string, fetchImpl: typeof fetch = fetch): Promise<LinqAnswer<{ verified: boolean }>> {
  const a = await call(config, '/b2b/customers/kyc', { method: 'POST', body: { customerRef, nin } }, fetchImpl);
  if (!a.ok) return a;
  const d = isObject(a.data) ? a.data : {};
  return { ok: true, data: { verified: d.verified === true || str(d.status)?.toLowerCase() === 'verified' } };
}

/** true / false, or null when Linq could not tell (Stellar unreachable: do not refuse on that). */
export async function stellarTakesUsdc(config: LinqConfig, address: string, fetchImpl: typeof fetch = fetch): Promise<boolean | null> {
  const a = await call(config, `/b2b/stellar/trustline?address=${encodeURIComponent(address)}`, { method: 'GET' }, fetchImpl);
  if (!a.ok) return a.status === 400 ? false : null;
  return isObject(a.data) && typeof a.data.trustsUSDC === 'boolean' ? a.data.trustsUSDC : null;
}

export interface LinqOnrampOrder {
  orderId: string;
  accountNumber: string;
  bankName: string;
  accountName: string;
  amountNgn: number;
  amountStableCoin: number;
  fee: number;
  expiresAt: Date;
  status: string;
}

export async function createOnramp(
  config: LinqConfig,
  order: { customerRef: string; coin: 'USDC' | 'XLM'; amount: number; walletAddress: string; rate: number },
  fetchImpl: typeof fetch = fetch,
): Promise<LinqAnswer<LinqOnrampOrder>> {
  // Linq's coin switch: { stellar: true } is USDC on Stellar, { xlm: true } is XLM; the amount goes in amountStableCoin for both.
  const a = await call(config, '/b2b/onramp', {
    method: 'POST',
    body: { customerRef: order.customerRef, amountStableCoin: order.amount, currency: 'NGN', walletAddress: order.walletAddress, rate: order.rate, coin: order.coin === 'XLM' ? { xlm: true } : { stellar: true } },
  }, fetchImpl);
  if (!a.ok) return a;
  const d = isObject(a.data) ? a.data : {};
  const orderId = str(d.orderId);
  const accountNumber = str(d.accountNumber);
  const bankName = str(d.bankName);
  const amountNgn = num(d.amountNgn);
  const expires = str(d.expiresAt) ? new Date(str(d.expiresAt)!) : null;
  if (!orderId || !accountNumber || !/^\d{10}$/.test(accountNumber) || !bankName || amountNgn === null || amountNgn <= 0 || !expires || Number.isNaN(expires.getTime())) {
    return { ok: false, status: null, detail: 'Linq gave an order we could not read.' };
  }
  // If Linq says where the coins go, it must be the address we sent.
  const echoed = str(d.walletAddress);
  if (echoed && echoed !== order.walletAddress) return { ok: false, status: null, detail: 'Linq named another wallet for the order.' };
  return {
    ok: true,
    data: {
      orderId,
      accountNumber,
      bankName,
      accountName: str(d.accountName) ?? 'Linq',
      amountNgn,
      amountStableCoin: num(d.amountStableCoin) ?? order.amount,
      fee: num(d.fee) ?? 0,
      expiresAt: expires,
      status: str(d.status) ?? 'awaiting payment',
    },
  };
}

export async function onrampStatus(config: LinqConfig, customerRef: string, orderId: string, fetchImpl: typeof fetch = fetch): Promise<LinqAnswer<{ status: string; amountNgn: number | null; amount: number | null }>> {
  const q = new URLSearchParams({ customerRef, orderId });
  const a = await call(config, `/b2b/onramp/status?${q}`, { method: 'GET' }, fetchImpl);
  if (!a.ok) return a;
  const d = isObject(a.data) ? a.data : {};
  if (str(d.orderId) && str(d.orderId) !== orderId) return { ok: false, status: null, detail: 'Linq answered about another order.' };
  const status = str(d.status);
  if (!status) return { ok: false, status: null, detail: 'Linq gave no status.' };
  return { ok: true, data: { status, amountNgn: num(d.amountNgn), amount: num(d.amount) } };
}

export function linqSignatureOk(raw: Buffer, header: unknown, secret: string): boolean {
  if (!secret || typeof header !== 'string' || !header) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`);
  const given = Buffer.from(header.trim());
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Our stage from Linq's status: OPEN until it ends one way or the other. */
export function stageOf(status: string): 'OPEN' | 'DONE' | 'ENDED' {
  const s = status.trim().toLowerCase();
  if (s === 'completed') return 'DONE';
  if (s === 'failed' || s === 'expired' || s === 'fiat refunded') return 'ENDED';
  return 'OPEN';
}
