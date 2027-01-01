import { randomUUID } from 'node:crypto';
import { prisma } from '@wheleers/db';
import { createOfframp, offrampRate, offrampStatus, payoutStage, verifyBank } from './client';
import { cashoutAllowed, type LinqConfig } from './config';
import { LINQ_BANKS, linqBank, walletBankCode } from './banks';

/**
 * Crypto → naira (Timi, 1 Jan 2027), through Linq's offramp, testers first:
 *   Swap      USDC or XLM → naira into the rider's own Wheelers wallet account (Paystack), so it lands as a top-up
 *   Withdraw  USDC or XLM → naira into a bank account the rider picks
 * No least amount (Timi: "no min withdrawal"); Linq's bank payout has its own floor and says so.
 *
 * How it goes:
 *   1. POST order: we check the account with Linq (its name), and Linq gives a deposit address of this order's own,
 *      the naira it pays at the rate it locks, and 10 minutes to send. Nothing has moved yet.
 *   2. The rider confirms; the phone signs a plain send from their own wallet to that address (the wallet's own
 *      send, so it shows in their history) and tells us which send it was.
 *   3. We read that send from our own records (never the phone's word) and follow Linq until the naira is settled.
 * If Linq fails after the coin arrived, it sends the coin back to the rider's own address (refundAddress).
 * Wheelers never holds the coin or the naira.
 */

export type CashoutTo = 'WALLET' | 'BANK';
export type CashoutCoin = 'USDC' | 'XLM';
const COINS: readonly CashoutCoin[] = ['USDC', 'XLM'];

export class CashoutError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

export const CASHOUT_ERRORS = {
  NOT_AVAILABLE: 'Cash out is not available yet.',
  VERIFY_FIRST: 'Verify your identity first.',
  NEED_WALLET: 'Create your crypto wallet first.',
  TO: 'Pick where the naira goes.',
  COIN: 'Pick USDC or XLM.',
  AMOUNT: 'Enter an amount.',
  BANK: 'Pick a bank.',
  ACCOUNT: 'Account numbers are 10 digits.',
  ACCOUNT_NOT_FOUND: "We couldn't find that account. Check it and try again.",
  NO_WALLET_ACCOUNT: "Your Wheelers wallet doesn't have an account number yet.",
  OPEN: 'Your last cash out is still on its way.',
  UNAVAILABLE: "We couldn't reach our partner. Try again in a few minutes.",
  WALLET_MISMATCH: "This phone's wallet isn't the one on your account.",
  NOT_FOUND: 'Not found.',
  MOVE: "That send doesn't match. Try again.",
  MOVE_USED: 'That send is already used.',
} as const;

/** Linq waits this long for the coin. */
export const DEPOSIT_WINDOW_MS = 10 * 60_000;
const RATE_FRESH_MS = 60_000;
const CHECK_EVERY_MS = 10_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const STROOPS = 10_000_000;
const round2 = (n: number) => Math.round(n * 100) / 100;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

type User = { id: string; phone?: string | null; role?: string | null };
type Row = NonNullable<Awaited<ReturnType<typeof prisma.linqPayout.findFirst>>>;

/** Where a cash out stands, as the app shows it. */
export function payoutStep(status: string, sent: boolean): 'send' | 'sending' | 'paid' | 'done' | 'expired' | 'failed' {
  const s = status.trim().toLowerCase();
  if (s.startsWith('settled')) return 'done';
  if (s.startsWith('timeout')) return 'expired';
  if (s === 'failed' || s.startsWith('failed')) return 'failed';
  if (s === 'disbursed') return 'paid';
  if (s.startsWith('processing')) return 'sending';
  return sent ? 'sending' : 'send';
}

/** The last four digits only: enough for the rider to know the account. */
const lastFour = (n: string) => `••••${n.slice(-4)}`;

function view(r: Row) {
  return {
    id: r.id,
    to: r.destination as CashoutTo,
    coin: r.coin as CashoutCoin,
    chain: 'stellar' as const,
    amountCoin: r.amountCoin,
    /** The coin the phone sends, in stroops: exactly what the order is for. */
    units: String(Math.round(r.amountCoin * STROOPS)),
    amountNgn: r.amountNgn,
    rate: r.rate,
    depositAddress: r.depositAddress,
    /** The rider's own address: the phone checks it is the wallet on this phone before it sends. */
    fromAddress: r.fromAddress,
    bankName: r.bankName,
    account: lastFour(r.accountNumber),
    accountName: r.accountName,
    expiresAt: r.expiresAt.toISOString(),
    sent: Boolean(r.sentMoveId),
    step: payoutStep(r.status, Boolean(r.sentMoveId)),
    createdAt: r.createdAt.toISOString(),
  };
}

export interface CashoutDeps {
  config: LinqConfig | null;
  onMainnet: boolean;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** XLM in dollars, for the XLM price shown before the order (Linq's order says the real figure). */
  xlmUsd?: () => Promise<number | null>;
}

export function createCashout(deps: CashoutDeps) {
  const config = deps.config;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date());
  let cached: { rate: number; at: number } | null = null;

  const allowed = (user: User) => Boolean(config) && deps.onMainnet && cashoutAllowed(config, user);
  const mustBeAllowed = (user: User) => {
    if (!allowed(user)) throw new CashoutError('NOT_AVAILABLE', CASHOUT_ERRORS.NOT_AVAILABLE, 403);
  };

  /** NGN per USD Linq pays for USDC; a minute old at most, the last one when Linq does not answer. */
  async function sellRate(): Promise<number | null> {
    if (!config) return null;
    if (cached && now().getTime() - cached.at < RATE_FRESH_MS) return cached.rate;
    const a = await offrampRate(config, fetchImpl);
    if (!a.ok) return cached?.rate ?? null;
    cached = { rate: a.data, at: now().getTime() };
    return a.data;
  }

  async function rates(): Promise<{ USDC: number | null; XLM: number | null }> {
    const usd = await sellRate();
    const xlm = usd && deps.xlmUsd ? await deps.xlmUsd().catch(() => null) : null;
    return { USDC: usd, XLM: usd && xlm && xlm > 0 ? round2(usd * xlm) : null };
  }

  async function where(userId: string): Promise<{ step: 'verify' | 'wallet' | 'ready'; address: string | null }> {
    const [kyc, addr] = await Promise.all([
      prisma.cryptoKyc.findUnique({ where: { userId }, select: { status: true } }),
      prisma.cryptoAddress.findUnique({ where: { userId_chain_network: { userId, chain: 'stellar', network: 'main' } }, select: { address: true } }),
    ]);
    if (kyc?.status !== 'VERIFIED') return { step: 'verify', address: addr?.address ?? null };
    if (!addr) return { step: 'wallet', address: null };
    return { step: 'ready', address: addr.address };
  }

  /** The rider's Wheelers wallet account, as Linq can pay it (null: none yet, or a bank Linq does not pay). */
  async function walletAccount(userId: string) {
    const va = await prisma.virtualAccount.findUnique({ where: { userId }, select: { bankName: true, accountNumber: true, status: true } });
    const code = walletBankCode(va?.bankName);
    if (!va || !code || va.status !== 'active' || !/^\d{10}$/.test(va.accountNumber)) return null;
    return { bankCode: code, bankName: linqBank(code)!.name, accountNumber: va.accountNumber };
  }

  /** Asks Linq where a cash out is (never the webhook's word), and keeps what it says. */
  async function check(row: Row): Promise<Row> {
    if (!config || row.stage !== 'OPEN') return row;
    const a = await offrampStatus(config, row.orderId, fetchImpl);
    if (!a.ok) return prisma.linqPayout.update({ where: { id: row.id }, data: { lastCheckedAt: now() } });
    const stage = payoutStage(a.data.status);
    return prisma.linqPayout.update({
      where: { id: row.id },
      data: { status: a.data.status.slice(0, 120), stage, lastCheckedAt: now(), ...(a.data.amountNgn && a.data.amountNgn > 0 ? { amountNgn: a.data.amountNgn } : {}) },
    });
  }

  const fresh = (row: Row) => (row.stage === 'OPEN' && (!row.lastCheckedAt || now().getTime() - row.lastCheckedAt.getTime() > CHECK_EVERY_MS) ? check(row) : row);

  /** The newest cash out whose coin is on its way (sent, not settled yet). */
  async function onItsWay(userId: string): Promise<Row | null> {
    return prisma.linqPayout.findFirst({ where: { userId, stage: 'OPEN', sentMoveId: { not: null } }, orderBy: { createdAt: 'desc' } });
  }

  async function status(user: User) {
    if (!allowed(user)) return { enabled: false as const };
    const [{ step }, r, wallet, open, recent] = await Promise.all([
      where(user.id),
      rates(),
      walletAccount(user.id),
      onItsWay(user.id),
      prisma.linqPayout.findMany({
        where: { userId: user.id, sentMoveId: { not: null }, createdAt: { gte: new Date(now().getTime() - 30 * DAY_MS) } },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
    ]);
    const openNow = open ? await fresh(open) : null;
    return {
      enabled: true as const,
      step,
      chain: 'stellar' as const,
      /** Naira per coin Linq pays right now (null: no price at the moment). */
      rates: [
        { coin: 'USDC' as const, rate: r.USDC },
        { coin: 'XLM' as const, rate: r.XLM },
      ],
      banks: LINQ_BANKS,
      /** Swap pays here; null: the rider has no wallet account Linq can pay yet. */
      wallet: wallet ? { bankName: wallet.bankName, account: lastFour(wallet.accountNumber) } : null,
      open: openNow && openNow.stage === 'OPEN' ? view(openNow) : null,
      recent: recent.map((row) => (row.id === openNow?.id ? view(openNow) : view(row))),
    };
  }

  function cleanAccount(body: unknown): { bankCode: string; bankName: string; accountNumber: string } {
    const b = isObject(body) ? body : {};
    const bank = linqBank(b.bankCode);
    if (!bank) throw new CashoutError('BANK', CASHOUT_ERRORS.BANK);
    const accountNumber = typeof b.accountNumber === 'string' ? b.accountNumber.replace(/\s/g, '') : '';
    if (!/^\d{10}$/.test(accountNumber)) throw new CashoutError('ACCOUNT', CASHOUT_ERRORS.ACCOUNT);
    return { bankCode: bank.code, bankName: bank.name, accountNumber };
  }

  /** The name on an account, from Linq (so the rider sees who they are paying before anything moves). */
  async function named(account: { bankCode: string; accountNumber: string }): Promise<string> {
    const a = await verifyBank(config!, account.bankCode, account.accountNumber, fetchImpl);
    if (a.ok) return a.data.accountName;
    if (a.status !== null && a.status >= 400 && a.status < 500 && a.status !== 401 && a.status !== 403 && a.status !== 429) {
      throw new CashoutError('ACCOUNT_NOT_FOUND', CASHOUT_ERRORS.ACCOUNT_NOT_FOUND);
    }
    console.warn('[linq] verifybank', { status: a.status, detail: a.detail });
    throw new CashoutError('UNAVAILABLE', CASHOUT_ERRORS.UNAVAILABLE, 503);
  }

  async function checkAccount(user: User, body: unknown) {
    mustBeAllowed(user);
    const account = cleanAccount(body);
    return { bankCode: account.bankCode, bankName: account.bankName, accountName: await named(account) };
  }

  /**
   * The order: Linq's deposit address and the naira it pays. The phone sends only after the rider confirms.
   * One rider's orders are made one at a time (a lock held to the end); a cash out whose coin is already on its way
   * stops a new one. An order never sent to simply runs out (Linq times it out) and stops nothing.
   */
  async function order(user: User, body: unknown) {
    mustBeAllowed(user);
    const b = isObject(body) ? body : {};
    const to: CashoutTo | null = b.to === 'wallet' || b.to === 'WALLET' ? 'WALLET' : b.to === 'bank' || b.to === 'BANK' ? 'BANK' : null;
    if (!to) throw new CashoutError('TO', CASHOUT_ERRORS.TO);
    const coin = COINS.includes(b.coin as CashoutCoin) ? (b.coin as CashoutCoin) : null;
    if (!coin) throw new CashoutError('COIN', CASHOUT_ERRORS.COIN);
    const amount = Math.floor(Number(b.amountCoin) * STROOPS) / STROOPS;
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) throw new CashoutError('AMOUNT', CASHOUT_ERRORS.AMOUNT);
    const account = to === 'BANK' ? cleanAccount(b) : null;
    const phoneAddress = typeof b.walletAddress === 'string' ? b.walletAddress.trim() : '';

    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`linq-payout:${user.id}`}))`;
      const { step, address } = await where(user.id);
      if (step === 'verify') throw new CashoutError('VERIFY_FIRST', CASHOUT_ERRORS.VERIFY_FIRST, 403);
      if (!address) throw new CashoutError('NEED_WALLET', CASHOUT_ERRORS.NEED_WALLET, 403);
      if (phoneAddress !== address) {
        console.warn('[linq] cash out: wallet on the phone is not the one kept', { userId: user.id, sent: Boolean(phoneAddress) });
        throw new CashoutError('WALLET_MISMATCH', CASHOUT_ERRORS.WALLET_MISMATCH, 409);
      }
      const open = await onItsWay(user.id);
      if (open && (await check(open)).stage === 'OPEN') throw new CashoutError('OPEN', CASHOUT_ERRORS.OPEN, 409);
      const dest = account ?? (await walletAccount(user.id));
      if (!dest) throw new CashoutError('NO_WALLET_ACCOUNT', CASHOUT_ERRORS.NO_WALLET_ACCOUNT, 409);
      const accountName = await named(dest);
      const made = await createOfframp(config!, {
        coin,
        amountCoin: amount,
        bankCode: dest.bankCode,
        accountNumber: dest.accountNumber,
        bankName: dest.bankName,
        accountName,
        refundAddress: address,
        customerRef: user.id,
        idempotencyKey: randomUUID(),
      }, fetchImpl);
      if (!made.ok) {
        console.warn('[linq] offramp order', { userId: user.id, status: made.status, detail: made.detail });
        // Linq's 400 is about what we sent (often the amount against its payout floor): say so plainly.
        if (made.status === 400) throw new CashoutError('AMOUNT', "Our partner can't take that amount. Try another.", 400);
        throw new CashoutError('UNAVAILABLE', CASHOUT_ERRORS.UNAVAILABLE, 503);
      }
      const d = made.data;
      const row = await prisma.linqPayout.create({
        data: {
          userId: user.id,
          orderId: d.id,
          destination: to,
          coin,
          fromAddress: address,
          depositAddress: d.depositAddress,
          amountCoin: d.amountCoin,
          amountNgn: d.amountNgn,
          rate: d.rate,
          bankCode: dest.bankCode,
          bankName: dest.bankName,
          accountNumber: dest.accountNumber,
          accountName,
          status: d.status.slice(0, 120),
          stage: payoutStage(d.status),
          expiresAt: new Date(now().getTime() + DEPOSIT_WINDOW_MS),
          lastCheckedAt: now(),
        },
      });
      return view(row);
    }, { maxWait: 20_000, timeout: 60_000 });
  }

  /**
   * The phone sent the coin (the wallet's own send) and says which send it was. We read it from our records: from
   * this rider, on Stellar mainnet, after the order, a plain send of this coin to this order's deposit address.
   */
  async function sent(user: User, id: string, body: unknown) {
    mustBeAllowed(user);
    const row = await prisma.linqPayout.findFirst({ where: { id, userId: user.id } });
    if (!row) throw new CashoutError('NOT_FOUND', CASHOUT_ERRORS.NOT_FOUND, 404);
    const b = isObject(body) ? body : {};
    const moveId = typeof b.moveId === 'string' && /^[0-9a-f-]{36}$/i.test(b.moveId) ? b.moveId : null;
    if (!moveId) throw new CashoutError('MOVE', CASHOUT_ERRORS.MOVE, 409);
    if (row.sentMoveId === moveId) return view(await fresh(row));
    if (row.sentMoveId) throw new CashoutError('MOVE', CASHOUT_ERRORS.MOVE, 409);
    const move = await prisma.cryptoSend.findFirst({ where: { id: moveId, userId: user.id, chain: 'stellar', network: 'main', createdAt: { gte: row.createdAt } } });
    if (!move || move.kind !== 'send' || move.coin !== row.coin || move.toAddress !== row.depositAddress || move.status === 'FAILED' || !(BigInt(move.units) > 0n)) {
      throw new CashoutError('MOVE', CASHOUT_ERRORS.MOVE, 409);
    }
    try {
      const saved = await prisma.linqPayout.update({ where: { id: row.id }, data: { sentMoveId: move.id, sentUnits: move.units, sentAt: now() } });
      return view(await check(saved));
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') throw new CashoutError('MOVE_USED', CASHOUT_ERRORS.MOVE_USED, 409);
      throw error;
    }
  }

  async function one(user: User, id: string) {
    mustBeAllowed(user);
    const row = await prisma.linqPayout.findFirst({ where: { id, userId: user.id } });
    if (!row) throw new CashoutError('NOT_FOUND', CASHOUT_ERRORS.NOT_FOUND, 404);
    return view(await fresh(row));
  }

  /**
   * Is `to` the deposit address of this rider's own cash out, still open, not sent to yet and inside Linq's window?
   * The wallet lets that one send go before the first $3 deposit counts (Timi, 1 Jan 2027).
   */
  async function isOpenDeposit(userId: string, to: string): Promise<boolean> {
    const row = await prisma.linqPayout.findFirst({
      where: { userId, depositAddress: to, stage: 'OPEN', sentMoveId: null, expiresAt: { gt: now() } },
      select: { id: true },
    });
    return Boolean(row);
  }

  /** Linq's webhook named an order: if it is a cash out, ask Linq about it. */
  async function checkByOrderId(orderId: string): Promise<boolean> {
    const row = await prisma.linqPayout.findUnique({ where: { orderId } });
    if (!row) return false;
    await check(row);
    return true;
  }

  /** Every minute on the leader: open cash outs nobody asked about lately. */
  async function runJobs() {
    if (!config) return;
    const stale = new Date(now().getTime() - 60_000);
    const rows = await prisma.linqPayout.findMany({
      where: { stage: 'OPEN', OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: stale } }] },
      orderBy: { lastCheckedAt: 'asc' },
      take: 25,
    });
    for (const row of rows) await check(row).catch((error) => console.warn('[linq] payout job', { orderId: row.orderId, error: error instanceof Error ? error.message : String(error) }));
  }

  return { allowed, status, checkAccount, order, sent, one, checkByOrderId, runJobs, isOpenDeposit };
}

export type Cashout = ReturnType<typeof createCashout>;
