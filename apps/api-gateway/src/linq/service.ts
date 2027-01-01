import { randomUUID } from 'node:crypto';
import { prisma } from '@wheleers/db';
import { KYC_DAILY_LIMIT_NGN } from '../crypto-kyc/config';
import { linqAllowed, linqConfigFromEnv, type LinqConfig } from './config';
import { createCashout } from './cashout';
import { createOnramp, linqSignatureOk, onrampRate, onrampStatus, provisionCustomer, stageOf, stellarTakesUsdc, verifyCustomerNin } from './client';

/**
 * The Naira box on Receive (Timi, 21 Dec 2026): naira in, USDC or XLM on Stellar out, through Linq's B2B onramp
 * (Linq delivers on Stellar only).
 *
 * What a rider needs, in order (the app shows the first one missing):
 *   verify  our identity check (BVN + NIN + selfie, crypto-kyc) is VERIFIED
 *   email   an email on the account (Linq sends it to its payment provider)
 *   nin     Linq has the rider's NIN. Since 21 Dec it is handed over from the identity check (handOverNin), so this
 *           only shows for a rider verified before that, or when the hand-over failed; we never keep the NIN
 *   wallet  a crypto wallet on mainnet (Linq has no testnet)
 *   ready   pick USDC or XLM, type naira; we take Linq's rate, Linq gives a bank account and the naira to pay
 * The Stellar account itself (`stellar`): USDC needs it started and USDC switched on (the app switches it on in the
 * same tap); XLM needs it started. Neither can land on a Stellar account that has never had 1 XLM.
 *
 * Wheelers never holds the naira or the crypto: the rider pays Linq, Linq sends to the rider's own address.
 * Linq's webhook is never believed: it only makes us ask Linq ourselves. Limits: ₦75,000 a day (tier 1),
 * one unpaid order at a time.
 */

export type NairaStep = 'verify' | 'email' | 'nin' | 'wallet' | 'ready';
export type NairaCoin = 'USDC' | 'XLM';
export const NAIRA_COINS: readonly NairaCoin[] = ['USDC', 'XLM'];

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
  NEED_START: 'Your Stellar wallet starts when 1 XLM arrives.',
  COIN: 'Pick USDC or XLM.',
  AMOUNT: 'Enter an amount.',
  AMOUNT_LOW: 'That amount is too small.',
  OVER_LIMIT: "That's over what you can add today.",
  ORDER_OPEN: 'Finish or wait out your last deposit first.',
  UNAVAILABLE: "We couldn't reach our partner. Try again in a few minutes.",
  WALLET_MISMATCH: "This phone's wallet isn't the one on your account.",
  NOT_FOUND: 'Not found.',
  QUOTE_EXPIRED: 'That price ran out. Here is a new one.',
  RATE_CHANGED: 'The price just changed. Check the new one.',
  NOTHING_TO_FINISH: 'Nothing to finish.',
  FINISH_STEP: "That step doesn't match. Try again.",
  FINISH_PENDING: 'Still on its way. Try again in a moment.',
} as const;

/** Receive naira v2 (Timi, 21 Dec 2026, plan memory/plans/2026-12-21-naira-deposit-v2.md). */
export type NairaRoute = 'PLAIN' | 'DIRECT' | 'OPEN';
/** How long a shown price holds, and the grace after it for a tap already on its way. */
export const QUOTE_HOLD_MS = 60_000;
const QUOTE_GRACE_MS = 30_000;
/** Linq's rate may move this much between the price shown and the order; more and the rider sees the new price. */
export const RATE_MOVE_LIMIT = 0.005;
/** A never-started wallet keeps this much XLM after the swap: 1 to exist, 0.5 for USDC, 0.1 for fees. */
export const OPEN_KEEP_XLM = 1.6;
/** A never-started wallet asking for XLM keeps 1 XLM to exist and 0.1 for fees on top of what it gets. */
export const XLM_START_KEEP = 1.1;
const STROOPS = 10_000_000;
const ceil2 = (n: number) => Math.ceil(n * 100 - 1e-9) / 100;
const floor2 = (n: number) => Math.floor(n * 100 + 1e-9) / 100;
const floor7 = (n: number) => Math.floor(n * STROOPS + 1e-6) / STROOPS;

export interface NairaQuote {
  id: string;
  userId: string;
  /** What the rider is shown and gets. */
  coin: NairaCoin;
  get: number;
  route: Exclude<NairaRoute, 'PLAIN'>;
  /** What Linq is asked to send, and at what naira price per coin. */
  deliverCoin: NairaCoin;
  deliverAmount: number;
  linqRate: number;
  /** The one price shown: deliverAmount × linqRate + Linq's fee. */
  payNgn: number;
  marginAmount: number;
  at: number;
}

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
  /** The rider's Stellar account as the chain has it; null when it could not be read. */
  stellarAccount?: (address: string) => Promise<{ started: boolean; usdcOn: boolean } | null>;
  /** XLM in dollars (own-wallet's CoinGecko price), for Linq's XLM rate; null when there is none. */
  xlmUsd?: () => Promise<number | null>;
  /** XLM it takes on Stellar's exchange right now to buy this much USDC (Horizon's strict-receive paths). */
  xlmForUsdc?: (usdc: number) => Promise<number | null>;
  /** Balances for the finishing steps, in whole coins; null when they could not be read. */
  stellarBalances?: (address: string) => Promise<{ started: boolean; usdcOn: boolean; spendableXlm: number; usdc: number } | null>;
  /** Where shown prices are kept for the minute they hold (Redis). */
  quotes?: { get(key: string): Promise<string | null>; set(key: string, value: string, ttlSeconds: number): Promise<void> };
  /** Timi and Ike: a rider was left short and needs covering. Never throws. */
  alert?: (note: { title: string; body: string }) => void;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const round2 = (n: number) => Math.round(n * 100) / 100;
/** Coins for a naira amount, rounded down to the cent: the rider never pays for more than arrives. */
export function coinsForNaira(amountNgn: number, ngnPerCoin: number, feeNgn: number): number {
  if (!(amountNgn > feeNgn) || !(ngnPerCoin > 0)) return 0;
  return Math.floor(((amountNgn - feeNgn) / ngnPerCoin) * 100 + 1e-9) / 100;
}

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
    /** Old app builds read amountUsdc; it is the coin amount, whichever coin. */
    amountUsdc: o.amountCoin,
    amountCoin: o.amountCoin,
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
    route: o.route,
    /** What the rider was shown and gets (v2); older orders: what Linq sent. */
    getCoin: o.getCoin ?? o.coin,
    getAmount: o.getAmount ?? o.amountCoin,
    finishState: o.finishState,
  };
}

export function createLinq(deps: LinqDeps = {}) {
  const config = deps.config === undefined ? linqConfigFromEnv() : deps.config;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date());
  const onMainnet = deps.walletNetwork === 'main';
  let cached: { rate: number; at: number } | null = null;

  const allowed = (user: User) => Boolean(config) && onMainnet && linqAllowed(config, user);
  /** Crypto → naira (Swap into the wallet, Withdraw to a bank; 1 Jan 2027): its own switch, LINQ_CASHOUT. */
  const cashout = createCashout({ config, onMainnet, fetchImpl, now, xlmUsd: deps.xlmUsd });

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

  /** NGN per coin: USDC is Linq's rate as it is; XLM is that times XLM's dollar price (Linq's docs). */
  async function ngnPer(coin: NairaCoin, fresh = false): Promise<number | null> {
    const usd = await rate(fresh);
    if (!usd) return null;
    if (coin === 'USDC') return usd;
    const xlm = deps.xlmUsd ? await deps.xlmUsd().catch(() => null) : null;
    return xlm && xlm > 0 ? round2(usd * xlm) : null;
  }

  /** Started and USDC on, as the chain says; Linq's own trustline answer decides USDC when we cannot read it. */
  async function stellarState(address: string | null): Promise<{ started: boolean | null; usdcOn: boolean | null }> {
    if (!address) return { started: null, usdcOn: null };
    const chain = deps.stellarAccount ? await deps.stellarAccount(address).catch(() => null) : null;
    if (chain) return chain;
    const usdcOn = await stellarTakesUsdc(config!, address, fetchImpl);
    return { started: usdcOn === true ? true : null, usdcOn };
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
    return { step: 'ready', address };
  }

  /**
   * "I've sent it" on an unpaid deposit sets it aside (Timi, 21 Dec 2026: tapped without sending, the screen must start
   * fresh): it no longer comes back on the Add money screen and no longer stops a new deposit. We still follow it until
   * Linq closes it, so naira that did go to it still lands (and shows in Activity).
   */
  const asideKey = (id: string) => `linq:aside:${id}`;
  async function isAside(id: string): Promise<boolean> {
    if (!deps.quotes) return false;
    return (await deps.quotes.get(asideKey(id)).catch(() => null)) === '1';
  }

  /** The newest open deposit the rider has not set aside (an unpaid one they tapped "I've sent it" on). */
  async function openOrder(userId: string) {
    const rows = await prisma.linqOrder.findMany({ where: { userId, stage: 'OPEN' }, orderBy: { createdAt: 'desc' }, take: 10 });
    for (const row of rows) {
      if (orderStep(row.status) === 'pay' && (await isAside(row.id))) continue;
      return row;
    }
    return null;
  }

  /** One deposit at a time: naira on its way, or an unpaid one still in its time and not set aside, stops a new one. */
  async function mustHaveNoOpen(userId: string) {
    const rows = await prisma.linqOrder.findMany({ where: { userId, stage: 'OPEN' }, orderBy: { createdAt: 'desc' }, take: 10 });
    for (const row of rows) {
      const o = await check(row);
      if (o.stage !== 'OPEN') continue;
      if (orderStep(o.status) !== 'pay') throw new LinqError('ORDER_OPEN', LINQ_ERRORS.ORDER_OPEN, 409);
      // An unpaid order past its time no longer blocks a new one (we still follow it until Linq closes it).
      if (o.expiresAt.getTime() > now().getTime() && !(await isAside(o.id))) throw new LinqError('ORDER_OPEN', LINQ_ERRORS.ORDER_OPEN, 409);
    }
  }

  /** The rider tapped "I've sent it": an unpaid deposit is set aside until well after its time ends. */
  async function sent(user: User, id: string) {
    if (!allowed(user)) throw new LinqError('NOT_AVAILABLE', LINQ_ERRORS.NOT_AVAILABLE, 403);
    const row = await prisma.linqOrder.findFirst({ where: { id, userId: user.id } });
    if (!row) throw new LinqError('NOT_FOUND', LINQ_ERRORS.NOT_FOUND, 404);
    if (row.stage === 'OPEN' && orderStep(row.status) === 'pay' && deps.quotes) {
      const ttl = Math.max(60, Math.ceil((row.expiresAt.getTime() - now().getTime()) / 1000) + 24 * 3600);
      await deps.quotes.set(asideKey(row.id), '1', ttl);
    }
    return { ok: true };
  }

  /** Asks Linq where an order is (never the webhook's word), and keeps what it says. */
  async function check(order: NonNullable<OrderRow>): Promise<NonNullable<OrderRow>> {
    if (!config || order.stage !== 'OPEN') return order;
    const a = await onrampStatus(config, order.userId, order.orderId, fetchImpl);
    if (!a.ok) {
      return prisma.linqOrder.update({ where: { id: order.id }, data: { lastCheckedAt: now() } });
    }
    const stage = stageOf(a.data.status);
    // Delivered: a v2 order now has steps for the phone (send our margin on; a new wallet also swaps to USDC).
    const needsFinish = stage === 'DONE' && order.route !== 'PLAIN' && order.finishState === 'NONE' && (order.route === 'OPEN' || (order.marginAmount ?? 0) > 0);
    return prisma.linqOrder.update({
      where: { id: order.id },
      data: { status: a.data.status, stage, lastCheckedAt: now(), ...(needsFinish ? { finishState: 'NEEDED' } : {}) },
    });
  }

  async function status(user: User) {
    if (!allowed(user)) return { enabled: false as const };
    const [{ step, address }, ngnPerUsd, ngnPerXlm, used, open] = await Promise.all([where(user), rate(), ngnPer('XLM'), usedTodayNgn(user.id), openOrder(user.id)]);
    let order = open;
    if (order && (!order.lastCheckedAt || now().getTime() - order.lastCheckedAt.getTime() > CHECK_EVERY_MS)) order = await check(order);
    return {
      enabled: true as const,
      step,
      coin: 'USDC' as const,
      chain: 'stellar' as const,
      rate: ngnPerUsd,
      /** What the naira can become, each with its naira price (null: no price right now). */
      coins: [
        { coin: 'USDC' as const, chain: 'stellar' as const, rate: ngnPerUsd },
        { coin: 'XLM' as const, chain: 'stellar' as const, rate: ngnPerXlm },
      ],
      stellar: step === 'ready' ? await stellarState(address) : { started: null, usdcOn: null },
      feeNgn: LINQ_FEE_NGN,
      minUsdc: config!.minUsdc,
      /** The least naira an order can be: the smallest order Linq takes, plus its fee. */
      minNgn: ngnPerUsd ? Math.ceil(config!.minUsdc * ngnPerUsd + LINQ_FEE_NGN) : null,
      /** v2 (newer apps): ask POST quote for one all-in price; the least naira to type; whether a never-started wallet can be added to. */
      quote: { minNgn: ngnPerUsd ? Math.ceil(config!.minUsdc * ngnPerUsd) : null, newWallet: Boolean(config!.feeAddress) },
      dailyLimitNgn: KYC_DAILY_LIMIT_NGN,
      leftTodayNgn: Math.max(0, round2(KYC_DAILY_LIMIT_NGN - used)),
      order: order && order.stage === 'OPEN' ? view(order) : null,
      /** A delivered v2 order whose last steps are not done yet (the app finishes it, or shows "Finish adding"). */
      finishing: await finishingView(user.id),
      /** The last 30 days' deposits for the wallet's Activity (newest first): only once Linq has the naira (never an unpaid one). */
      recent: await recentViews(user.id),
    };
  }

  async function recentViews(userId: string) {
    const rows = await prisma.linqOrder.findMany({
      where: { userId, createdAt: { gte: new Date(now().getTime() - 30 * DAY_MS) } },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return rows
      // Tapping "I've sent it" proves nothing: a deposit shows only once the money has really arrived.
      .filter((r) => !['pay', 'expired'].includes(orderStep(r.status)))
      .slice(0, 10)
      .map(view);
  }

  const FINISHING = ['NEEDED', 'SWAPPED', 'SHORT_SWAP'];

  async function finishingView(userId: string) {
    const row = await prisma.linqOrder.findFirst({
      where: { userId, finishState: { in: FINISHING }, createdAt: { gte: new Date(now().getTime() - 30 * DAY_MS) } },
      orderBy: { createdAt: 'desc' },
    });
    return row ? { ...view(row), finish: await finishPlan(row) } : null;
  }

  /**
   * The next thing the phone signs to finish a delivered v2 order, worked out from the chain each time (never from
   * what the phone says it holds). Amounts in stroops (7 places, both XLM and USDC on Stellar). Null: nothing to do.
   */
  async function finishPlan(order: NonNullable<OrderRow>): Promise<
    | { step: 'enableUsdc' }
    | { step: 'swap'; sellUnits: string; leastUnits: string | null }
    | { step: 'pay'; coin: NairaCoin; units: string; to: string }
    | null
  > {
    if (!FINISHING.includes(order.finishState)) return null;
    const fee = config?.feeAddress ?? null;
    const units = (n: number) => String(Math.round(n * STROOPS));
    if (order.route === 'DIRECT') {
      if (!fee || !(order.marginAmount && order.marginAmount > 0)) return null;
      return { step: 'pay', coin: order.coin as NairaCoin, units: units(order.marginAmount), to: fee };
    }
    if (order.route !== 'OPEN' || !deps.stellarBalances) return null;
    const b = await deps.stellarBalances(order.walletAddress).catch(() => null);
    if (!b || !b.started) return null;
    if (order.finishState === 'NEEDED' || order.finishState === 'SHORT_SWAP') {
      if (!b.usdcOn) return { step: 'enableUsdc' };
      const sell = floor7(b.spendableXlm - 0.1);
      if (!(sell > 0)) return null;
      // At least exactly what was shown; after a failed try (the price fell past the buffer), what the exchange gives.
      return { step: 'swap', sellUnits: units(sell), leastUnits: order.finishState === 'NEEDED' ? units(order.getAmount ?? 0) : null };
    }
    // SWAPPED: the rider holds what was shown; what is over it (our margin and the buffer) goes on to Wheelers.
    const over = floor7(Math.min(b.usdc - (order.getAmount ?? 0), (order.getAmount ?? 0) * 0.5));
    if (!fee || !(over >= 0.01)) return null;
    return { step: 'pay', coin: 'USDC', units: units(over), to: fee };
  }

  /** Linq's own check, once: we send the NIN to Linq and never keep it. */
  async function confirmNin(user: User, body: unknown) {
    if (!allowed(user)) throw new LinqError('NOT_AVAILABLE', LINQ_ERRORS.NOT_AVAILABLE, 403);
    const nin = cleanNin(isObject(body) ? body.nin : null);
    if (!nin) throw new LinqError('NIN', LINQ_ERRORS.NIN);
    const kyc = await prisma.cryptoKyc.findUnique({ where: { userId: user.id }, select: { status: true } });
    if (kyc?.status !== 'VERIFIED') throw new LinqError('VERIFY_FIRST', LINQ_ERRORS.VERIFY_FIRST, 403);
    await register(user, nin);
    return status(user);
  }

  /**
   * From the identity check (Timi, 21 Dec 2026: the NIN is taken once, there, never on the Naira screen): the NIN,
   * already checked by Prembly, goes to Linq once. Never throws; a failure only means the Naira screen asks later.
   */
  async function handOverNin(user: User, nin: string): Promise<boolean> {
    if (!allowed(user)) return false;
    try {
      await register(user, nin);
      return true;
    } catch (error) {
      console.warn('[linq] nin hand-over', { userId: user.id, code: error instanceof LinqError ? error.code : 'ERROR' });
      return false;
    }
  }

  async function register(user: User, nin: string): Promise<void> {
    const [kyc, profile] = await Promise.all([
      prisma.cryptoKyc.findUnique({ where: { userId: user.id }, select: { legalName: true, linqVerifiedAt: true } }),
      prisma.user.findUnique({ where: { id: user.id }, select: { email: true, phone: true, name: true } }),
    ]);
    if (!kyc) throw new LinqError('VERIFY_FIRST', LINQ_ERRORS.VERIFY_FIRST, 403);
    if (kyc.linqVerifiedAt) return;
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
    if (isObject(body) && body.quoteId !== undefined) return orderQuoted(user, body);
    const b = isObject(body) ? body : {};
    // New app: { coin, amountNgn }. Builds before 21 Dec: { amountUsdc } (USDC).
    const coin: NairaCoin | null = b.coin === undefined ? 'USDC' : NAIRA_COINS.includes(b.coin as NairaCoin) ? (b.coin as NairaCoin) : null;
    if (!coin) throw new LinqError('COIN', LINQ_ERRORS.COIN);
    const byNaira = b.amountNgn !== undefined;
    const raw = Number(byNaira ? b.amountNgn : b.amountUsdc);
    if (!Number.isFinite(raw) || raw <= 0 || raw > 100_000_000) throw new LinqError('AMOUNT', LINQ_ERRORS.AMOUNT);
    if (!byNaira && coin !== 'USDC') throw new LinqError('AMOUNT', LINQ_ERRORS.AMOUNT);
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
      // The coins must be able to land: Stellar refuses a payment to an account never started, and USDC without its switch.
      const chain = await stellarState(address);
      if (chain.started === false) throw new LinqError('NEED_START', LINQ_ERRORS.NEED_START, 409);
      if (coin === 'USDC' && chain.usdcOn === false) throw new LinqError('NEED_USDC', LINQ_ERRORS.NEED_USDC, 409);
      await mustHaveNoOpen(user.id);
      const ngnPerUsd = await rate(true);
      const ngnPerCoin = coin === 'USDC' ? ngnPerUsd : await ngnPer(coin);
      if (!ngnPerUsd || !ngnPerCoin) throw new LinqError('UNAVAILABLE', LINQ_ERRORS.UNAVAILABLE, 503);
      const amountCoin = byNaira ? coinsForNaira(raw, ngnPerCoin, LINQ_FEE_NGN) : round2(raw);
      // The smallest order, in dollars whichever the coin.
      if (amountCoin <= 0 || amountCoin * (ngnPerCoin / ngnPerUsd) < config!.minUsdc - 1e-9) throw new LinqError('AMOUNT_LOW', LINQ_ERRORS.AMOUNT_LOW);
      const estimate = amountCoin * ngnPerCoin + LINQ_FEE_NGN;
      if (estimate > KYC_DAILY_LIMIT_NGN - (await usedTodayNgn(user.id))) throw new LinqError('OVER_LIMIT', LINQ_ERRORS.OVER_LIMIT);
      const made = await createOnramp(config!, { customerRef: user.id, coin, amount: amountCoin, walletAddress: address, rate: ngnPerCoin }, fetchImpl);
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
          coin,
          chain: 'stellar',
          amountCoin: d.amountStableCoin,
          amountNgn: d.amountNgn,
          feeNgn: d.fee,
          rate: ngnPerCoin,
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

  /**
   * Receive naira v2: the one price for what the rider asks for, held a minute. The rider types the naira they want
   * to add; they get that much of the coin at Linq's rate, exactly; the price is that plus Linq's fee, our margin and,
   * for a never-started wallet, the XLM that opens it with a buffer (Timi: "always buffer more": a rise is ours, a
   * fall is covered). Linq is asked for more than the rider gets; the phone sends the difference on (finish).
   */
  async function quote(user: User, body: unknown) {
    if (!allowed(user)) throw new LinqError('NOT_AVAILABLE', LINQ_ERRORS.NOT_AVAILABLE, 403);
    const b = isObject(body) ? body : {};
    const coin = b.coin === undefined ? 'USDC' : NAIRA_COINS.includes(b.coin as NairaCoin) ? (b.coin as NairaCoin) : null;
    if (!coin) throw new LinqError('COIN', LINQ_ERRORS.COIN);
    const amountNgn = Number(b.amountNgn);
    if (!Number.isFinite(amountNgn) || amountNgn <= 0 || amountNgn > 100_000_000) throw new LinqError('AMOUNT', LINQ_ERRORS.AMOUNT);
    const { step, address } = await where(user);
    if (step !== 'ready' || !address) {
      const code = { verify: 'VERIFY_FIRST', email: 'NEED_EMAIL', nin: 'NEED_NIN', wallet: 'NEED_WALLET', ready: 'NEED_WALLET' }[step] as keyof typeof LINQ_ERRORS;
      throw new LinqError(code, LINQ_ERRORS[code], 403);
    }
    const usd = await rate(true);
    if (!usd) throw new LinqError('UNAVAILABLE', LINQ_ERRORS.UNAVAILABLE, 503);
    const chain = await stellarState(address);
    const fee = config!.feeAddress;
    const margin = fee ? config!.marginPercent / 100 : 0;
    let q: Omit<NairaQuote, 'id' | 'userId' | 'at' | 'payNgn'>;
    if (coin === 'USDC') {
      const get = floor2(amountNgn / usd);
      if (get < config!.minUsdc) throw new LinqError('AMOUNT_LOW', LINQ_ERRORS.AMOUNT_LOW);
      if (chain.started === false) {
        // Never started: Linq sends XLM (which opens the wallet), the phone swaps to exactly `get` USDC.
        if (!fee) throw new LinqError('NEED_START', LINQ_ERRORS.NEED_START, 409);
        const [xlmNeeded, xlmRate] = await Promise.all([deps.xlmForUsdc ? deps.xlmForUsdc(get).catch(() => null) : null, ngnPer('XLM', true)]);
        if (!xlmNeeded || !xlmRate) throw new LinqError('UNAVAILABLE', LINQ_ERRORS.UNAVAILABLE, 503);
        const extra = margin + config!.xlmBufferPercent / 100;
        const deliverAmount = ceil2(xlmNeeded * (1 + extra) + OPEN_KEEP_XLM);
        q = { coin, get, route: 'OPEN', deliverCoin: 'XLM', deliverAmount, linqRate: xlmRate, marginAmount: round2(get * extra) };
      } else {
        const marginAmount = ceil2(get * margin);
        q = { coin, get, route: 'DIRECT', deliverCoin: 'USDC', deliverAmount: round2(get + marginAmount), linqRate: usd, marginAmount };
      }
    } else {
      const xlmRate = await ngnPer('XLM', true);
      if (!xlmRate) throw new LinqError('UNAVAILABLE', LINQ_ERRORS.UNAVAILABLE, 503);
      const get = floor2(amountNgn / xlmRate);
      if (get * (xlmRate / usd) < config!.minUsdc - 1e-9) throw new LinqError('AMOUNT_LOW', LINQ_ERRORS.AMOUNT_LOW);
      const marginAmount = ceil2(get * margin);
      // A never-started wallet keeps 1 XLM to exist (and a little for fees) on top of what it gets.
      const keep = chain.started === false ? XLM_START_KEEP : 0;
      q = { coin, get, route: 'DIRECT', deliverCoin: 'XLM', deliverAmount: ceil2(get + marginAmount + keep), linqRate: xlmRate, marginAmount };
    }
    const payNgn = round2(q.deliverAmount * q.linqRate + LINQ_FEE_NGN);
    if (payNgn > KYC_DAILY_LIMIT_NGN - (await usedTodayNgn(user.id))) throw new LinqError('OVER_LIMIT', LINQ_ERRORS.OVER_LIMIT);
    const full: NairaQuote = { ...q, id: randomUUID(), userId: user.id, payNgn, at: now().getTime() };
    if (!deps.quotes) throw new LinqError('UNAVAILABLE', LINQ_ERRORS.UNAVAILABLE, 503);
    await deps.quotes.set(`linq:quote:${full.id}`, JSON.stringify(full), Math.ceil((QUOTE_HOLD_MS + QUOTE_GRACE_MS) / 1000));
    return {
      quoteId: full.id,
      coin: full.coin,
      chain: 'stellar' as const,
      get: full.get,
      payNgn: full.payNgn,
      expiresAt: new Date(full.at + QUOTE_HOLD_MS).toISOString(),
      /** USDC must be switched on first (the app does it in the same tap). */
      needsUsdc: full.route === 'DIRECT' && full.deliverCoin === 'USDC' && chain.usdcOn === false,
    };
  }

  async function orderQuoted(user: User, body: Record<string, unknown>) {
    const id = typeof body.quoteId === 'string' && /^[0-9a-f-]{36}$/i.test(body.quoteId) ? body.quoteId : null;
    const raw = id && deps.quotes ? await deps.quotes.get(`linq:quote:${id}`) : null;
    let q: NairaQuote | null = null;
    try {
      q = raw ? (JSON.parse(raw) as NairaQuote) : null;
    } catch {
      q = null;
    }
    if (!q || q.userId !== user.id || now().getTime() - q.at > QUOTE_HOLD_MS + QUOTE_GRACE_MS) throw new LinqError('QUOTE_EXPIRED', LINQ_ERRORS.QUOTE_EXPIRED, 409);
    const phoneAddress = typeof body.walletAddress === 'string' ? body.walletAddress.trim() : '';
    const quoted = q;
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`linq-order:${user.id}`}))`;
      const { step, address } = await where(user);
      if (step !== 'ready' || !address) {
        const code = { verify: 'VERIFY_FIRST', email: 'NEED_EMAIL', nin: 'NEED_NIN', wallet: 'NEED_WALLET', ready: 'NEED_WALLET' }[step] as keyof typeof LINQ_ERRORS;
        throw new LinqError(code, LINQ_ERRORS[code], 403);
      }
      if (phoneAddress !== address) {
        console.warn('[linq] wallet on the phone is not the one kept', { userId: user.id, sent: Boolean(phoneAddress) });
        throw new LinqError('WALLET_MISMATCH', LINQ_ERRORS.WALLET_MISMATCH, 409);
      }
      const chain = await stellarState(address);
      if (quoted.route === 'DIRECT' && quoted.deliverCoin === 'USDC') {
        if (chain.started === false) throw new LinqError('NEED_START', LINQ_ERRORS.NEED_START, 409);
        if (chain.usdcOn === false) throw new LinqError('NEED_USDC', LINQ_ERRORS.NEED_USDC, 409);
      }
      await mustHaveNoOpen(user.id);
      // Linq's price now: moved more than a little since the rider saw it, they see the new one first.
      const fresh = await ngnPer(quoted.deliverCoin, true);
      if (!fresh) throw new LinqError('UNAVAILABLE', LINQ_ERRORS.UNAVAILABLE, 503);
      if (Math.abs(fresh - quoted.linqRate) / quoted.linqRate > RATE_MOVE_LIMIT) throw new LinqError('RATE_CHANGED', LINQ_ERRORS.RATE_CHANGED, 409);
      if (quoted.deliverAmount * fresh + LINQ_FEE_NGN > KYC_DAILY_LIMIT_NGN - (await usedTodayNgn(user.id))) throw new LinqError('OVER_LIMIT', LINQ_ERRORS.OVER_LIMIT);
      const made = await createOnramp(config!, { customerRef: user.id, coin: quoted.deliverCoin, amount: quoted.deliverAmount, walletAddress: address, rate: fresh }, fetchImpl);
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
          coin: quoted.deliverCoin,
          chain: 'stellar',
          amountCoin: d.amountStableCoin,
          amountNgn: d.amountNgn,
          feeNgn: d.fee,
          rate: fresh,
          bankName: d.bankName,
          accountNumber: d.accountNumber,
          accountName: d.accountName,
          expiresAt: d.expiresAt,
          status: d.status,
          stage: stageOf(d.status),
          lastCheckedAt: now(),
          route: quoted.route,
          getCoin: quoted.coin,
          getAmount: quoted.get,
          marginAmount: quoted.marginAmount,
        },
      });
      await deps.quotes?.set(`linq:quote:${quoted.id}`, '', 1).catch(() => undefined);
      return view(row);
    }, { maxWait: 20_000, timeout: 60_000 });
  }

  /**
   * The phone did a finishing step through the wallet's own send or swap (so it shows in the rider's history); we
   * read that send from our own records and the chain, never the phone's word, and move the order on.
   */
  async function finish(user: User, id: string, body: unknown) {
    if (!allowed(user)) throw new LinqError('NOT_AVAILABLE', LINQ_ERRORS.NOT_AVAILABLE, 403);
    const row = await prisma.linqOrder.findFirst({ where: { id, userId: user.id } });
    if (!row) throw new LinqError('NOT_FOUND', LINQ_ERRORS.NOT_FOUND, 404);
    if (!FINISHING.includes(row.finishState)) throw new LinqError('NOTHING_TO_FINISH', LINQ_ERRORS.NOTHING_TO_FINISH, 409);
    const b = isObject(body) ? body : {};
    // What may be reported follows the order's state, not the chain (by the time the phone reports, the chain moved).
    const fee = config?.feeAddress ?? null;
    const swapping = row.route === 'OPEN' && (row.finishState === 'NEEDED' || row.finishState === 'SHORT_SWAP');
    const plan: { step: 'enableUsdc' } | { step: 'swap' } | { step: 'pay'; coin: string; units: string; to: string } | null =
      b.step === 'enableUsdc' && swapping
        ? { step: 'enableUsdc' }
        : b.step === 'swap' && swapping
          ? { step: 'swap' }
          : b.step === 'pay' && fee && (row.route === 'DIRECT' || row.finishState === 'SWAPPED')
            ? { step: 'pay', coin: row.route === 'DIRECT' ? row.coin : 'USDC', units: String(Math.round((row.route === 'DIRECT' ? row.marginAmount ?? 0 : 0) * STROOPS)), to: fee }
            : null;
    const moveId = typeof b.moveId === 'string' && /^[0-9a-f-]{36}$/i.test(b.moveId) ? b.moveId : null;
    const move = moveId
      ? await prisma.cryptoSend.findFirst({ where: { id: moveId, userId: user.id, chain: 'stellar', network: 'main', createdAt: { gte: row.createdAt } } })
      : null;
    if (!plan || !move || b.step !== plan.step) throw new LinqError('FINISH_STEP', LINQ_ERRORS.FINISH_STEP, 409);
    if (move.status === 'SUBMITTED') throw new LinqError('FINISH_PENDING', LINQ_ERRORS.FINISH_PENDING, 409);
    const ok = move.status === 'SUCCESS';
    let data: Record<string, unknown> | null = null;
    if (plan.step === 'enableUsdc') {
      if (move.kind !== 'enable-usdc') throw new LinqError('FINISH_STEP', LINQ_ERRORS.FINISH_STEP, 409);
    } else if (plan.step === 'swap') {
      if (move.kind !== 'swap' || move.coin !== 'XLM' || move.toCoin !== 'USDC') throw new LinqError('FINISH_STEP', LINQ_ERRORS.FINISH_STEP, 409);
      const getUnits = BigInt(Math.round((row.getAmount ?? 0) * STROOPS));
      if (row.finishState === 'NEEDED') {
        if (ok && BigInt(move.toUnits ?? '0') >= getUnits) data = { finishState: 'SWAPPED' };
        else if (!ok) data = { finishState: 'SHORT_SWAP' };
        else throw new LinqError('FINISH_STEP', LINQ_ERRORS.FINISH_STEP, 409);
      } else if (ok) {
        // The price fell past the buffer: the rider got what the exchange gave; we owe the rest and cover it by hand.
        const after = deps.stellarBalances ? await deps.stellarBalances(row.walletAddress).catch(() => null) : null;
        const short = after ? Math.max(0, round2((row.getAmount ?? 0) - after.usdc)) : row.getAmount ?? 0;
        data = { finishState: 'SHORT', shortAmount: short, finishedAt: now() };
        console.warn('[linq] rider short after the swap', { orderId: row.orderId, userId: user.id, short });
        deps.alert?.({ title: 'Naira deposit: cover a rider', body: `Send ${short} USDC to ${row.walletAddress} (order ${row.orderId}): XLM fell past the buffer.` });
      }
    } else {
      const wantUnits = BigInt(plan.units); // DIRECT: the margin; OPEN: whatever was over (read from the chain before)
      if (move.kind !== 'send' || move.coin !== plan.coin || move.toAddress !== plan.to) throw new LinqError('FINISH_STEP', LINQ_ERRORS.FINISH_STEP, 409);
      if (ok) {
        if (BigInt(move.units) < (row.route === 'DIRECT' ? wantUnits : 1n)) throw new LinqError('FINISH_STEP', LINQ_ERRORS.FINISH_STEP, 409);
        data = { finishState: 'DONE', finishedAt: now(), marginPaid: Number(BigInt(move.units)) / STROOPS };
      }
    }
    const fresh = data ? await prisma.linqOrder.update({ where: { id: row.id }, data }) : row;
    // A swap that left nothing over (the price fell, but not past the buffer): nothing to send on, so it is done.
    let next = await finishPlan(fresh);
    let final = fresh;
    if (!next && fresh.finishState === 'SWAPPED') {
      final = await prisma.linqOrder.update({ where: { id: row.id }, data: { finishState: 'DONE', finishedAt: now() } });
      next = null;
    }
    return { ...view(final), finish: next };
  }

  /** One of the rider's own orders, asked of Linq when it is still open. */
  async function orderNow(user: User, id: string) {
    if (!allowed(user)) throw new LinqError('NOT_AVAILABLE', LINQ_ERRORS.NOT_AVAILABLE, 403);
    const row = await prisma.linqOrder.findFirst({ where: { id, userId: user.id } });
    if (!row) throw new LinqError('NOT_FOUND', LINQ_ERRORS.NOT_FOUND, 404);
    const fresh = row.stage === 'OPEN' && (!row.lastCheckedAt || now().getTime() - row.lastCheckedAt.getTime() > CHECK_EVERY_MS) ? await check(row) : row;
    return { ...view(fresh), finish: await finishPlan(fresh) };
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
      // Not a deposit: it may be a cash out (the offramp's webhooks use the same names).
      else await cashout.checkByOrderId(orderId);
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
    await cashout.runJobs();
  }

  return { config, allowed, status, confirmNin, handOverNin, quote, order, finish, sent, orderNow, webhook, runJobs, rate, cashout };
}

export type Linq = ReturnType<typeof createLinq>;
