import { randomUUID } from 'crypto';
import { Account, Asset, Keypair, Memo, Operation, StrKey, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { stellarMainnetClient, walletSecurityClient } from '@wheleers/db';
import { keypairAt } from '../stellar/keys';
import type { RedisClient } from '../redis/client';
import type { Approval, Approvals } from './approvals';
import {
  BASE_RESERVE_XLM, COINS, COIN_CODES, FEE_FLOAT_XLM, MAX_FEE_STROOPS, OPEN_WITH_XLM, TRUSTED, isCoin, phoneKey,
  type CoinCode, type MainnetConfig,
} from './config';
import { MainnetSubmitError, type ChainAccount, type MainnetNetwork } from './network';
import { ngnOf, usdOf, type MainnetPriceProvider, type MainnetPrices } from './prices';

/**
 * The Stellar wallet on the public network (Timi, 15 Dec 2026).
 *
 * Each rider and driver has their OWN account, which they fund themselves:
 * they send XLM from an exchange (3 XLM: Stellar keeps 2 as the reserve with
 * both coins, 1 pays fees), then Wheelers adds the USDC and NGNC trustlines,
 * signed with their key and paid from their XLM. Wheelers puts no money in
 * and takes no fee: deposits, swaps and sends are free (only Stellar's own
 * 0.00001 XLM a move, from their XLM).
 *
 * Balances are Stellar's: the database keeps the history and the account's
 * number (its key is derived from the master seed, never stored). Every move
 * out is confirmed by its owner (approvals.ts), runs one at a time per account
 * (a lock, so two never share a sequence number), counts towards the daily
 * dollar limit, and is recorded with its hash before it is sent: one cut
 * short is looked up afterwards, never sent twice.
 */

export class WalletError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
  }
}

export type AccountState = 'waiting' | 'short' | 'opening' | 'open';

/** Slippage allowed on a swap: Stellar refuses it rather than give less than this. */
export const SWAP_SLIPPAGE = 0.01;
const QUOTE_TTL_SECONDS = 60;
const LOCK_TTL_SECONDS = 90;
/** /me reads Stellar at most this often per account (the app checks every 5 s while waiting for XLM). */
const RECHECK_MS = 4_000;
/** A sent transaction not seen after this long never will be (it has a 2-minute time limit). */
const LOST_AFTER_MS = 3 * 60_000;

const floor7 = (n: number) => Math.floor(n * 1e7 + 1e-6) / 1e7;
export const fmt = (n: number) => (floor7(Math.max(0, n)).toFixed(7).replace(/\.?0+$/, '') || '0');

/** An amount as Stellar takes it: positive, at most 7 decimals. */
export function parseAmount(value: unknown): string {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^\d+(\.\d{1,7})?$/.test(text) || !(Number(text) > 0) || Number(text) > 900_000_000_000) {
    throw new WalletError('BAD_AMOUNT', 'Enter an amount (up to 7 decimal places).');
  }
  return fmt(Number(text));
}

/** A memo as an exchange gives it: digits are a number memo, anything else short text. */
export function parseMemo(value: unknown): Memo | null {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d{1,20}$/.test(text) && BigInt(text) <= 18446744073709551615n) return Memo.id(text);
  if (Buffer.byteLength(text, 'utf8') > 28) throw new WalletError('BAD_MEMO', 'A memo is at most 28 characters.');
  return Memo.text(text);
}

/** Midnight in Lagos (UTC+1, no summer time) at or before `now`. */
export function startOfLagosDay(now: Date): Date {
  const lagos = new Date(now.getTime() + 60 * 60_000);
  lagos.setUTCHours(0, 0, 0, 0);
  return new Date(lagos.getTime() - 60 * 60_000);
}

const balanceOf = (chain: ChainAccount | null, coin: CoinCode) => chain?.balances.find((b) => b.coin === coin);

/** What can leave now: for XLM, less Stellar's reserve and the fee float. */
export function spendableOf(chain: ChainAccount | null, coin: CoinCode): number {
  const b = balanceOf(chain, coin);
  if (!chain || !b) return 0;
  const kept = coin === 'XLM' ? (2 + chain.subentries) * BASE_RESERVE_XLM + FEE_FLOAT_XLM : 0;
  return floor7(Math.max(0, b.amount - b.sellingLiabilities - kept));
}

export function stateOf(chain: ChainAccount | null): { state: AccountState; needXlm: number } {
  if (!chain) return { state: 'waiting', needXlm: OPEN_WITH_XLM };
  const missing = TRUSTED.filter((c) => !chain.trusts.includes(c)).length;
  if (missing === 0) return { state: 'open', needXlm: 0 };
  const xlm = balanceOf(chain, 'XLM')?.amount ?? 0;
  const needed = (2 + chain.subentries + missing) * BASE_RESERVE_XLM + 0.01;
  if (xlm < needed) return { state: 'short', needXlm: Math.ceil((needed - xlm) * 100) / 100 };
  return { state: 'opening', needXlm: 0 };
}

interface SavedQuote {
  userId: string; from: CoinCode; to: CoinCode; amount: string; destAmount: string; destMin: string;
  path: Array<{ code: string; issuer: string } | null>; usd: number;
}

export interface WalletDeps {
  config: MainnetConfig;
  network: MainnetNetwork;
  prices: MainnetPriceProvider;
  approvals: Approvals;
  redis: Pick<RedisClient, 'get' | 'set' | 'del' | 'setIfNotExists'>;
  now?: () => Date;
}

export function createMainnetWallet(deps: WalletDeps) {
  const { config, network, prices, approvals, redis } = deps;
  const now = () => (deps.now ? deps.now() : new Date());
  const keypair = (index: number): Keypair => keypairAt(config.masterSeed, index);
  const explorerTx = (hash: string) => `${config.explorerBase}/tx/${hash}`;

  function allowed(user: { phone?: string | null }): boolean {
    if (config.mode === 'on') return true;
    return Boolean(user.phone && config.testers.has(phoneKey(user.phone)));
  }

  async function withLock<T>(publicKey: string, fn: () => Promise<T>): Promise<T> {
    const lockKey = `stellar-mainnet:lock:${publicKey}`;
    const token = randomUUID();
    if (!(await redis.setIfNotExists(lockKey, token, LOCK_TTL_SECONDS))) {
      throw new WalletError('BUSY', 'Another move on your wallet is still going. Try again in a moment.', 409);
    }
    try {
      return await fn();
    } finally {
      if ((await redis.get(lockKey).catch(() => null)) === token) await redis.del(lockKey).catch(() => undefined);
    }
  }

  function builder(publicKey: string, chain: ChainAccount) {
    return new TransactionBuilder(new Account(publicKey, chain.sequence), { fee: MAX_FEE_STROOPS, networkPassphrase: config.networkPassphrase }).setTimeout(120);
  }

  /** Sends a transaction for a recorded move: hash saved first, then sent. 'pending' when the network did not answer. */
  async function sendFor(moveId: string, tx: Transaction): Promise<{ outcome: 'confirmed' | 'pending'; ledger: number | null; hash: string }> {
    const hash = tx.hash().toString('hex');
    await stellarMainnetClient.markSubmitted(moveId, hash);
    try {
      const result = await network.submit(tx);
      return { outcome: 'confirmed', ledger: result.ledger, hash };
    } catch (error) {
      if (error instanceof MainnetSubmitError && error.timedOut) return { outcome: 'pending', ledger: null, hash };
      await stellarMainnetClient.markFailed(moveId, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /* ── opening ─────────────────────────────────────────────────────────── */

  async function addTrustlines(row: { userId: string; publicKey: string; derivationIndex: number }, chain: ChainAccount): Promise<boolean> {
    const missing = TRUSTED.filter((c) => !chain.trusts.includes(c));
    if (missing.length === 0) return true;
    return withLock(row.publicKey, async () => {
      const move = await stellarMainnetClient.createMove({
        userId: row.userId, publicKey: row.publicKey, kind: 'TRUST',
        // One per sequence number: asking twice on one state makes one transaction.
        reference: `trust:${row.publicKey}:${chain.sequence}`, asset: 'XLM', amount: '0',
      });
      if (move.status !== 'PENDING') return move.status === 'CONFIRMED';
      const b = builder(row.publicKey, chain);
      for (const coin of missing) b.addOperation(Operation.changeTrust({ asset: COINS[coin] }));
      const tx = b.build();
      tx.sign(keypair(row.derivationIndex));
      try {
        const sent = await sendFor(move.id, tx);
        if (sent.outcome === 'confirmed') {
          await stellarMainnetClient.markConfirmed(move.id, sent.ledger);
          await stellarMainnetClient.markTrusted(row.publicKey);
          return true;
        }
      } catch (error) {
        console.warn('[stellar-mainnet] trustlines failed', { publicKey: row.publicKey, error: error instanceof Error ? error.message : String(error) });
      }
      return false;
    });
  }

  /** Whether a payment's transaction is one of ours that is not a deposit for this person. */
  async function notADeposit(userId: string, txHash: string): Promise<boolean> {
    return stellarMainnetClient.isOurTransaction(userId, txHash);
  }

  /** Payments that came in since the last look, into the history once each. */
  async function readDeposits(row: { userId: string; publicKey: string; paymentsCursor: string | null }): Promise<string | null> {
    let cursor = row.paymentsCursor;
    const p = await prices.current().catch(() => null);
    for (let page = 0; page < 3; page += 1) {
      const payments = await network.payments(row.publicKey, cursor, 50);
      for (const pay of payments) {
        cursor = pay.pagingToken;
        if (pay.to !== row.publicKey || pay.from === row.publicKey || !pay.coin) continue;
        if (await notADeposit(row.userId, pay.txHash)) continue;
        await stellarMainnetClient.recordDeposit({
          userId: row.userId, publicKey: row.publicKey, operationId: pay.id, txHash: pay.txHash, asset: pay.coin,
          amount: pay.amount, counterparty: pay.from, memo: pay.memo, amountUsd: p ? usdOf(pay.coin, Number(pay.amount), p) : 0,
          ledger: pay.ledger, at: new Date(pay.at),
        });
      }
      if (payments.length < 50) break;
    }
    return cursor;
  }

  /**
   * Look at an account on Stellar: note when it opened, add the trustlines
   * once there is XLM for them, read new deposits. The chain as it is after.
   */
  async function refresh(row: NonNullable<Awaited<ReturnType<typeof stellarMainnetClient.accountForUser>>>, options: { force?: boolean } = {}): Promise<ChainAccount | null> {
    if (!options.force && row.lastCheckedAt && now().getTime() - row.lastCheckedAt.getTime() < RECHECK_MS) {
      return network.account(row.publicKey);
    }
    let chain = await network.account(row.publicKey);
    if (!chain) {
      await stellarMainnetClient.setChecked(row.publicKey);
      return null;
    }
    if (!row.openedAt) await stellarMainnetClient.markOpened(row.publicKey);
    if (stateOf(chain).state === 'opening') {
      const added = await addTrustlines(row, chain).catch((error) => {
        if (!(error instanceof WalletError && error.code === 'BUSY')) throw error;
        return false;
      });
      if (added) chain = (await network.account(row.publicKey)) ?? chain;
    }
    if (stateOf(chain).state === 'open' && !row.trustedAt) await stellarMainnetClient.markTrusted(row.publicKey);
    const cursor = await readDeposits(row).catch((error) => {
      console.warn('[stellar-mainnet] reading deposits failed', { publicKey: row.publicKey, error: error instanceof Error ? error.message : String(error) });
      return undefined;
    });
    await stellarMainnetClient.setChecked(row.publicKey, cursor);
    return chain;
  }

  /* ── what the app shows ──────────────────────────────────────────────── */

  function describeMove(m: NonNullable<Awaited<ReturnType<typeof stellarMainnetClient.moveByReference>>>) {
    return {
      id: m.id,
      kind: m.kind,
      status: m.status,
      asset: m.asset,
      amount: fmt(Number(m.amount)),
      toAsset: m.toAsset,
      toAmount: m.toAmount === null ? null : fmt(Number(m.toAmount)),
      counterparty: m.counterparty,
      memo: m.memo,
      rideId: m.rideId,
      txHash: m.txHash,
      explorerUrl: m.txHash && m.status === 'CONFIRMED' ? explorerTx(m.txHash) : null,
      createdAt: m.createdAt.toISOString(),
      note: m.status === 'FAILED' ? m.error : null,
    };
  }

  async function limitFor(userId: string) {
    const used = await stellarMainnetClient.usdOutSince(userId, startOfLagosDay(now()));
    return { dailyUsd: config.dailyLimitUsd, usedUsd: Math.round(used * 100) / 100, leftUsd: Math.max(0, Math.floor((config.dailyLimitUsd - used) * 100) / 100) };
  }

  function balancesOf(chain: ChainAccount | null, p: MainnetPrices | null) {
    return COIN_CODES.map((coin) => {
      const amount = balanceOf(chain, coin)?.amount ?? 0;
      return {
        coin,
        amount: fmt(amount),
        spendable: fmt(spendableOf(chain, coin)),
        ngn: p ? Math.round(ngnOf(coin, amount, p)) : null,
        trusted: coin === 'XLM' ? Boolean(chain) : Boolean(chain?.trusts.includes(coin)),
      };
    });
  }

  async function summary(user: { id: string; phone?: string | null }, options: { force?: boolean } = {}) {
    if (!allowed(user)) return { enabled: false as const };
    const row = await stellarMainnetClient.accountForUser(user.id);
    const p = await prices.current().catch(() => null);
    const base = {
      enabled: true as const,
      network: 'mainnet' as const,
      openWithXlm: OPEN_WITH_XLM,
      prices: p ? { usdPerXlm: p.usdPerXlm, ngnPerUsd: Math.round(p.ngnPerUsd * 100) / 100, at: p.at } : null,
    };
    if (!row) return { ...base, account: null, limit: null, history: [] };
    await stellarMainnetClient.touch(user.id);
    const chain = await refresh(row, options);
    const { state, needXlm } = stateOf(chain);
    const balances = balancesOf(chain, p);
    const [limit, history] = await Promise.all([limitFor(user.id), stellarMainnetClient.history(user.id, 30)]);
    return {
      ...base,
      account: {
        publicKey: row.publicKey,
        state,
        needXlm,
        balances,
        worthNgn: p ? balances.reduce((sum, b) => sum + (b.ngn ?? 0), 0) : null,
        takeRides: row.takeRides,
        explorerUrl: `${config.explorerBase}/account/${row.publicKey}`,
      },
      limit,
      history: history.map(describeMove),
    };
  }

  /** "Get my Stellar address": the account is recorded; Stellar opens it when XLM lands. */
  async function open(user: { id: string; phone?: string | null }) {
    if (!allowed(user)) throw new WalletError('NOT_AVAILABLE', 'The Stellar wallet is not available yet.', 403);
    await stellarMainnetClient.ensureAccount(user.id, (index) => keypair(index).publicKey());
    return summary(user, { force: true });
  }

  async function openAccount(user: { id: string; phone?: string | null }) {
    if (!allowed(user)) throw new WalletError('NOT_AVAILABLE', 'The Stellar wallet is not available yet.', 403);
    const row = await stellarMainnetClient.accountForUser(user.id);
    if (!row) throw new WalletError('NO_WALLET', 'Open your Stellar wallet first.', 409);
    return row;
  }

  async function checkLimit(userId: string, usd: number) {
    const limit = await limitFor(userId);
    if (usd > limit.leftUsd + 0.005) {
      throw new WalletError('DAILY_LIMIT', `You can move $${limit.leftUsd.toFixed(2)} more today (of $${config.dailyLimitUsd} a day).`, 409);
    }
  }

  async function needPrices(): Promise<MainnetPrices> {
    const p = await prices.current().catch(() => null);
    if (!p) throw new WalletError('NO_PRICE', 'Prices are not available right now. Try again in a minute.', 503);
    return p;
  }

  function needOpen(chain: ChainAccount | null, coins: CoinCode[]) {
    if (!chain) throw new WalletError('NOT_OPEN', 'Your Stellar wallet opens when your first XLM lands.', 409);
    for (const coin of coins) {
      if (coin !== 'XLM' && !chain.trusts.includes(coin)) throw new WalletError('NOT_OPEN', 'Your wallet is still being set up. Try again in a minute.', 409);
    }
    const xlm = balanceOf(chain, 'XLM');
    const feeMoney = (xlm?.amount ?? 0) - (xlm?.sellingLiabilities ?? 0) - (2 + chain.subentries) * BASE_RESERVE_XLM;
    if (feeMoney < 0.01) {
      throw new WalletError('NEED_FEE_XLM', 'Add a little XLM for network fees.', 409);
    }
  }

  function refuseSubmit(error: unknown, kind: 'swap' | 'send'): never {
    const codes = error instanceof MainnetSubmitError ? error.codes : [];
    if (codes.includes('op_under_dest_min')) throw new WalletError('PRICE_MOVED', 'The price moved more than 1%. Nothing was swapped. Check the new price.', 409);
    if (codes.includes('op_too_few_offers')) throw new WalletError('NO_MARKET', 'There is not enough on the market for this right now. Nothing was swapped.', 409);
    if (codes.includes('op_no_trust') || codes.includes('op_no_destination')) throw new WalletError('CANNOT_RECEIVE', 'That address cannot take this coin. Nothing was sent.', 409);
    if (codes.includes('op_underfunded') || codes.includes('tx_insufficient_balance')) throw new WalletError('TOO_MUCH', 'Not enough in your wallet for this. Nothing moved.', 409);
    if (codes.includes('tx_bad_seq')) throw new WalletError('BUSY', 'Your wallet just changed. Try again.', 409);
    console.warn(`[stellar-mainnet] ${kind} refused`, { codes, error: error instanceof Error ? error.message : String(error) });
    throw new WalletError('NOT_SENT', kind === 'swap' ? 'The swap did not go through. Nothing was swapped.' : 'It did not go through. Nothing was sent.', 502);
  }

  /* ── swap ────────────────────────────────────────────────────────────── */

  async function quoteSwap(user: { id: string; phone?: string | null }, input: { from: unknown; to: unknown; amount: unknown }) {
    const row = await openAccount(user);
    if (!isCoin(input.from) || !isCoin(input.to) || input.from === input.to) throw new WalletError('BAD_COINS', 'Pick two different coins.');
    const from = input.from;
    const to = input.to;
    const amount = parseAmount(input.amount);
    const chain = await network.account(row.publicKey);
    needOpen(chain, [from, to]);
    const spendable = spendableOf(chain, from);
    if (Number(amount) > spendable) {
      throw new WalletError('TOO_MUCH', from === 'XLM'
        ? `You can swap up to ${fmt(spendable)} XLM (3 XLM stays for Stellar).`
        : `You can swap up to ${fmt(spendable)} ${from}.`, 409);
    }
    const p = await needPrices();
    const usd = usdOf(from, Number(amount), p);
    await checkLimit(user.id, usd);
    const paths = await network.strictSendPaths(COINS[from], amount, COINS[to]).catch(() => []);
    const best = paths[0];
    if (!best || !(Number(best.destinationAmount) > 0)) throw new WalletError('NO_MARKET', 'There is no market for this swap right now.', 409);
    const destAmount = fmt(Number(best.destinationAmount));
    const destMin = fmt(Number(best.destinationAmount) * (1 - SWAP_SLIPPAGE));
    const quoteId = randomUUID();
    const saved: SavedQuote = {
      userId: user.id, from, to, amount, destAmount, destMin, usd,
      path: best.path.map((a) => (a.isNative() ? null : { code: a.getCode(), issuer: a.getIssuer() })),
    };
    await redis.set(`stellar-mainnet:quote:${quoteId}`, JSON.stringify(saved), QUOTE_TTL_SECONDS);
    return {
      quoteId, from, to, amount, destAmount, destMin,
      rate: fmt(Number(best.destinationAmount) / Number(amount)),
      usd: Math.round(usd * 100) / 100,
      wheelersFee: 0,
      expiresAt: new Date(now().getTime() + QUOTE_TTL_SECONDS * 1000).toISOString(),
      intent: `swap|${quoteId}`,
    };
  }

  async function swap(user: { id: string; phone?: string | null }, input: { quoteId: unknown; approval?: Approval | null }) {
    const row = await openAccount(user);
    const quoteId = typeof input.quoteId === 'string' && /^[0-9a-f-]{36}$/.test(input.quoteId) ? input.quoteId : null;
    if (!quoteId) throw new WalletError('QUOTE_EXPIRED', 'That price ran out. Check the new one.', 409);
    const reference = `swap:${quoteId}`;
    // Asked again after it went (a retry): the same swap, not a second one.
    const done = await stellarMainnetClient.moveByReference(reference);
    if (done && done.userId === user.id) return describeMove(done);
    const raw = await redis.get(`stellar-mainnet:quote:${quoteId}`).catch(() => null);
    const quote = raw ? JSON.parse(raw) as SavedQuote : null;
    if (!quote || quote.userId !== user.id) throw new WalletError('QUOTE_EXPIRED', 'That price ran out. Check the new one.', 409);
    await approvals.check(user.id, `swap|${quoteId}`, input.approval);
    await redis.del(`stellar-mainnet:quote:${quoteId}`).catch(() => undefined);
    return withLock(row.publicKey, async () => {
      const chain = await network.account(row.publicKey);
      needOpen(chain, [quote.from, quote.to]);
      if (Number(quote.amount) > spendableOf(chain, quote.from)) throw new WalletError('TOO_MUCH', 'Not enough in your wallet for this any more.', 409);
      await checkLimit(user.id, quote.usd);
      const move = await stellarMainnetClient.createMove({
        userId: user.id, publicKey: row.publicKey, kind: 'SWAP', reference, asset: quote.from, amount: quote.amount,
        toAsset: quote.to, toAmount: quote.destAmount, amountUsd: quote.usd,
      });
      // The same quote sent twice, the first already through: that one, not a second swap.
      if (move.status !== 'PENDING' || move.userId !== user.id) return describeMove(move);
      const tx = builder(row.publicKey, chain!).addOperation(Operation.pathPaymentStrictSend({
        sendAsset: COINS[quote.from], sendAmount: quote.amount, destination: row.publicKey,
        destAsset: COINS[quote.to], destMin: quote.destMin,
        path: quote.path.map((a) => (a ? new Asset(a.code, a.issuer) : Asset.native())),
      })).build();
      tx.sign(keypair(row.derivationIndex));
      let sent;
      try {
        sent = await sendFor(move.id, tx);
      } catch (error) {
        refuseSubmit(error, 'swap');
      }
      if (sent.outcome === 'confirmed') {
        const got = await network.delivered(sent.hash).catch(() => null);
        await stellarMainnetClient.markConfirmed(move.id, sent.ledger, { toAmount: got });
      }
      return describeMove((await stellarMainnetClient.moveByReference(reference))!);
    });
  }

  /* ── send ────────────────────────────────────────────────────────────── */

  function sendIntent(input: { asset?: unknown; amount?: unknown; destination?: unknown; memo?: unknown; requestId?: unknown }) {
    if (!isCoin(input.asset)) throw new WalletError('BAD_COIN', 'Pick XLM, USDC or NGNC.');
    const amount = parseAmount(input.amount);
    const destination = typeof input.destination === 'string' ? input.destination.trim() : '';
    if (!StrKey.isValidEd25519PublicKey(destination)) {
      throw new WalletError('BAD_ADDRESS', 'That is not a Stellar address. It starts with G and is 56 characters long.');
    }
    const memoText = input.memo === undefined || input.memo === null ? '' : String(input.memo).trim();
    parseMemo(memoText);
    const requestId = typeof input.requestId === 'string' && /^[0-9a-f-]{36}$/i.test(input.requestId) ? input.requestId.toLowerCase() : null;
    if (!requestId) throw new WalletError('BAD_REQUEST', 'Update the app and try again.');
    return { asset: input.asset, amount, destination, memoText, requestId, intent: `send|${requestId}|${input.asset}|${amount}|${destination}|${memoText}` };
  }

  /** Checks a send before the confirm sheet, so nobody confirms something that cannot go. */
  async function checkSend(user: { id: string; phone?: string | null }, input: Parameters<typeof sendIntent>[0]) {
    const row = await openAccount(user);
    const s = sendIntent(input);
    if (s.destination === row.publicKey) throw new WalletError('SAME_ADDRESS', 'That is your own address.');
    const chain = await network.account(row.publicKey);
    needOpen(chain, [s.asset]);
    const spendable = spendableOf(chain, s.asset);
    if (Number(s.amount) > spendable) {
      throw new WalletError('TOO_MUCH', s.asset === 'XLM'
        ? `You can send up to ${fmt(spendable)} XLM (3 XLM stays for Stellar).`
        : `You can send up to ${fmt(spendable)} ${s.asset}.`, 409);
    }
    const p = await needPrices();
    const usd = usdOf(s.asset, Number(s.amount), p);
    await checkLimit(user.id, usd);
    const dest = await network.account(s.destination);
    let createsAccount = false;
    if (!dest) {
      if (s.asset !== 'XLM') throw new WalletError('CANNOT_RECEIVE', `That address is not open on Stellar yet, so it cannot take ${s.asset}.`, 409);
      if (Number(s.amount) < 1) throw new WalletError('CANNOT_RECEIVE', 'That address is not open on Stellar yet: send at least 1 XLM to open it.', 409);
      createsAccount = true;
    } else if (s.asset !== 'XLM' && !dest.trusts.includes(s.asset)) {
      throw new WalletError('CANNOT_RECEIVE', `That address cannot take ${s.asset} yet.`, 409);
    }
    return { row, s, chain: chain!, usd, createsAccount };
  }

  async function send(user: { id: string; phone?: string | null }, input: Parameters<typeof sendIntent>[0] & { approval?: Approval | null }) {
    const first = sendIntent(input);
    const reference = `send:${user.id}:${first.requestId}`;
    const done = await stellarMainnetClient.moveByReference(reference);
    if (done) return describeMove(done);
    const checked = await checkSend(user, input);
    await approvals.check(user.id, first.intent, input.approval);
    const security = await walletSecurityClient.getState(user.id);
    if (security.withdrawalsFrozenUntil && security.withdrawalsFrozenUntil > now()) {
      throw new WalletError('SENDS_PAUSED', 'For your safety, sending is paused for a day after a PIN reset. Swaps and rides work as normal.', 403);
    }
    const { row, s } = checked;
    return withLock(row.publicKey, async () => {
      // Read again inside the lock: what was checked may have moved.
      const again = await checkSend(user, input);
      const move = await stellarMainnetClient.createMove({
        userId: user.id, publicKey: row.publicKey, kind: 'SEND', reference, asset: s.asset, amount: s.amount,
        counterparty: s.destination, memo: s.memoText || null, amountUsd: again.usd,
      });
      if (move.status !== 'PENDING') return describeMove(move);
      const b = builder(row.publicKey, again.chain);
      b.addOperation(again.createsAccount
        ? Operation.createAccount({ destination: s.destination, startingBalance: s.amount })
        : Operation.payment({ destination: s.destination, asset: COINS[s.asset], amount: s.amount }));
      const memo = parseMemo(s.memoText);
      if (memo) b.addMemo(memo);
      const tx = b.build();
      tx.sign(keypair(row.derivationIndex));
      let sent;
      try {
        sent = await sendFor(move.id, tx);
      } catch (error) {
        refuseSubmit(error, 'send');
      }
      if (sent.outcome === 'confirmed') await stellarMainnetClient.markConfirmed(move.id, sent.ledger);
      return describeMove((await stellarMainnetClient.moveByReference(reference))!);
    });
  }

  /** The confirm sheet: what the person is about to approve, and a passkey challenge bound to it. */
  async function startApproval(user: { id: string; phone?: string | null }, input: { kind?: unknown; quoteId?: unknown } & Parameters<typeof sendIntent>[0]) {
    if (input.kind === 'swap') {
      await openAccount(user);
      const quoteId = typeof input.quoteId === 'string' ? input.quoteId : '';
      const raw = quoteId ? await redis.get(`stellar-mainnet:quote:${quoteId}`).catch(() => null) : null;
      const quote = raw ? JSON.parse(raw) as SavedQuote : null;
      if (!quote || quote.userId !== user.id) throw new WalletError('QUOTE_EXPIRED', 'That price ran out. Check the new one.', 409);
      return approvals.start(user.id, `swap|${quoteId}`);
    }
    if (input.kind === 'send') {
      const { s } = await checkSend(user, input);
      return approvals.start(user.id, s.intent);
    }
    throw new WalletError('BAD_REQUEST', 'Nothing to confirm.');
  }

  async function setTakeRides(user: { id: string; phone?: string | null; role?: string | null }, on: unknown) {
    const row = await openAccount(user);
    if (typeof on !== 'boolean') throw new WalletError('BAD_REQUEST', 'Say on or off.');
    if (on && !row.trustedAt) throw new WalletError('NOT_OPEN', 'Your Stellar wallet needs to be open first.', 409);
    await stellarMainnetClient.setTakeRides(user.id, on);
    return { takeRides: on };
  }

  /* ── the job ─────────────────────────────────────────────────────────── */

  /** Moves sent but not yet known: landed, failed, or never arrived. */
  async function settleSent(): Promise<number> {
    let settled = 0;
    for (const m of await stellarMainnetClient.unsettled(new Date(now().getTime() - 15_000))) {
      if (!m.txHash) continue;
      const seen = await network.transaction(m.txHash).catch(() => undefined);
      if (seen === undefined) continue;
      if (seen?.successful) {
        const got = m.kind === 'SWAP' ? await network.delivered(m.txHash).catch(() => null) : null;
        await stellarMainnetClient.markConfirmed(m.id, seen.ledger, { toAmount: got });
        if (m.kind === 'TRUST') await stellarMainnetClient.markTrusted(m.publicKey);
        settled += 1;
      } else if (seen && !seen.successful) {
        await stellarMainnetClient.markFailed(m.id, 'failed on the network');
        settled += 1;
      } else if (m.submittedAt && now().getTime() - m.submittedAt.getTime() > LOST_AFTER_MS) {
        await stellarMainnetClient.markFailed(m.id, 'never reached the network');
        settled += 1;
      }
    }
    return settled;
  }

  /** One pass: accounts waiting to open or in use lately, a few at a time (the public Horizon allows ~1 call a second). */
  async function watch(limit = 20): Promise<number> {
    let looked = 0;
    for (const row of await stellarMainnetClient.accountsToWatch(limit, now())) {
      await refresh(row, { force: true }).catch((error) => {
        console.warn('[stellar-mainnet] watch failed', { publicKey: row.publicKey, error: error instanceof Error ? error.message : String(error) });
      });
      looked += 1;
    }
    return looked;
  }

  return {
    config,
    allowed,
    summary,
    open,
    quoteSwap,
    swap,
    checkSend,
    send,
    startApproval,
    setTakeRides,
    settleSent,
    watch,
    refresh,
    feeAccountPublicKey: () => keypair(0).publicKey(),
  };
}

export type MainnetWallet = ReturnType<typeof createMainnetWallet>;

/** On the one gateway process that runs jobs: every minute, settle what was sent and watch accounts. */
export function startMainnetJob(wallet: MainnetWallet, shouldRun: () => Promise<boolean>, everyMs = 60_000): () => void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void (async () => {
      if (!(await shouldRun().catch(() => false))) return;
      await wallet.settleSent().catch((error) => console.warn('[stellar-mainnet] settle failed', { error: error instanceof Error ? error.message : String(error) }));
      await wallet.watch().catch((error) => console.warn('[stellar-mainnet] watch failed', { error: error instanceof Error ? error.message : String(error) }));
    })().finally(() => {
      busy = false;
    });
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
