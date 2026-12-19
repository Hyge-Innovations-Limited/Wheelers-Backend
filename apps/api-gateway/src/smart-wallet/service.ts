import { createHash, randomUUID } from 'crypto';
import { StrKey, xdr } from '@stellar/stellar-sdk';
import { prisma } from '@wheleers/db';
import type { RedisClient } from '../redis/client';
import { ChainError, newSalt, type Chain } from './chain';
import { COINS, DECIMALS, isCoin, phoneKey, type Coin, type SmartWalletConfig } from './config';
import type { FxSource } from './fx';
import { arrivalText, type ArrivalWatcher } from './arrivals';
import { overLimit } from '../trip-chat/limits';
import {
  addressVal,
  boolVal,
  bytesNVal,
  coinLimitVal,
  coseToRawP256,
  derToRawLowS,
  i128Val,
  keyData,
  signerVal,
  u32Val,
  webauthnSigData,
} from './scval';

/**
 * The passkey crypto wallet's rules (riders only). The server builds each
 * move, the rider's phone signs it with a passkey, the relayer sends it and
 * pays the fee. Nothing here can sign for a wallet: a move without the
 * passkey's signature is refused by the wallet contract itself.
 */

export class SmartWalletError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
  }
}

/** XLM's dollar price, from Stellar's market (its naira side is not used: Stellar's NGNC market is far off the real rate). */
export interface PriceSource {
  current(): Promise<{ usdPerXlm: number } | null>;
}

/** Ride prices in USDC hold for 30 minutes (Timi, 19 Dec 2026), the same for every rider. */
export const USDC_RATE_WINDOW_MS = 30 * 60 * 1000;
/** With no fresh market price, the last rate is kept this long, then prices show in naira only. */
const RATE_KEEP_MS = 2 * 3600 * 1000;

/** A naira price in USDC at a rate, with the partner's fee, rounded up to the cent (the partner is never short). */
export function usdcForNaira(ngn: number, ngnPerUsd: number, feePercent: number): number {
  const cents = (ngn / ngnPerUsd) * (1 + feePercent / 100) * 100;
  return Math.ceil(Number(cents.toFixed(6))) / 100;
}

export interface SmartWalletDeps {
  config: SmartWalletConfig;
  chain: Chain;
  prices: PriceSource;
  /** Naira per dollar as crypto apps price it (fx.ts). */
  fx: FxSource;
  redis: RedisClient;
  /** Allowed origins of a passkey answer (PASSKEY_ORIGINS). */
  origins: () => string[];
  /** The passkeys' site (PASSKEY_RP_ID, wheelersng.com). */
  rpId: () => string;
  /** Coins sent to riders' wallets (arrivals.ts); with tellRider, each one is a WhatsApp line. */
  arrivals?: ArrivalWatcher;
  tellRider?: (userId: string, text: string) => Promise<void>;
  now?: () => Date;
}

type User = { id: string; phone?: string | null; role?: string | null };

const SIGNER_DELAY_MS = 24 * 3600 * 1000;
const UPGRADE_DELAY_MS = 48 * 3600 * 1000;
/** A prepared move waits this long for the passkey (the auth expires a little later on-chain). */
const PREPARED_FOR_MS = 4 * 60 * 1000;
const RELAYER_LOCK = 'smart-wallet:relayer';
const RELAYER_SEQ = 'smart-wallet:relayer-seq';
const JOBS_LOCK = 'smart-wallet:jobs';

const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const fromB64u = (s: unknown, what: string): Buffer => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(s) || s.length > 4096) throw new SmartWalletError('BAD_PASSKEY_ANSWER', `The passkey answer is missing its ${what}.`);
  return Buffer.from(s, 'base64url');
};

/** "12.5" in a coin's smallest unit; null when it is not a plain positive amount with at most 7 decimals. */
export function toUnits(amount: unknown): bigint | null {
  const s = typeof amount === 'number' ? String(amount) : typeof amount === 'string' ? amount.trim() : '';
  const m = /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(s);
  if (!m) return null;
  const units = BigInt(m[1]) * 10n ** BigInt(DECIMALS) + BigInt((m[2] ?? '').padEnd(DECIMALS, '0') || '0');
  return units > 0n ? units : null;
}

export const fromUnits = (units: bigint | string) => {
  const v = BigInt(units);
  const whole = v / 10n ** BigInt(DECIMALS);
  const frac = (v % 10n ** BigInt(DECIMALS)).toString().padStart(DECIMALS, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
};

export function createSmartWallet(deps: SmartWalletDeps) {
  const { config, chain, redis } = deps;
  const now = deps.now ?? (() => new Date());
  const net = { chain: 'stellar', network: config.network };

  function allowed(user: User): boolean {
    if (user.role === 'DRIVER') return false; // Timi, 19 Dec 2026: drivers see no crypto.
    if (config.mode === 'on') return true;
    return Boolean(user.phone && config.testers.has(phoneKey(user.phone)));
  }

  function mustBeAllowed(user: User) {
    if (!allowed(user)) throw new SmartWalletError('NOT_AVAILABLE', 'The crypto wallet is not available yet.', 403);
  }

  /** One relayer transaction at a time across every gateway process (one sequence number). */
  async function withRelayer<T>(fn: () => Promise<T>): Promise<T> {
    const token = randomUUID();
    for (let i = 0; i < 40; i++) {
      if (await redis.setIfNotExists(RELAYER_LOCK, token, 30)) {
        try {
          return await fn();
        } finally {
          if ((await redis.get(RELAYER_LOCK)) === token) await redis.del(RELAYER_LOCK);
        }
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new SmartWalletError('BUSY', 'The wallet is busy. Try again in a moment.', 503);
  }

  async function walletOf(userId: string) {
    return prisma.smartWallet.findUnique({ where: { userId_chain_network: { userId, ...net } } });
  }

  async function readyWallet(user: User) {
    mustBeAllowed(user);
    const w = await walletOf(user.id);
    if (!w) throw new SmartWalletError('NO_WALLET', 'Create your crypto wallet first.', 404);
    if (w.status !== 'READY') throw new SmartWalletError('NOT_READY', 'Your wallet is still being made. Try again in a minute.', 409);
    return w;
  }

  /** The rider's passkey as a wallet signer, or an error saying why it cannot be one. */
  async function passkeySigner(userId: string, credentialId: unknown) {
    if (typeof credentialId !== 'string' || !credentialId) throw new SmartWalletError('PASSKEY_REQUIRED', 'Choose a passkey.');
    const passkey = await prisma.passkey.findFirst({ where: { userId, credentialId } });
    if (!passkey) throw new SmartWalletError('PASSKEY_NOT_FOUND', 'That passkey is not on your account.', 404);
    const raw = coseToRawP256(new Uint8Array(passkey.publicKey));
    if (!raw) throw new SmartWalletError('PASSKEY_NOT_SUPPORTED', 'This passkey cannot sign for a wallet. Make a new one on this phone.');
    const data = keyData(raw, Buffer.from(credentialId, 'base64url'));
    return { passkey, raw, data, val: signerVal(config.verifierId, data) };
  }

  async function balances(address: string): Promise<Record<Coin, bigint>> {
    const out = {} as Record<Coin, bigint>;
    for (const coin of COINS) {
      const v = await chain.read<bigint | number>(config.tokens[coin], 'balance', [addressVal(address)]).catch(() => 0n);
      out[coin] = BigInt(v);
    }
    return out;
  }

  /** Worth in naira at the same half-hour rate ride prices use; a coin with no price shows none, and so does the total. */
  async function nairaOf(b: Record<Coin, bigint>) {
    const [rate, p] = await Promise.all([windowRate(), deps.prices.current().catch(() => null)]);
    const usdPer: Record<Coin, number | null> = { USDC: 1, XLM: p?.usdPerXlm ?? null };
    const coins = COINS.map((coin) => {
      const per = usdPer[coin];
      const ngn = rate && per !== null ? Math.round((Number(b[coin]) / 10 ** DECIMALS) * per * rate.ngnPerUsd) : b[coin] === 0n ? 0 : null;
      return { coin, amount: fromUnits(b[coin]), ngn };
    });
    return { totalNgn: rate && coins.every((c) => c.ngn !== null) ? coins.reduce((sum, c) => sum + (c.ngn ?? 0), 0) : null, coins };
  }

  async function summary(user: User) {
    if (!allowed(user)) return { enabled: false as const };
    const base = { enabled: true as const, network: config.network, rpId: deps.rpId(), swap: config.swap, ridePay: config.ridePay };
    let w = await walletOf(user.id);
    // Being made: look now rather than wait for the minute job, so the app's wallet opens as soon as it is there.
    if (w && w.status === 'CREATING') {
      const made = await prisma.walletMove.findFirst({ where: { walletId: w.id, kind: 'create', status: 'SUBMITTED' } });
      if (made) {
        await settle(made.id).catch(() => undefined);
        w = await walletOf(user.id);
      }
    }
    const passkeys = await prisma.passkey.findMany({ where: { userId: user.id }, select: { credentialId: true, deviceName: true, publicKey: true } });
    const usable = passkeys.filter((p) => coseToRawP256(new Uint8Array(p.publicKey))).map((p) => ({ credentialId: p.credentialId, deviceName: p.deviceName }));
    if (!w) return { ...base, wallet: null, passkeys: usable };
    if (w.status !== 'READY') return { ...base, wallet: { address: w.address, status: w.status }, passkeys: usable };
    const b = await balances(w.address);
    const signers = await prisma.walletSigner.findMany({ where: { walletId: w.id, status: { in: ['ACTIVE', 'ADDING', 'REMOVING'] } }, orderBy: { createdAt: 'asc' } });
    const moves = await prisma.walletMove.findMany({
      where: { walletId: w.id, status: { in: ['SUBMITTED', 'SUCCESS'] }, kind: { in: ['create', 'send', 'add-phone', 'remove-phone', 'upgrade', 'apply-upgrade'] } },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    const upgrade = await prisma.walletMove.findFirst({ where: { walletId: w.id, kind: 'upgrade', status: 'SUCCESS', detail: { path: ['applied'], equals: false } }, orderBy: { createdAt: 'desc' } });
    return {
      ...base,
      passkeys: usable,
      wallet: {
        address: w.address,
        status: w.status,
        version: w.version,
        explorer: `${config.explorerBase}/contract/${w.address}`,
        ...(await nairaOf(b)),
        dailyLimit: { USDC: fromUnits(config.daily.USDC), XLM: fromUnits(config.daily.XLM) },
        phones: signers.map((s) => ({ credentialId: s.credentialId, deviceName: s.deviceName, status: s.status, changeId: s.changeId, readyAt: s.readyAt })),
        update: {
          available: w.wasmHash !== config.wasmHash.toString('hex'),
          pending: upgrade ? { readyAt: (upgrade.detail as { readyAt?: string } | null)?.readyAt ?? null } : null,
        },
        history: moves.map((m) => ({ id: m.id, kind: m.kind, coin: m.coin, amount: m.amount ? fromUnits(m.amount) : null, to: m.toAddress, status: m.status, at: m.createdAt, tx: m.txHash ? `${config.explorerBase}/tx/${m.txHash}` : null })),
      },
    };
  }

  async function create(user: User, body: Record<string, unknown>) {
    mustBeAllowed(user);
    const signer = await passkeySigner(user.id, body['credentialId']);
    // One create at a time per rider (the app and the page tapped together would deploy twice,
    // and the loser's failure would mark a wallet that exists as FAILED).
    const lock = `smart-wallet:create:${user.id}`;
    const token = randomUUID();
    if (!(await redis.setIfNotExists(lock, token, 60))) return summary(user);
    try {
      return await createOnce(user, signer);
    } finally {
      if ((await redis.get(lock)) === token) await redis.del(lock);
    }
  }

  async function createOnce(user: User, signer: Awaited<ReturnType<typeof passkeySigner>>) {
    let w = await walletOf(user.id);
    if (w && w.status !== 'FAILED') return summary(user);
    if (w) {
      // Marked FAILED, but there on the network after all (a slow network, not a failure): it is made.
      const ids = await chain.read<number[]>(w.address, 'rule_ids', []).catch(() => null);
      if (Array.isArray(ids) && ids.length) {
        await prisma.smartWallet.update({ where: { id: w.id }, data: { status: 'READY', readyAt: now(), ruleIds: ids.map(Number) } });
        return summary(user);
      }
    }
    if (!w) {
      const salt = newSalt();
      w = await prisma.smartWallet.create({
        data: { userId: user.id, ...net, address: chain.walletAddress(salt), salt, wasmHash: config.wasmHash.toString('hex'), ruleIds: [] },
      }).catch(async () => (await walletOf(user.id))!);
      if (w.status !== 'CREATING' || w.createHash) return summary(user);
      await prisma.walletSigner.create({
        data: { walletId: w.id, credentialId: signer.passkey.credentialId, publicKey: signer.raw, keyData: signer.data, status: 'ACTIVE', deviceName: signer.passkey.deviceName },
      });
    } else {
      // A failed deploy is tried again at the same address, with the same first passkey.
      await prisma.smartWallet.update({ where: { id: w.id }, data: { status: 'CREATING', createHash: null } });
    }
    const first = await prisma.walletSigner.findFirst({ where: { walletId: w.id, status: 'ACTIVE' }, orderBy: { createdAt: 'asc' } });
    const firstVal = first ? signerVal(config.verifierId, first.keyData) : signer.val;
    const args = [
      firstVal,
      addressVal(config.policyId),
      xdr.ScVal.scvVec(COINS.map((c) => coinLimitVal(config.tokens[c], config.daily[c]))),
      u32Val(config.periodLedgers),
    ];
    try {
      const sent = await withRelayer(() => chain.deployWallet(Buffer.from(w!.salt), args));
      await prisma.smartWallet.update({ where: { id: w.id }, data: { createHash: sent.hash } });
      await prisma.walletMove.create({ data: { walletId: w.id, userId: user.id, kind: 'create', status: 'SUBMITTED', txHash: sent.hash } });
    } catch (error) {
      await prisma.smartWallet.update({ where: { id: w.id }, data: { status: 'FAILED' } });
      console.error('[smart-wallet] create failed', { userId: user.id, error: error instanceof Error ? error.message : String(error) });
      throw new SmartWalletError('CREATE_FAILED', 'Your wallet could not be made just now. Try again.', 502);
    }
    return summary(user);
  }

  /**
   * The rate ride prices are shown at in USDC: set once per half hour (on the
   * hour and at half past) from the market, the same for every rider, and only
   * shown to a rider whose wallet is made. Null: prices show in naira only.
   */
  type Rate = { ngnPerUsd: number; at: number };
  const readRate = async (k: string): Promise<Rate | null> => {
    const raw = await redis.get(k).catch(() => null);
    if (!raw) return null;
    try {
      const r = JSON.parse(raw) as Rate;
      return Number.isFinite(r.ngnPerUsd) && r.ngnPerUsd > 0 ? r : null;
    } catch {
      return null;
    }
  };

  /** This half hour's rate: the first request in it reads the market and sets it for everyone (Redis). */
  async function windowRate(): Promise<Rate | null> {
    const t = now().getTime();
    const windowStart = Math.floor(t / USDC_RATE_WINDOW_MS) * USDC_RATE_WINDOW_MS;
    const key = `smart-wallet:usdc-rate:${windowStart}`;
    const set = await readRate(key);
    if (set) return set;
    const ngnPerUsd = await deps.fx.ngnPerUsd().catch(() => null);
    if (ngnPerUsd) {
      const fresh: Rate = { ngnPerUsd, at: windowStart };
      if (await redis.setIfNotExists(key, JSON.stringify(fresh), Math.ceil(RATE_KEEP_MS / 1000))) {
        await redis.set('smart-wallet:usdc-rate:last', JSON.stringify(fresh), Math.ceil(RATE_KEEP_MS / 1000)).catch(() => undefined);
      }
      return (await readRate(key)) ?? fresh;
    }
    const last = await readRate('smart-wallet:usdc-rate:last');
    return last && t - last.at < RATE_KEEP_MS ? last : null;
  }

  /**
   * The rate ride prices are shown at in USDC (+ the partner's fee): set once
   * per half hour (on the hour and at half past), the same for every rider,
   * shown only to a rider whose wallet is made. No rate: naira only.
   */
  async function usdcRate(user: User) {
    if (!allowed(user)) return { enabled: false as const };
    const [w, rate] = await Promise.all([walletOf(user.id), windowRate()]);
    const windowStart = Math.floor(now().getTime() / USDC_RATE_WINDOW_MS) * USDC_RATE_WINDOW_MS;
    return {
      enabled: true as const,
      show: w?.status === 'READY' && rate !== null,
      ngnPerUsd: rate?.ngnPerUsd ?? null,
      feePercent: config.usdcFeePercent,
      setAt: rate ? new Date(rate.at).toISOString() : null,
      nextAt: new Date(windowStart + USDC_RATE_WINDOW_MS).toISOString(),
    };
  }

  /** Builds a move for the passkey to sign. */
  async function prepare(user: User, body: Record<string, unknown>) {
    const w = await readyWallet(user);
    const kind = body['kind'];
    const requestId = typeof body['requestId'] === 'string' && body['requestId'].length <= 80 ? body['requestId'] : null;
    if (requestId) {
      const same = await prisma.walletMove.findUnique({ where: { userId_requestId: { userId: user.id, requestId } } });
      if (same && same.status === 'PREPARED' && same.createdAt.getTime() > now().getTime() - PREPARED_FOR_MS) return preparedView(w.id, same);
      if (same) throw new SmartWalletError('ALREADY_DONE', 'This was already sent. Check your history.', 409);
    }
    const since = new Date(now().getTime() - 24 * 3600 * 1000);
    // Every move that reached the network counts, failed ones too: the relayer paid for them
    // (two "send all" signed together: the second fails on the network and still costs a fee).
    if ((await prisma.walletMove.count({ where: { walletId: w.id, createdAt: { gte: since }, OR: [{ status: { in: ['SUBMITTING', 'SUBMITTED', 'SUCCESS'] } }, { txHash: { not: null } }] } })) >= config.movesPerDay) {
      throw new SmartWalletError('TOO_MANY_TODAY', 'That is the most moves for today. Try again tomorrow.', 429);
    }
    const [usdcRule, xlmRule, settingsRule] = w.ruleIds;
    let call: { contract: string; fn: string; args: xdr.ScVal[]; rule: number };
    const record: { kind: string; coin?: string; amount?: string; toAddress?: string; detail?: Record<string, unknown> } = { kind: String(kind) };

    if (kind === 'send') {
      const coin = body['coin'];
      if (!isCoin(coin)) throw new SmartWalletError('BAD_COIN', 'Choose USDC or XLM.');
      const units = toUnits(body['amount']);
      if (!units) throw new SmartWalletError('BAD_AMOUNT', 'Enter an amount above 0.');
      const to = typeof body['to'] === 'string' ? body['to'].trim() : '';
      if (!(StrKey.isValidEd25519PublicKey(to) || StrKey.isValidContract(to))) throw new SmartWalletError('BAD_ADDRESS', 'That is not a Stellar address (G… or C…).');
      if (to === w.address) throw new SmartWalletError('BAD_ADDRESS', 'That is your own wallet.');
      if (units > config.daily[coin]) throw new SmartWalletError('OVER_DAILY_LIMIT', `The most you can send in a day is ${fromUnits(config.daily[coin])} ${coin}.`);
      const have = (await balances(w.address))[coin];
      if (units > have) throw new SmartWalletError('NOT_ENOUGH', `You have ${fromUnits(have)} ${coin}.`);
      call = { contract: config.tokens[coin], fn: 'transfer', args: [addressVal(w.address), addressVal(to), i128Val(units)], rule: coin === 'USDC' ? usdcRule : xlmRule };
      Object.assign(record, { coin, amount: units.toString(), toAddress: to });
    } else if (kind === 'add-phone') {
      const s = await passkeySigner(user.id, body['credentialId']);
      const existing = await prisma.walletSigner.findFirst({ where: { walletId: w.id, credentialId: s.passkey.credentialId, status: { in: ['ACTIVE', 'ADDING', 'REMOVING'] } } });
      if (existing) throw new SmartWalletError('ALREADY_ADDED', 'That phone is already on your wallet.');
      call = { contract: w.address, fn: 'propose_signer_change', args: [boolVal(true), s.val], rule: settingsRule };
      record.detail = { credentialId: s.passkey.credentialId, publicKey: b64u(s.raw), keyData: b64u(s.data), deviceName: s.passkey.deviceName };
    } else if (kind === 'remove-phone') {
      const target = await prisma.walletSigner.findFirst({ where: { walletId: w.id, credentialId: String(body['credentialId'] ?? ''), status: 'ACTIVE' } });
      if (!target) throw new SmartWalletError('NOT_A_PHONE', 'That phone is not on your wallet.', 404);
      if ((await prisma.walletSigner.count({ where: { walletId: w.id, status: 'ACTIVE' } })) <= 1) throw new SmartWalletError('LAST_PHONE', 'Add another phone before removing this one.');
      call = { contract: w.address, fn: 'propose_signer_change', args: [boolVal(false), signerVal(config.verifierId, target.keyData)], rule: settingsRule };
      record.detail = { credentialId: target.credentialId };
    } else if (kind === 'cancel-change') {
      const changeId = Number(body['changeId']);
      const target = await prisma.walletSigner.findFirst({ where: { walletId: w.id, changeId, status: { in: ['ADDING', 'REMOVING'] } } });
      if (!Number.isInteger(changeId) || !target) throw new SmartWalletError('NOTHING_WAITING', 'Nothing is waiting there.', 404);
      call = { contract: w.address, fn: 'cancel_signer_change', args: [u32Val(changeId)], rule: settingsRule };
      record.detail = { changeId, credentialId: target.credentialId };
    } else if (kind === 'upgrade') {
      const target = config.wasmHash.toString('hex');
      if (w.wasmHash === target) throw new SmartWalletError('UP_TO_DATE', 'Your wallet is up to date.');
      call = { contract: w.address, fn: 'propose_upgrade', args: [bytesNVal(config.wasmHash)], rule: settingsRule };
      record.detail = { wasmHash: target };
    } else if (kind === 'cancel-upgrade') {
      call = { contract: w.address, fn: 'cancel_upgrade', args: [], rule: settingsRule };
    } else {
      throw new SmartWalletError('BAD_KIND', 'Unknown request.');
    }

    if (call.rule === undefined) throw new SmartWalletError('NOT_READY', 'Your wallet is still being made. Try again in a minute.', 409);
    let prepared;
    try {
      prepared = await chain.prepare(w.address, call.contract, call.fn, call.args, [call.rule]);
    } catch (error) {
      if (error instanceof ChainError && error.refused) throw new SmartWalletError('REFUSED', 'This cannot be done right now. Nothing has moved.');
      throw error;
    }
    const move = await prisma.walletMove.create({
      data: {
        walletId: w.id,
        userId: user.id,
        ...record,
        requestId,
        status: 'PREPARED',
        txXdr: prepared.txXdr,
        authXdr: prepared.authXdr,
        challenge: b64u(prepared.challenge),
        ruleIds: prepared.ruleIds,
        expiresAtLedger: prepared.expiresAtLedger,
        detail: (record.detail ?? undefined) as never,
      },
    });
    return preparedView(w.id, move);
  }

  async function preparedView(walletId: string, move: { id: string; kind: string; coin: string | null; amount: string | null; toAddress: string | null; challenge: string | null; createdAt: Date }) {
    const phones = await prisma.walletSigner.findMany({ where: { walletId, status: { in: ['ACTIVE', 'REMOVING'] } }, select: { credentialId: true } });
    return {
      moveId: move.id,
      kind: move.kind,
      coin: move.coin,
      amount: move.amount ? fromUnits(move.amount) : null,
      to: move.toAddress,
      fee: 0,
      challenge: move.challenge,
      allowCredentials: phones.map((p) => p.credentialId),
      // Ready for the phone's passkey prompt as they are.
      options: {
        challenge: move.challenge,
        rpId: deps.rpId(),
        allowCredentials: phones.map((p) => ({ id: p.credentialId, type: 'public-key' })),
        userVerification: 'required',
        timeout: 120_000,
      },
      expiresAt: new Date(move.createdAt.getTime() + PREPARED_FOR_MS).toISOString(),
    };
  }

  /** The passkey's answer in; the move out to the network. */
  async function submit(user: User, body: Record<string, unknown>) {
    const w = await readyWallet(user);
    const move = await prisma.walletMove.findFirst({ where: { id: String(body['moveId'] ?? ''), userId: user.id, walletId: w.id } });
    if (!move) throw new SmartWalletError('NOT_FOUND', 'That request is gone. Start again.', 404);
    if (move.status !== 'PREPARED') return moveView(move);
    if (move.createdAt.getTime() < now().getTime() - PREPARED_FOR_MS) {
      await prisma.walletMove.update({ where: { id: move.id }, data: { status: 'EXPIRED' } });
      throw new SmartWalletError('EXPIRED', 'That took too long. Start again.', 410);
    }
    const signer = await prisma.walletSigner.findFirst({ where: { walletId: w.id, credentialId: String(body['credentialId'] ?? ''), status: { in: ['ACTIVE', 'REMOVING'] } } });
    if (!signer) throw new SmartWalletError('NOT_A_PHONE', 'This phone cannot sign for your wallet yet.', 403);
    const authenticatorData = fromB64u(body['authenticatorData'], 'authenticator data');
    const clientData = fromB64u(body['clientDataJSON'], 'client data');
    const signature = fromB64u(body['signature'], 'signature');
    let client: { type?: string; challenge?: string; origin?: string };
    try {
      client = JSON.parse(clientData.toString('utf8'));
    } catch {
      throw new SmartWalletError('BAD_PASSKEY_ANSWER', 'The passkey answer could not be read.');
    }
    if (client.type !== 'webauthn.get' || client.challenge !== move.challenge) throw new SmartWalletError('BAD_PASSKEY_ANSWER', 'The passkey signed something else. Start again.');
    if (!client.origin || !deps.origins().includes(client.origin)) throw new SmartWalletError('BAD_PASSKEY_ANSWER', 'The passkey answer came from somewhere else.');
    // The wallet's verifier does not check which site the passkey belongs to, so we do.
    if (authenticatorData.length < 37 || !authenticatorData.subarray(0, 32).equals(createHash('sha256').update(deps.rpId()).digest())) {
      throw new SmartWalletError('BAD_PASSKEY_ANSWER', 'The passkey answer came from somewhere else.');
    }
    let raw: Buffer;
    try {
      raw = derToRawLowS(signature);
    } catch {
      throw new SmartWalletError('BAD_PASSKEY_ANSWER', 'The passkey signature could not be read.');
    }
    // Claim it before sending, so two taps send once.
    const claimed = await prisma.walletMove.updateMany({ where: { id: move.id, status: 'PREPARED' }, data: { status: 'SUBMITTING' } });
    if (claimed.count !== 1) return moveView((await prisma.walletMove.findUnique({ where: { id: move.id } }))!);
    try {
      const sent = await withRelayer(() =>
        chain.finish({ txXdr: move.txXdr!, authXdr: move.authXdr!, ruleIds: move.ruleIds }, signerVal(config.verifierId, signer.keyData), webauthnSigData(raw, authenticatorData, clientData)),
      );
      return moveView(await prisma.walletMove.update({ where: { id: move.id }, data: { status: 'SUBMITTED', txHash: sent.hash } }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await prisma.walletMove.update({ where: { id: move.id }, data: { status: 'FAILED', error: message.slice(0, 500) } });
      console.warn('[smart-wallet] submit failed', { moveId: move.id, kind: move.kind, error: message });
      throw new SmartWalletError('NOT_SENT', 'Not sent. Your coins have not moved.', error instanceof ChainError && error.refused ? 400 : 502);
    }
  }

  function moveView(m: { id: string; kind: string; status: string; coin: string | null; amount: string | null; toAddress: string | null; txHash: string | null; createdAt: Date }) {
    return { id: m.id, kind: m.kind, status: m.status, coin: m.coin, amount: m.amount ? fromUnits(m.amount) : null, to: m.toAddress, at: m.createdAt, tx: m.txHash ? `${config.explorerBase}/tx/${m.txHash}` : null };
  }

  async function move(user: User, id: string) {
    mustBeAllowed(user);
    const m = await prisma.walletMove.findFirst({ where: { id, userId: user.id } });
    if (!m) throw new SmartWalletError('NOT_FOUND', 'Not found.', 404);
    if (m.status === 'SUBMITTED') await settle(m.id);
    return moveView((await prisma.walletMove.findUnique({ where: { id } }))!);
  }

  // ── Following moves through, and the relayer's own follow-ups ──

  type SignerChangeOnChain = { add: boolean; signer: unknown; ready_at: bigint | number };

  /** The contract's waiting change for this key data, if any. */
  async function findChange(address: string, key: Buffer, add: boolean): Promise<{ id: number; readyAt: Date } | null> {
    const changes = await chain.read<Record<string, SignerChangeOnChain> | Map<number, SignerChangeOnChain>>(address, 'signer_changes', []);
    const entries: Array<[number, SignerChangeOnChain]> = changes instanceof Map ? [...changes.entries()].map(([k, v]) => [Number(k), v]) : Object.entries(changes).map(([k, v]) => [Number(k), v]);
    for (const [id, c] of entries) {
      const signer = c.signer as unknown[];
      const data = Array.isArray(signer) ? signer[2] : null;
      if (c.add === add && data instanceof Uint8Array && Buffer.from(data).equals(key)) return { id, readyAt: new Date(Number(c.ready_at) * 1000) };
    }
    return null;
  }

  /** A submitted move: did it land? Then do what follows from it. */
  async function settle(moveId: string) {
    const m = await prisma.walletMove.findUnique({ where: { id: moveId } });
    if (!m || m.status !== 'SUBMITTED' || !m.txHash) return;
    const s = await chain.status(m.txHash);
    if (s.status === 'NOT_FOUND') {
      if (m.updatedAt.getTime() < now().getTime() - 10 * 60 * 1000) await prisma.walletMove.update({ where: { id: m.id }, data: { status: 'FAILED', error: 'not seen on the network' } });
      return;
    }
    if (s.status === 'FAILED') {
      await prisma.walletMove.update({ where: { id: m.id }, data: { status: 'FAILED', feeStroops: s.feeStroops, error: 'failed on the network' } });
      if (m.kind === 'create') await prisma.smartWallet.updateMany({ where: { id: m.walletId, status: { not: 'READY' } }, data: { status: 'FAILED' } });
      return;
    }
    await prisma.walletMove.update({ where: { id: m.id }, data: { status: 'SUCCESS', feeStroops: s.feeStroops } });
    const w = await prisma.smartWallet.findUnique({ where: { id: m.walletId } });
    if (!w) return;
    const detail = (m.detail ?? {}) as Record<string, string | number | boolean | null>;
    if (m.kind === 'create') {
      const ids = await chain.read<number[]>(w.address, 'rule_ids', []);
      await prisma.smartWallet.update({ where: { id: w.id }, data: { status: 'READY', readyAt: now(), ruleIds: ids.map(Number) } });
    } else if (m.kind === 'add-phone') {
      const key = Buffer.from(String(detail.keyData), 'base64url');
      const change = await findChange(w.address, key, true);
      await prisma.walletSigner.create({
        data: {
          walletId: w.id,
          credentialId: String(detail.credentialId),
          publicKey: Buffer.from(String(detail.publicKey), 'base64url'),
          keyData: key,
          status: 'ADDING',
          changeId: change?.id ?? null,
          readyAt: change?.readyAt ?? new Date(now().getTime() + SIGNER_DELAY_MS),
          deviceName: (detail.deviceName as string | null) ?? null,
        },
      });
    } else if (m.kind === 'remove-phone') {
      const target = await prisma.walletSigner.findFirst({ where: { walletId: w.id, credentialId: String(detail.credentialId), status: 'ACTIVE' } });
      if (target) {
        const change = await findChange(w.address, Buffer.from(target.keyData), false);
        await prisma.walletSigner.update({ where: { id: target.id }, data: { status: 'REMOVING', changeId: change?.id ?? null, readyAt: change?.readyAt ?? new Date(now().getTime() + SIGNER_DELAY_MS) } });
      }
    } else if (m.kind === 'cancel-change') {
      const target = await prisma.walletSigner.findFirst({ where: { walletId: w.id, changeId: Number(detail.changeId), status: { in: ['ADDING', 'REMOVING'] } } });
      if (target) await prisma.walletSigner.update({ where: { id: target.id }, data: target.status === 'ADDING' ? { status: 'CANCELLED', changeId: null } : { status: 'ACTIVE', changeId: null, readyAt: null } });
    } else if (m.kind === 'upgrade') {
      await prisma.walletMove.update({ where: { id: m.id }, data: { detail: { ...detail, applied: false, readyAt: new Date(now().getTime() + UPGRADE_DELAY_MS).toISOString() } } });
    } else if (m.kind === 'cancel-upgrade') {
      await prisma.walletMove.updateMany({ where: { walletId: w.id, kind: 'upgrade', status: 'SUCCESS', detail: { path: ['applied'], equals: false } }, data: { status: 'CANCELLED' } });
    } else if (m.kind === 'apply-change') {
      const target = await prisma.walletSigner.findFirst({ where: { walletId: w.id, changeId: Number(detail.changeId), status: { in: ['ADDING', 'REMOVING'] } } });
      if (target) await prisma.walletSigner.update({ where: { id: target.id }, data: { status: target.status === 'ADDING' ? 'ACTIVE' : 'REMOVED', changeId: null } });
    } else if (m.kind === 'apply-upgrade') {
      const version = Number(await chain.read<number>(w.address, 'version', []));
      await prisma.smartWallet.update({ where: { id: w.id }, data: { version, wasmHash: String(detail.wasmHash) } });
      await prisma.walletMove.updateMany({ where: { id: String(detail.upgradeMoveId) }, data: { detail: { wasmHash: String(detail.wasmHash), applied: true } } });
    }
  }

  /** Every minute, in one gateway process at a time. */
  async function runJobs() {
    const token = randomUUID();
    if (!(await redis.setIfNotExists(JOBS_LOCK, token, 55))) return;
    try {
      const at = now();
      await prisma.walletMove.updateMany({ where: { status: 'PREPARED', createdAt: { lt: new Date(at.getTime() - PREPARED_FOR_MS) } }, data: { status: 'EXPIRED' } });
      for (const m of await prisma.walletMove.findMany({ where: { status: 'SUBMITTED' }, take: 50, orderBy: { createdAt: 'asc' } })) {
        await settle(m.id).catch((e) => console.warn('[smart-wallet] settle', { moveId: m.id, error: e instanceof Error ? e.message : String(e) }));
      }
      // Phone changes whose 24 hours are over.
      for (const s of await prisma.walletSigner.findMany({ where: { status: { in: ['ADDING', 'REMOVING'] }, changeId: { not: null }, readyAt: { lte: at } }, take: 20 })) {
        const busy = await prisma.walletMove.findFirst({ where: { walletId: s.walletId, kind: 'apply-change', status: { in: ['SUBMITTED', 'SUCCESS'] }, detail: { path: ['changeId'], equals: s.changeId! } } });
        if (busy) continue;
        await relayerCall(s.walletId, 'apply-change', 'apply_signer_change', [u32Val(s.changeId!)], { changeId: s.changeId });
      }
      // Upgrades whose 48 hours are over.
      for (const u of await prisma.walletMove.findMany({ where: { kind: 'upgrade', status: 'SUCCESS', detail: { path: ['applied'], equals: false } }, take: 20 })) {
        const detail = (u.detail ?? {}) as { readyAt?: string; wasmHash?: string };
        if (!detail.readyAt || new Date(detail.readyAt).getTime() > at.getTime()) continue;
        const busy = await prisma.walletMove.findFirst({ where: { walletId: u.walletId, kind: 'apply-upgrade', status: { in: ['SUBMITTED', 'SUCCESS'] }, detail: { path: ['upgradeMoveId'], equals: u.id } } });
        if (busy) continue;
        await relayerCall(u.walletId, 'apply-upgrade', 'apply_upgrade', [], { upgradeMoveId: u.id, wasmHash: detail.wasmHash ?? null });
      }
      await tellArrivals().catch((e) => console.warn('[smart-wallet] arrivals', { error: e instanceof Error ? e.message : String(e) }));
    } finally {
      if ((await redis.get(JOBS_LOCK)) === token) await redis.del(JOBS_LOCK);
    }
  }

  /** "₦8,150 in USDC arrived in your crypto wallet." once per arrival, at most 10 a day per rider, nothing for dust. */
  async function tellArrivals() {
    if (!deps.arrivals || !deps.tellRider) return;
    const wallets = await prisma.smartWallet.findMany({ where: { ...net, status: { in: ['CREATING', 'READY'] } }, select: { address: true, userId: true } });
    const owner = new Map(wallets.map((w) => [w.address, w.userId] as const));
    // Scanned even with no wallets, so the first wallet's arrivals start from now, not from long ago.
    const found = await deps.arrivals.scan([...owner.keys()]);
    if (!found.length) return;
    // The rate once per minute, not once per arrival: naira for a million of each coin, so rounding stays out of small amounts.
    const MILLION = 1_000_000n * 10n ** BigInt(DECIMALS);
    const perMillion = new Map((await nairaOf({ USDC: MILLION, XLM: MILLION } as Record<Coin, bigint>)).coins.map((c) => [c.coin, c.ngn] as const));
    for (const a of found) {
      const userId = owner.get(a.to);
      if (!userId) continue;
      const per = perMillion.get(a.coin) ?? null;
      const ngn = per === null ? null : Math.round(((Number(a.units) / 10 ** DECIMALS) * per) / 1_000_000);
      // Dust is dropped before anything is stored, so a stranger's spray costs us nothing.
      const text = arrivalText(a.coin, a.units, ngn);
      if (!text) continue;
      if (!(await redis.setIfNotExists(`smart-wallet:arrival:${a.eventId}`, '1', 8 * 24 * 3600))) continue;
      if (await overLimit(redis, `smart-wallet:arrival-msgs:${userId}`, 10, 24 * 3600)) continue;
      await deps.tellRider(userId, text).catch((e) => console.warn('[smart-wallet] arrival message', { userId, error: e instanceof Error ? e.message : String(e) }));
    }
  }

  async function relayerCall(walletId: string, kind: string, fn: string, args: xdr.ScVal[], detail: Record<string, unknown>) {
    const w = await prisma.smartWallet.findUnique({ where: { id: walletId } });
    if (!w) return;
    try {
      const sent = await withRelayer(() => chain.callAsRelayer(w.address, fn, args));
      await prisma.walletMove.create({ data: { walletId, userId: w.userId, kind, status: 'SUBMITTED', txHash: sent.hash, detail: detail as never } });
    } catch (error) {
      console.warn('[smart-wallet] follow-up failed', { walletId, kind, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** The rider's wallet address once it is made (for the page's QR code), else null. */
  async function readyAddress(user: User): Promise<string | null> {
    if (!allowed(user)) return null;
    const w = await walletOf(user.id);
    return w?.status === 'READY' ? w.address : null;
  }

  return { allowed, summary, usdcRate, create, prepare, submit, move, runJobs, readyAddress };
}

export type SmartWallet = ReturnType<typeof createSmartWallet>;

/** The relayer's sequence numbers, shared through Redis (used under the relayer lock). */
export function redisSequence(redis: RedisClient) {
  return {
    async next(current: () => Promise<string>) {
      const [chainSeq, kept] = await Promise.all([current(), redis.get(RELAYER_SEQ)]);
      const a = BigInt(chainSeq);
      const b = kept ? BigInt(kept) : 0n;
      return ((a > b ? a : b) + 1n).toString();
    },
    async used(sequence: string) {
      await redis.set(RELAYER_SEQ, sequence, 3600);
    },
  };
}
