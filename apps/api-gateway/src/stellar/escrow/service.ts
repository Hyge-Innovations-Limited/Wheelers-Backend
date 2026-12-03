 import { randomUUID } from 'node:crypto';
import { nativeToScVal, StrKey, xdr, type Keypair } from '@stellar/stellar-sdk';
import { calculateRideFees } from '@wheleers/config';
import { ESCROW_OPEN, escrowClient, prisma, rideClient, stellarClient, type EscrowTripRow } from '@wheleers/db';
import { keypairAt } from '../keys';
import type { StellarConfig } from '../config';
import { addressArg, createEscrowChain, EscrowRefused, REPUTATION_ERRORS, SPLIT_ERRORS, tripArg, unitsArg, type ChainTarget, type ChainTrip, type EscrowChain, type Prepared, type RelayerConfig, type SendGuard } from './chain';
import { decide, type EscrowCall } from './decide';

/**
 * A ride paid in test USDC through the trip escrow contract (Stellar Testnet, grant deliverable 1). For listed testers
 * only, and only when the rider picks it: everyone else's rides never come here.
 *
 * Accept writes one row and waits for the lock to land; from then one background job makes the contract follow the ride
 * (decide.ts): arrived, started, completed, cancelled, out of time. The contract is read before every step and its hash
 * kept before it is sent, so a step cut short is looked up, never repeated; and the contract itself refuses a repeat.
 */

export interface EscrowConfig {
  contractId: string; usdcIssuer: string; rpcUrl: string; testers: ReadonlySet<string>;
  /** The split contract (grant deliverable 2). Set: a new fare is locked through it, and what the escrow pays for the
   *  driver is shared with their fleet owner and agent. Not set: every fare straight on the escrow, as before. */
  splitContractId?: string | null;
  /** The rating contract (grant deliverable 3). */
  reputationContractId?: string | null;
  /** The paymaster (grant deliverable 3): an OpenZeppelin Relayer that pays every fee. Not set: the operator pays, as before. */
  relayer?: RelayerConfig | null;
  /** With a relayer: the most one transaction's fee may be, and how many we pay for one rider or driver in a day. */
  maxFeeStroops?: number;
  dailyPerAccount?: number;
}

/** Circle's test USDC on Stellar Testnet. */
export const TESTNET_USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

const phoneKey = (phone: string) => phone.replace(/\D/g, '').replace(/^0(?=\d{10}$)/, '234');

/** Off (null) unless ESCROW_ENABLED=true and Stellar (testnet) is on. Anything not testnet stops the gateway. */
export function escrowConfigFromEnv(stellar: StellarConfig | null, env: NodeJS.ProcessEnv = process.env): EscrowConfig | null {
  if (env.ESCROW_ENABLED !== 'true' || !stellar) return null;
  const rpcUrl = (env.STELLAR_RPC_URL ?? 'https://soroban-testnet.stellar.org').trim().replace(/\/+$/, '');
  if (!/testnet/i.test(rpcUrl)) throw new Error(`[escrow] STELLAR_RPC_URL=${rpcUrl} is not a testnet RPC. Refusing to start.`);
  const contractId = (env.ESCROW_CONTRACT_ID ?? '').trim();
  if (!/^C[A-Z2-7]{55}$/.test(contractId)) throw new Error('[escrow] ESCROW_CONTRACT_ID must be the contract the deploy printed (it starts with C).');
  const testers = new Set((env.ESCROW_TESTERS ?? '').split(/[,\s]+/).filter(Boolean).map(phoneKey));
  const splitContractId = (env.ESCROW_SPLIT_CONTRACT_ID ?? '').trim() || null;
  if (splitContractId && (!/^C[A-Z2-7]{55}$/.test(splitContractId) || splitContractId === contractId)) throw new Error('[escrow] ESCROW_SPLIT_CONTRACT_ID must be the split contract the deploy printed (it starts with C, and is not the escrow).');
  const reputationContractId = (env.REPUTATION_CONTRACT_ID ?? '').trim() || null;
  if (reputationContractId && (!/^C[A-Z2-7]{55}$/.test(reputationContractId) || reputationContractId === contractId || reputationContractId === splitContractId)) throw new Error('[escrow] REPUTATION_CONTRACT_ID must be the rating contract the deploy printed (it starts with C, and is neither of the others).');
  const relayerUrl = (env.RELAYER_URL ?? '').trim().replace(/\/+$/, '');
  let relayer: RelayerConfig | null = null;
  if (relayerUrl) {
    const apiKey = (env.RELAYER_API_KEY ?? '').trim();
    if (!/^https?:\/\/[^/]+/.test(relayerUrl)) throw new Error('[escrow] RELAYER_URL must be the relayer\'s address (http://127.0.0.1:8087).');
    if (apiKey.length < 32) throw new Error('[escrow] RELAYER_API_KEY must be the relayer\'s API key (32 characters or more).');
    relayer = { url: relayerUrl, apiKey, id: (env.RELAYER_ID ?? '').trim() || 'wheelers-testnet' };
  }
  const number = (value: string | undefined, fallback: number) => { const n = Number((value ?? '').trim() || fallback); return Number.isFinite(n) && n > 0 ? n : fallback; };
  return {
    contractId, usdcIssuer: (env.ESCROW_USDC_ISSUER ?? TESTNET_USDC_ISSUER).trim(), rpcUrl, testers, splitContractId, reputationContractId, relayer,
    maxFeeStroops: Math.round(number(env.RELAYER_MAX_FEE_XLM, 5) * 1e7), dailyPerAccount: Math.floor(number(env.RELAYER_DAILY_PER_ACCOUNT, 40)),
  };
}

export interface UsdRate { ngnPerUsdc: number; at: string }

/** Naira per US dollar, asked for again every half hour; the last good one for a day. Null: none to be had. */
export function createUsdRate(fetcher: (url: string) => Promise<{ ok: boolean; json(): Promise<unknown> }> = (url) => fetch(url, { signal: AbortSignal.timeout(8000) }), now: () => number = Date.now) {
  let kept: UsdRate | null = null;
  return async (): Promise<UsdRate | null> => {
    if (kept && now() - Date.parse(kept.at) < 30 * 60_000) return kept;
    try {
      const r = await fetcher('https://open.er-api.com/v6/latest/USD');
      const value = r.ok ? Number(((await r.json()) as { rates?: Record<string, number> }).rates?.NGN) : NaN;
      if (!(value > 100 && value < 100_000)) throw new Error('no believable USD to NGN rate');
      kept = { ngnPerUsdc: Math.round(value * 100) / 100, at: new Date(now()).toISOString() };
    } catch (error) {
      console.warn('[escrow] rate not read', { error: error instanceof Error ? error.message : String(error) });
      if (!kept || now() - Date.parse(kept.at) > 24 * 3600_000) return null;
    }
    return kept;
  };
}

/** A choice, as the contract takes it. */
const unitArg = (n: number) => xdr.ScVal.scvU32(n);
/** Somebody or nobody, as the contract takes it. */
const maybeAddressArg = (publicKey: string | null | undefined) => (publicKey ? addressArg(publicKey) : nativeToScVal(null));
/** The calls that go through the split contract when a fare was locked through it. Arrive, start and expire stay on the escrow. */
const THROUGH_SPLIT: ReadonlySet<string> = new Set(['lock', 'release', 'cancel_by_rider', 'cancel_by_driver', 'resolve']);
const BPS = 10_000;
/** What the escrow pays for the driver, shared as the split contract shares it: the partners' parts rounded down, the rest the driver's. */
export function sharesOf(net: bigint, fleetBps: number | null, agentBps: number | null): { toDriverUnits: bigint; toFleetUnits: bigint; toAgentUnits: bigint } {
  const toFleetUnits = (net * BigInt(fleetBps ?? 0)) / BigInt(BPS);
  const toAgentUnits = (net * BigInt(agentBps ?? 0)) / BigInt(BPS);
  return { toDriverUnits: net - toFleetUnits - toAgentUnits, toFleetUnits, toAgentUnits };
}

/** On a fee's kind, when its transaction failed on the network (the fee was charged all the same). */
export const FAILED_KIND = ' (failed)';
/** After an account could not be brought to 0 XLM: how long before it is tried again, doubling up to six hours. */
const ZERO_RETRY_MS = 10 * 60_000;
const ZERO_RETRY_MAX_MS = 6 * 3600_000;

/** What the paymaster pays for besides calls to our own contracts. */
const PAID_KINDS: ReadonlySet<string> = new Set(['trustline', 'open-account', 'take-over', 'usdc', 'host']);

/**
 * Our rules for the paymaster, asked before anything is handed to the relayer (which itself only knows a top fee):
 * only our own contracts and these few kinds of transaction; a top fee; and so many a day for one rider or driver.
 * A refusal is written down. `own`: Wheelers' own accounts, which the daily count is not for.
 */
export function paymasterRules(config: EscrowConfig, own: () => Promise<ReadonlySet<string>>, now: () => Date = () => new Date()): SendGuard {
  const contracts = new Set([config.contractId, config.splitContractId, config.reputationContractId].filter((x): x is string => Boolean(x)));
  const top = config.maxFeeStroops ?? 50_000_000;
  const daily = config.dailyPerAccount ?? 40;
  return async (p: Prepared): Promise<string | null> => {
    const ours = p.account ? (await own()).has(p.account) : true;
    const account = ours ? null : p.account ?? null;
    const refuse = async (reason: string) => { await escrowClient.logFee({ hash: p.hash, kind: p.kind ?? 'other', account, status: 'REFUSED', reason }); return reason; };
    if (p.contractId ? !contracts.has(p.contractId) : !PAID_KINDS.has(p.kind ?? '')) return refuse('not one of our contracts, or a kind of transaction we pay for');
    if (!(typeof p.feeStroops === 'number') || p.feeStroops > top) return refuse(`its fee could be ${(p.feeStroops ?? 0) / 1e7} XLM, over the ${top / 1e7} XLM we pay at most`);
    if (account) {
      const day = new Date(now()); day.setUTCHours(0, 0, 0, 0);
      if ((await escrowClient.feesPaidFor(account, day)) >= daily) return refuse(`this account has had its ${daily} transactions for today`);
    }
    return null;
  };
}

export type SplitAsk = { driverId?: string; driverPhone?: string; fleetPartnerId?: string | null; fleetBps?: number; agentPartnerId?: string | null; agentBps?: number };
/** Naira as USDC units, rounded up for what the rider pays. */
export const unitsOf = (ngn: number, ngnPerUsdc: number): bigint => BigInt(Math.ceil((ngn / ngnPerUsdc) * 1e7 - 1e-6));
export const usdcText = (units: bigint): string => {
  const cents = (units + 50_000n) / 100_000n;
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;
};

export type LockResult = { ok: true; amountUsdc: string; ngnPerUsdc: number } | { ok: false; code: 'UNAVAILABLE' | 'SHORT' | 'BUSY' | 'PENDING'; amountUsdc?: string; haveUsdc?: string };

export interface EscrowDeps {
  config: EscrowConfig;
  masterSeed: Buffer;
  chain: EscrowChain;
  rate: () => Promise<UsdRate | null>;
  /** Opens an account on testnet (Friendbot). */
  fund: (publicKey: string) => Promise<unknown>;
  now?: () => Date;
  /** How long accept waits for the lock. */
  lockWaitMs?: number;
}

const FINAL: Record<string, string> = { Released: 'RELEASED', Cancelled: 'CANCELLED', Resolved: 'RESOLVED' };
const OPEN_STATUS: Record<string, string> = { Locked: 'LOCKED', Arrived: 'ARRIVED', Started: 'STARTED', Frozen: 'FROZEN' };
/** A sent transaction unseen this long never will be (it is good for 60 s). */
const LOST_MS = 100_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createEscrowService(deps: EscrowDeps) {
  const { config, chain } = deps;
  const now = () => deps.now?.() ?? new Date();
  const keyAt = (index: number) => keypairAt(deps.masterSeed, index);
  const own = async (role: string) => keyAt((await escrowClient.ownAccount(role, (i) => keyAt(i).publicKey())).derivationIndex);
  const accounts = { operator: () => own('escrow-operator'), admin: () => own('escrow-admin'), treasury: () => own('escrow-treasury') };
  /** Wheelers' own accounts: never counted against a rider's or driver's day. */
  let owned: ReadonlySet<string> | null = null;
  const ownKeys = async (): Promise<ReadonlySet<string>> => (owned ??= new Set((await Promise.all([accounts.operator(), accounts.admin(), accounts.treasury()])).map((k) => k.publicKey())));
  async function signerFor(publicKey: string): Promise<Keypair> {
    const row = await stellarClient.accountByPublicKey(publicKey);
    if (!row) throw new Error(`No Wheelers account for ${publicKey}`);
    return keyAt(row.derivationIndex);
  }

  async function isTester(userId: string): Promise<boolean> {
    if (config.testers.size === 0) return false;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { phone: true } });
    return Boolean(user?.phone && config.testers.has(phoneKey(user.phone)));
  }

  /** What a tester's page shows beside naira: their USDC and the rate. Null: not a tester, or not ready. */
  async function summary(userId: string): Promise<{ balanceUsdc: number; ngnPerUsdc: number; at: string } | null> {
    if (!(await isTester(userId))) return null;
    const account = await stellarClient.accountForUser(userId);
    const [units, rate] = await Promise.all([account?.openedAt ? chain.usdc(account.publicKey) : null, deps.rate()]);
    return units === null || !rate ? null : { balanceUsdc: Number(units) / 1e7, ngnPerUsdc: rate.ngnPerUsdc, at: rate.at };
  }

  /**
   * The rider accepted this driver: their fare is locked before anything is booked. Waits for it to land; not landed in
   * time is PENDING (accepting again finds it; left alone, it comes back to the rider by itself).
   */
  async function lockFor(input: { rideId: string; riderId: string; driverId: string; driverUserId: string; fareNgn: number }): Promise<LockResult> {
    const [riderOk, driverOk] = await Promise.all([isTester(input.riderId), isTester(input.driverUserId)]);
    const [rider, driver, rate] = await Promise.all([stellarClient.accountForUser(input.riderId), stellarClient.accountForUser(input.driverUserId), deps.rate()]);
    if (!riderOk || !driverOk || !rider?.openedAt || !driver?.openedAt) return { ok: false, code: 'UNAVAILABLE' };

    let row = await escrowClient.openForRide(input.rideId);
    if (row) {
      // One already: this same driver's at this same fare is finished (a retry); any other is on its way back first.
      const same = row.driverId === input.driverId && Math.abs(Number(row.fareNgn) - input.fareNgn) < 0.005 && (row.status === 'LOCKING' || row.status === 'LOCKED');
      if (!same) return { ok: false, code: 'BUSY' };
    } else {
      if (!rate) return { ok: false, code: 'UNAVAILABLE' };
      const [have, driverLine] = await Promise.all([chain.usdc(rider.publicKey), chain.usdc(driver.publicKey)]);
      if (have === null || driverLine === null) return { ok: false, code: 'UNAVAILABLE' };
      const amountUnits = unitsOf(input.fareNgn, rate.ngnPerUsdc);
      if (have < amountUnits) return { ok: false, code: 'SHORT', amountUsdc: usdcText(amountUnits), haveUsdc: usdcText(have) };
      const commissionNgn = calculateRideFees(input.fareNgn, await rideClient.pricingVersionOf(input.rideId)).platformTotalNgn;
      const commissionUnits = BigInt(Math.max(0, Math.floor((commissionNgn / rate.ngnPerUsdc) * 1e7)));
      row = await escrowClient.begin({
        rideId: input.rideId, riderId: input.riderId, driverId: input.driverId, driverUserId: input.driverUserId, riderKey: rider.publicKey, driverKey: driver.publicKey,
        contractId: config.contractId, amountUnits, commissionUnits: commissionUnits < amountUnits ? commissionUnits : amountUnits, fareNgn: input.fareNgn, ngnPerUsdc: rate.ngnPerUsdc,
        splitContractId: config.splitContractId ?? null,
      });
      if (!row) return { ok: false, code: 'BUSY' };
    }

    const until = Date.now() + (deps.lockWaitMs ?? 13_000);
    for (;;) {
      const t = await escrowClient.find(row.id);
      if (t?.status === 'LOCKED') return { ok: true, amountUsdc: usdcText(t.amountUnits), ngnPerUsdc: Number(t.ngnPerUsdc) };
      if (!t || t.status !== 'LOCKING') return { ok: false, code: 'UNAVAILABLE' };
      if (Date.now() >= until) return { ok: false, code: 'PENDING' };
      await sleep(300);
    }
  }

  /* ── the job ── */

  function argsFor(call: EscrowCall, t: EscrowTripRow) {
    const trip = tripArg(t.tripKey);
    if (call === 'lock') return [trip, addressArg(t.riderKey), addressArg(t.driverKey), unitsArg(t.amountUnits), unitsArg(t.commissionUnits)];
    return [trip];
  }
  async function signersFor(call: EscrowCall, t: EscrowTripRow): Promise<Keypair[]> {
    if (call === 'lock' || call === 'cancel_by_rider') return [await signerFor(t.riderKey)];
    if (call === 'release' || call === 'cancel_by_driver') return [await signerFor(t.driverKey)];
    return [];
  }

  const splitTarget = (contractId: string): ChainTarget => ({ contractId, errors: SPLIT_ERRORS });
  /** Who pays the fees; null when it cannot be told (the fee is still logged). */
  const payer = () => Promise.resolve().then(() => chain.payer()).catch(() => null);

  /** Our row, as the contract has it. */
  async function follow(t: EscrowTripRow, on: ChainTrip): Promise<EscrowTripRow> {
    // Locked through the split contract: the shares it was locked with, read once (they never change for a trip).
    if (t.splitContractId && t.fleetBps === null) {
      const shares = await chain.splitTrip(t.splitContractId, t.tripKey).catch(() => null);
      if (shares) t = await escrowClient.update(t.id, { fleetKey: shares.fleet, fleetBps: shares.fleetBps, agentKey: shares.agent, agentBps: shares.agentBps });
    }
    const status = OPEN_STATUS[on.state] ?? FINAL[on.state]!;
    if (status === t.status && t.expiresAt) return t;
    const ended = Boolean(FINAL[on.state]);
    return escrowClient.update(t.id, {
      status, lockedAt: on.lockedAt, expiresAt: on.expiresAt, lastError: null, attempts: 0,
      ...(ended && !t.endedAt ? { endedAt: now(), ...payouts(t, on) } : {}),
    });
  }
  /** Where the fare went, by the contract's own rules (the events say the same; the admin page compares). */
  function payouts(t: EscrowTripRow, on: ChainTrip) {
    const all = on.amount;
    const none = t.splitContractId ? { toFleetUnits: 0n, toAgentUnits: 0n } : {};
    const paid = t.splitContractId
      ? { toRiderUnits: 0n, ...sharesOf(all - on.commission, t.fleetBps, t.agentBps), toTreasuryUnits: on.commission }
      : { toRiderUnits: 0n, toDriverUnits: all - on.commission, toTreasuryUnits: on.commission };
    const back = { toRiderUnits: all, toDriverUnits: 0n, toTreasuryUnits: 0n, ...none };
    if (on.state === 'Released') return paid;
    if (on.state === 'Resolved') return t.resolveOutcome === 'PAY_DRIVER' ? paid : back;
    if (t.pendingCall === 'cancel_by_rider' || t.cancelledBy === 'rider') {
      const fee = t.status === 'ARRIVED' ? (all * BigInt(on.cancelFeeBps)) / 10_000n : 0n;
      // A cancellation fee is the driver's alone.
      return { toRiderUnits: all - fee, toDriverUnits: fee, toTreasuryUnits: 0n, ...none };
    }
    return back;
  }

  async function step(id: string): Promise<'moved' | 'waiting' | 'idle'> {
    let t = await escrowClient.find(id);
    if (!t || t.contractId !== config.contractId || !(ESCROW_OPEN as readonly string[]).includes(t.status)) return 'idle';

    // Something sent: did it land?
    if (t.pendingHash) {
      const seen = await chain.result(t.pendingHash);
      if (!seen) {
        if (t.pendingAt && now().getTime() - t.pendingAt.getTime() < LOST_MS) return 'waiting';
        t = await escrowClient.update(t.id, { pendingHash: null, pendingCall: null, pendingAt: null, lastError: 'sent, and never seen' });
      } else {
        if (seen.ok) await escrowClient.addTx({ escrowTripId: t.id, call: t.pendingCall ?? '?', hash: t.pendingHash, ledger: seen.ledger, feeStroops: seen.feeStroops });
        const whose = t.pendingCall === 'lock' || t.pendingCall === 'cancel_by_rider' ? t.riderKey : t.pendingCall === 'release' || t.pendingCall === 'cancel_by_driver' ? t.driverKey : null;
        await escrowClient.logFee({ hash: t.pendingHash, kind: `${t.pendingCall ?? 'other'}${seen.ok ? '' : FAILED_KIND}`, account: whose, tripKey: t.tripKey, feeStroops: seen.feeStroops, paidBy: await payer() });
        const on = await chain.trip(t.tripKey);
        if (on) t = await follow(t, on);
        t = await escrowClient.update(t.id, {
          pendingHash: null, pendingCall: null, pendingAt: null, nextTryAt: null,
          ...(seen.ok ? {} : { lastError: `${t.pendingCall} failed on the network`, attempts: { increment: 1 } }),
        });
        if (seen.ok) return 'moved';
      }
    }

    const on = await chain.trip(t.tripKey);
    if (on) t = await follow(t, on);
    if (on && FINAL[on.state]) return 'moved';
    const ride = await prisma.ride.findUnique({ where: { id: t.rideId }, select: { status: true, driverId: true, arrivedAt: true, cancelledBy: true } });
    if (on && !t.bookedAt && ride?.driverId === t.driverId) t = await escrowClient.update(t.id, { bookedAt: now() });

    const call = decide(on?.state ?? null, t, ride ? { ...ride, status: String(ride.status) } : null, now());
    if (!call) return 'idle';
    if (call === 'give-up') {
      await escrowClient.updateIf(t.id, { status: 'LOCKING', pendingHash: null }, { status: 'FAILED', endedAt: now(), lastError: t.lastError ?? 'the lock never landed' });
      return 'moved';
    }

    let prepared;
    try {
      const extra = call === 'resolve' ? [unitArg(t.resolveOutcome === 'PAY_DRIVER' ? 1 : 0)] : [];
      const signers = call === 'resolve' ? [await accounts.admin()] : await signersFor(call, t);
      prepared = await chain.prepare(call, [...argsFor(call, t), ...extra], signers, t.splitContractId && THROUGH_SPLIT.has(call) ? splitTarget(t.splitContractId) : undefined);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      // A lock the contract will not take (no USDC, no line, paused) never becomes one: closed, nothing moved.
      if (call === 'lock' && error instanceof EscrowRefused) {
        await escrowClient.updateIf(t.id, { status: 'LOCKING', pendingHash: null }, { status: 'FAILED', endedAt: now(), lastError: why });
        return 'moved';
      }
      await escrowClient.update(t.id, { lastError: `${call}: ${why}`, attempts: { increment: 1 }, nextTryAt: new Date(now().getTime() + Math.min(60_000, 2_000 * 2 ** Math.min(5, t.attempts))) });
      return 'waiting';
    }
    // Written down before it goes; only one process may.
    const mine = await escrowClient.updateIf(t.id, { pendingHash: null, status: t.status }, {
      pendingCall: call, pendingHash: prepared.hash, pendingAt: now(), nextTryAt: null,
      ...(call === 'cancel_by_rider' ? { cancelledBy: 'rider' } : call === 'cancel_by_driver' ? { cancelledBy: 'driver' } : {}),
    });
    if (!mine) return 'waiting';
    try {
      await chain.send(prepared);
    } catch (error) {
      // Refused at the door, or the line dropped: the hash is kept, and looked up until it is sure.
      await escrowClient.update(t.id, { lastError: `${call}: ${error instanceof Error ? error.message : String(error)}` });
    }
    console.info('[escrow] sent', { call, rideId: t.rideId, attempt: t.attempt, hash: prepared.hash });
    return 'waiting';
  }

  let busy = false;
  /** One pass over the open fares, one transaction at a time (they share the operator's sequence number). */
  async function pass(): Promise<number> {
    if (busy) return 0;
    busy = true;
    let moved = 0;
    try {
      // A released trip to count, or a rider's stars to put on chain: after the fares below, never before them.
      const rated = async () => { for (let i = 0; i < 12 && (await reputationStep().catch((error) => { console.warn('[escrow] rating not sent', { error: error instanceof Error ? error.message : String(error) }); return 'idle' as const; })) === 'waiting'; i += 1) await sleep(deps.lockWaitMs === 0 ? 0 : 900); };
      // A driver's shares an owner asked for: sent and seen before any fare's transaction (one sequence number).
      for (let i = 0; i < 12 && (await splitStep().catch((error) => { console.warn('[escrow] shares not set', { error: error instanceof Error ? error.message : String(error) }); return 'idle' as const; })) === 'waiting'; i += 1) await sleep(deps.lockWaitMs === 0 ? 0 : 900);
      for (const t of await escrowClient.due(now())) {
        try {
          let r = await step(t.id);
          // Sent: the next fare's transaction waits for this one, a few seconds at most.
          for (let i = 0; i < 12 && r === 'waiting' && (await escrowClient.find(t.id))?.pendingHash; i += 1) { await sleep(deps.lockWaitMs === 0 ? 0 : 900); r = await step(t.id); }
          if (r === 'moved') moved += 1;
        } catch (error) {
          console.warn('[escrow] step failed', { rideId: t.rideId, error: error instanceof Error ? error.message : String(error) });
        }
      }
      await rated();
      // Test USDC a tester asked to send out: last, and one at a time like everything else.
      for (let i = 0; i < 12 && (await withdrawStep().catch((error) => { console.warn('[escrow] USDC not sent out', { error: error instanceof Error ? error.message : String(error) }); return 'idle' as const; })) === 'waiting'; i += 1) await sleep(deps.lockWaitMs === 0 ? 0 : 900);
    } finally {
      busy = false;
    }
    return moved;
  }

  async function readEvents(): Promise<number> {
    const events = await chain.events(await escrowClient.lastEventId(config.contractId));
    let kept = await escrowClient.addEvents(events.map((e) => ({ id: e.id, contractId: config.contractId, name: e.name, tripKey: e.tripKey, ledger: e.ledger, txHash: e.txHash, at: e.at, data: e.data as object })));
    // What the contract says it paid is what is written.
    for (const e of events) {
      const n = (k: string) => BigInt(String(e.data[k] ?? '0'));
      // To "the driver" of a fare locked through the split contract is to that contract: its own event says who got what.
      if (e.name === 'released') await escrowClient.payoutByKey(e.tripKey, { toRiderUnits: 0n, toDriverUnits: n('to_driver'), toTreasuryUnits: n('to_treasury') }, { direct: true });
      if (e.name === 'cancelled') await escrowClient.payoutByKey(e.tripKey, { toRiderUnits: n('to_rider'), toDriverUnits: n('to_driver'), toTreasuryUnits: 0n, cancelledBy: e.data.by_rider === true ? 'rider' : 'driver' });
    }
    // The rating contract's events: kept, for whoever checks (what a bid shows is read from the contract itself).
    const rep = config.reputationContractId;
    if (rep) {
      const said = await chain.events(await escrowClient.lastEventId(rep), rep);
      kept += await escrowClient.addEvents(said.map((e) => ({ id: e.id, contractId: rep, name: e.name, tripKey: e.tripKey, ledger: e.ledger, txHash: e.txHash, at: e.at, data: e.data as object })));
    }
    const split = config.splitContractId;
    if (split) {
      const shared = await chain.events(await escrowClient.lastEventId(split), split);
      kept += await escrowClient.addEvents(shared.map((e) => ({ id: e.id, contractId: split, name: e.name, tripKey: e.tripKey, ledger: e.ledger, txHash: e.txHash, at: e.at, data: e.data as object })));
      for (const e of shared) {
        const n = (k: string) => BigInt(String(e.data[k] ?? '0'));
        if (e.name === 'shared') await escrowClient.payoutByKey(e.tripKey, { toDriverUnits: n('to_driver'), toFleetUnits: n('to_fleet'), toAgentUnits: n('to_agent') });
      }
    }
    return kept;
  }

  async function sendAndSee(prepared: Prepared): Promise<boolean> {
    await chain.send(prepared);
    for (let i = 0; i < 20; i += 1) {
      await sleep(deps.lockWaitMs === 0 ? 0 : 1_000);
      const seen = await chain.result(prepared.hash);
      if (!seen) continue;
      // Failed on the network, it still cost its fee: that is logged too, as what it was.
      await escrowClient.logFee({ hash: prepared.hash, kind: `${prepared.kind ?? 'other'}${seen.ok ? '' : FAILED_KIND}`, account: prepared.account && !(await ownKeys()).has(prepared.account) ? prepared.account : null, feeStroops: seen.feeStroops, paidBy: await payer() });
      return seen.ok;
    }
    return false;
  }
  /**
   * With a paymaster, a rider, driver or partner never holds XLM: the operator carries their account's reserves and
   * Wheelers pays every fee. Wheelers' own three accounts keep theirs.
   */
  const zeroXlm = Boolean(config.relayer);
  /**
   * Accounts that could not be brought to 0 XLM, and when each may be tried again. An account with an entry of its own
   * that we do not know (seen on Testnet, 3 Dec 2026) can never be taken over: without this it would be tried, and a
   * fee paid, every five minutes for ever. In memory: a restart tries each once more.
   */
  const zeroWait = new Map<string, { until: number; tries: number }>();
  /** An account as it should be with a paymaster: open, able to hold USDC, its reserves carried by the operator, 0 XLM. */
  async function atZero(publicKey: string): Promise<void> {
    const waiting = zeroWait.get(publicKey);
    if (waiting && now().getTime() < waiting.until) return;
    const key = await signerFor(publicKey);
    const on = await chain.account(publicKey);
    let done = true;
    if (!on) {
      done = await sendAndSee(await chain.prepareOpen(key));
      if (done) await stellarClient.markOpened(publicKey);
    } else {
      await stellarClient.markOpened(publicKey);
      const hasLine = (await chain.usdc(publicKey)) !== null;
      const takeReserves = on.sponsored < on.reserves;
      // Opened the old way (Friendbot), or sent XLM since: its reserves taken over, its XLM back to the operator.
      if (takeReserves || !hasLine || on.xlm > 0n) done = await sendAndSee(await chain.prepareTakeOver(key, { xlm: on.xlm, hasLine, takeReserves }));
    }
    if (done) { zeroWait.delete(publicKey); return; }
    const tries = (waiting?.tries ?? 0) + 1;
    const wait = Math.min(ZERO_RETRY_MAX_MS, ZERO_RETRY_MS * 2 ** (tries - 1));
    zeroWait.set(publicKey, { until: now().getTime() + wait, tries });
    console.warn('[escrow] an account could not be brought to 0 XLM; left as it is for now', { publicKey, tries, againInMinutes: Math.round(wait / 60_000) });
  }
  /** The Phase 1 XLM copy of a fare would put XLM back into these people's accounts: not for them. */
  async function keepsAtZero(userIds: string[]): Promise<boolean> {
    if (!zeroXlm) return false;
    return (await Promise.all(userIds.map((id) => isTester(id).catch(() => false)))).some(Boolean);
  }

  /** Wheelers' own accounts open, and every tester's account ready to hold USDC. One thing a pass, when nothing else is on. */
  async function prepareAccounts(): Promise<void> {
    for (const role of ['operator', 'admin', 'treasury'] as const) {
      const key = await accounts[role]();
      if (!(await chain.exists(key.publicKey()))) await deps.fund(key.publicKey());
    }
    const treasury = await accounts.treasury();
    if ((await chain.usdc(treasury.publicKey())) === null) await sendAndSee(await chain.prepareTrust(treasury));
    // Fleet owners and agents: an account each, able to hold USDC, before a driver's shares can name them.
    for (const p of config.splitContractId ? await escrowClient.partners() : []) {
      if (zeroXlm) { await atZero(p.publicKey).catch((error) => console.warn('[escrow] partner account not ready', { error: error instanceof Error ? error.message : String(error) })); continue; }
      if (!(await chain.exists(p.publicKey))) await deps.fund(p.publicKey);
      if ((await chain.usdc(p.publicKey)) === null) await sendAndSee(await chain.prepareTrust(await signerFor(p.publicKey)));
    }
    for (const user of await testers()) {
      if (zeroXlm) {
        // No account of ours yet: one is made for them (Phase 1 would have, with Friendbot's XLM).
        const publicKey = user.publicKey ?? (await stellarClient.createAccount({ userId: user.userId, role: 'user', derive: (i) => keyAt(i).publicKey() })).publicKey;
        await atZero(publicKey).catch((error) => console.warn('[escrow] tester account not ready', { error: error instanceof Error ? error.message : String(error) }));
        continue;
      }
      if (user.usdc === null && user.publicKey && user.opened) await sendAndSee(await chain.prepareTrust(await signerFor(user.publicKey)));
    }
  }

  /** The listed people who have a Wheelers account. */
  async function testers() {
    if (config.testers.size === 0) return [];
    const digits = [...config.testers];
    const users = await prisma.user.findMany({ where: { phone: { in: digits.flatMap((d) => [`+${d}`, d]) } }, select: { id: true, name: true, phone: true, role: true } });
    const out = [];
    for (const u of users) {
      const account = await stellarClient.accountForUser(u.id);
      out.push({
        userId: u.id, name: u.name, phone: u.phone, role: String(u.role), publicKey: account?.publicKey ?? null, opened: Boolean(account?.openedAt),
        usdc: account?.openedAt ? await chain.usdc(account.publicKey).catch(() => null) : null,
        xlm: account?.openedAt ? await Promise.resolve().then(() => chain.xlm(account.publicKey)).catch(() => null) : null,
      });
    }
    return out;
  }

  /* ── fleet owners, agents and drivers' shares (the split contract) ── */

  /** A fleet owner or an agent: one of our accounts, opened by the job. */
  async function addPartner(input: { name: string; phone?: string | null; kind: 'FLEET_OWNER' | 'AGENT'; by: string }) {
    const id = randomUUID();
    const account = await escrowClient.ownAccount(`partner:${id}`, (i) => keyAt(i).publicKey());
    return escrowClient.addPartner({ id, name: input.name.trim().slice(0, 80), phone: input.phone?.trim().slice(0, 20) || null, kind: input.kind, publicKey: account.publicKey, createdBy: input.by.slice(0, 120) });
  }

  /** An owner sets a driver's shares; the job sends it, signed by the admin and the driver. A string: why not. */
  async function askSplit(ask: SplitAsk, by: string): Promise<string | { id: string }> {
    const split = config.splitContractId;
    if (!split) return 'The split contract is not set up.';
    const [fleetBps, agentBps] = [ask.fleetBps ?? 0, ask.agentBps ?? 0];
    if (![fleetBps, agentBps].every((n) => Number.isInteger(n) && n >= 0 && n <= BPS) || fleetBps + agentBps > BPS) return 'The shares must be whole numbers from 0% to 100%, and no more than 100% together.';
    const fleetId = ask.fleetPartnerId || null; const agentId = ask.agentPartnerId || null;
    if ((fleetBps > 0) !== Boolean(fleetId) || (agentBps > 0) !== Boolean(agentId)) return 'A share needs somebody to take it, and somebody named needs a share.';
    const [fleet, agent] = await Promise.all([fleetId ? escrowClient.partner(fleetId) : null, agentId ? escrowClient.partner(agentId) : null]);
    if (fleetId && fleet?.kind !== 'FLEET_OWNER') return 'That is not a fleet owner.';
    if (agentId && agent?.kind !== 'AGENT') return 'That is not an agent.';
    const digits = ask.driverPhone ? phoneKey(ask.driverPhone) : null;
    const driver = ask.driverId
      ? await prisma.driver.findUnique({ where: { id: ask.driverId }, select: { id: true, userId: true } })
      : digits ? await prisma.driver.findFirst({ where: { user: { phone: { in: [`+${digits}`, digits] } } }, select: { id: true, userId: true } }) : null;
    if (!driver) return 'No driver with that phone number.';
    const account = await stellarClient.accountForUser(driver.userId);
    if (!account?.openedAt || !(await isTester(driver.userId))) return 'That driver is not a listed tester with a Stellar account yet.';
    const row = await escrowClient.askSplit({ driverId: driver.id, driverKey: account.publicKey, contractId: split, fleetPartnerId: fleetId, fleetBps, agentPartnerId: agentId, agentBps, setBy: by.slice(0, 120) });
    return { id: row.id };
  }

  /** One asked-for set of shares: sent once, its hash kept first, and looked up until it is sure. */
  async function splitStep(): Promise<'waiting' | 'idle'> {
    const split = config.splitContractId;
    const s = split ? await escrowClient.pendingSplit(split) : null;
    if (!split || !s) return 'idle';
    if (s.pendingHash) {
      const seen = await chain.result(s.pendingHash);
      if (!seen) {
        if (s.pendingAt && now().getTime() - s.pendingAt.getTime() < LOST_MS) return 'waiting';
        await escrowClient.updateSplit(s.id, { pendingHash: null, pendingAt: null, lastError: 'sent, and never seen' });
        return 'idle';
      }
      await escrowClient.updateSplit(s.id, seen.ok
        ? { status: 'SET', txHash: s.pendingHash, pendingHash: null, pendingAt: null, lastError: null }
        : { status: 'FAILED', pendingHash: null, pendingAt: null, lastError: 'it failed on the network' });
      await escrowClient.logFee({ hash: s.pendingHash, kind: `set_split${seen.ok ? '' : FAILED_KIND}`, account: s.driverKey, feeStroops: seen.feeStroops, paidBy: await payer() });
      return 'idle';
    }
    const [fleet, agent] = await Promise.all([s.fleetPartnerId ? escrowClient.partner(s.fleetPartnerId) : null, s.agentPartnerId ? escrowClient.partner(s.agentPartnerId) : null]);
    // A partner whose account cannot hold USDC yet (the job opens it within minutes): wait for it.
    for (const p of [fleet, agent]) if (p && (await chain.usdc(p.publicKey)) === null) { await escrowClient.updateSplit(s.id, { lastError: `${p.name}'s account is not ready yet` }); return 'idle'; }
    let prepared;
    try {
      const args = [addressArg(s.driverKey), unitArg(BPS - s.fleetBps - s.agentBps), maybeAddressArg(fleet?.publicKey), unitArg(s.fleetBps), maybeAddressArg(agent?.publicKey), unitArg(s.agentBps)];
      prepared = await chain.prepare('set_split', args, [await accounts.admin(), await signerFor(s.driverKey)], splitTarget(split));
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      await escrowClient.updateSplit(s.id, error instanceof EscrowRefused ? { status: 'FAILED', lastError: why } : { lastError: why });
      return 'idle';
    }
    await escrowClient.updateSplit(s.id, { pendingHash: prepared.hash, pendingAt: now(), lastError: null });
    try {
      await chain.send(prepared);
    } catch (error) {
      await escrowClient.updateSplit(s.id, { lastError: error instanceof Error ? error.message : String(error) });
    }
    console.info('[escrow] shares sent', { driverId: s.driverId, hash: prepared.hash });
    return 'waiting';
  }

  /* ── drivers' ratings on chain (the rating contract) ── */

  /**
   * One released fare: counted for its driver, and its rider's stars said on chain once they have rated it. One call at
   * a time, its hash kept first and looked up until it is sure; what the contract will never take is not asked again.
   * The money never waits on this: it runs after the fares, and a failure here touches no fare.
   */
  async function reputationStep(): Promise<'waiting' | 'idle'> {
    const rep = config.reputationContractId;
    const t = rep ? await escrowClient.reputationDue(config.contractId, now()) : null;
    if (!rep || !t) return 'idle';
    const later = () => new Date(now().getTime() + Math.min(600_000, 5_000 * 2 ** Math.min(7, t.repAttempts)));
    if (t.repPendingHash) {
      const seen = await chain.result(t.repPendingHash);
      if (!seen) {
        if (t.repPendingAt && now().getTime() - t.repPendingAt.getTime() < LOST_MS) return 'waiting';
        await escrowClient.update(t.id, { repPendingHash: null, repPendingCall: null, repPendingAt: null, repError: 'sent, and never seen' });
        return 'idle';
      }
      const rate = t.repPendingCall === 'rate';
      await escrowClient.logFee({ hash: t.repPendingHash, kind: `${rate ? 'rate' : 'record'}${seen.ok ? '' : FAILED_KIND}`, account: rate ? t.riderKey : null, tripKey: t.tripKey, feeStroops: seen.feeStroops, paidBy: await payer() });
      if (seen.ok) {
        await escrowClient.update(t.id, { repPendingHash: null, repPendingCall: null, repPendingAt: null, repError: null, repAttempts: 0, repNextTryAt: null, recordedAt: t.recordedAt ?? now(), ...(rate ? { ratedAt: now() } : {}) });
        // What the contract now has for this driver is what a bid will show.
        const stats = await chain.driverStats(rep, t.driverKey).catch(() => null);
        if (stats) await escrowClient.setReputation({ driverKey: t.driverKey, driverId: t.driverId, contractId: rep, ...stats });
      } else {
        await escrowClient.update(t.id, { repPendingHash: null, repPendingCall: null, repPendingAt: null, repError: `${t.repPendingCall} failed on the network`, repAttempts: { increment: 1 }, repNextTryAt: later() });
      }
      return 'idle';
    }
    // Rating a trip counts it too: one call when the stars are already in.
    const rate = t.stars !== null && !t.ratedAt;
    const call = rate ? 'rate' : 'record';
    let prepared;
    try {
      prepared = await chain.prepare(call, rate ? [tripArg(t.tripKey), unitArg(t.stars!)] : [tripArg(t.tripKey)], rate ? [await signerFor(t.riderKey)] : [], { contractId: rep, errors: REPUTATION_ERRORS });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      // The contract's own no (rated already, say) will not change: this is as done as it gets.
      if (error instanceof EscrowRefused) await escrowClient.update(t.id, { repError: `${call}: ${why}`, recordedAt: t.recordedAt ?? now(), ...(rate ? { ratedAt: now() } : {}) });
      else await escrowClient.update(t.id, { repError: `${call}: ${why}`, repAttempts: { increment: 1 }, repNextTryAt: later() });
      return 'idle';
    }
    await escrowClient.update(t.id, { repPendingCall: call, repPendingHash: prepared.hash, repPendingAt: now(), repError: null });
    try {
      await chain.send(prepared);
    } catch (error) {
      await escrowClient.update(t.id, { repError: `${call}: ${error instanceof Error ? error.message : String(error)}` });
    }
    console.info('[escrow] rating sent', { call, rideId: t.rideId, hash: prepared.hash });
    return 'waiting';
  }

  /** What a bid shows for these drivers, from the rating contract: the rating to one decimal (null: no ratings yet) and the trips counted. Drivers with nothing on chain are not in it. */
  async function reputationOf(driverIds: string[]): Promise<Map<string, { rating: number | null; trips: number; url: string }>> {
    const rep = config.reputationContractId;
    const out = new Map<string, { rating: number | null; trips: number; url: string }>();
    if (!rep) return out;
    for (const [driverId, r] of await escrowClient.reputationOf([...new Set(driverIds)], rep)) {
      if (r.trips > 0) out.set(driverId, { rating: r.ratings > 0 ? Math.round((r.stars / r.ratings) * 10) / 10 : null, trips: r.trips, url: `https://stellar.expert/explorer/testnet/contract/${rep}` });
    }
    return out;
  }

  /** The same, for the bids one rider is looking at: only a listed tester is shown anything from the chain. */
  async function reputationForRider(riderId: string, driverIds: string[]): Promise<Map<string, { rating: number | null; trips: number; url: string }>> {
    if (!config.reputationContractId || !driverIds.length || !(await isTester(riderId))) return new Map();
    return reputationOf(driverIds);
  }

  /* ── a tester's own test USDC, sent out ── */

  /**
   * A listed tester asks to send test USDC from their own account to another Stellar address. Written down here and
   * sent by the job, so it never crosses a fare's transaction. A string: why not.
   */
  async function askWithdrawal(userId: string, destination: string, amountUsdc: number): Promise<string | { id: string; amountUsdc: string }> {
    if (!(await isTester(userId))) return 'This is for listed testers.';
    const account = await stellarClient.accountForUser(userId);
    if (!account?.openedAt) return 'Your Stellar account is not ready yet.';
    const to = destination.trim();
    if (!StrKey.isValidEd25519PublicKey(to)) return 'That is not a Stellar address (it starts with G).';
    if (to === account.publicKey) return 'That is your own address.';
    if (!(amountUsdc > 0) || !Number.isFinite(amountUsdc)) return 'Enter an amount.';
    const units = BigInt(Math.floor(amountUsdc * 1e7 + 1e-6));
    if (units <= 0n) return 'Enter an amount.';
    const [have, waiting, line] = await Promise.all([chain.usdc(account.publicKey), escrowClient.withdrawalsWaiting(userId), chain.usdc(to).catch(() => null)]);
    if (have === null || units > have - waiting) return `You have ${usdcText((have ?? 0n) - waiting > 0n ? (have ?? 0n) - waiting : 0n)} USDC to send.`;
    // Sent to an address that cannot hold USDC, it would fail on the network: said now instead.
    if (line === null) return 'That address cannot receive USDC yet (it has no USDC line).';
    const row = await escrowClient.askWithdrawal({ userId, fromKey: account.publicKey, toKey: to, units });
    return { id: row.id, amountUsdc: usdcText(units) };
  }

  /** One asked-for send: once, its hash kept first, and looked up until it is sure. */
  async function withdrawStep(): Promise<'waiting' | 'idle'> {
    const w = await escrowClient.pendingWithdrawal();
    if (!w) return 'idle';
    if (w.pendingHash) {
      const seen = await chain.result(w.pendingHash);
      if (!seen) {
        if (w.pendingAt && now().getTime() - w.pendingAt.getTime() < LOST_MS) return 'waiting';
        await escrowClient.updateWithdrawal(w.id, { pendingHash: null, pendingAt: null, lastError: 'sent, and never seen' });
        return 'idle';
      }
      await escrowClient.updateWithdrawal(w.id, seen.ok
        ? { status: 'DONE', txHash: w.pendingHash, pendingHash: null, pendingAt: null, lastError: null }
        : { status: 'FAILED', pendingHash: null, pendingAt: null, lastError: 'it failed on the network' });
      await escrowClient.logFee({ hash: w.pendingHash, kind: `usdc${seen.ok ? '' : FAILED_KIND}`, account: w.fromKey, feeStroops: seen.feeStroops, paidBy: await payer() });
      return 'idle';
    }
    // The money may have been spent on something else since it was asked for.
    const have = await chain.usdc(w.fromKey);
    if (have === null || have < w.units) { await escrowClient.updateWithdrawal(w.id, { status: 'FAILED', lastError: 'not enough USDC any more' }); return 'idle'; }
    const prepared = await chain.prepareUsdc(await signerFor(w.fromKey), w.toKey, w.units);
    await escrowClient.updateWithdrawal(w.id, { pendingHash: prepared.hash, pendingAt: now(), lastError: null });
    try {
      await chain.send(prepared);
    } catch (error) {
      await escrowClient.updateWithdrawal(w.id, { lastError: error instanceof Error ? error.message : String(error) });
    }
    console.info('[escrow] USDC sent out', { hash: prepared.hash });
    return 'waiting';
  }

  /**
   * What a listed tester driver's app shows: their test USDC, their record on the rating contract, their fares through
   * the escrow with who shared each, and what they have sent out. Null: not a listed tester.
   */
  async function mine(userId: string) {
    if (!(await isTester(userId))) return null;
    const account = await stellarClient.accountForUser(userId);
    const key = account?.openedAt ? account.publicKey : null;
    const rep = config.reputationContractId;
    const [usdc, waiting, score, trips, sent, rate] = await Promise.all([
      key ? chain.usdc(key).catch(() => null) : null, escrowClient.withdrawalsWaiting(userId),
      key && rep ? escrowClient.reputationByKey(key, rep) : null, escrowClient.forDriver(userId), escrowClient.withdrawalsFor(userId), deps.rate().catch(() => null),
    ]);
    // The naira worth of a USDC, so the app can show one balance for the account whatever it is held in.
    return { publicKey: key, usdcUnits: usdc, waitingUnits: waiting, ngnPerUsdc: rate?.ngnPerUsdc ?? null, score: score && score.trips > 0 ? { rating: score.ratings > 0 ? Math.round((score.stars / score.ratings) * 10) / 10 : null, ratings: score.ratings, trips: score.trips, contractId: rep! } : null, trips, sent };
  }

  /** An owner decides a frozen fare; the job sends it. */
  const resolve = (id: string, outcome: 'REFUND_RIDER' | 'PAY_DRIVER', by: string, reason: string) =>
    escrowClient.updateIf(id, { status: 'FROZEN', resolveOutcome: null }, { resolveOutcome: outcome, resolvedBy: by.slice(0, 120), resolveReason: reason.slice(0, 300), nextTryAt: null });

  return { config, isTester, summary, lockFor, step, pass, readEvents, prepareAccounts, testers, resolve, accounts, ownKeys, chain, signerFor, sendAndSee, addPartner, askSplit, splitStep, keepsAtZero, reputationStep, reputationOf, reputationForRider, askWithdrawal, withdrawStep, mine };
}

export type EscrowService = ReturnType<typeof createEscrowService>;

/** The escrow as the gateway runs it, or null. A wrong setting turns it off and says so: live rides never wait on a test. */
export function buildEscrow(stellar: StellarConfig | null, fund: (publicKey: string) => Promise<unknown>, env: NodeJS.ProcessEnv = process.env): EscrowService | null {
  try {
    const config = escrowConfigFromEnv(stellar, env);
    if (!config || !stellar) return null;
    let service: EscrowService | null = null;
    // The paymaster's rules stand only where there is a paymaster; without one nothing here changes how a fare is sent.
    const guard = config.relayer ? paymasterRules(config, () => service!.ownKeys()) : undefined;
    const chain = createEscrowChain({ ...config, networkPassphrase: stellar.networkPassphrase }, () => service!.accounts.operator(), fetch, guard);
    service = createEscrowService({ config, masterSeed: stellar.masterSeed, chain, rate: createUsdRate(), fund });
    console.info('[escrow] on (testnet)', { contractId: config.contractId, splitContractId: config.splitContractId ?? null, reputationContractId: config.reputationContractId ?? null, relayer: config.relayer ? config.relayer.url : null, testers: config.testers.size });
    return service;
  } catch (error) {
    console.error('[escrow] OFF', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** The job, on the one gateway process that runs jobs: fares every 2 s, events every 30 s, accounts every 5 minutes. */
export function startEscrowJob(service: EscrowService, shouldRun: () => Promise<boolean>): () => void {
  let busy = false;
  let eventsAt = 0;
  let accountsAt = 0;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void (async () => {
      if (!(await shouldRun().catch(() => false))) return;
      await service.pass();
      if (Date.now() >= eventsAt) { eventsAt = Date.now() + 30_000; await service.readEvents(); }
      if (Date.now() >= accountsAt) { accountsAt = Date.now() + 300_000; await service.prepareAccounts(); }
    })()
      .catch((error) => console.warn('[escrow] job failed', { error: error instanceof Error ? error.message : String(error) }))
      .finally(() => { busy = false; });
  }, 2_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
