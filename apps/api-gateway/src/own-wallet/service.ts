import { randomBytes } from 'crypto';
import { prisma } from '@wheleers/db';
import type { RedisClient } from '../redis/client';
import type { FxSource } from './fx';
import { overLimit } from '../trip-chat/limits';
import { CHAINS, COINS_ON, DECIMALS, NATIVE, isChain, phoneKey, type ChainName, type CoinName, type OwnWalletConfig } from './config';
import { OwnWalletError, type ChainBalance, type ChainClient } from './chains';
import { otherCoin, type SwapClient } from './swaps';
import { normalAddress, proofMessage, proves } from './proof';
import { USDC_RATE_WINDOW_MS, createWindowRate, type CoinPrices } from './prices';
import { WALLETS_PER_MINUTE, arrivalText, increases, seenStore, type BalanceReader } from './arrivals';

/**
 * The own-key wallet's rules (riders only). The phone holds the keys and
 * signs; we keep the public addresses, read balances, and pass on the sends
 * the phone signed. Wheelers holds no key and pays no fee.
 */

export interface OwnWalletDeps {
  config: OwnWalletConfig;
  chains: Record<ChainName, ChainClient>;
  fx: FxSource;
  prices: CoinPrices;
  redis: RedisClient;
  /** Swaps on each chain (swaps.ts); without them the swap calls say "not on yet". */
  swaps?: Record<ChainName, SwapClient>;
  /** Coins arriving (arrivals.ts): with tellRider, each one is a WhatsApp line. */
  reader?: BalanceReader;
  tellRider?: (userId: string, text: string) => Promise<void>;
  /**
   * A naira deposit still finishing (Linq, 21 Dec 2026) may swap, and send only to the Wheelers fee wallet, before
   * the first $3 deposit is counted: its own steps, never any other send.
   */
  nairaFinish?: { feeAddress: string | null; finishing(userId: string): Promise<boolean> };
  /**
   * Crypto → naira (Timi, 1 Jan 2027: "I have ₦2,246, I should be able to withdraw it"): a send to the deposit address
   * of the rider's own open cash out goes before the first $3 deposit counts. Only that address, never any other send.
   */
  cashoutTo?: (userId: string, to: string) => Promise<boolean>;
  /**
   * Naira per $1 for what the wallet is worth (Timi, 21 Dec 2026: "use Linq's rate"): what naira buys here, so a
   * deposit shows at the price it was bought. Null or absent: the half-hour market rate, as before. Ride prices in
   * USDC keep their own rate.
   */
  walletRate?: () => Promise<number | null>;
  now?: () => Date;
}

type User = { id: string; phone?: string | null; role?: string | null };

const CHALLENGE_SECONDS = 10 * 60;
/**
 * A send the network has not seen for this long is shown as failed. Stellar
 * (the app sets a 2-minute time limit) and Solana (a blockhash lasts about 90 s)
 * can never land later; a Base send can wait in line, so it gets a day.
 */
const GIVE_UP_MS: Record<ChainName, number> = { stellar: 10 * 60_000, solana: 10 * 60_000, base: 24 * 3600_000 };
/** Each address's balance is read at most every 10 s (public networks limit how often we may ask). */
const BALANCE_FRESH_MS = 10_000;

const amountText = (units: bigint, decimals: number): string => {
  const neg = units < 0n;
  const v = neg ? -units : units;
  const whole = v / 10n ** BigInt(decimals);
  const frac = (v % 10n ** BigInt(decimals)).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
};

export function createOwnWallet(deps: OwnWalletDeps) {
  const { config, chains, redis } = deps;
  const now = deps.now ?? (() => new Date());
  const windowRate = createWindowRate({ fx: deps.fx, redis, now });
  const network = config.network;

  function allowed(user: User): boolean {
    if (user.role === 'DRIVER') return false; // Timi, 19 Dec 2026: drivers see no crypto.
    if (config.mode === 'on') return true;
    return Boolean(user.phone && config.testers.has(phoneKey(user.phone)));
  }

  function mustBeAllowed(user: User) {
    if (!allowed(user)) throw new OwnWalletError('NOT_AVAILABLE', 'The crypto wallet is not available yet.', 403);
  }

  async function addressesOf(userId: string): Promise<Partial<Record<ChainName, string>>> {
    const rows = await prisma.cryptoAddress.findMany({ where: { userId, network } });
    const out: Partial<Record<ChainName, string>> = {};
    for (const r of rows) if (isChain(r.chain)) out[r.chain] = r.address;
    return out;
  }

  /** A one-time code the phone signs with each chain's key (10 minutes, this rider only). */
  async function challenge(user: User) {
    mustBeAllowed(user);
    const code = randomBytes(16).toString('hex');
    await redis.set(`own-wallet:challenge:${user.id}`, code, CHALLENGE_SECONDS);
    return { code, network, expiresInSeconds: CHALLENGE_SECONDS };
  }

  /**
   * Keeps the rider's three addresses (one set of words makes all three, so
   * they come together), each proven by its key signing the code. A new set
   * (words imported) replaces the old one; an address already kept for
   * another rider is refused.
   */
  async function keepAddresses(user: User, body: Record<string, unknown>) {
    mustBeAllowed(user);
    const code = typeof body['code'] === 'string' ? body['code'] : '';
    const key = `own-wallet:challenge:${user.id}`;
    const expected = await redis.get(key);
    if (!expected || !/^[0-9a-f]{32}$/.test(code) || code !== expected) {
      throw new OwnWalletError('CODE_EXPIRED', 'That took too long. Try again.', 400);
    }
    await redis.del(key); // used once
    const given = Array.isArray(body['addresses']) ? (body['addresses'] as unknown[]) : [];
    const proven: Partial<Record<ChainName, string>> = {};
    for (const item of given) {
      if (!item || typeof item !== 'object') continue;
      const { chain, address, signature } = item as Record<string, unknown>;
      if (!isChain(chain) || proven[chain]) throw new OwnWalletError('BAD_ADDRESSES', 'Send one address for each of Stellar, Solana and Base.', 400);
      const normal = normalAddress(chain, address);
      if (!normal || !proves(chain, normal, proofMessage(chain, network, normal, code), signature)) {
        throw new OwnWalletError('NOT_YOURS', 'That address could not be proven yours.', 400);
      }
      proven[chain] = normal;
    }
    if (CHAINS.some((c) => !proven[c])) throw new OwnWalletError('BAD_ADDRESSES', 'Send one address for each of Stellar, Solana and Base.', 400);

    const taken = await prisma.cryptoAddress.findFirst({
      where: { network, userId: { not: user.id }, OR: CHAINS.map((c) => ({ chain: c, address: proven[c]! })) },
      select: { id: true },
    });
    if (taken) throw new OwnWalletError('ADDRESS_TAKEN', 'This wallet is already used on another Wheelers account.', 409);

    const before = await addressesOf(user.id);
    const changed = CHAINS.some((c) => before[c] !== proven[c]);
    try {
      await prisma.$transaction(async (tx) => {
        for (const chain of CHAINS) {
          await tx.cryptoAddress.upsert({
            where: { userId_chain_network: { userId: user.id, chain, network } },
            create: { userId: user.id, chain, network, address: proven[chain]! },
            update: { address: proven[chain]! },
          });
        }
        await tx.cryptoOwnWallet.upsert({
          where: { userId_network: { userId: user.id, network } },
          create: { userId: user.id, network },
          // Other words, another wallet: its first deposit is counted afresh.
          update: changed ? { startedAt: null } : {},
        });
      });
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') throw new OwnWalletError('ADDRESS_TAKEN', 'This wallet is already used on another Wheelers account.', 409);
      throw error;
    }
    return { ok: true, addresses: proven };
  }

  /** Worth in naira at Linq's rate when it is on, else the half-hour market rate; a coin with no price shows none. */
  async function worth() {
    const [linq, usd] = await Promise.all([deps.walletRate ? deps.walletRate().catch(() => null) : null, deps.prices.usd().catch(() => ({}))]);
    const rate = linq && Number.isFinite(linq) && linq > 0 ? { ngnPerUsd: linq, at: now().getTime() } : await windowRate();
    const usdPer = (coin: CoinName): number | null => (coin === 'USDC' ? 1 : ((usd as Record<string, number>)[coin] ?? null));
    return { rate, usdPer };
  }

  const balanceCache = new Map<string, { at: number; value: ChainBalance }>();

  /** Each chain's balance; a chain that does not answer shows as not read (never as zero). */
  async function readBalances(addresses: Partial<Record<ChainName, string>>) {
    const out: Partial<Record<ChainName, ChainBalance | null>> = {};
    const t = now().getTime();
    await Promise.all(
      CHAINS.filter((c) => addresses[c]).map(async (c) => {
        const key = `${c}:${addresses[c]}`;
        const hit = balanceCache.get(key);
        if (hit && t - hit.at < BALANCE_FRESH_MS) {
          out[c] = hit.value;
          return;
        }
        out[c] = await chains[c].balance(addresses[c]!).catch((error) => {
          console.warn('[own-wallet] balance failed', { chain: c, error: error instanceof Error ? error.message : String(error) });
          return null;
        });
        if (out[c]) {
          if (balanceCache.size > 5000) balanceCache.clear();
          balanceCache.set(key, { at: t, value: out[c]! });
        }
      }),
    );
    return out;
  }

  async function summary(user: User) {
    if (!allowed(user)) return { enabled: false as const };
    const base = { enabled: true as const, network, minFirstDepositUsd: config.minFirstDepositUsd, usdcFeePercent: config.usdcFeePercent };
    const addresses = await addressesOf(user.id);
    if (CHAINS.some((c) => !addresses[c])) return { ...base, wallet: null };
    const [balances, { rate, usdPer }, wallet] = await Promise.all([
      readBalances(addresses),
      worth(),
      prisma.cryptoOwnWallet.findUnique({ where: { userId_network: { userId: user.id, network } } }),
    ]);

    let usdTotal = 0;
    let usdKnown = true;
    const list = CHAINS.map((chain) => {
      const b = balances[chain];
      const coins = COINS_ON[chain].map((coin) => {
        const decimals = DECIMALS[chain][coin]!;
        const units = b ? (b.coins[coin] ?? 0n) : null;
        const per = usdPer(coin);
        const usd = units === null || per === null ? null : (Number(units) / 10 ** decimals) * per;
        if (usd === null) {
          if (units !== 0n) usdKnown = false;
        } else usdTotal += usd;
        return {
          coin,
          decimals,
          units: units === null ? null : units.toString(),
          amount: units === null ? null : amountText(units, decimals),
          ngn: usd === null || !rate ? (units === 0n ? 0 : null) : Math.round(usd * rate.ngnPerUsd),
        };
      });
      return {
        chain,
        address: addresses[chain]!,
        read: Boolean(b),
        exists: b?.exists ?? null,
        usdcReady: b?.usdcReady ?? null,
        native: NATIVE[chain],
        spendableNative: b ? b.spendableNative.toString() : null,
        coins,
      };
    });

    // The first deposit: at least $3 across the three chains. Once reached it stays reached.
    let started = Boolean(wallet?.startedAt);
    if (!started && usdTotal >= config.minFirstDepositUsd) {
      await prisma.cryptoOwnWallet.update({ where: { userId_network: { userId: user.id, network } }, data: { startedAt: now() } }).catch(() => undefined);
      started = true;
    }
    const allNgn = list.flatMap((c) => c.coins.map((x) => x.ngn));
    const sends = await prisma.cryptoSend.findMany({ where: { userId: user.id, network }, orderBy: { createdAt: 'desc' }, take: 20 });
    return {
      ...base,
      wallet: {
        chains: list,
        totalNgn: allNgn.every((n) => n !== null) ? allNgn.reduce((s, n) => s! + n!, 0) : null,
        started,
        /** Before the first deposit: dollars still to add (null when a balance or price could not be read). */
        addMoreUsd: started ? 0 : usdKnown && list.every((c) => c.read) ? Math.max(0, Math.ceil((config.minFirstDepositUsd - usdTotal) * 100) / 100) : null,
        history: sends.map(view),
      },
    };
  }

  function view(s: { id: string; chain: string; kind: string; coin: string; units: string; toAddress: string; toCoin?: string | null; toUnits?: string | null; txHash: string; status: string; createdAt: Date }) {
    const chain = s.chain as ChainName;
    const decimals = DECIMALS[chain]?.[s.coin as CoinName] ?? 0;
    const toDecimals = s.toCoin ? (DECIMALS[chain]?.[s.toCoin as CoinName] ?? 0) : 0;
    return {
      id: s.id,
      chain,
      kind: s.kind,
      coin: s.coin,
      units: s.units,
      amount: amountText(BigInt(s.units), decimals),
      to: s.toAddress,
      /** A swap: the coin bought and the least it gets. */
      toCoin: s.toCoin ?? null,
      toUnits: s.toUnits ?? null,
      toAmount: s.toCoin && s.toUnits ? amountText(BigInt(s.toUnits), toDecimals) : null,
      status: s.status,
      txHash: s.txHash,
      link: config.explorers[chain]?.(s.txHash) ?? null,
      at: s.createdAt.toISOString(),
    };
  }

  async function addressOn(user: User, chain: unknown): Promise<{ chain: ChainName; address: string }> {
    if (!isChain(chain)) throw new OwnWalletError('BAD_CHAIN', 'Pick Stellar, Solana or Base.', 400);
    const addresses = await addressesOf(user.id);
    const address = addresses[chain];
    if (!address) throw new OwnWalletError('NO_WALLET', 'Make your crypto wallet first.', 409);
    return { chain, address };
  }

  /** What the phone needs to build a send on one chain (sequence, blockhash, nonce and fees). */
  async function sendInfo(user: User, query: Record<string, string>) {
    mustBeAllowed(user);
    const { chain, address } = await addressOn(user, query['chain']);
    try {
      return { chain, ...(await chains[chain].sendInfo(address, query)) };
    } catch (error) {
      if (error instanceof OwnWalletError && error.code === 'NOT_STARTED') throw error;
      console.warn('[own-wallet] send info failed', { chain, error: error instanceof Error ? error.message : String(error) });
      throw new OwnWalletError('NETWORK_DOWN', 'The network did not answer. Try again.', 503);
    }
  }

  /** A finishing naira deposit's own step (a swap, or a send to the fee wallet): allowed before the first deposit counts. */
  async function nairaStep(userId: string, chain: ChainName, to?: string): Promise<boolean> {
    const n = deps.nairaFinish;
    if (!n || chain !== 'stellar') return false;
    if (to !== undefined && (!n.feeAddress || to !== n.feeAddress)) return false;
    return n.finishing(userId).catch(() => false);
  }

  /** A send to the rider's own open cash out (Linq's address for it): allowed before the first deposit counts. */
  async function cashoutStep(userId: string, chain: ChainName, to: string): Promise<boolean> {
    if (!deps.cashoutTo || chain !== 'stellar' || !to) return false;
    return deps.cashoutTo(userId, to).catch(() => false);
  }

  async function startedOrSay(userId: string) {
    const w = await prisma.cryptoOwnWallet.findUnique({ where: { userId_network: { userId, network } } });
    if (!w?.startedAt) {
      throw new OwnWalletError('NOT_STARTED', `Sending starts after your first deposit of at least $${config.minFirstDepositUsd}.`, 409);
    }
  }

  /**
   * Passes on a send the phone signed: only from the rider's own address on
   * that chain, only a plain send (or Stellar's "switch on USDC"), at most 40
   * a day. The rider's own coin pays the network's fee.
   */
  async function send(user: User, body: Record<string, unknown>) {
    mustBeAllowed(user);
    const { chain, address } = await addressOn(user, body['chain']);
    const signed = typeof body['signed'] === 'string' ? body['signed'].trim() : '';
    if (!signed || signed.length > 4000) throw new OwnWalletError('NOT_A_SEND', 'That is not a send from your wallet.', 400);
    const requestId = typeof body['requestId'] === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(body['requestId']) ? body['requestId'] : null;
    if (requestId) {
      const again = await prisma.cryptoSend.findUnique({ where: { userId_requestId: { userId: user.id, requestId } } });
      if (again) return view(again);
    }
    const claimedTo = typeof body['to'] === 'string' ? body['to'] : undefined;
    const detail = await chains[chain].inspect(address, signed, claimedTo);
    if (detail.kind === 'send' && !(await nairaStep(user.id, chain, detail.to)) && !(await cashoutStep(user.id, chain, detail.to))) await startedOrSay(user.id);
    if (detail.kind === 'send' && detail.units <= 0n) throw new OwnWalletError('NOT_A_SEND', 'Enter an amount above 0.', 400);

    return keepAndSubmit(user.id, chain, address, {
      kind: detail.kind,
      coin: detail.coin,
      units: detail.units,
      toAddress: detail.to,
      hash: detail.hash,
      requestId,
      signed: [signed],
    });
  }

  /**
   * The rider's 40 a day (5 a minute), then kept before it goes, so a move that
   * reached the network is never missing from the history, and the same signed
   * move tapped twice reaches the network once (its id is unique). `signed`
   * goes in order (a Base approval before its swap); only the last is the move.
   */
  async function keepAndSubmit(
    userId: string,
    chain: ChainName,
    address: string,
    m: { kind: string; coin: CoinName; units: bigint; toAddress: string; hash: string; requestId: string | null; signed: string[]; toCoin?: CoinName; toUnits?: bigint },
  ) {
    const dayAgo = new Date(now().getTime() - 24 * 3600 * 1000);
    const today = await prisma.cryptoSend.count({ where: { userId, createdAt: { gte: dayAgo } } });
    if (today >= config.sendsPerDay || (await overLimit(redis, `own-wallet:sends:${userId}`, 5, 60))) {
      throw new OwnWalletError('TOO_MANY_TODAY', 'Too many sends for now. Try again later.', 429);
    }

    let row;
    try {
      row = await prisma.cryptoSend.create({
        data: {
          userId,
          chain,
          network,
          kind: m.kind,
          coin: m.coin,
          units: m.units.toString(),
          toAddress: m.toAddress,
          toCoin: m.toCoin ?? null,
          toUnits: m.toUnits === undefined ? null : m.toUnits.toString(),
          txHash: m.hash,
          requestId: m.requestId,
        },
      });
    } catch (error) {
      if ((error as { code?: string }).code !== 'P2002') throw error;
      const same = await prisma.cryptoSend.findFirst({ where: { userId, OR: [{ chain, network, txHash: m.hash }, ...(m.requestId ? [{ requestId: m.requestId }] : [])] } });
      if (!same) throw new OwnWalletError('NOT_A_SEND', 'That is not a send from your wallet.', 400);
      return view(same);
    }

    let sent: Awaited<ReturnType<ChainClient['submit']>> | null = null;
    for (const [i, one] of m.signed.entries()) {
      sent = await chains[chain].submit(one).catch((error) => {
        console.warn('[own-wallet] submit failed', { chain, error: error instanceof Error ? error.message : String(error) });
        return null;
      });
      // A step before the last (Base's approval) with no answer: the swap itself never went, so nothing is
      // "on its way". Said now; a new try builds both again (an approval that did land only covers this amount).
      if (!sent && i < m.signed.length - 1) {
        await prisma.cryptoSend.delete({ where: { id: row.id } }).catch(() => undefined);
        throw new OwnWalletError('NETWORK_DOWN', 'The network did not answer. Try again.', 503);
      }
      // A step before the last refused: the last never goes.
      if (!sent || sent.status === 'FAILED') break;
    }
    // No answer: it may or may not have gone. The minute job asks the network and settles it.
    if (!sent) return view(row);
    if (sent.status === 'FAILED') {
      // Refused: nothing to show in the history; the rider sees why now and can try again.
      console.info('[own-wallet] refused by the network', { chain, kind: m.kind, error: sent.error });
      await prisma.cryptoSend.delete({ where: { id: row.id } }).catch(() => undefined);
      throw new OwnWalletError('NETWORK_REFUSED', refusedText(chain, sent.error ?? ''), 400);
    }
    balanceCache.delete(`${chain}:${address}`);
    if (sent.status === 'SUCCESS' && sent.hash === m.hash) {
      row = await prisma.cryptoSend.update({ where: { id: row.id }, data: { status: 'SUCCESS', settledAt: now() } });
    }
    return view(row);
  }

  /**
   * A swap's price (and what the phone needs to build it): one coin for the
   * other on the same chain. Like a send, only after the first deposit.
   */
  async function swapQuote(user: User, query: Record<string, string>) {
    mustBeAllowed(user);
    const { chain, address } = await addressOn(user, query['chain']);
    const from = query['from'] as CoinName;
    if (!COINS_ON[chain].includes(from) || !otherCoin(chain, from)) throw new OwnWalletError('BAD_COIN', 'Pick a coin on that network.', 400);
    const units = /^\d{1,30}$/.test(query['units'] ?? '') ? BigInt(query['units']) : 0n;
    if (units <= 0n) throw new OwnWalletError('BAD_AMOUNT', 'Enter an amount above 0.', 400);
    if (!(await nairaStep(user.id, chain))) await startedOrSay(user.id);
    if (!deps.swaps) throw new OwnWalletError('NOT_AVAILABLE', 'Swaps are not on yet.', 403);
    try {
      return await deps.swaps[chain].quote(address, from, units);
    } catch (error) {
      if (error instanceof OwnWalletError) throw error;
      console.warn('[own-wallet] swap quote failed', { chain, error: error instanceof Error ? error.message : String(error) });
      throw new OwnWalletError('NETWORK_DOWN', 'The network did not answer. Try again.', 503);
    }
  }

  /** Passes on a swap the phone signed (checked: back into the rider's own address, at least the price less 0.5%). */
  async function swap(user: User, body: Record<string, unknown>) {
    mustBeAllowed(user);
    const { chain, address } = await addressOn(user, body['chain']);
    if (!deps.swaps) throw new OwnWalletError('NOT_AVAILABLE', 'Swaps are not on yet.', 403);
    const raw = Array.isArray(body['signed']) ? body['signed'] : [body['signed']];
    const signed = raw.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 4000).map((x) => x.trim());
    if (!signed.length || signed.length !== raw.length || signed.length > 2) throw new OwnWalletError('NOT_A_SWAP', 'That is not a swap in your wallet.', 400);
    const requestId = typeof body['requestId'] === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(body['requestId']) ? body['requestId'] : null;
    if (requestId) {
      const again = await prisma.cryptoSend.findUnique({ where: { userId_requestId: { userId: user.id, requestId } } });
      if (again) return view(again);
    }
    const detail = await deps.swaps[chain].inspect(address, signed);
    if (!(await nairaStep(user.id, chain))) await startedOrSay(user.id);
    return keepAndSubmit(user.id, chain, address, {
      kind: 'swap',
      coin: detail.from,
      units: detail.inUnits,
      toAddress: address,
      hash: detail.hash,
      requestId,
      signed: detail.before ? [detail.before, signed[signed.length - 1]] : [signed[signed.length - 1]],
      toCoin: detail.to,
      toUnits: detail.minOutUnits,
    });
  }

  async function settle(row: { id: string; chain: string; txHash: string; createdAt: Date }) {
    if (!isChain(row.chain)) return;
    const state = await chains[row.chain].status(row.txHash).catch(() => null);
    if (state === 'SUCCESS' || state === 'FAILED') {
      await prisma.cryptoSend.updateMany({ where: { id: row.id, status: 'SUBMITTED' }, data: { status: state, settledAt: now() } });
    } else if (state === 'PENDING' && now().getTime() - row.createdAt.getTime() > GIVE_UP_MS[row.chain]) {
      await prisma.cryptoSend.updateMany({ where: { id: row.id, status: 'SUBMITTED' }, data: { status: 'FAILED', error: 'not seen on the network', settledAt: now() } });
    }
  }

  async function move(user: User, id: string) {
    mustBeAllowed(user);
    const row = await prisma.cryptoSend.findFirst({ where: { id, userId: user.id } });
    if (!row) throw new OwnWalletError('NOT_FOUND', 'Not found.', 404);
    if (row.status === 'SUBMITTED') {
      await settle(row);
      return view((await prisma.cryptoSend.findUnique({ where: { id } }))!);
    }
    return view(row);
  }

  /** The minute job: sends still on their way. */
  async function runJobs() {
    const waiting = await prisma.cryptoSend.findMany({
      where: { network, status: 'SUBMITTED', createdAt: { lte: new Date(now().getTime() - 20_000) } },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
    for (const row of waiting) await settle(row);
    await tellArrivals().catch((e) => console.warn('[own-wallet] arrivals', { error: e instanceof Error ? e.message : String(e) }));
  }

  /**
   * "₦8,150 in USDC arrived in your crypto wallet." (Timi, 19 Dec 2026): what
   * went up since the last read, once, to riders who may use the wallet. Not
   * for a coin the rider just swapped into, nothing under ₦100, at most 10 a
   * day per rider. One gateway at a time (a lock), so it is never told twice.
   */
  async function tellArrivals() {
    if (!deps.reader || !deps.tellRider) return;
    const lock = `own-wallet:arrivals:lock:${network}`;
    if (!(await redis.setIfNotExists(lock, '1', 55))) return;
    // In turn: at most WALLETS_PER_MINUTE riders a minute, carrying on next minute after the last one read.
    const cursorKey = `own-wallet:arrivals:after:${network}`;
    const after = (await redis.get(cursorKey)) ?? '';
    const turn = (
      await prisma.cryptoAddress.findMany({
        where: { network, ...(after ? { userId: { gt: after } } : {}) },
        distinct: ['userId'],
        orderBy: { userId: 'asc' },
        take: WALLETS_PER_MINUTE,
        select: { userId: true },
      })
    ).map((r) => r.userId);
    await redis.set(cursorKey, turn.length < WALLETS_PER_MINUTE ? '' : turn[turn.length - 1], 24 * 3600);
    if (!turn.length) return;
    const rows = await prisma.cryptoAddress.findMany({ where: { network, userId: { in: turn } }, select: { userId: true, chain: true, address: true } });

    const users = await prisma.user.findMany({ where: { id: { in: turn } }, select: { id: true, phone: true, role: true } });
    const may = new Set(users.filter((u) => allowed(u)).map((u) => u.id));
    const mine = rows.filter((r) => may.has(r.userId) && isChain(r.chain));
    if (!mine.length) return;

    // A swap into a coin raises it too: not an arrival. Recent or still on its way, on that chain.
    const since = new Date(now().getTime() - 15 * 60_000);
    const swaps = await prisma.cryptoSend.findMany({
      where: { network, kind: 'swap', userId: { in: [...may] }, OR: [{ status: 'SUBMITTED' }, { createdAt: { gte: since } }, { settledAt: { gte: since } }] },
      select: { userId: true, chain: true, toCoin: true },
    });
    const swappedInto = new Set(swaps.map((w) => `${w.userId}:${w.chain}:${w.toCoin}`));

    const seen = seenStore(redis, network);
    const { rate, usdPer } = await worth();
    for (const chain of CHAINS) {
      const here = mine.filter((r) => r.chain === chain);
      if (!here.length) continue;
      const reads = await deps.reader[chain](here.map((r) => r.address));
      for (const r of here) {
        const after = reads.get(r.address);
        if (!after) continue; // not read just now: try again next turn, from the same start
        const before = await seen.get(chain, r.address);
        await seen.set(chain, r.address, after);
        if (!before) continue; // the first read only sets where it starts
        for (const up of increases(chain, before, after)) {
          if (swappedInto.has(`${r.userId}:${chain}:${up.coin}`)) continue;
          const decimals = DECIMALS[chain][up.coin] ?? 6;
          const usd = usdPer(up.coin);
          const ngn = usd === null || !rate ? null : (Number(up.units) / 10 ** decimals) * usd * rate.ngnPerUsd;
          const text = arrivalText(chain, up.coin, up.units, ngn);
          if (!text) continue;
          if (await overLimit(redis, `own-wallet:arrival-msgs:${r.userId}`, 10, 24 * 3600)) continue;
          await deps.tellRider(r.userId, text).catch((e) => console.warn('[own-wallet] arrival message', { userId: r.userId, error: e instanceof Error ? e.message : String(e) }));
        }
      }
    }
  }

  /**
   * The rate ride prices are shown at in USDC (+ the partner's fee): set once
   * per half hour, the same for every rider, shown only once the rider has a
   * crypto wallet. No rate: naira only.
   */
  async function usdcRate(user: User) {
    if (!allowed(user)) return { enabled: false as const };
    const [addresses, rate] = await Promise.all([addressesOf(user.id), windowRate()]);
    const windowStart = Math.floor(now().getTime() / USDC_RATE_WINDOW_MS) * USDC_RATE_WINDOW_MS;
    return {
      enabled: true as const,
      show: CHAINS.every((c) => addresses[c]) && rate !== null,
      ngnPerUsd: rate?.ngnPerUsd ?? null,
      feePercent: config.usdcFeePercent,
      setAt: rate ? new Date(rate.at).toISOString() : null,
      nextAt: new Date(windowStart + USDC_RATE_WINDOW_MS).toISOString(),
    };
  }

  /** The rider's addresses, for the WhatsApp page's Receive (null until the wallet is made in the app). */
  async function receiveAddresses(user: User) {
    mustBeAllowed(user);
    const addresses = await addressesOf(user.id);
    return CHAINS.every((c) => addresses[c]) ? (addresses as Record<ChainName, string>) : null;
  }

  return { allowed, challenge, keepAddresses, summary, sendInfo, send, swapQuote, swap, move, runJobs, usdcRate, receiveAddresses };
}

/** The network's refusal in words a rider understands; the code itself goes to the log. */
function refusedText(chain: ChainName, error: string): string {
  // A swap's price moved past the 0.5% it allows (Stellar, Uniswap, Jupiter's own words for it).
  if (/under_dest_min|too_few_offers|Too little received|0x1771|SlippageToleranceExceeded/i.test(error)) {
    return 'The price moved. Get a new price and try again.';
  }
  if (/underfunded|insufficient|InsufficientFunds|pay transaction fees|0x1\b/i.test(error)) {
    return `Not enough to send that and pay the network fee. Keep a little ${NATIVE[chain]} for fees.`;
  }
  if (/no_destination|op_no_trust/i.test(error)) return 'That address cannot take this coin yet.';
  if (/bad_seq|nonce|blockhash/i.test(error)) return 'Something changed. Try the send again.';
  return 'The network refused the send.';
}

export type OwnWallet = ReturnType<typeof createOwnWallet>;
