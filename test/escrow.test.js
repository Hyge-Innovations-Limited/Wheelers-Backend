// The trip escrow on Stellar Testnet (grant deliverable 1, 1 Dec 2026): what happens to a fare next, for every place the
// contract and the ride can be; accept locks before it books, for listed testers only; the job follows the ride, sends
// each step once, and never repeats one it lost sight of; a frozen fare waits for an owner. Against a fake contract with
// the real one's rules (contracts/trip-escrow has its own tests) and the local Postgres.
//
//   node scripts/run-with-env.cjs node --test --test-force-exit test/escrow.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID, randomBytes } = require('node:crypto');
const { prisma, escrowClient, escrowTripKey } = require('@wheleers/db');
const sdk = require('../apps/api-gateway/node_modules/@stellar/stellar-sdk');
const local = require('../apps/api-gateway/dist/auth/local.js');
const { decide, LOCK_GIVE_UP_MS, UNBOOKED_MS } = require('../apps/api-gateway/dist/stellar/escrow/decide.js');
const { EscrowRefused, createEscrowChain } = require('../apps/api-gateway/dist/stellar/escrow/chain.js');
const S = require('../apps/api-gateway/dist/stellar/escrow/service.js');
const { keypairAt } = require('../apps/api-gateway/dist/stellar/keys.js');
const { handleStellarRoute } = require('../apps/api-gateway/dist/stellar/routes.js');
const notifier = require('../apps/api-gateway/dist/whatsapp-flows/whatsapp-notifier.js');
const { checkSetup } = require('../apps/api-gateway/dist/stellar/escrow/deploy.js');

const HOUR = 3600_000;
const T0 = new Date('2026-12-01T10:00:00Z');
const at = (ms) => new Date(T0.getTime() + ms);

/* ── the rules ── */

const escrow = (o = {}) => ({ driverId: 'd1', createdAt: T0, bookedAt: at(1000), expiresAt: at(3 * HOUR), resolveOutcome: null, ...o });
const ride = (status, o = {}) => ({ status, driverId: 'd1', arrivedAt: null, cancelledBy: null, ...o });
const next = (on, e, r, ms = 60_000) => decide(on, e, r, at(ms));

test('a trip from lock to pay, whichever steps were missed', () => {
  assert.equal(next('Locked', escrow(), ride('DRIVER_ASSIGNED')), null);
  assert.equal(next('Locked', escrow(), ride('DRIVER_EN_ROUTE')), null);
  assert.equal(next('Locked', escrow(), ride('ARRIVED')), 'arrive');
  assert.equal(next('Arrived', escrow(), ride('ARRIVED')), null);
  assert.equal(next('Locked', escrow(), ride('IN_PROGRESS')), 'start');
  assert.equal(next('Arrived', escrow(), ride('IN_PROGRESS')), 'start');
  assert.equal(next('Started', escrow(), ride('IN_PROGRESS')), null);
  assert.equal(next('Locked', escrow(), ride('COMPLETED')), 'start');
  assert.equal(next('Started', escrow(), ride('COMPLETED')), 'release');
});

test('cancelled: by whom, and whether the driver had arrived', () => {
  const gone = (o) => ride('CANCELLED', o);
  assert.equal(next('Locked', escrow(), gone({ cancelledBy: 'rider' })), 'cancel_by_rider');
  assert.equal(next('Arrived', escrow(), gone({ cancelledBy: 'rider', arrivedAt: at(2000) })), 'cancel_by_rider');
  assert.equal(next('Locked', escrow(), gone({ cancelledBy: 'rider', arrivedAt: at(2000) })), 'arrive', 'arrived, then cancelled before we had said so: the driver keeps the fee');
  assert.equal(next('Locked', escrow(), gone({ cancelledBy: 'rider', arrivedAt: at(-60_000) })), 'cancel_by_rider', 'an arrival from before this booking is another driver\'s');
  for (const by of ['driver', 'system', null]) assert.equal(next('Arrived', escrow(), gone({ cancelledBy: by, arrivedAt: at(2000) })), 'cancel_by_driver');
  assert.equal(next('Started', escrow(), gone({ cancelledBy: 'rider' })), null, 'started: nobody cancels it; it freezes at its time');
  assert.equal(next('Started', escrow(), ride('DISPUTED')), null);
});

test('the driver backed out: all of it back, whatever the ride does next', () => {
  assert.equal(next('Locked', escrow(), ride('MATCHING', { driverId: null })), 'cancel_by_driver');
  assert.equal(next('Arrived', escrow(), ride('DRIVER_ASSIGNED', { driverId: 'd2' })), 'cancel_by_driver');
  assert.equal(next('Arrived', escrow(), ride('CANCELLED', { driverId: 'd2', cancelledBy: 'rider', arrivedAt: at(5000) })), 'cancel_by_driver', 'never a fee to a driver who left');
  assert.equal(next('Locked', escrow(), null), 'cancel_by_driver');
});

test('locked but never booked: a moment, then back', () => {
  const e = escrow({ bookedAt: null });
  assert.equal(next('Locked', e, ride('MATCHING', { driverId: null }), UNBOOKED_MS - 1), null);
  assert.equal(next('Locked', e, ride('MATCHING', { driverId: null }), UNBOOKED_MS), 'cancel_by_driver');
  assert.equal(next('Locked', e, ride('CANCELLED', { driverId: null, cancelledBy: 'rider' }), 1000), 'cancel_by_driver', 'the search ended: at once');
});

test('not on chain: tried for a minute, never for a search that ended', () => {
  const e = escrow({ bookedAt: null, expiresAt: null });
  assert.equal(next(null, e, ride('MATCHING', { driverId: null }), 5000), 'lock');
  assert.equal(next(null, e, ride('MATCHING', { driverId: null }), LOCK_GIVE_UP_MS), 'give-up');
  assert.equal(next(null, e, ride('CANCELLED', { driverId: null }), 5000), 'give-up');
  assert.equal(next(null, e, null, 5000), 'give-up');
});

test('three hours, at every stage and whatever the ride says; frozen waits for an owner; an end is an end', () => {
  for (const on of ['Locked', 'Arrived', 'Started']) {
    for (const r of [ride('ARRIVED'), ride('IN_PROGRESS'), ride('COMPLETED'), ride('CANCELLED', { cancelledBy: 'rider' }), null]) {
      assert.equal(next(on, escrow(), r, 3 * HOUR), 'expire', `${on} ${r?.status}`);
      assert.notEqual(next(on, escrow(), r, 3 * HOUR - 1), 'expire');
    }
  }
  assert.equal(next('Frozen', escrow(), ride('COMPLETED'), 5 * HOUR), null);
  assert.equal(next('Frozen', escrow({ resolveOutcome: 'PAY_DRIVER' }), ride('COMPLETED'), 5 * HOUR), 'resolve');
  for (const on of ['Released', 'Cancelled', 'Resolved']) for (const s of ['COMPLETED', 'CANCELLED', 'MATCHING', 'IN_PROGRESS']) assert.equal(next(on, escrow(), ride(s), 9 * HOUR), null);
});

test('amounts: the rider\'s rounded up, shown to the cent', () => {
  assert.equal(S.unitsOf(4500, 1500), 30_000_000n);
  assert.equal(S.unitsOf(1, 3), 3_333_334n);
  assert.equal(S.usdcText(30_000_000n), '3.00');
  assert.equal(S.usdcText(31_049_999n), '3.10');
  assert.equal(S.usdcText(99_999n), '0.01');
});

test('settings: off by default, testnet only, and a wrong one never stops the gateway', () => {
  const stellar = { masterSeed: randomBytes(32), networkPassphrase: sdk.Networks.TESTNET };
  const id = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
  assert.equal(S.escrowConfigFromEnv(stellar, {}), null);
  assert.equal(S.escrowConfigFromEnv(null, { ESCROW_ENABLED: 'true', ESCROW_CONTRACT_ID: id }), null, 'Stellar off: this too');
  const c = S.escrowConfigFromEnv(stellar, { ESCROW_ENABLED: 'true', ESCROW_CONTRACT_ID: id, ESCROW_TESTERS: '+2348012345678, 08087654321' });
  assert.deepEqual([...c.testers], ['2348012345678', '2348087654321']);
  assert.throws(() => S.escrowConfigFromEnv(stellar, { ESCROW_ENABLED: 'true', ESCROW_CONTRACT_ID: id, STELLAR_RPC_URL: 'https://mainnet.sorobanrpc.com' }), /testnet/);
  for (const bad of [{}, { ESCROW_CONTRACT_ID: 'nope' }, { ESCROW_CONTRACT_ID: id, STELLAR_RPC_URL: 'https://x.org' }]) assert.equal(S.buildEscrow(stellar, async () => {}, { ESCROW_ENABLED: 'true', ...bad }), null);
});

test('the rate: believed only inside a sane band, the last good one for a day', async () => {
  let reply = { rates: { NGN: 1500 } }; let t = 0;
  const rate = S.createUsdRate(async () => { if (!reply) throw new Error('down'); return { ok: true, json: async () => reply }; }, () => t);
  assert.equal((await rate()).ngnPerUsdc, 1500);
  t = 31 * 60_000; reply = { rates: { NGN: 0 } };
  assert.equal((await rate()).ngnPerUsdc, 1500);
  t = 25 * HOUR; reply = null;
  assert.equal(await rate(), null);
});

/* ── the service, on a contract that keeps the real one's rules ── */

const seed = randomBytes(32);
const CONTRACT = sdk.StrKey.encodeContract(randomBytes(32));
const SPLIT = sdk.StrKey.encodeContract(randomBytes(32));
const PAYER = sdk.Keypair.random().publicKey();
const REP = sdk.StrKey.encodeContract(randomBytes(32));
let clock = Date.now();
const now = () => new Date(clock);
const made = { users: [], drivers: [], rides: [], accounts: [], admins: [], partners: [], hashes: [] };
/** The calls that go through the split contract for a fare locked through it; the rest stay on the escrow. */
const THROUGH = ['lock', 'release', 'cancel_by_rider', 'cancel_by_driver', 'resolve'];
let index = 800_000_000 + Math.floor(Math.random() * 1_000_000);

function fakeChain() {
  const trips = new Map(); const purse = new Map(); const results = new Map(); const waiting = new Map();
  // The split contract: drivers' shares, copied into a trip when it is locked through it.
  const registry = new Map(); const eventsOf = new Map();
  const add = (who, units) => { if (units > 0n) purse.set(who, (purse.get(who) ?? 0n) + units); };
  /** What the escrow pays for the driver: straight to them, or shared as the split contract shares it. */
  const payDriver = (t, net) => {
    if (!t.via) return add(t.driver, net);
    const fleet = (net * BigInt(t.shares.fleetBps)) / 10_000n; const agent = (net * BigInt(t.shares.agentBps)) / 10_000n;
    if (t.shares.fleet) add(t.shares.fleet, fleet);
    if (t.shares.agent) add(t.shares.agent, agent);
    add(t.driver, net - fleet - agent);
  };
  const c = {
    trips, purse, registry, eventsOf, sent: [], targets: [], splitReads: 0, refuse: null, lose: 0, hold: false,
    // Accounts as the network has them, for the paymaster's 0 XLM: { xlm, reserves, sponsored }. Absent: no such account.
    onChain: new Map(),
    account: async (k) => (c.onChain.has(k) ? { ...c.onChain.get(k) } : null),
    async prepareOpen(who) {
      const k = who.publicKey(); assert.ok(!c.onChain.has(k), 'opened twice');
      const hash = randomBytes(32).toString('hex');
      waiting.set(hash, { call: 'open-account', apply: () => { c.onChain.set(k, { xlm: 0n, reserves: 3, sponsored: 3 }); purse.set(k, 0n); } });
      return { hash, envelope: hash, kind: 'open-account', account: k, feeStroops: 1000 };
    },
    async prepareTakeOver(who, state) {
      const k = who.publicKey(); const a = c.onChain.get(k);
      assert.deepEqual(state, { xlm: a.xlm, hasLine: purse.has(k), takeReserves: a.sponsored < a.reserves }, 'told what is really there');
      const hash = randomBytes(32).toString('hex');
      waiting.set(hash, { call: 'take-over', apply: () => { const reserves = state.hasLine ? a.reserves : a.reserves + 1; c.onChain.set(k, { xlm: 0n, reserves, sponsored: reserves }); if (!purse.has(k)) purse.set(k, 0n); c.swept = (c.swept ?? 0n) + state.xlm; } });
      return { hash, envelope: hash, kind: 'take-over', account: k, feeStroops: 1000 };
    },
    trip: async (k) => { const t = trips.get(k); return t ? { ...t } : null; },
    splitTrip: async (id, k) => { c.splitReads += 1; const t = trips.get(k); return t && t.via === id ? { driver: t.driver, ...t.shares } : null; },
    // The rating contract: a released trip counts once for its driver; its rider rates it once, 1 to 5.
    marks: new Map(), stats: new Map(),
    driverStats: async (id, k) => { assert.equal(id, REP); return { trips: 0, ratings: 0, stars: 0, ...(c.stats.get(k) ?? {}) }; },
    async prepare(call, args, signers, target) {
      c.targets.push([call, target?.contractId ?? null]);
      if (target?.contractId === REP) {
        if (c.refuse?.call === call) { const r = c.refuse; if (r.once) c.refuse = null; throw r.error; }
        const k = Buffer.from(args[0].bytes()).toString('hex'); const t = trips.get(k);
        const no = (n) => { throw new EscrowRefused(`refused by the contracts (error ${n})`, n); };
        if (!t) no(1);
        if (t.state !== 'Released') no(2);
        const stars = call === 'rate' ? args[1].u32() : 0;
        if (call === 'rate') { if (stars < 1 || stars > 5) no(3); if (c.marks.get(k)?.stars) no(4); assert.deepEqual(signers.map((x) => x.publicKey()), [t.rider], 'only its rider rates a trip'); } else assert.deepEqual(signers, []);
        const hash = randomBytes(32).toString('hex');
        waiting.set(hash, { call, apply: () => {
          const st = { trips: 0, ratings: 0, stars: 0, ...(c.stats.get(t.driver) ?? {}) };
          if (!c.marks.has(k)) { c.marks.set(k, { stars: 0 }); st.trips += 1; }
          if (stars) { c.marks.get(k).stars = stars; st.ratings += 1; st.stars += stars; }
          c.stats.set(t.driver, st);
        } });
        return { hash, envelope: hash, kind: call, contractId: REP, account: signers.at(-1)?.publicKey() ?? null };
      }
      if (call === 'set_split') {
        if (c.refuse?.call === call) { const r = c.refuse; if (r.once) c.refuse = null; throw r.error; }
        assert.equal(target?.contractId, SPLIT);
        const who = (v) => (v.switch().name === 'scvVoid' ? null : sdk.Address.fromScVal(v).toString());
        const [driver, driverBps, fleet, fleetBps, agent, agentBps] = [who(args[0]), args[1].u32(), who(args[2]), args[3].u32(), who(args[4]), args[5].u32()];
        if (driverBps + fleetBps + agentBps !== 10_000 || Boolean(fleet) !== fleetBps > 0 || Boolean(agent) !== agentBps > 0) throw new EscrowRefused('refused by the contracts (error 3)', 3);
        assert.equal(signers.length, 2, 'the admin and the driver');
        assert.equal(signers[1].publicKey(), driver);
        const hash = randomBytes(32).toString('hex');
        waiting.set(hash, { call, apply: () => registry.set(driver, { fleet, fleetBps, agent, agentBps }) });
        return { hash, envelope: hash };
      }
      const k = Buffer.from(args[0].bytes()).toString('hex');
      const t = trips.get(k);
      const err = (n) => { throw new EscrowRefused(`contract error ${n}`, n); };
      if (c.refuse?.call === call) { const r = c.refuse; if (r.once) c.refuse = null; throw r.error; }
      const open = t && ['Locked', 'Arrived', 'Started'].includes(t.state);
      if (call !== 'lock' && !t) err(2);
      if (open && clock >= t.expiresAt.getTime() && call !== 'expire') err(6);
      const signed = signers.map((s) => s.publicKey());
      // A fare locked through the split contract is ended through it, and only moved along on the escrow itself.
      if (t) assert.equal(target?.contractId ?? null, THROUGH.includes(call) ? t.via : null, `${call} went to the wrong contract`);
      const apply = {
        lock: () => {
          if (t) err(1);
          const [, r, d, a, f] = args; const rider = sdk.Address.fromScVal(r).toString(); const driver = sdk.Address.fromScVal(d).toString();
          const amount = sdk.scValToNative(a); const commission = sdk.scValToNative(f);
          assert.deepEqual(signed, [rider]);
          if ((purse.get(rider) ?? 0n) < amount) throw new EscrowRefused('balance', null);
          const via = target?.contractId ?? null;
          const shares = via ? { ...(registry.get(driver) ?? { fleet: null, fleetBps: 0, agent: null, agentBps: 0 }) } : null;
          for (const payee of via ? [shares.fleet, shares.agent] : []) if (payee && !purse.has(payee)) throw new EscrowRefused('refused by the contracts (error 5)', 5);
          return () => { purse.set(rider, purse.get(rider) - amount); trips.set(k, { state: 'Locked', rider, driver, amount, commission, cancelFeeBps: 2000, lockedAt: now(), expiresAt: new Date(clock + 3 * HOUR), via, shares }); };
        },
        arrive: () => { if (t.state !== 'Locked') err(5); return () => { t.state = 'Arrived'; }; },
        start: () => { if (t.state !== 'Locked' && t.state !== 'Arrived') err(5); return () => { t.state = 'Started'; }; },
        release: () => { if (t.state !== 'Started') err(5); assert.deepEqual(signed, [t.driver]); return () => { t.state = 'Released'; payDriver(t, t.amount - t.commission); }; },
        cancel_by_rider: () => { if (!['Locked', 'Arrived'].includes(t.state)) err(5); assert.deepEqual(signed, [t.rider]); return () => { const fee = t.state === 'Arrived' ? t.amount / 5n : 0n; t.state = 'Cancelled'; purse.set(t.rider, purse.get(t.rider) + t.amount - fee); purse.set(t.driver, (purse.get(t.driver) ?? 0n) + fee); }; },
        cancel_by_driver: () => { if (!['Locked', 'Arrived'].includes(t.state)) err(5); assert.deepEqual(signed, [t.driver]); return () => { t.state = 'Cancelled'; purse.set(t.rider, purse.get(t.rider) + t.amount); }; },
        expire: () => { if (!open) err(5); if (clock < t.expiresAt.getTime()) err(7); return () => { t.state = 'Frozen'; }; },
        resolve: () => { if (t.state !== 'Frozen') err(5); return () => { t.state = 'Resolved'; if (args[1].u32() === 1) payDriver(t, t.amount - t.commission); else purse.set(t.rider, purse.get(t.rider) + t.amount); }; },
      }[call]();
      const hash = randomBytes(32).toString('hex');
      waiting.set(hash, { call, apply });
      return { hash, envelope: hash };
    },
    // Calls that reach the network and fail there (charged, nothing done).
    fail: new Set(),
    async send({ hash }) {
      c.sent.push(waiting.get(hash).call);
      if (c.fail.has(waiting.get(hash).call)) { results.set(hash, { ok: false, ledger: 9, feeStroops: 100n }); return; }
      if (c.lose > 0) { c.lose -= 1; return; }
      if (c.drop) { const e = c.drop; c.drop = null; waiting.get(hash).apply(); results.set(hash, { ok: true, ledger: 9, feeStroops: 5000n }); throw e; }
      waiting.get(hash).apply();
      results.set(hash, { ok: true, ledger: 9, feeStroops: 5000n });
    },
    result: async (hash) => (c.hold ? null : results.get(hash) ?? null),
    usdc: async (k) => (purse.has(k) ? purse.get(k) : null),
    contractUsdc: async () => [...trips.values()].filter((t) => ['Locked', 'Arrived', 'Started', 'Frozen'].includes(t.state)).reduce((s, t) => s + t.amount, 0n),
    exists: async () => true, payer: async () => PAYER, xlm: async (k) => c.onChain.get(k)?.xlm ?? 0n, events: async (_after, contractId) => eventsOf.get(contractId ?? CONTRACT) ?? [], prepareTrust: async () => { throw new Error('not here'); }, prepareUsdc: async () => { throw new Error('not here'); },
  };
  return c;
}

async function person(role, name) {
  const phone = `+23480${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
  const u = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role, name, phone } });
  made.users.push(u.id);
  index += 100;
  const publicKey = keypairAt(seed, index).publicKey();
  const a = await prisma.stellarAccount.create({ data: { userId: u.id, role: 'user', publicKey, derivationIndex: index, openedAt: new Date() } });
  made.accounts.push(a.id);
  return { id: u.id, phone, key: publicKey };
}
async function scene({ fareNgn = 4500, usdc = 100n, testers = true, lockWaitMs = 1500, split = false, rated = false } = {}) {
  clock = Date.now();
  const rider = await person('RIDER', 'Ada'); const driverUser = await person('DRIVER', 'Tunde');
  const d = await prisma.driver.create({ data: { userId: driverUser.id, kycStatus: 'APPROVED' } });
  made.drivers.push(d.id);
  const r = await prisma.ride.create({ data: { riderId: rider.id, status: 'MATCHING', pickupLat: 6.5, pickupLng: 3.37, pickupAddress: 'Yaba', destLat: 6.44, destLng: 3.47, destAddress: 'Lekki', riderOfferNgn: fareNgn, fareEstimateNgn: fareNgn } });
  made.rides.push(r.id);
  const chain = fakeChain();
  chain.purse.set(rider.key, usdc * 10_000_000n); chain.purse.set(driverUser.key, 0n);
  const deps = { config: { contractId: CONTRACT, usdcIssuer: 'x', rpcUrl: 'x', testers: new Set(testers ? [rider.phone.slice(1), driverUser.phone.slice(1)] : []), ...(split ? { splitContractId: SPLIT } : {}), ...(rated ? { reputationContractId: REP } : {}) }, masterSeed: seed, chain, rate: async () => ({ ngnPerUsdc: 1500, at: now().toISOString() }), fund: async () => {}, now, lockWaitMs };
  const service = S.createEscrowService(deps);
  const input = { rideId: r.id, riderId: rider.id, driverId: d.id, driverUserId: driverUser.id, fareNgn };
  const tick = async (n = 1) => { for (let i = 0; i < n; i += 1) { const row = await escrowClient.latestForRide(r.id) ?? (await prisma.escrowTrip.findFirst({ where: { rideId: r.id } })); if (row) await service.step(row.id); } };
  const set = (data) => prisma.ride.update({ where: { id: r.id }, data });
  const row = () => prisma.escrowTrip.findFirst({ where: { rideId: r.id }, orderBy: { attempt: 'desc' }, include: { txs: true } });
  const lock = async () => { const done = service.lockFor(input); for (let i = 0; i < 6; i += 1) { await new Promise((x) => setTimeout(x, 40)); await tick(); } return done; };
  const book = async () => { const l = await lock(); await set({ status: 'DRIVER_ASSIGNED', driverId: d.id }); await tick(); return l; };
  return { rider, driver: { ...driverUser, driverId: d.id }, ride: r, chain, service, deps, input, tick, set, row, lock, book, has: (k) => Number(chain.purse.get(k)) / 1e7 };
}

test.after(async () => {
  const keys = (await prisma.stellarAccount.findMany({ where: { id: { in: made.accounts } }, select: { publicKey: true } })).map((a) => a.publicKey);
  const tripKeys = (await prisma.escrowTrip.findMany({ where: { rideId: { in: made.rides } }, select: { tripKey: true } })).map((t) => t.tripKey);
  await prisma.stellarFeeLog.deleteMany({ where: { OR: [{ account: { in: keys } }, { tripKey: { in: tripKeys } }, { hash: { in: made.hashes } }, { paidBy: PAYER }] } });
  await prisma.escrowWithdrawal.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.escrowTrip.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.driverReputation.deleteMany({ where: { driverId: { in: made.drivers } } });
  await prisma.driverSplit.deleteMany({ where: { driverId: { in: made.drivers } } });
  await prisma.stellarPartner.deleteMany({ where: { id: { in: made.partners } } });
  await prisma.stellarAccount.deleteMany({ where: { role: { in: made.partners.map((id) => `partner:${id}`) } } });
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.stellarAccount.deleteMany({ where: { id: { in: made.accounts } } });
  await prisma.stellarAccount.deleteMany({ where: { role: { in: ['escrow-operator', 'escrow-admin', 'escrow-treasury'] }, publicKey: { in: (await prisma.stellarAccount.findMany({ where: { role: { startsWith: 'escrow-' } } })).filter((a) => keypairAt(seed, a.derivationIndex).publicKey() === a.publicKey).map((a) => a.publicKey) } } });
  await prisma.adminActivity.deleteMany({ where: { adminId: { in: made.admins } } });
  await prisma.adminUser.deleteMany({ where: { id: { in: made.admins } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

test('a whole ride: locked, followed, the driver paid once', async () => {
  const s = await scene();
  assert.deepEqual(await s.book(), { ok: true, amountUsdc: '3.00', ngnPerUsdc: 1500 });
  assert.equal(s.has(s.rider.key), 97);
  for (const status of ['ARRIVED', 'IN_PROGRESS', 'COMPLETED']) { await s.set({ status, ...(status === 'ARRIVED' ? { arrivedAt: now() } : {}) }); await s.tick(6); }
  const t = await s.row();
  assert.equal(t.status, 'RELEASED');
  assert.ok(t.commissionUnits > 0n && t.commissionUnits < t.amountUnits);
  assert.equal(Math.round(s.has(s.driver.key) * 1e7), Number(t.amountUnits - t.commissionUnits));
  assert.deepEqual(s.chain.sent, ['lock', 'arrive', 'start', 'release']);
  assert.deepEqual(t.txs.map((x) => x.call).sort(), ['arrive', 'lock', 'release', 'start']);
  await s.tick(5);
  assert.equal(s.chain.sent.length, 4, 'nothing more is ever sent');
});

test('not a tester, the driver not one, or no USDC line: never comes here, and nothing is written', async () => {
  for (const o of [{ testers: false }]) { const s = await scene(o); assert.equal(await s.service.isTester(s.rider.id), false); assert.equal((await s.service.lockFor(s.input)).code, 'UNAVAILABLE'); assert.equal(await s.row(), null); assert.equal(await s.service.summary(s.rider.id), null); }
  const s = await scene(); s.chain.purse.delete(s.driver.key);
  assert.equal((await s.service.lockFor(s.input)).code, 'UNAVAILABLE');
  const p = await scene({ usdc: 2n });
  assert.deepEqual(await p.service.lockFor(p.input), { ok: false, code: 'SHORT', amountUsdc: '3.00', haveUsdc: '2.00' });
  assert.equal(await p.row(), null);
});

test('two accepts at once lock one fare', async () => {
  const s = await scene();
  const all = [1, 2, 3, 4].map(() => s.service.lockFor(s.input).catch((e) => ({ ok: false, code: e.message })));
  for (let i = 0; i < 8; i += 1) { await new Promise((x) => setTimeout(x, 50)); await s.tick(); }
  await Promise.all(all);
  assert.equal(s.chain.sent.filter((c) => c === 'lock').length, 1);
  assert.equal(await prisma.escrowTrip.count({ where: { rideId: s.ride.id } }), 1);
  assert.equal(s.has(s.rider.key), 97);
});

test('the lock is slow: told to try again; trying again finds it, and does not lock twice', async () => {
  const s = await scene({ lockWaitMs: 300 });
  s.chain.hold = true;
  assert.equal((await s.lock()).code, 'PENDING');
  s.chain.hold = false;
  assert.equal((await s.lock()).ok, true);
  assert.equal(s.chain.sent.filter((c) => c === 'lock').length, 1);
});

test('locked, and the ride was never booked: comes back by itself', async () => {
  const s = await scene();
  assert.equal((await s.lock()).ok, true);
  await s.tick(4);
  assert.equal(s.has(s.rider.key), 97, 'a moment first');
  clock += UNBOOKED_MS + 1000;
  await s.tick(4);
  assert.equal(s.has(s.rider.key), 100);
  assert.equal((await s.row()).status, 'CANCELLED');
});

test('the contract will not take the lock: closed, nothing moved, and another driver can be picked', async () => {
  const s = await scene();
  s.chain.refuse = { call: 'lock', once: true, error: new EscrowRefused('paused', 8) };
  assert.equal((await s.lock()).code, 'UNAVAILABLE');
  assert.equal((await s.row()).status, 'FAILED');
  assert.equal((await s.lock()).ok, true);
  assert.equal((await s.row()).attempt, 2);
});

test('a sent step that is never seen is sent again only once it cannot land; a dropped line is looked up, not repeated', async () => {
  const s = await scene();
  await s.book();
  s.chain.lose = 1;
  await s.set({ status: 'IN_PROGRESS' });
  await s.tick(4);
  assert.deepEqual(s.chain.sent, ['lock', 'start'], 'waiting, not repeating');
  clock += 101_000;
  await s.tick(3);
  assert.deepEqual(s.chain.sent, ['lock', 'start', 'start']);
  s.chain.drop = new Error('socket hang up');
  await s.set({ status: 'COMPLETED' });
  await s.tick(5);
  assert.deepEqual(s.chain.sent, ['lock', 'start', 'start', 'release']);
  assert.equal((await s.row()).status, 'RELEASED');
});

test('Stellar is down: waits, tries later, and nothing is lost', async () => {
  const s = await scene();
  await s.book();
  s.chain.refuse = { call: 'start', error: new Error('HTTP 503') };
  await s.set({ status: 'IN_PROGRESS' });
  await s.tick(2);
  const t = await s.row();
  assert.equal(t.status, 'LOCKED');
  assert.ok(t.nextTryAt > now() && /503/.test(t.lastError));
  s.chain.refuse = null;
  await s.tick(3);
  assert.equal((await s.row()).status, 'STARTED');
});

test('cancelled by the rider before and after the driver arrived; by the driver; then another driver', async () => {
  const a = await scene(); await a.book(); await a.set({ status: 'CANCELLED', cancelledBy: 'rider' }); await a.tick(4);
  assert.deepEqual([a.has(a.rider.key), a.has(a.driver.key)], [100, 0]);
  assert.equal((await a.row()).toRiderUnits, 30_000_000n);

  // Arrived and cancelled between two looks: still the driver's fee.
  const b = await scene(); await b.book(); await b.set({ status: 'CANCELLED', cancelledBy: 'rider', arrivedAt: new Date(clock + 1000) }); await b.tick(6);
  assert.deepEqual([b.has(b.rider.key), b.has(b.driver.key)], [99.4, 0.6]);
  assert.deepEqual([(await b.row()).toRiderUnits, (await b.row()).toDriverUnits], [24_000_000n, 6_000_000n]);

  const c = await scene(); await c.book(); await c.set({ status: 'MATCHING', driverId: null }); await c.tick(4);
  assert.deepEqual([c.has(c.rider.key), c.has(c.driver.key)], [100, 0]);
  assert.equal((await c.row()).cancelledBy, 'driver');
  assert.equal((await c.lock()).ok, true, 'the next lock on the same ride');
  const t = await c.row();
  assert.deepEqual([t.attempt, t.tripKey], [2, escrowTripKey(c.ride.id, 2)]);
});

test('three hours: frozen; only an owner decides, once, with a reason; the fare goes where they said', async () => {
  const SECRET = 'escrow-admin-test-secret-1-dec-2026';
  for (const [outcome, end] of [['REFUND_RIDER', [100, 0]], ['PAY_DRIVER', null]]) {
    const s = await scene(); await s.book(); await s.set({ status: 'IN_PROGRESS' }); await s.tick(3);
    clock += 3 * HOUR + 1000;
    await s.tick(4);
    const t = await s.row();
    assert.equal(t.status, 'FROZEN');
    await s.set({ status: 'COMPLETED' }); await s.tick(3);
    assert.equal((await s.row()).status, 'FROZEN', 'completing it late does not pay');
    const server = http.createServer((req, res) => void handleStellarRoute(req, res, { jwtSecret: SECRET, adminApiKey: 'no', stellar: null, escrow: s.service }, new URL(req.url, 'http://x')));
    await new Promise((r) => server.listen(0, r));
    const call = async (role, method, path, body) => {
      const a = role ? await prisma.adminUser.create({ data: { username: `esc-${randomUUID().slice(0, 8)}`, passwordHash: 'x', name: 'Owner', role } }) : null;
      if (a) made.admins.push(a.id);
      const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { 'content-type': 'application/json', ...(a ? { authorization: `Bearer ${local.createLocalAccessToken(a.id, SECRET, 600)}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() };
    };
    const path = `/admin/stellar/escrow/${t.id}/resolve`;
    assert.equal((await call(null, 'POST', path, { outcome, reason: 'x' })).status, 401);
    assert.equal((await call('STAFF', 'POST', path, { outcome, reason: 'x' })).status, 404);
    assert.equal((await call('SUPPORT', 'POST', path, { outcome, reason: 'x' })).status, 401);
    assert.equal((await call('OWNER', 'POST', path, { outcome: 'TAKE_IT', reason: 'x' })).status, 400);
    assert.equal((await call('OWNER', 'POST', path, { outcome, reason: ' ' })).status, 400);
    assert.equal((await call('OWNER', 'POST', path, { outcome, reason: 'Traffic, the trip was done' })).status, 200);
    assert.equal((await call('OWNER', 'POST', path, { outcome: 'PAY_DRIVER', reason: 'again' })).status, 409);
    await s.tick(4);
    const done = await s.row();
    assert.equal(done.status, 'RESOLVED');
    if (end) assert.deepEqual([s.has(s.rider.key), s.has(s.driver.key)], end);
    else assert.equal(Math.round(s.has(s.driver.key) * 1e7), Number(done.amountUnits - done.commissionUnits));

    const list = await call('STAFF', 'GET', '/admin/stellar/escrow');
    assert.ok(list.body.trips.some((x) => x.id === t.id));
    assert.ok(list.body.testers.every((x) => x.phone === null), 'phones are for owners');
    const file = JSON.stringify((await call('OWNER', 'GET', '/admin/stellar/escrow/evidence')).body);
    assert.ok(!file.includes(s.rider.phone) && !file.includes(s.ride.id) && !file.includes('"Ada"'), 'no person in the evidence');
    server.close();
  }
});

/* ── the split contract (grant deliverable 2) ── */

/** A fleet owner and an agent the fake contract can pay, and the driver's shares already on it. */
function linked(s, fleetBps = 2000, agentBps = 500) {
  const [fleet, agent] = [sdk.Keypair.random().publicKey(), sdk.Keypair.random().publicKey()];
  s.chain.purse.set(fleet, 0n); s.chain.purse.set(agent, 0n);
  s.chain.registry.set(s.driver.key, { fleet: fleetBps ? fleet : null, fleetBps, agent: agentBps ? agent : null, agentBps });
  return { fleet, agent };
}
const sharesOf = (t) => { const net = t.amountUnits - t.commissionUnits; const fleet = (net * BigInt(t.fleetBps ?? 0)) / 10_000n; const agent = (net * BigInt(t.agentBps ?? 0)) / 10_000n; return { net, fleet, agent, driver: net - fleet - agent }; };

test('locked through the split contract: one release pays the fleet owner, the agent and the driver, and all of it is written', async () => {
  const s = await scene({ split: true });
  const { fleet, agent } = linked(s);
  assert.deepEqual(await s.book(), { ok: true, amountUsdc: '3.00', ngnPerUsdc: 1500 });
  let t = await s.row();
  assert.equal(t.splitContractId, SPLIT);
  assert.deepEqual([t.fleetKey, t.fleetBps, t.agentKey, t.agentBps], [fleet, 2000, agent, 500], 'the shares it was locked with, as the contract has them');
  // The driver's shares change mid-trip: this fare keeps the ones it was locked with.
  s.chain.registry.set(s.driver.key, { fleet, fleetBps: 9000, agent: null, agentBps: 0 });
  for (const status of ['ARRIVED', 'IN_PROGRESS', 'COMPLETED']) { await s.set({ status, ...(status === 'ARRIVED' ? { arrivedAt: now() } : {}) }); await s.tick(6); }
  t = await s.row();
  const want = sharesOf(t);
  assert.equal(t.status, 'RELEASED');
  assert.ok(want.fleet > 0n && want.agent > 0n && want.driver > want.fleet);
  assert.deepEqual([t.toRiderUnits, t.toDriverUnits, t.toFleetUnits, t.toAgentUnits, t.toTreasuryUnits], [0n, want.driver, want.fleet, want.agent, t.commissionUnits]);
  assert.deepEqual([s.chain.purse.get(s.driver.key), s.chain.purse.get(fleet), s.chain.purse.get(agent)], [want.driver, want.fleet, want.agent]);
  assert.equal(want.driver + want.fleet + want.agent + t.commissionUnits, t.amountUnits, 'nothing made or lost');
  // Lock and release through the split contract; arrive and start on the escrow itself.
  assert.deepEqual(s.chain.targets, [['lock', SPLIT], ['arrive', null], ['start', null], ['release', SPLIT]]);
  assert.equal(s.chain.splitReads, 1, 'the shares are read once');
  await s.tick(5);
  assert.equal(s.chain.sent.length, 4, 'nothing more is ever sent');
});

test('through the split contract with nobody to share with: the driver gets all but the commission', async () => {
  const s = await scene({ split: true });
  await s.book();
  for (const status of ['IN_PROGRESS', 'COMPLETED']) { await s.set({ status }); await s.tick(6); }
  const t = await s.row();
  assert.deepEqual([t.status, t.fleetKey, t.fleetBps, t.agentKey, t.agentBps], ['RELEASED', null, 0, null, 0]);
  assert.deepEqual([t.toDriverUnits, t.toFleetUnits, t.toAgentUnits], [t.amountUnits - t.commissionUnits, 0n, 0n]);
  assert.equal(s.chain.splitReads, 1);
});

test('through the split contract: a cancellation fee is the driver\'s alone, a driver\'s cancel sends all of it back, a frozen fare paid out is shared', async () => {
  // The rider cancels after the driver arrived.
  let s = await scene({ split: true }); let p = linked(s);
  await s.book(); await s.set({ status: 'ARRIVED', arrivedAt: now() }); await s.tick(3);
  await s.set({ status: 'CANCELLED', cancelledBy: 'rider' }); await s.tick(4);
  let t = await s.row();
  assert.deepEqual([t.status, t.toDriverUnits, t.toFleetUnits, t.toAgentUnits, t.toTreasuryUnits], ['CANCELLED', t.amountUnits / 5n, 0n, 0n, 0n]);
  assert.deepEqual([s.chain.purse.get(s.driver.key), s.chain.purse.get(p.fleet), s.chain.purse.get(p.agent)], [t.amountUnits / 5n, 0n, 0n]);
  assert.deepEqual(s.chain.targets.slice(-1), [['cancel_by_rider', SPLIT]]);
  // The driver cancels.
  s = await scene({ split: true }); p = linked(s);
  await s.book(); await s.set({ status: 'CANCELLED', cancelledBy: 'driver' }); await s.tick(4);
  t = await s.row();
  assert.deepEqual([t.status, t.toRiderUnits, t.toDriverUnits, t.toFleetUnits], ['CANCELLED', t.amountUnits, 0n, 0n]);
  assert.equal(s.has(s.rider.key), 100);
  assert.deepEqual(s.chain.targets.slice(-1), [['cancel_by_driver', SPLIT]]);
  // Out of time, and an owner pays the driver.
  s = await scene({ split: true }); p = linked(s);
  await s.book(); await s.set({ status: 'IN_PROGRESS' }); await s.tick(3);
  clock += 3 * HOUR + 1000;
  await s.tick(4);
  t = await s.row();
  assert.equal(t.status, 'FROZEN');
  assert.ok(await s.service.resolve(t.id, 'PAY_DRIVER', 'Owner', 'the trip was done'));
  await s.tick(4);
  t = await s.row();
  const want = sharesOf(t);
  assert.deepEqual([t.status, t.toDriverUnits, t.toFleetUnits, t.toAgentUnits, t.toTreasuryUnits], ['RESOLVED', want.driver, want.fleet, want.agent, t.commissionUnits]);
  assert.deepEqual([s.chain.purse.get(p.fleet), s.chain.purse.get(p.agent)], [want.fleet, want.agent]);
  assert.deepEqual(s.chain.targets.slice(-2), [['expire', null], ['resolve', SPLIT]]);
});

test('a fare locked before the split contract was set ends on the escrow, as it began; the next one goes through it', async () => {
  const s = await scene();
  await s.book();
  assert.equal((await s.row()).splitContractId, null);
  // The setting is turned on mid-trip.
  const later = S.createEscrowService({ ...s.deps, config: { ...s.deps.config, splitContractId: SPLIT } });
  linked(s);
  const go = async (n) => { for (let i = 0; i < n; i += 1) await later.step((await s.row()).id); };
  for (const status of ['IN_PROGRESS', 'COMPLETED']) { await s.set({ status }); await go(6); }
  const t = await s.row();
  assert.deepEqual([t.status, t.toDriverUnits, t.toFleetUnits], ['RELEASED', t.amountUnits - t.commissionUnits, null]);
  assert.equal(s.chain.purse.get(s.driver.key), t.amountUnits - t.commissionUnits, 'the driver was paid directly, all of it');
  assert.ok(s.chain.targets.every(([, target]) => target === null));
  assert.equal(s.chain.splitReads, 0);
});

test('the split contract\'s own event is what is written; the escrow\'s "to the driver" for such a fare is not', async () => {
  const s = await scene({ split: true }); linked(s);
  await s.book();
  for (const status of ['IN_PROGRESS', 'COMPLETED']) { await s.set({ status }); await s.tick(6); }
  const t = await s.row(); const want = sharesOf(t);
  const event = (id, name, data) => ({ id, name, tripKey: t.tripKey, ledger: 9, txHash: 'aa', at: now(), data });
  // The escrow says it paid "the driver" everything: that was the split contract.
  s.chain.eventsOf.set(CONTRACT, [event(`0000000000000000001-${randomUUID().slice(0, 8)}`, 'released', { to_driver: String(want.net), to_treasury: String(t.commissionUnits) })]);
  await s.service.readEvents();
  assert.equal((await s.row()).toDriverUnits, want.driver, 'not overwritten');
  // A unit different from our own sum, to show whose word stands.
  s.chain.eventsOf.set(CONTRACT, []);
  s.chain.eventsOf.set(SPLIT, [event(`0000000000000000002-${randomUUID().slice(0, 8)}`, 'shared', { driver: s.driver.key, to_driver: String(want.driver - 1n), to_fleet: String(want.fleet + 1n), to_agent: String(want.agent), to_treasury: String(t.commissionUnits) })]);
  assert.equal(await s.service.readEvents(), 1);
  const after = await s.row();
  assert.deepEqual([after.toDriverUnits, after.toFleetUnits, after.toAgentUnits, after.toTreasuryUnits], [want.driver - 1n, want.fleet + 1n, want.agent, t.commissionUnits]);
  await prisma.escrowEvent.deleteMany({ where: { tripKey: t.tripKey } });
});

test('an owner sets a driver\'s shares: sent once by the job, signed by the admin and the driver; refusals say why; then a ride pays them', async () => {
  const SECRET = 'escrow-split-test-secret-3-dec-2026';
  const s = await scene({ split: true });
  const server = http.createServer((req, res) => void handleStellarRoute(req, res, { jwtSecret: SECRET, adminApiKey: 'no', stellar: null, escrow: s.service }, new URL(req.url, 'http://x')));
  await new Promise((r) => server.listen(0, r));
  const call = async (role, method, path, body) => {
    const a = role ? await prisma.adminUser.create({ data: { username: `esc-${randomUUID().slice(0, 8)}`, passwordHash: 'x', name: 'Owner', role } }) : null;
    if (a) made.admins.push(a.id);
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { 'content-type': 'application/json', ...(a ? { authorization: `Bearer ${local.createLocalAccessToken(a.id, SECRET, 600)}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json() };
  };
  // Partners: owners only.
  assert.equal((await call(null, 'POST', '/admin/stellar/escrow/partners', { name: 'X', kind: 'AGENT' })).status, 401);
  assert.equal((await call('STAFF', 'POST', '/admin/stellar/escrow/partners', { name: 'X', kind: 'AGENT' })).status, 404);
  assert.equal((await call('OWNER', 'POST', '/admin/stellar/escrow/partners', { name: ' ', kind: 'AGENT' })).status, 400);
  assert.equal((await call('OWNER', 'POST', '/admin/stellar/escrow/partners', { name: 'X', kind: 'BOSS' })).status, 400);
  const fleetId = (await call('OWNER', 'POST', '/admin/stellar/escrow/partners', { name: 'Mainland Fleet', phone: '08030000001', kind: 'FLEET_OWNER' })).body.id;
  const agentId = (await call('OWNER', 'POST', '/admin/stellar/escrow/partners', { name: 'Bayo Agent', kind: 'AGENT' })).body.id;
  made.partners.push(fleetId, agentId);
  const [fleet, agent] = await Promise.all([escrowClient.partner(fleetId), escrowClient.partner(agentId)]);
  assert.notEqual(fleet.publicKey, agent.publicKey);
  assert.equal((await s.service.signerFor(fleet.publicKey)).publicKey(), fleet.publicKey, 'their account is one of ours');

  // Shares that make no sense never reach the contract.
  const ask = (body, role = 'OWNER') => call(role, 'POST', '/admin/stellar/escrow/splits', body);
  const phone = s.driver.phone;
  assert.equal((await ask({ driverPhone: phone, fleetPartnerId: fleetId, fleetPercent: 20 }, 'STAFF')).status, 404);
  for (const [bad, why] of [
    [{ driverPhone: phone, fleetPartnerId: fleetId }, /share/], [{ driverPhone: phone, fleetPercent: 20 }, /share/],
    [{ driverPhone: phone, fleetPartnerId: fleetId, fleetPercent: 90, agentPartnerId: agentId, agentPercent: 20 }, /100%/],
    [{ driverPhone: phone, fleetPartnerId: fleetId, fleetPercent: -5 }, /100%/],
    [{ driverPhone: phone, fleetPartnerId: agentId, fleetPercent: 20 }, /fleet owner/], [{ driverPhone: phone, agentPartnerId: fleetId, agentPercent: 5 }, /agent/],
    [{ driverPhone: '+2348000000000', fleetPartnerId: fleetId, fleetPercent: 20 }, /No driver/], [{ driverPhone: s.rider.phone, fleetPartnerId: fleetId, fleetPercent: 20 }, /No driver/],
  ]) { const r = await ask(bad); assert.equal(r.status, 400, JSON.stringify(bad)); assert.match(r.body.error, why); }
  assert.equal(await prisma.driverSplit.count({ where: { driverId: s.driver.driverId } }), 0);

  // Asked for; the partners' accounts cannot hold USDC yet: it waits, and says so.
  assert.equal((await ask({ driverPhone: phone.replace('+234', '0'), fleetPartnerId: fleetId, fleetPercent: 20, agentPartnerId: agentId, agentPercent: 5 })).status, 200);
  const mine = () => prisma.driverSplit.findUnique({ where: { driverId: s.driver.driverId } });
  assert.equal(await s.service.splitStep(), 'idle');
  assert.match((await mine()).lastError, /not ready/);
  assert.deepEqual(s.chain.sent, []);
  s.chain.purse.set(fleet.publicKey, 0n); s.chain.purse.set(agent.publicKey, 0n);
  // Sent once; not seen yet: waited for, never sent again.
  s.chain.hold = true;
  assert.equal(await s.service.splitStep(), 'waiting');
  assert.equal(await s.service.splitStep(), 'waiting');
  assert.deepEqual(s.chain.sent, ['set_split']);
  s.chain.hold = false;
  await s.service.splitStep();
  let row = await mine();
  assert.deepEqual([row.status, row.fleetBps, row.agentBps, Boolean(row.txHash), row.pendingHash], ['SET', 2000, 500, true, null]);
  assert.deepEqual(s.chain.registry.get(s.driver.key), { fleet: fleet.publicKey, fleetBps: 2000, agent: agent.publicKey, agentBps: 500 });
  assert.equal(await s.service.splitStep(), 'idle');
  assert.deepEqual(s.chain.sent, ['set_split']);

  // The contract will not take it: it says why and is not tried again.
  assert.equal((await ask({ driverPhone: phone, agentPartnerId: agentId, agentPercent: 2.5 })).status, 200);
  s.chain.refuse = { call: 'set_split', once: true, error: new EscrowRefused('refused by the contracts (error 3)', 3) };
  await s.service.splitStep();
  row = await mine();
  assert.deepEqual([row.status, row.agentBps], ['FAILED', 250]);
  assert.match(row.lastError, /refused/);
  assert.equal(await s.service.splitStep(), 'idle');
  assert.equal(s.chain.registry.get(s.driver.key).fleetBps, 2000, 'what the contract has is what it had');

  // Asked again, as it was: the job's own pass sends it before any fare, and a whole ride pays all three.
  assert.equal((await ask({ driverPhone: phone, fleetPartnerId: fleetId, fleetPercent: 20, agentPartnerId: agentId, agentPercent: 5 })).status, 200);
  await s.service.pass();
  assert.equal((await mine()).status, 'SET');
  await s.book();
  for (const status of ['IN_PROGRESS', 'COMPLETED']) { await s.set({ status }); await s.tick(6); }
  const t = await s.row(); const want = sharesOf(t);
  assert.deepEqual([t.status, t.fleetKey, t.agentKey], ['RELEASED', fleet.publicKey, agent.publicKey]);
  assert.deepEqual([s.chain.purse.get(fleet.publicKey), s.chain.purse.get(agent.publicKey), s.chain.purse.get(s.driver.key)], [want.fleet, want.agent, want.driver]);

  // The admin page: the shares, the partners, what each was paid; phones for owners only. The reviewer's file: no person.
  const staff = (await call('STAFF', 'GET', '/admin/stellar/escrow')).body;
  assert.equal(staff.shares.contract.id, SPLIT);
  assert.deepEqual(staff.shares.partners.map((x) => [x.name, x.kind, x.phone]).sort(), [['Bayo Agent', 'AGENT', null], ['Mainland Fleet', 'FLEET_OWNER', null]]);
  const link = staff.shares.drivers.find((x) => x.driver.key === s.driver.key);
  assert.deepEqual([link.driver.name, link.driver.phone, link.driverPercent, link.fleet.name, link.fleet.percent, link.agent.percent, link.status, Boolean(link.tx.url)], ['Tunde', null, 75, 'Mainland Fleet', 20, 5, 'SET', true]);
  const seen = staff.trips.find((x) => x.id === t.id);
  assert.deepEqual([seen.split.fleet.key, seen.split.fleet.percent, seen.split.fleet.paid, seen.split.agent.percent], [fleet.publicKey, 20, S.usdcText(want.fleet), 5]);
  const owner = (await call('OWNER', 'GET', '/admin/stellar/escrow')).body;
  assert.equal(owner.shares.partners.find((x) => x.kind === 'FLEET_OWNER').phone, '08030000001');
  const file = JSON.stringify((await call('OWNER', 'GET', '/admin/stellar/escrow/evidence')).body);
  for (const person of ['Mainland Fleet', 'Bayo Agent', '08030000001', phone, '"Tunde"']) assert.ok(!file.includes(person), `${person} is in the evidence`);
  assert.ok(file.includes(fleet.publicKey) && file.includes(SPLIT));
  assert.equal(JSON.parse(file).summary.sharedWithAPartner >= 1, true);
  server.close();
});

test('no split contract set: no partner or shares can be added, and the page says there is none', async () => {
  const s = await scene();
  assert.equal(await s.service.askSplit({ driverId: s.driver.driverId }, 'Owner'), 'The split contract is not set up.');
  assert.equal(await s.service.splitStep(), 'idle');
  const server = http.createServer((req, res) => void handleStellarRoute(req, res, { jwtSecret: 'escrow-split-off-test-secret-3-dec-2026', adminApiKey: 'no', stellar: null, escrow: s.service }, new URL(req.url, 'http://x')));
  await new Promise((r) => server.listen(0, r));
  const a = await prisma.adminUser.create({ data: { username: `esc-${randomUUID().slice(0, 8)}`, passwordHash: 'x', name: 'Owner', role: 'OWNER' } });
  made.admins.push(a.id);
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${local.createLocalAccessToken(a.id, 'escrow-split-off-test-secret-3-dec-2026', 600)}` };
  const base = `http://127.0.0.1:${server.address().port}/admin/stellar/escrow`;
  assert.equal((await fetch(`${base}/partners`, { method: 'POST', headers, body: JSON.stringify({ name: 'X', kind: 'AGENT' }) })).status, 409);
  assert.equal((await fetch(`${base}/splits`, { method: 'POST', headers, body: JSON.stringify({ driverPhone: s.driver.phone }) })).status, 409);
  const page = await (await fetch(base, { headers })).json();
  assert.deepEqual(page.shares, { contract: null, partners: [], drivers: [] });
  server.close();
});

test('settings: the split contract is optional, must be a contract, and never the escrow itself', () => {
  const stellar = { masterSeed: randomBytes(32), networkPassphrase: sdk.Networks.TESTNET };
  const on = { ESCROW_ENABLED: 'true', ESCROW_CONTRACT_ID: CONTRACT };
  assert.equal(S.escrowConfigFromEnv(stellar, on).splitContractId, null);
  assert.equal(S.escrowConfigFromEnv(stellar, { ...on, ESCROW_SPLIT_CONTRACT_ID: ` ${SPLIT} ` }).splitContractId, SPLIT);
  for (const bad of ['nope', CONTRACT, sdk.Keypair.random().publicKey()]) {
    assert.throws(() => S.escrowConfigFromEnv(stellar, { ...on, ESCROW_SPLIT_CONTRACT_ID: bad }), /ESCROW_SPLIT_CONTRACT_ID/);
    assert.equal(S.buildEscrow(stellar, async () => {}, { ...on, ESCROW_SPLIT_CONTRACT_ID: bad }), null, 'wrong: the escrow is off and says so, the gateway still starts');
  }
});

test('shares are worked out as the contract does: partners rounded down, the rest the driver\'s', () => {
  assert.deepEqual(S.sharesOf(10n, 3333, 3333), { toDriverUnits: 4n, toFleetUnits: 3n, toAgentUnits: 3n });
  assert.deepEqual(S.sharesOf(1n, 9999, 0), { toDriverUnits: 1n, toFleetUnits: 0n, toAgentUnits: 0n });
  assert.deepEqual(S.sharesOf(80_000_000n, 2000, 500), { toDriverUnits: 60_000_000n, toFleetUnits: 16_000_000n, toAgentUnits: 4_000_000n });
  assert.deepEqual(S.sharesOf(7n, null, null), { toDriverUnits: 7n, toFleetUnits: 0n, toAgentUnits: 0n });
});

/* ── the rating contract (grant deliverable 3) ── */

/** Released fares earlier tests here left behind would be counted too (rightly): these tests count what is sent. */
const noOtherFares = () => prisma.escrowTrip.updateMany({ where: { rideId: { in: made.rides }, status: 'RELEASED' }, data: { recordedAt: new Date(), ratedAt: new Date() } });

/** A ride taken to its released fare. */
async function released(s) {
  await s.book();
  for (const status of ['IN_PROGRESS', 'COMPLETED']) { await s.set({ status }); await s.tick(6); }
  const t = await s.row();
  assert.equal(t.status, 'RELEASED');
  return t;
}
const rate = async (s, n = 6) => { for (let i = 0; i < n; i += 1) await s.service.reputationStep(); };
const calls = (s) => s.chain.targets.filter(([, target]) => target === REP).map(([call]) => call);

test('a released fare is counted for its driver; the rider\'s stars go on chain once; a bid then shows them', async () => {
  await noOtherFares();
  const s = await scene({ split: true, rated: true }); linked(s);
  const t = await released(s);
  assert.deepEqual(calls(s), [], 'nothing is said to the rating contract before the fare is released');
  await rate(s);
  assert.deepEqual(calls(s), ['record']);
  let row = await s.row();
  assert.ok(row.recordedAt && !row.ratedAt && !row.repPendingHash);
  assert.deepEqual([...(await s.service.reputationOf([s.driver.driverId, 'nobody']))], [[s.driver.driverId, { rating: null, trips: 1, url: `https://stellar.expert/explorer/testnet/contract/${REP}` }]]);
  // The rider rates: kept once, whoever asks again.
  for (const [stars, who] of [[0, s.rider.id], [6, s.rider.id], [4, s.driver.id], [4, randomUUID()]]) assert.equal(await escrowClient.rateRide(s.ride.id, who, stars), false);
  assert.equal(await escrowClient.rateRide(s.ride.id, s.rider.id, 4), true);
  assert.equal(await escrowClient.rateRide(s.ride.id, s.rider.id, 1), false, 'the first rating stands');
  await rate(s);
  assert.deepEqual(calls(s), ['record', 'rate']);
  row = await s.row();
  assert.ok(row.ratedAt);
  assert.equal(row.stars, 4);
  assert.deepEqual(s.chain.stats.get(s.driver.key), { trips: 1, ratings: 1, stars: 4 });
  assert.deepEqual((await s.service.reputationOf([s.driver.driverId])).get(s.driver.driverId), { rating: 4, trips: 1, url: `https://stellar.expert/explorer/testnet/contract/${REP}` });
  await rate(s); await s.service.pass();
  assert.deepEqual(calls(s), ['record', 'rate'], 'nothing more is ever sent');
  // Only a listed tester's bids carry it; anyone else's are as they always were.
  assert.deepEqual([...(await s.service.reputationForRider(s.rider.id, [s.driver.driverId])).keys()], [s.driver.driverId]);
  const stranger = await person('RIDER', 'Kemi');
  assert.equal((await s.service.reputationForRider(stranger.id, [s.driver.driverId])).size, 0);
  assert.equal((await s.service.reputationForRider(s.rider.id, [])).size, 0);
  const log = (await escrowClient.feesForTrips([t.tripKey])).filter((x) => x.kind === 'record' || x.kind === 'rate');
  assert.deepEqual(log.map((x) => [x.kind, x.account]), [['record', null], ['rate', s.rider.key]]);
  // A second ride, rated 5: the average.
  const again = await prisma.ride.create({ data: { riderId: s.rider.id, status: 'MATCHING', pickupLat: 6.5, pickupLng: 3.37, pickupAddress: 'Yaba', destLat: 6.44, destLng: 3.47, destAddress: 'Lekki', riderOfferNgn: 3000, fareEstimateNgn: 3000 } });
  made.rides.push(again.id);
  const locking = s.service.lockFor({ ...s.input, rideId: again.id, fareNgn: 3000 });
  const second = async () => prisma.escrowTrip.findFirst({ where: { rideId: again.id } });
  for (let i = 0; i < 8; i += 1) { await new Promise((x) => setTimeout(x, 40)); const r = await second(); if (r) await s.service.step(r.id); }
  await locking;
  for (const status of ['DRIVER_ASSIGNED', 'IN_PROGRESS', 'COMPLETED']) { await prisma.ride.update({ where: { id: again.id }, data: { status, driverId: s.driver.driverId } }); for (let i = 0; i < 6; i += 1) await s.service.step((await second()).id); }
  assert.equal((await second()).status, 'RELEASED');
  // Rated before anyone counted it: one call does both.
  assert.equal(await escrowClient.rateRide(again.id, s.rider.id, 5), true);
  await rate(s);
  assert.deepEqual(calls(s), ['record', 'rate', 'rate']);
  assert.deepEqual((await s.service.reputationOf([s.driver.driverId])).get(s.driver.driverId).rating, 4.5);
  assert.equal((await s.service.reputationOf([s.driver.driverId])).get(s.driver.driverId).trips, 2);
});

test('the rating never touches the money and is never repeated: a cancelled fare is not counted, a no from the contract is final, a dead line is tried later', async () => {
  await noOtherFares();
  // Cancelled: nothing to count, even with stars waiting.
  let s = await scene({ rated: true });
  await s.book(); await s.set({ status: 'CANCELLED', cancelledBy: 'rider' }); await s.tick(4);
  assert.equal((await s.row()).status, 'CANCELLED');
  assert.equal(await escrowClient.rateRide(s.ride.id, s.rider.id, 5), false);
  await rate(s);
  assert.deepEqual(calls(s), []);
  assert.equal((await s.service.reputationOf([s.driver.driverId])).size, 0);

  // The contract says no (it has this trip rated already): written down, never asked again.
  s = await scene({ rated: true });
  await released(s);
  await escrowClient.rateRide(s.ride.id, s.rider.id, 3);
  s.chain.refuse = { call: 'rate', error: new EscrowRefused('refused by the contracts (error 4)', 4) };
  await rate(s);
  let row = await s.row();
  assert.ok(row.ratedAt && row.recordedAt);
  assert.match(row.repError, /rate: refused/);
  assert.equal(calls(s).length, 1, 'asked once');

  // Stellar is down: later, with longer and longer waits; the fare is long paid.
  s = await scene({ rated: true });
  const t = await released(s);
  const paid = s.chain.purse.get(s.driver.key);
  s.chain.refuse = { call: 'record', error: new Error('Stellar RPC simulateTransaction: HTTP 503') };
  await rate(s, 3);
  row = await s.row();
  assert.deepEqual([row.recordedAt, row.repAttempts], [null, 1], 'one try, then it waits');
  assert.ok(row.repNextTryAt > now());
  clock += 10 * 60_000; s.chain.refuse = null;
  // Sent, and the line drops before we hear: the hash is kept and looked up, not sent again.
  s.chain.hold = true;
  await rate(s, 3);
  assert.deepEqual(calls(s), ['record', 'record']);
  assert.ok((await s.row()).repPendingHash);
  s.chain.hold = false;
  await rate(s, 2);
  row = await s.row();
  assert.ok(row.recordedAt && !row.repPendingHash);
  assert.deepEqual(s.chain.stats.get(s.driver.key), { trips: 1, ratings: 0, stars: 0 }, 'counted once');
  assert.equal(s.chain.purse.get(s.driver.key), paid);
  assert.equal((await s.row()).status, 'RELEASED');
  assert.equal(t.tripKey, row.tripKey);
});

test('no rating contract set: a rider\'s stars are kept and nothing is sent; a bid shows nothing from the chain', async () => {
  await noOtherFares();
  const s = await scene();
  await released(s);
  assert.equal(await escrowClient.rateRide(s.ride.id, s.rider.id, 5), true);
  assert.equal(await s.service.reputationStep(), 'idle');
  await s.service.pass();
  assert.deepEqual(calls(s), []);
  assert.equal((await s.service.reputationOf([s.driver.driverId])).size, 0);
  assert.equal((await s.row()).stars, 5);
});

test('a bid in the chat: a listed tester reads the driver\'s rating and trips from the rating contract; anyone else, and any other driver, as before', async () => {
  const bid = (o) => ({ bidId: randomUUID(), driverId: 'd-1', driverUserId: 'u-1', counterOfferNgn: 4500, driverName: 'Tunde Bello', driverRating: 4.2, vehiclePlate: 'ABC-123XY', vehicleModel: 'Toyota Corolla', etaSeconds: 200, distanceKm: 1.2, receivedAt: new Date().toISOString(), ...o });
  const bids = [bid({}), bid({ driverId: 'd-2', driverName: 'Kunle', counterOfferNgn: 5000 }), bid({ driverId: 'd-3', driverName: 'Sade', counterOfferNgn: 5200 })];
  const text = (list) => JSON.stringify(notifier.buildOffersMessage(list, 4000)) + notifier.formatBidList(list, 4000);
  const before = text(bids);
  assert.ok(before.includes('4.2★') && !before.includes('Stellar'));
  // Nothing set (the escrow is off): the same bids come back.
  notifier.setBidsOnChain(null);
  assert.equal(await notifier.withOnChain('rider-1', bids), bids);
  const asked = [];
  notifier.setBidsOnChain(async (riderId, driverIds) => { asked.push([riderId, driverIds]); return riderId === 'tester' ? new Map([['d-1', { rating: 4.8, trips: 23, url: 'x' }], ['d-3', { rating: null, trips: 1, url: 'x' }]]) : new Map(); });
  assert.equal(await notifier.withOnChain('someone', bids), bids, 'not a tester: untouched');
  assert.equal(await notifier.withOnChain(undefined, bids), bids);
  const seen = await notifier.withOnChain('tester', bids);
  assert.deepEqual(asked.at(-1), ['tester', ['d-1', 'd-2', 'd-3']]);
  assert.deepEqual(seen.map((b) => b.stellar), [{ rating: 4.8, trips: 23 }, undefined, { rating: null, trips: 1 }]);
  assert.equal(bids[0].stellar, undefined, 'the bids themselves are not changed');
  const after = text(seen);
  assert.ok(after.includes('4.8★ · 23 trips on Stellar'), after);
  assert.ok(after.includes('1 trip on Stellar') && !after.includes('★ · 1 trip on Stellar'), 'no rating yet: the trips alone');
  const rows = notifier.formatBidList(seen, 4000).split('\n');
  const under = (name) => rows[rows.findIndex((l) => l.includes(name)) + 1];
  assert.ok(under('Kunle').includes('4.2★') && !under('Kunle').includes('Stellar'), 'the driver the contract does not know keeps our own rating');
  assert.ok(under('Tunde').includes('4.8★ · 23 trips on Stellar') && !under('Tunde').includes('4.2★'));
  // One offer alone (the Accept button's message).
  assert.ok(JSON.stringify(notifier.buildOffersMessage([seen[0]], 4000)).includes('4.8★ · 23 trips on Stellar'));
  // The look-up failing never costs the rider their offers.
  notifier.setBidsOnChain(async () => { throw new Error('database down'); });
  assert.equal(await notifier.withOnChain('tester', bids), bids);
  notifier.setBidsOnChain(null);
});

test('check before going live: contracts that belong together and to this server pass; another machine\'s escrow, a split in front of another escrow, a missing relayer are each named', async () => {
  const s = await scene({ split: true, rated: true });
  const relayer = { url: 'http://127.0.0.1:8087', apiKey: 'k'.repeat(36), id: 'wheelers-testnet' };
  const service = S.createEscrowService({ ...s.deps, config: { ...s.deps.config, usdcIssuer: sdk.Keypair.random().publicKey(), relayer } });
  const [operator, admin, treasury] = (await Promise.all([service.accounts.operator(), service.accounts.admin(), service.accounts.treasury()])).map((k) => k.publicKey());
  const token = new sdk.Asset('USDC', service.config.usdcIssuer).contractId(sdk.Networks.TESTNET);
  const good = () => ({ [CONTRACT]: { admin, operator, treasury, token, paused: false }, [SPLIT]: { admin, escrow: CONTRACT, token, version: 1 }, [REP]: { admin, escrow: CONTRACT, split: SPLIT, version: 1 } });
  let on = good(); let funds = { [operator]: 100_000_000_000n, [PAYER]: 99_000_000_000n };
  s.chain.read = async (id, fn) => { assert.equal(fn, 'config'); if (!on[id]) throw new Error('no such contract'); return on[id]; };
  s.chain.xlm = async (k) => funds[k] ?? null;
  const wrong = async () => (await checkSetup(service, sdk.Networks.TESTNET)).filter((l) => !l.ok).map((l) => l.what);
  assert.deepEqual(await wrong(), []);
  assert.equal((await checkSetup(service, sdk.Networks.TESTNET)).length, 12, 'every line is said, right or wrong');
  // The escrow was deployed from another machine: other keys hold it.
  const other = sdk.Keypair.random().publicKey();
  on = good(); on[CONTRACT] = { ...on[CONTRACT], operator: other, admin: other };
  assert.deepEqual(await wrong(), ['the escrow\'s operator is this server\'s', 'the escrow\'s admin is this server\'s']);
  const said = (await checkSetup(service, sdk.Networks.TESTNET)).find((l) => !l.ok);
  assert.ok(said.detail.includes(other) && said.detail.includes(operator), 'both are named');
  // The split contract stands in front of another escrow; the rating contract reads another split.
  on = good(); on[SPLIT] = { ...on[SPLIT], escrow: sdk.StrKey.encodeContract(randomBytes(32)) }; on[REP] = { ...on[REP], split: sdk.StrKey.encodeContract(randomBytes(32)) };
  assert.deepEqual(await wrong(), ['the split contract stands in front of THIS escrow', 'the rating contract reads THIS split contract']);
  // Another dollar, paused, a contract that is not there.
  on = good(); on[CONTRACT] = { ...on[CONTRACT], token: sdk.StrKey.encodeContract(randomBytes(32)), paused: true }; delete on[REP];
  assert.deepEqual(await wrong(), ['the escrow is paid in the USDC this server uses', 'the escrow is not paused', 'the rating contract answers at REPUTATION_CONTRACT_ID']);
  assert.equal((await checkSetup(service, sdk.Networks.TESTNET)).find((l) => /rating contract answers/.test(l.what)).detail, 'no such contract', 'why it could not be read is said as it is');
  // Nobody to pay: the relayer not answering, its account not open, the operator short.
  on = good(); funds = { [operator]: 5_000_000n };
  assert.deepEqual(await wrong(), ['the operator account is open with 10 XLM or more (it carries the reserves)', 'the relayer\'s account is open with 5 XLM or more']);
  s.chain.payer = async () => null; funds = { [operator]: 100_000_000_000n };
  assert.deepEqual(await wrong(), ['the relayer answers']);
  // The operator not open at all: nothing can be read in its name, and that is what is said (not "no such contract").
  funds = {};
  assert.deepEqual(await wrong(), ['the operator account is open with 10 XLM or more (it carries the reserves)', 'the contracts can be read']);
});

/* ── a tester driver's own view, and test USDC sent out ── */

test('a tester driver sees their own fares, who shared each and their rating on chain; anyone else sees nothing new', async () => {
  await noOtherFares();
  const s = await scene({ split: true, rated: true }); linked(s);
  const t = await released(s);
  await escrowClient.rateRide(s.ride.id, s.rider.id, 5);
  await rate(s);
  const mine = await s.service.mine(s.driver.id);
  const want = sharesOf(t);
  assert.equal(mine.publicKey, s.driver.key);
  assert.equal(mine.usdcUnits, want.driver);
  assert.deepEqual(mine.score, { rating: 5, ratings: 1, trips: 1, contractId: REP });
  assert.deepEqual(mine.trips.map((x) => [x.id, x.status, x.toDriverUnits, x.toFleetUnits, x.toAgentUnits, x.toTreasuryUnits]), [[t.id, 'RELEASED', want.driver, want.fleet, want.agent, t.commissionUnits]]);
  // The rider has no fares as a driver; a stranger is told nothing at all.
  assert.deepEqual((await s.service.mine(s.rider.id)).trips, []);
  const stranger = await person('DRIVER', 'Sola');
  assert.equal(await s.service.mine(stranger.id), null);
  // Over HTTP, as the app asks: the driver's own token.
  const server = http.createServer((req, res) => void handleStellarRoute(req, res, { jwtSecret: 'x'.repeat(40), adminApiKey: 'no', stellar: null, escrow: s.service }, new URL(req.url, 'http://x')));
  await new Promise((r) => server.listen(0, r));
  const get = async (userId) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/stellar/escrow/mine`, { headers: userId ? { authorization: `Bearer ${local.createLocalAccessToken(userId, 'x'.repeat(40), 600)}` } : {} }); return { status: r.status, body: await r.json() }; };
  assert.equal((await get(null)).status, 401);
  assert.deepEqual((await get(stranger.id)).body, { enabled: false });
  const page = (await get(s.driver.id)).body;
  assert.equal(page.enabled, true);
  assert.equal(page.usdc, S.usdcText(want.driver));
  assert.deepEqual([page.score.rating, page.score.trips], [5, 1]);
  const row = page.trips[0];
  assert.deepEqual([row.fare, row.you, row.wheelers, row.fleetOwner, row.agent, row.yourPercent, row.networkFee], [S.usdcText(t.amountUnits), S.usdcText(want.driver), S.usdcText(t.commissionUnits), { percent: 20, paid: S.usdcText(want.fleet) }, { percent: 5, paid: S.usdcText(want.agent) }, 75, 'Paid by Wheelers']);
  assert.ok(row.tx.url.includes(t.txs.find((x) => x.call === 'release').hash));
  const text = JSON.stringify(page);
  assert.ok(!text.includes(s.rider.key) && !text.includes(s.rider.phone) && !text.includes('Ada'), 'nothing of the rider');
  // The admin page lists the driver as the rating contract has them; the reviewer's file, by key only.
  const admin = await prisma.adminUser.create({ data: { username: `esc-${randomUUID().slice(0, 8)}`, passwordHash: 'x', name: 'Owner', role: 'OWNER' } });
  made.admins.push(admin.id);
  const asAdmin = async (path) => (await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { authorization: `Bearer ${local.createLocalAccessToken(admin.id, 'x'.repeat(40), 600)}` } })).json();
  const board = await asAdmin('/admin/stellar/escrow');
  assert.equal(board.ratings.contract.id, REP);
  assert.deepEqual(board.ratings.drivers.filter((x) => x.key === s.driver.key).map((x) => [x.name, x.trips, x.ratings, x.rating]), [['Tunde', 1, 1, 5]]);
  const file = await asAdmin('/admin/stellar/escrow/evidence');
  assert.deepEqual(file.ratings.drivers.filter((x) => x.key === s.driver.key).map((x) => [x.name, x.trips, x.rating]), [[undefined, 1, 5]]);
  server.close();
});

test('a tester sends test USDC out: asked once, sent by the job, never more than they have; a wrong address is said at once', async () => {
  await noOtherFares();
  const s = await scene({ split: true });
  await released(s);
  const have = s.chain.purse.get(s.driver.key);
  const out = sdk.Keypair.random().publicKey(); const noLine = sdk.Keypair.random().publicKey();
  s.chain.purse.set(out, 0n);
  const ask = (to, amount, who = s.driver.id) => s.service.askWithdrawal(who, to, amount);
  const stranger = await person('DRIVER', 'Femi');
  assert.match(await ask(out, 1, stranger.id), /listed testers/);
  assert.match(await ask('nope', 1), /not a Stellar address/);
  assert.match(await ask(s.driver.key, 1), /your own address/);
  assert.match(await ask(noLine, 1), /cannot receive USDC/);
  for (const bad of [0, -1, NaN, Infinity]) assert.match(await ask(out, bad), /Enter an amount/);
  assert.match(await ask(out, Number(have) / 1e7 + 0.01), /You have .* USDC to send/);
  assert.equal(await prisma.escrowWithdrawal.count({ where: { userId: s.driver.id } }), 0);

  // The fake network's own USDC send: from one purse to another.
  const moved = [];
  s.chain.prepareUsdc = async (from, to, units) => { const hash = randomBytes(32).toString('hex'); moved.push({ hash, from: from.publicKey(), to, units }); return { hash, envelope: hash, kind: 'usdc', account: from.publicKey() }; };
  const send = s.chain.send; const result = s.chain.result; const landed = new Set();
  s.chain.send = async (p) => { if (p.kind !== 'usdc') return send(p); const m = moved.find((x) => x.hash === p.hash); s.chain.sent.push('usdc'); s.chain.purse.set(m.from, s.chain.purse.get(m.from) - m.units); s.chain.purse.set(m.to, s.chain.purse.get(m.to) + m.units); landed.add(p.hash); };
  s.chain.result = async (h) => (landed.has(h) ? (s.chain.hold ? null : { ok: true, ledger: 3, feeStroops: 100n }) : result(h));

  const first = await ask(out, 1);
  assert.equal(first.amountUsdc, '1.00');
  // What is waiting to go is not theirs to send again.
  assert.match(await ask(out, Number(have) / 1e7), /You have .* USDC to send/);
  s.chain.hold = true;
  assert.equal(await s.service.withdrawStep(), 'waiting');
  assert.equal(await s.service.withdrawStep(), 'waiting');
  assert.equal(moved.length, 1, 'sent once, however long it takes to be seen');
  s.chain.hold = false;
  await s.service.withdrawStep();
  const row = await prisma.escrowWithdrawal.findUnique({ where: { id: first.id } });
  assert.deepEqual([row.status, row.txHash, row.pendingHash], ['DONE', moved[0].hash, null]);
  assert.deepEqual([s.chain.purse.get(s.driver.key), s.chain.purse.get(out)], [have - 10_000_000n, 10_000_000n]);
  assert.equal(await s.service.withdrawStep(), 'idle');
  const fee = await prisma.stellarFeeLog.findUnique({ where: { hash: moved[0].hash } });
  assert.deepEqual([fee.kind, fee.account, fee.paidBy], ['usdc', s.driver.key, PAYER]);
  // Asked for, then the money went elsewhere before the job got to it: it fails, and says so; the job's own pass does the next.
  const second = await ask(out, 0.5);
  s.chain.purse.set(s.driver.key, 1n);
  await s.service.pass();
  assert.deepEqual((await prisma.escrowWithdrawal.findUnique({ where: { id: second.id } })).status, 'FAILED');
  assert.equal(moved.length, 1);
  const mine = await s.service.mine(s.driver.id);
  assert.deepEqual(mine.sent.map((x) => x.status), ['FAILED', 'DONE']);
  assert.equal(mine.waitingUnits, 0n);
});

/* ── the paymaster (grant deliverable 3) ── */

test('every fee is logged once: what it was, whose action, which trip, who paid', async () => {
  const s = await scene({ split: true }); linked(s);
  await s.book();
  for (const status of ['ARRIVED', 'IN_PROGRESS', 'COMPLETED']) { await s.set({ status, ...(status === 'ARRIVED' ? { arrivedAt: now() } : {}) }); await s.tick(6); }
  await s.tick(4);
  const t = await s.row();
  const log = await escrowClient.feesForTrips([t.tripKey]);
  assert.deepEqual(log.map((x) => [x.kind, x.account, x.status, x.paidBy, x.feeStroops]), [
    ['lock', s.rider.key, 'PAID', PAYER, 5000n], ['arrive', null, 'PAID', PAYER, 5000n], ['start', null, 'PAID', PAYER, 5000n], ['release', s.driver.key, 'PAID', PAYER, 5000n],
  ]);
  assert.deepEqual(log.map((x) => x.hash).sort(), t.txs.map((x) => x.hash).sort(), 'the same transactions the trip has');
});

test('our rules for the paymaster: only our contracts and kinds, a top fee, so many a day for one account; a refusal is written', async () => {
  const REP = sdk.StrKey.encodeContract(randomBytes(32));
  const own = sdk.Keypair.random().publicKey(); const someone = sdk.Keypair.random().publicKey();
  const day = new Date('2026-12-03T15:00:00Z');
  const rules = S.paymasterRules({ contractId: CONTRACT, splitContractId: SPLIT, reputationContractId: REP, maxFeeStroops: 50_000_000, dailyPerAccount: 3 }, async () => new Set([own]), () => day);
  const p = (o) => { const hash = randomBytes(32).toString('hex'); made.hashes.push(hash); return { hash, envelope: 'x', kind: 'lock', contractId: SPLIT, account: someone, feeStroops: 700_000, ...o }; };
  for (const ok of [p({}), p({ contractId: CONTRACT, kind: 'arrive', account: null }), p({ contractId: REP, kind: 'rate' }), p({ contractId: undefined, kind: 'trustline' }), p({ contractId: undefined, kind: 'usdc' }), p({ contractId: undefined, kind: 'open-account' }), p({ feeStroops: 50_000_000 })]) assert.equal(await rules(ok), null, ok.kind);
  assert.match(await rules(p({ contractId: sdk.StrKey.encodeContract(randomBytes(32)) })), /not one of our contracts/);
  assert.match(await rules(p({ contractId: undefined, kind: 'payment' })), /not one of our contracts/);
  assert.match(await rules(p({ contractId: undefined, kind: undefined })), /not one of our contracts/);
  assert.match(await rules(p({ feeStroops: 50_000_001 })), /over the 5 XLM/);
  assert.match(await rules(p({ feeStroops: undefined })), /over/);
  // Three paid for today: the fourth waits for tomorrow. Yesterday's do not count; Wheelers' own are never counted.
  const paid = async (account, at) => { const hash = randomBytes(32).toString('hex'); made.hashes.push(hash); await prisma.stellarFeeLog.create({ data: { hash, kind: 'lock', account, feeStroops: 5000n, at } }); };
  await paid(someone, new Date('2026-12-02T23:59:59Z'));
  for (let i = 0; i < 3; i += 1) { assert.equal(await rules(p({})), null); await paid(someone, new Date('2026-12-03T10:00:00Z')); }
  assert.match(await rules(p({})), /3 transactions for today/);
  for (let i = 0; i < 5; i += 1) await paid(own, new Date('2026-12-03T10:00:00Z'));
  assert.equal(await rules(p({ account: own })), null);
  assert.equal(await rules(p({ account: null, kind: 'start', contractId: CONTRACT })), null);
  const refused = await prisma.stellarFeeLog.findMany({ where: { hash: { in: made.hashes }, status: 'REFUSED' } });
  assert.equal(refused.length, 6);
  assert.ok(refused.every((r) => r.reason && r.feeStroops === null));
  assert.equal(await escrowClient.feesPaidFor(someone, new Date('2026-12-03T00:00:00Z')), 3, 'a refusal is not a paid one');
});

test('with a relayer: what was signed here is handed over to be wrapped and paid for; our rules are asked first; without one, straight to the network', async () => {
  const operator = sdk.Keypair.random();
  const inner = new sdk.TransactionBuilder(new sdk.Account(operator.publicKey(), '7'), { fee: '31842', networkPassphrase: sdk.Networks.TESTNET })
    .addOperation(sdk.Operation.bumpSequence({ bumpTo: '9' })).setTimeout(60).build();
  inner.sign(operator);
  const prepared = { hash: inner.hash().toString('hex'), envelope: inner.toXDR(), kind: 'lock', contractId: CONTRACT, account: null, feeStroops: 31842 };
  const calls = [];
  let answer = { status: 200, body: { success: true, data: { id: 'tx-1', status: 'pending', address: PAYER } } };
  const fetcher = async (url, init) => { calls.push({ url: String(url), init }); return { ok: answer.status < 300, status: answer.status, json: async () => answer.body }; };
  const config = { rpcUrl: 'https://rpc.testnet.example', contractId: CONTRACT, usdcIssuer: operator.publicKey(), networkPassphrase: sdk.Networks.TESTNET };
  const relayer = { url: 'http://127.0.0.1:8087', apiKey: 'k'.repeat(36), id: 'wheelers-testnet' };

  let refuse = null;
  const chain = createEscrowChain({ ...config, relayer }, async () => operator, fetcher, async () => refuse);
  await chain.send(prepared);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:8087/api/v1/relayers/wheelers-testnet/transactions');
  assert.equal(calls[0].init.headers.authorization, `Bearer ${relayer.apiKey}`);
  assert.deepEqual(JSON.parse(calls[0].init.body), { network: 'testnet', transaction_xdr: prepared.envelope, fee_bump: true, max_fee: 31842 * 2 + 200_000 });
  assert.equal(await chain.payer(), PAYER);
  assert.equal(calls[1].url, 'http://127.0.0.1:8087/api/v1/relayers/wheelers-testnet');
  // Refused by our own rules: nothing leaves.
  refuse = 'this account has had its 40 transactions for today';
  await assert.rejects(chain.send(prepared), /our own rules: this account/);
  assert.equal(calls.length, 2);
  // The relayer says no, or is down: an error, so the hash already kept is looked up, never assumed.
  refuse = null;
  answer = { status: 200, body: { success: false, error: 'Relayer is disabled' } };
  await assert.rejects(chain.send(prepared), /relayer would not take it.*disabled/);
  answer = { status: 401, body: null };
  await assert.rejects(chain.send(prepared), /HTTP 401/);

  // No relayer: the network's own door, as before, and the operator is the payer.
  calls.length = 0;
  answer = { status: 200, body: { result: { status: 'PENDING' } } };
  const direct = createEscrowChain(config, async () => operator, fetcher);
  await direct.send(prepared);
  assert.equal(calls[0].url, 'https://rpc.testnet.example');
  assert.deepEqual(JSON.parse(calls[0].init.body).params, { transaction: prepared.envelope });
  assert.equal(await direct.payer(), operator.publicKey());
});

/** Partners an earlier test here left behind would be prepared too: these tests count what is sent. */
async function noOtherPartners() {
  await prisma.stellarPartner.deleteMany({ where: { id: { in: made.partners } } });
  await prisma.stellarAccount.deleteMany({ where: { role: { in: made.partners.map((id) => `partner:${id}`) } } });
}

test('with a paymaster nobody but Wheelers holds XLM: a new account opens at 0, an old one is taken over and emptied, once', async () => {
  await noOtherPartners();
  const s = await scene({ split: true, lockWaitMs: 0 });
  const funded = []; const relayer = { url: 'http://127.0.0.1:8087', apiKey: 'k'.repeat(36), id: 'wheelers-testnet' };
  // A third tester with no Stellar account of ours at all.
  const fresh = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'RIDER', name: 'Ngozi', phone: `+23480${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}` } });
  made.users.push(fresh.id);
  const zero = S.createEscrowService({ ...s.deps, lockWaitMs: 0, fund: async (k) => { funded.push(k); }, config: { ...s.deps.config, relayer, testers: new Set([...s.deps.config.testers, fresh.phone.slice(1)]) } });
  const partner = await zero.addPartner({ name: 'Zero Fleet', kind: 'FLEET_OWNER', by: 'Owner' });
  made.partners.push(partner.id);
  for (const role of ['operator', 'admin', 'treasury']) s.chain.purse.set((await zero.accounts[role]()).publicKey(), 0n);
  // The rider: opened by Friendbot long ago, 10,000 XLM, its own USDC line. The driver: the same, no line yet, and unmarked.
  s.chain.onChain.set(s.rider.key, { xlm: 100_000_000_000n, reserves: 3, sponsored: 0 });
  s.chain.onChain.set(s.driver.key, { xlm: 100_000_000_000n, reserves: 2, sponsored: 0 });
  s.chain.purse.delete(s.driver.key);

  assert.equal(await zero.keepsAtZero([s.rider.id]), true);
  assert.equal(await zero.keepsAtZero([randomUUID(), s.driver.id]), true);
  assert.equal(await zero.keepsAtZero([randomUUID()]), false);
  assert.equal(await s.service.keepsAtZero([s.rider.id]), false, 'no paymaster: the XLM copy of a fare goes on as always');

  await zero.prepareAccounts();
  const mine = await prisma.stellarAccount.findUnique({ where: { userId: fresh.id } });
  made.accounts.push(mine.id);
  assert.ok(mine.openedAt, 'an account was made for them, and opened');
  assert.deepEqual(s.chain.onChain.get(mine.publicKey), { xlm: 0n, reserves: 3, sponsored: 3 });
  assert.deepEqual(s.chain.onChain.get(partner.publicKey), { xlm: 0n, reserves: 3, sponsored: 3 }, 'a partner too');
  assert.deepEqual(s.chain.onChain.get(s.rider.key), { xlm: 0n, reserves: 3, sponsored: 3 });
  assert.deepEqual(s.chain.onChain.get(s.driver.key), { xlm: 0n, reserves: 3, sponsored: 3 }, 'and given the USDC line it lacked');
  assert.equal(s.chain.swept, 200_000_000_000n, 'their XLM came back to the operator');
  assert.deepEqual(funded, [], 'Friendbot was asked for nobody');
  assert.deepEqual(s.chain.sent.slice().sort(), ['open-account', 'open-account', 'take-over', 'take-over']);
  assert.equal(s.chain.purse.get(s.rider.key), 100n * 10_000_000n, 'their USDC is untouched');
  const log = await prisma.stellarFeeLog.findMany({ where: { account: { in: [mine.publicKey, partner.publicKey, s.rider.key, s.driver.key] } } });
  assert.deepEqual(log.map((x) => x.kind).sort(), ['open-account', 'open-account', 'take-over', 'take-over']);
  // Again: all as it should be, nothing is sent.
  await zero.prepareAccounts();
  assert.equal(s.chain.sent.length, 4);
  // Somebody sends one of them XLM: back to the operator, and only that.
  s.chain.onChain.set(s.driver.key, { xlm: 5_000_000n, reserves: 3, sponsored: 3 });
  await zero.prepareAccounts();
  assert.deepEqual([s.chain.sent.length, s.chain.onChain.get(s.driver.key).xlm, s.chain.swept], [5, 0n, 200_005_000_000n]);
  const page = (await zero.testers()).find((t) => t.userId === s.driver.id);
  assert.deepEqual([page.xlm, page.usdc], [0n, 0n]);
  await prisma.stellarFeeLog.deleteMany({ where: { account: { in: [mine.publicKey, partner.publicKey] } } });
});

test('an account that cannot be brought to 0 XLM is left alone for a while, not tried every pass; each failed try is in the fee log', async () => {
  await noOtherPartners();
  const s = await scene({ lockWaitMs: 0 });
  const zero = S.createEscrowService({ ...s.deps, lockWaitMs: 0, config: { ...s.deps.config, relayer: { url: 'http://127.0.0.1:8087', apiKey: 'k'.repeat(36), id: 'wheelers-testnet' } } });
  for (const role of ['operator', 'admin', 'treasury']) s.chain.purse.set((await zero.accounts[role]()).publicKey(), 0n);
  // The rider is as they should be. The driver's account has an entry of its own: it cannot be taken over (seen on Testnet).
  s.chain.onChain.set(s.rider.key, { xlm: 0n, reserves: 3, sponsored: 3 });
  s.chain.onChain.set(s.driver.key, { xlm: 50_000_000n, reserves: 4, sponsored: 0 });
  s.chain.fail.add('take-over');
  const tries = () => s.chain.sent.filter((c) => c === 'take-over').length;
  for (let i = 0; i < 4; i += 1) await zero.prepareAccounts();
  assert.equal(tries(), 1, 'tried once, however many passes follow');
  clock += 9 * 60_000; await zero.prepareAccounts();
  assert.equal(tries(), 1);
  clock += 2 * 60_000; await zero.prepareAccounts();
  assert.equal(tries(), 2, 'again after ten minutes');
  clock += 19 * 60_000; await zero.prepareAccounts();
  assert.equal(tries(), 2, 'then twenty');
  clock += 2 * 60_000; await zero.prepareAccounts();
  assert.equal(tries(), 3);
  assert.equal(s.chain.onChain.get(s.driver.key).xlm, 50_000_000n, 'nothing was taken');
  const log = await prisma.stellarFeeLog.findMany({ where: { account: s.driver.key } });
  assert.deepEqual(log.map((x) => [x.kind, x.status, x.feeStroops]), Array(3).fill(['take-over (failed)', 'PAID', 100n]), 'a failed try still cost its fee');
  // It becomes possible: done at the next try, and the wait is forgotten (XLM sent to it later is taken at once).
  s.chain.fail.clear();
  s.chain.onChain.set(s.driver.key, { xlm: 50_000_000n, reserves: 3, sponsored: 0 });
  clock += 41 * 60_000; await zero.prepareAccounts();
  assert.deepEqual([tries(), s.chain.onChain.get(s.driver.key).xlm], [4, 0n]);
  s.chain.onChain.set(s.driver.key, { xlm: 7n, reserves: 3, sponsored: 3 });
  await zero.prepareAccounts();
  assert.deepEqual([tries(), s.chain.onChain.get(s.driver.key).xlm], [5, 0n]);
});

test('a step that fails on the network is in the fee log as failed, with its trip; the trip goes on', async () => {
  const s = await scene();
  await s.book();
  s.chain.fail.add('arrive');
  await s.set({ status: 'ARRIVED', arrivedAt: now() }); await s.tick(3);
  s.chain.fail.clear();
  clock += 5 * 60_000; await s.tick(4);
  const t = await s.row();
  assert.equal(t.status, 'ARRIVED');
  const kinds = (await escrowClient.feesForTrips([t.tripKey])).map((x) => x.kind);
  assert.ok(kinds.includes('arrive (failed)') && kinds.includes('arrive') && kinds.includes('lock'), kinds.join(','));
  assert.deepEqual(t.txs.map((x) => x.call).sort(), ['arrive', 'lock'], 'the trip\'s own list keeps only what went through');
});

test('shares set on an earlier split contract are not shown as if they were on this one', async () => {
  const SECRET = 'escrow-old-split-test-secret-3-dec-2026';
  const s = await scene({ split: true });
  const OLD = sdk.StrKey.encodeContract(randomBytes(32));
  await prisma.driverSplit.create({ data: { driverId: s.driver.driverId, driverKey: s.driver.key, contractId: OLD, fleetBps: 2000, agentBps: 0, status: 'SET', txHash: 'aa', setBy: 'Owner' } });
  const server = http.createServer((req, res) => void handleStellarRoute(req, res, { jwtSecret: SECRET, adminApiKey: 'no', stellar: null, escrow: s.service }, new URL(req.url, 'http://x')));
  await new Promise((r) => server.listen(0, r));
  const a = await prisma.adminUser.create({ data: { username: `esc-${randomUUID().slice(0, 8)}`, passwordHash: 'x', name: 'Owner', role: 'OWNER' } });
  made.admins.push(a.id);
  const page = async () => (await fetch(`http://127.0.0.1:${server.address().port}/admin/stellar/escrow`, { headers: { authorization: `Bearer ${local.createLocalAccessToken(a.id, SECRET, 600)}` } })).json();
  assert.deepEqual((await page()).shares.drivers.filter((x) => x.driver.key === s.driver.key), []);
  assert.equal(await s.service.splitStep(), 'idle', 'and nothing of it is sent to this one');
  // Asked for again, it is this contract's, and sent.
  assert.equal(typeof (await s.service.askSplit({ driverId: s.driver.driverId }, 'Owner')), 'object');
  const mine = (await page()).shares.drivers.filter((x) => x.driver.key === s.driver.key);
  assert.deepEqual(mine.map((x) => [x.status, x.driverPercent, x.tx]), [['PENDING', 100, null]]);
  assert.equal((await prisma.driverSplit.findUnique({ where: { driverId: s.driver.driverId } })).contractId, SPLIT);
  server.close();
});

test('without a paymaster accounts are opened as before: Friendbot for a partner, a line for a tester, nothing taken from anyone', async () => {
  await noOtherPartners();
  const s = await scene({ split: true, lockWaitMs: 0 });
  const funded = [];
  const old = S.createEscrowService({ ...s.deps, lockWaitMs: 0, fund: async (k) => { funded.push(k); } });
  const partner = await old.addPartner({ name: 'Old Fleet', kind: 'FLEET_OWNER', by: 'Owner' });
  made.partners.push(partner.id);
  for (const role of ['operator', 'admin', 'treasury']) s.chain.purse.set((await old.accounts[role]()).publicKey(), 0n);
  s.chain.exists = async (k) => k !== partner.publicKey;
  s.chain.prepareTrust = async (who) => { const hash = randomBytes(32).toString('hex'); s.chain.trusted = [...(s.chain.trusted ?? []), who.publicKey()]; return { hash, envelope: hash, kind: 'trustline' }; };
  const send = s.chain.send; s.chain.send = async (p) => (p.kind === 'trustline' ? undefined : send(p)); const result = s.chain.result; s.chain.result = async (h) => (await result(h)) ?? { ok: true, ledger: 1, feeStroops: 100n };
  s.chain.onChain.set(s.rider.key, { xlm: 100_000_000_000n, reserves: 3, sponsored: 0 });
  await old.prepareAccounts();
  assert.ok(funded.includes(partner.publicKey));
  assert.deepEqual(s.chain.trusted, [partner.publicKey]);
  assert.equal(s.chain.onChain.get(s.rider.key).xlm, 100_000_000_000n);
  assert.equal(s.chain.swept, undefined);
});

test('settings: the relayer is optional; a wrong address or a short key turns the escrow off, never the gateway', () => {
  const stellar = { masterSeed: randomBytes(32), networkPassphrase: sdk.Networks.TESTNET };
  const on = { ESCROW_ENABLED: 'true', ESCROW_CONTRACT_ID: CONTRACT };
  const none = S.escrowConfigFromEnv(stellar, on);
  assert.deepEqual([none.relayer, none.reputationContractId, none.maxFeeStroops, none.dailyPerAccount], [null, null, 50_000_000, 40]);
  const c = S.escrowConfigFromEnv(stellar, { ...on, RELAYER_URL: 'http://127.0.0.1:8087/', RELAYER_API_KEY: 'k'.repeat(36), RELAYER_MAX_FEE_XLM: '2', RELAYER_DAILY_PER_ACCOUNT: '12', REPUTATION_CONTRACT_ID: SPLIT });
  assert.deepEqual([c.relayer, c.maxFeeStroops, c.dailyPerAccount, c.reputationContractId], [{ url: 'http://127.0.0.1:8087', apiKey: 'k'.repeat(36), id: 'wheelers-testnet' }, 20_000_000, 12, SPLIT]);
  assert.equal(S.escrowConfigFromEnv(stellar, { ...on, RELAYER_URL: 'http://x', RELAYER_API_KEY: 'k'.repeat(36), RELAYER_MAX_FEE_XLM: 'lots', RELAYER_DAILY_PER_ACCOUNT: '-1' }).maxFeeStroops, 50_000_000);
  for (const bad of [{ RELAYER_URL: '127.0.0.1:8087', RELAYER_API_KEY: 'k'.repeat(36) }, { RELAYER_URL: 'http://127.0.0.1:8087', RELAYER_API_KEY: 'short' }, { RELAYER_URL: 'http://127.0.0.1:8087' }, { REPUTATION_CONTRACT_ID: CONTRACT }, { REPUTATION_CONTRACT_ID: 'nope' }]) {
    assert.throws(() => S.escrowConfigFromEnv(stellar, { ...on, ...bad }), /RELAYER_|REPUTATION_/);
    assert.equal(S.buildEscrow(stellar, async () => {}, { ...on, ...bad }), null);
  }
});

test('off: the admin page says so, and the other Stellar paths are as they were', async () => {
  const server = http.createServer((req, res) => void handleStellarRoute(req, res, { jwtSecret: 's', adminApiKey: 'key-for-test', stellar: null, escrow: null }, new URL(req.url, 'http://x')).then((done) => { if (!done) { res.statusCode = 404; res.end('{}'); } }));
  await new Promise((r) => server.listen(0, r));
  const get = async (p) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: { 'x-admin-key': 'key-for-test' } }); return [r.status, await r.json()]; };
  assert.deepEqual(await get('/admin/stellar/escrow'), [200, { enabled: false }]);
  assert.deepEqual(await get('/admin/stellar'), [200, { enabled: false }]);
  assert.equal((await get('/admin/stellar/other'))[0], 404);
  server.close();
});
