 import { xdr, type Keypair } from '@stellar/stellar-sdk';
import { calculateRideFees } from '@wheleers/config';
import { ESCROW_OPEN, escrowClient, prisma, rideClient, stellarClient, type EscrowTripRow } from '@wheleers/db';
import { keypairAt } from '../keys';
import type { StellarConfig } from '../config';
import { addressArg, createEscrowChain, EscrowRefused, tripArg, unitsArg, type ChainTrip, type EscrowChain } from './chain';
import { decide, type EscrowCall } from './decide';

/**
 * A ride paid in test USDC through the trip escrow contract (Stellar Testnet, grant deliverable 1). For listed testers
 * only, and only when the rider picks it: everyone else's rides never come here.
 *
 * Accept writes one row and waits for the lock to land; from then one background job makes the contract follow the ride
 * (decide.ts): arrived, started, completed, cancelled, out of time. The contract is read before every step and its hash
 * kept before it is sent, so a step cut short is looked up, never repeated; and the contract itself refuses a repeat.
 */

export interface EscrowConfig { contractId: string; usdcIssuer: string; rpcUrl: string; testers: ReadonlySet<string> }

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
  return { contractId, usdcIssuer: (env.ESCROW_USDC_ISSUER ?? TESTNET_USDC_ISSUER).trim(), rpcUrl, testers };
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

  /** Our row, as the contract has it. */
  async function follow(t: EscrowTripRow, on: ChainTrip): Promise<EscrowTripRow> {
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
    const paid = { toRiderUnits: 0n, toDriverUnits: all - on.commission, toTreasuryUnits: on.commission };
    const back = { toRiderUnits: all, toDriverUnits: 0n, toTreasuryUnits: 0n };
    if (on.state === 'Released') return paid;
    if (on.state === 'Resolved') return t.resolveOutcome === 'PAY_DRIVER' ? paid : back;
    if (t.pendingCall === 'cancel_by_rider' || t.cancelledBy === 'rider') {
      const fee = t.status === 'ARRIVED' ? (all * BigInt(on.cancelFeeBps)) / 10_000n : 0n;
      return { toRiderUnits: all - fee, toDriverUnits: fee, toTreasuryUnits: 0n };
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
      prepared = await chain.prepare(call, [...argsFor(call, t), ...extra], signers);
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
    } finally {
      busy = false;
    }
    return moved;
  }

  async function readEvents(): Promise<number> {
    const events = await chain.events(await escrowClient.lastEventId(config.contractId));
    const kept = await escrowClient.addEvents(events.map((e) => ({ id: e.id, contractId: config.contractId, name: e.name, tripKey: e.tripKey, ledger: e.ledger, txHash: e.txHash, at: e.at, data: e.data as object })));
    // What the contract says it paid is what is written.
    for (const e of events) {
      const n = (k: string) => BigInt(String(e.data[k] ?? '0'));
      if (e.name === 'released') await escrowClient.payoutByKey(e.tripKey, { toRiderUnits: 0n, toDriverUnits: n('to_driver'), toTreasuryUnits: n('to_treasury') });
      if (e.name === 'cancelled') await escrowClient.payoutByKey(e.tripKey, { toRiderUnits: n('to_rider'), toDriverUnits: n('to_driver'), toTreasuryUnits: 0n, cancelledBy: e.data.by_rider === true ? 'rider' : 'driver' });
    }
    return kept;
  }

  async function sendAndSee(prepared: { hash: string; envelope: string }): Promise<boolean> {
    await chain.send(prepared);
    for (let i = 0; i < 20; i += 1) {
      await sleep(deps.lockWaitMs === 0 ? 0 : 1_000);
      const seen = await chain.result(prepared.hash);
      if (seen) return seen.ok;
    }
    return false;
  }
  /** Wheelers' own accounts open, and every tester's account ready to hold USDC. One thing a pass, when nothing else is on. */
  async function prepareAccounts(): Promise<void> {
    for (const role of ['operator', 'admin', 'treasury'] as const) {
      const key = await accounts[role]();
      if (!(await chain.exists(key.publicKey()))) await deps.fund(key.publicKey());
    }
    const treasury = await accounts.treasury();
    if ((await chain.usdc(treasury.publicKey())) === null) await sendAndSee(await chain.prepareTrust(treasury));
    for (const user of await testers()) {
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
      out.push({ userId: u.id, name: u.name, phone: u.phone, role: String(u.role), publicKey: account?.publicKey ?? null, opened: Boolean(account?.openedAt), usdc: account?.openedAt ? await chain.usdc(account.publicKey).catch(() => null) : null });
    }
    return out;
  }

  /** An owner decides a frozen fare; the job sends it. */
  const resolve = (id: string, outcome: 'REFUND_RIDER' | 'PAY_DRIVER', by: string, reason: string) =>
    escrowClient.updateIf(id, { status: 'FROZEN', resolveOutcome: null }, { resolveOutcome: outcome, resolvedBy: by.slice(0, 120), resolveReason: reason.slice(0, 300), nextTryAt: null });

  return { config, isTester, summary, lockFor, step, pass, readEvents, prepareAccounts, testers, resolve, accounts, chain, signerFor, sendAndSee };
}

export type EscrowService = ReturnType<typeof createEscrowService>;

/** The escrow as the gateway runs it, or null. A wrong setting turns it off and says so: live rides never wait on a test. */
export function buildEscrow(stellar: StellarConfig | null, fund: (publicKey: string) => Promise<unknown>, env: NodeJS.ProcessEnv = process.env): EscrowService | null {
  try {
    const config = escrowConfigFromEnv(stellar, env);
    if (!config || !stellar) return null;
    let service: EscrowService | null = null;
    const chain = createEscrowChain({ ...config, networkPassphrase: stellar.networkPassphrase }, () => service!.accounts.operator());
    service = createEscrowService({ config, masterSeed: stellar.masterSeed, chain, rate: createUsdRate(), fund });
    console.info('[escrow] on (testnet)', { contractId: config.contractId, testers: config.testers.size });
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
