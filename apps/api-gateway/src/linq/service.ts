import { prisma } from '@wheleers/db';
import { KYC_DAILY_LIMIT_NGN } from '../crypto-kyc/config';
import { linqAllowed, linqConfigFromEnv, type LinqConfig } from './config';
import { createOnramp, linqSignatureOk, onrampRate, onrampStatus, provisionCustomer, stageOf, stellarTakesUsdc, verifyCustomerNin } from './client';

/**
 * The Naira box on Receive (Timi, 21 Dec 2026): naira in, USDC on Stellar out, through Linq's B2B onramp.
 *
 * What a rider needs, in order (the app shows the first one missing):
 *   verify  our identity check (BVN + selfie, crypto-kyc) is VERIFIED
 *   email   an email on the account (Linq sends it to its payment provider)
 *   nin     Linq has checked the rider's NIN once (its own KYC; we never keep the NIN)
 *   wallet  a crypto wallet on mainnet (Linq has no testnet)
 *   usdc    USDC switched on in the Stellar wallet (USDC cannot land on Stellar without it)
 *   ready   type an amount; we take Linq's rate, Linq gives a bank account and an amount to pay
 *
 * Wheelers never holds the naira or the crypto: the rider pays Linq, Linq sends to the rider's own address.
 * Linq's webhook is never believed: it only makes us ask Linq ourselves. Limits: ₦75,000 a day (tier 1),
 * one unpaid order at a time.
 */

export type NairaStep = 'verify' | 'email' | 'nin' | 'wallet' | 'usdc' | 'ready';

export class LinqError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

export const LINQ_ERRORS = {
  NOT_AVAILABLE: 'Naira deposits are not available yet.',
  VERIFY_FIRST: 'Verify your identity first.',
  NEED_EMAIL: 'Add your email first.',
  NIN: 'Your NIN is 11 digits.',
  NIN_FAILED: "We couldn't confirm this NIN. Check it and try again.",
  NEED_NIN: 'Confirm your NIN first.',
  NEED_WALLET: 'Create your crypto wallet first.',
  NEED_USDC: 'Switch on USDC in your Stellar wallet first.',
  AMOUNT: 'Enter an amount.',
  AMOUNT_LOW: 'That amount is too small.',
  OVER_LIMIT: "That's over what you can add today.",
  ORDER_OPEN: 'Finish or wait out your last deposit first.',
  UNAVAILABLE: "We couldn't reach our partner. Try again in a few minutes.",
  WALLET_MISMATCH: "This phone's wallet isn't the one on your account.",
  NOT_FOUND: 'Not found.',
} as const;

/** What Linq adds to each order (its docs, 21 Dec 2026); the order itself says the real figure. */
export const LINQ_FEE_NGN = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const RATE_FRESH_MS = 60_000;
const CHECK_EVERY_MS = 10_000;

type User = { id: string; phone?: string | null; role?: string | null };

export interface LinqDeps {
  config?: LinqConfig | null;
  /** The crypto wallet's network: Linq is mainnet only. */
  walletNetwork?: 'test' | 'main' | null;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** NIN: 11 digits, spaces or dashes allowed in what was typed. */
export function cleanNin(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const text = String(raw);
  if (text.length > 40) return null;
  const digits = text.replace(/[\s-]/g, '');
  return /^\d{11}$/.test(digits) ? digits : null;
}

/** The phone as Linq's docs write it: 0 and ten digits. */
export function localPhone(phone: string | null | undefined): string {
  const d = (phone ?? '').replace(/\D/g, '');
  if (/^234\d{10}$/.test(d)) return `0${d.slice(3)}`;
  return d;
}

/** Where an order stands, as the app shows it. */
export function orderStep(status: string): 'pay' | 'received' | 'sending' | 'done' | 'expired' | 'failed' | 'refunding' | 'refunded' {
  const s = status.trim().toLowerCase();
  if (s === 'completed') return 'done';
  if (s === 'expired') return 'expired';
  if (s === 'failed') return 'failed';
  if (s === 'fiat refunded') return 'refunded';
  if (s.includes('refund')) return 'refunding';
  if (s === 'fiat received') return 'received';
  if (s.startsWith('processing') || s === 'crypto confirmed') return 'sending';
  return 'pay';
}

type OrderRow = Awaited<ReturnType<typeof prisma.linqOrder.findFirst>>;

function view(o: NonNullable<OrderRow>) {
  return {
    id: o.id,
    coin: o.coin,
    chain: o.chain,
    amountUsdc: o.amountCoin,
    amountNgn: o.amountNgn,
    feeNgn: o.feeNgn,
    rate: o.rate,
    bankName: o.bankName,
    accountNumber: o.accountNumber,
    accountName: o.accountName,
    expiresAt: o.expiresAt.toISOString(),
    /** Where the USDC goes: the app shows it and checks it is the wallet on this phone. */
    walletAddress: o.walletAddress,
    step: orderStep(o.status),
    createdAt: o.createdAt.toISOString(),
  };
}

export function createLinq(deps: LinqDeps = {}) {
  const config = deps.config === undefined ? linqConfigFromEnv() : deps.config;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date());
  const onMainnet = deps.walletNetwork === 'main';
  let cached: { rate: number; at: number } | null = null;

  const allowed = (user: User) => Boolean(config) && onMainnet && linqAllowed(config, user);

  async function rate(fresh = false): Promise<number | null> {
    if (!config) return null;
    if (!fresh && cached && now().getTime() - cached.at < RATE_FRESH_MS) return cached.rate;
    const a = await onrampRate(config, fetchImpl);
    if (!a.ok) return fresh ? null : cached?.rate ?? null;
    cached = { rate: a.data, at: now().getTime() };
    return a.data;
  }

  async function usedTodayNgn(userId: string): Promise<number> {
    const rows = await prisma.linqOrder.findMany({
      where: { userId, createdAt: { gte: new Date(now().getTime() - DAY_MS) }, stage: { in: ['OPEN', 'DONE'] } },
      select: { amountNgn: true },
    });
    return rows.reduce((s, r) => s + r.amountNgn, 0);
  }

  async function stellarAddress(userId: string): Promise<string | null> {
    const row = await prisma.cryptoAddress.findUnique({ where: { userId_chain_network: { userId, chain: 'stellar', network: 'main' } }, select: { address: true } });
    return row?.address ?? null;
  }

  /** The first thing missing, with what the step needs. */
  async function where(user: User): Promise<{ step: NairaStep; address: string | null }> {
    const [kyc, profile, address] = await Promise.all([
      prisma.cryptoKyc.findUnique({ where: { userId: user.id }, select: { status: true, linqVerifiedAt: true } }),
      prisma.user.findUnique({ where: { id: user.id }, select: { email: true } }),
      stellarAddress(user.id),
    ]);
    if (kyc?.status !== 'VERIFIED') return { step: 'verify', address };
    if (!profile?.email) return { step: 'email', address };
    if (!kyc.linqVerifiedAt) return { step: 'nin', address };
    if (!address) return { step: 'wallet', address };
    if ((await stellarTakesUsdc(config!, address, fetchImpl)) === false) return { step: 'usdc', address };
    return { step: 'ready', address };
  }

  async function openOrder(userId: string) {
    return prisma.linqOrder.findFirst({ where: { userId, stage: 'OPEN' }, orderBy: { createdAt: 'desc' } });
  }

  /** Asks Linq where an order is (never the webhook's word), and keeps what it says. */
  async function check(order: NonNullable<OrderRow>): Promise<NonNullable<OrderRow>> {
    if (!config || order.stage !== 'OPEN') return order;
    const a = await onrampStatus(config, order.userId, order.orderId, fetchImpl);
    if (!a.ok) {
      return prisma.linqOrder.update({ where: { id: order.id }, data: { lastCheckedAt: now() } });
    }
    return prisma.linqOrder.update({
      where: { id: order.id },
      data: { status: a.data.status, stage: stageOf(a.data.status), lastCheckedAt: now() },
    });
  }

  async function status(user: User) {
    if (!allowed(user)) return { enabled: false as const };
    const [{ step }, ngnPerUsd, used, open] = await Promise.all([where(user), rate(), usedTodayNgn(user.id), openOrder(user.id)]);
    let order = open;
    if (order && (!order.lastCheckedAt || now().getTime() - order.lastCheckedAt.getTime() > CHECK_EVERY_MS)) order = await check(order);
    return {
      enabled: true as const,
      step,
      coin: 'USDC' as const,
      chain: 'stellar' as const,
      rate: ngnPerUsd,
      feeNgn: LINQ_FEE_NGN,
      minUsdc: config!.minUsdc,
      dailyLimitNgn: KYC_DAILY_LIMIT_NGN,
      leftTodayNgn: Math.max(0, round2(KYC_DAILY_LIMIT_NGN - used)),
      order: order && order.stage === 'OPEN' ? view(order) : null,
    };
  }

  /** Linq's own check, once: we send the NIN to Linq and never keep it. */
  async function confirmNin(user: User, body: unknown) {
    if (!allowed(user)) throw new LinqError('NOT_AVAILABLE', LINQ_ERRORS.NOT_AVAILABLE, 403);
    const nin = cleanNin(isObject(body) ? body.nin : null);
    if (!nin) throw new LinqError('NIN', LINQ_ERRORS.NIN);
    const [kyc, profile] = await Promise.all([
      prisma.cryptoKyc.findUnique({ where: { userId: user.id }, select: { status: true, legalName: true, linqVerifiedAt: true } }),
      prisma.user.findUnique({ where: { id: user.id }, select: { email: true, phone: true, name: true } }),
    ]);
    if (kyc?.status !== 'VERIFIED') throw new LinqError('VERIFY_FIRST', LINQ_ERRORS.VERIFY_FIRST, 403);
    if (kyc.linqVerifiedAt) return status(user);
    if (!profile?.email) throw new LinqError('NEED_EMAIL', LINQ_ERRORS.NEED_EMAIL);
    const words = (kyc.legalName ?? profile.name ?? '').trim().split(/\s+/).filter(Boolean);
    const firstName = words[0] ?? '';
    const lastName = words.length > 1 ? words[words.length - 1]! : '';
    const made = await provisionCustomer(config!, { customerRef: user.id, firstName, lastName, email: profile.email, phone: localPhone(profile.phone) }, fetchImpl);
    if (!made.ok) {
      console.warn('[linq] customer', { userId: user.id, status: made.status, detail: made.detail });
      throw new LinqError('UNAVAILABLE', LINQ_ERRORS.UNAVAILABLE, 503);
    }
    if (!made.data.verified) {
      const checked = await verifyCustomerNin(config!, user.id, nin, fetchImpl);
      if (!checked.ok) {
        console.warn('[linq] nin', { userId: user.id, status: checked.status, detail: checked.detail });
        if (checked.status !== null && checked.status >= 400 && checked.status < 500 && checked.status !== 401 && checked.status !== 403 && checked.status !== 429) {
          throw new LinqError('NIN_FAILED', LINQ_ERRORS.NIN_FAILED);
        }
        throw new LinqError('UNAVAILABLE', LINQ_ERRORS.UNAVAILABLE, 503);
      }
      if (!checked.data.verified) throw new LinqError('NIN_FAILED', LINQ_ERRORS.NIN_FAILED);
    }
    await prisma.cryptoKyc.update({ where: { userId: user.id }, data: { linqVerifiedAt: now() } });
    return status(user);
  }

  /**
   * A deposit: Linq's fresh rate, Linq's bank account and amount, kept as Linq gave them.
   *
   * Audit 21 Dec 2026: (1) one rider's orders are made one at a time (a lock per rider held to the end), so two taps
   * at once can never both pass the one-open-order and daily-limit checks; (2) the phone sends the Stellar address
   * its own words make, and it must be the one kept for the account, so a login taken over and a wallet swapped on
   * the server can never receive the rider's deposit.
   */
  async function order(user: User, body: unknown) {
    if (!allowed(user)) throw new LinqError('NOT_AVAILABLE', LINQ_ERRORS.NOT_AVAILABLE, 403);
    const raw = isObject(body) ? Number(body.amountUsdc) : NaN;
    if (!Number.isFinite(raw) || raw <= 0) throw new LinqError('AMOUNT', LINQ_ERRORS.AMOUNT);
    const amountUsdc = round2(raw);
    if (amountUsdc < config!.minUsdc) throw new LinqError('AMOUNT_LOW', LINQ_ERRORS.AMOUNT_LOW);
    const phoneAddress = isObject(body) && typeof body.walletAddress === 'string' ? body.walletAddress.trim() : '';
    return prisma.$transaction(async (tx) => {
      // Held until this order is saved (or refused); a second order for the same rider waits here, then sees the first.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`linq-order:${user.id}`}))`;
      const { step, address } = await where(user);
      if (step !== 'ready' || !address) {
        const code = { verify: 'VERIFY_FIRST', email: 'NEED_EMAIL', nin: 'NEED_NIN', wallet: 'NEED_WALLET', usdc: 'NEED_USDC', ready: 'NEED_WALLET' }[step] as keyof typeof LINQ_ERRORS;
        throw new LinqError(code, LINQ_ERRORS[code], 403);
      }
      if (phoneAddress !== address) {
        console.warn('[linq] wallet on the phone is not the one kept', { userId: user.id, sent: Boolean(phoneAddress) });
        throw new LinqError('WALLET_MISMATCH', LINQ_ERRORS.WALLET_MISMATCH, 409);
      }
      const open = await openOrder(user.id);
      if (open) {
        // An unpaid order past its time no longer blocks a new one (we still follow it until Linq closes it).
        const o = await check(open);
        if (o.stage === 'OPEN' && (orderStep(o.status) !== 'pay' || o.expiresAt.getTime() > now().getTime())) {
          throw new LinqError('ORDER_OPEN', LINQ_ERRORS.ORDER_OPEN, 409);
        }
      }
      const ngnPerUsd = await rate(true);
      if (!ngnPerUsd) throw new LinqError('UNAVAILABLE', LINQ_ERRORS.UNAVAILABLE, 503);
      const estimate = amountUsdc * ngnPerUsd + LINQ_FEE_NGN;
      if (estimate > KYC_DAILY_LIMIT_NGN - (await usedTodayNgn(user.id))) throw new LinqError('OVER_LIMIT', LINQ_ERRORS.OVER_LIMIT);
      const made = await createOnramp(config!, { customerRef: user.id, amountUsdc, walletAddress: address, rate: ngnPerUsd }, fetchImpl);
      if (!made.ok) {
        console.warn('[linq] order', { userId: user.id, status: made.status, detail: made.detail });
        throw new LinqError('UNAVAILABLE', LINQ_ERRORS.UNAVAILABLE, 503);
      }
      const d = made.data;
      const row = await prisma.linqOrder.create({
        data: {
          userId: user.id,
          orderId: d.orderId,
          walletAddress: address,
          amountCoin: d.amountStableCoin,
          amountNgn: d.amountNgn,
          feeNgn: d.fee,
          rate: ngnPerUsd,
          bankName: d.bankName,
          accountNumber: d.accountNumber,
          accountName: d.accountName,
          expiresAt: d.expiresAt,
          status: d.status,
          stage: stageOf(d.status),
          lastCheckedAt: now(),
        },
      });
      return view(row);
    }, { maxWait: 20_000, timeout: 60_000 });
  }

  /** One of the rider's own orders, asked of Linq when it is still open. */
  async function orderNow(user: User, id: string) {
    if (!allowed(user)) throw new LinqError('NOT_AVAILABLE', LINQ_ERRORS.NOT_AVAILABLE, 403);
    const row = await prisma.linqOrder.findFirst({ where: { id, userId: user.id } });
    if (!row) throw new LinqError('NOT_FOUND', LINQ_ERRORS.NOT_FOUND, 404);
    const fresh = row.stage === 'OPEN' && (!row.lastCheckedAt || now().getTime() - row.lastCheckedAt.getTime() > CHECK_EVERY_MS) ? await check(row) : row;
    return view(fresh);
  }

  /**
   * Linq's webhook: signed with our webhook secret. Even signed, its body decides nothing: it only names an order
   * we then ask Linq about. Unknown orders and bad signatures move nothing.
   */
  function webhook(raw: Buffer, signature: unknown): { status: number; done: Promise<void> } {
    if (!config?.webhookSecret) return { status: 404, done: Promise.resolve() };
    if (!linqSignatureOk(raw, signature, config.webhookSecret)) return { status: 401, done: Promise.resolve() };
    let orderId: string | null = null;
    try {
      const body = JSON.parse(raw.toString('utf8')) as unknown;
      orderId = isObject(body) && typeof body.orderId === 'string' ? body.orderId.slice(0, 200) : null;
    } catch {
      orderId = null;
    }
    const done = (async () => {
      if (!orderId) return;
      const row = await prisma.linqOrder.findUnique({ where: { orderId } });
      if (row) await check(row);
    })().catch((error) => console.warn('[linq] webhook', { error: error instanceof Error ? error.message : String(error) }));
    return { status: 200, done };
  }

  /** Every minute on the leader: open orders nobody asked about lately. */
  async function runJobs() {
    if (!config) return;
    const stale = new Date(now().getTime() - 60_000);
    const rows = await prisma.linqOrder.findMany({
      where: { stage: 'OPEN', OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: stale } }] },
      orderBy: { lastCheckedAt: 'asc' },
      take: 25,
    });
    for (const row of rows) await check(row).catch((error) => console.warn('[linq] job', { orderId: row.orderId, error: error instanceof Error ? error.message : String(error) }));
  }

  return { config, allowed, status, confirmNin, order, orderNow, webhook, runJobs, rate };
}

export type Linq = ReturnType<typeof createLinq>;
