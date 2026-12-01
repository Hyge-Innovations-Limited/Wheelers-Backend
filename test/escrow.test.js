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
const { EscrowRefused } = require('../apps/api-gateway/dist/stellar/escrow/chain.js');
const S = require('../apps/api-gateway/dist/stellar/escrow/service.js');
const { keypairAt } = require('../apps/api-gateway/dist/stellar/keys.js');
const { handleStellarRoute } = require('../apps/api-gateway/dist/stellar/routes.js');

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
let clock = Date.now();
const now = () => new Date(clock);
const made = { users: [], drivers: [], rides: [], accounts: [], admins: [] };
let index = 800_000_000 + Math.floor(Math.random() * 1_000_000);

function fakeChain() {
  const trips = new Map(); const purse = new Map(); const results = new Map(); const waiting = new Map();
  const c = {
    trips, purse, sent: [], refuse: null, lose: 0, hold: false,
    trip: async (k) => { const t = trips.get(k); return t ? { ...t } : null; },
    async prepare(call, args, signers) {
      const k = Buffer.from(args[0].bytes()).toString('hex');
      const t = trips.get(k);
      const err = (n) => { throw new EscrowRefused(`contract error ${n}`, n); };
      if (c.refuse?.call === call) { const r = c.refuse; if (r.once) c.refuse = null; throw r.error; }
      const open = t && ['Locked', 'Arrived', 'Started'].includes(t.state);
      if (call !== 'lock' && !t) err(2);
      if (open && clock >= t.expiresAt.getTime() && call !== 'expire') err(6);
      const signed = signers.map((s) => s.publicKey());
      const apply = {
        lock: () => {
          if (t) err(1);
          const [, r, d, a, f] = args; const rider = sdk.Address.fromScVal(r).toString(); const driver = sdk.Address.fromScVal(d).toString();
          const amount = sdk.scValToNative(a); const commission = sdk.scValToNative(f);
          assert.deepEqual(signed, [rider]);
          if ((purse.get(rider) ?? 0n) < amount) throw new EscrowRefused('balance', null);
          return () => { purse.set(rider, purse.get(rider) - amount); trips.set(k, { state: 'Locked', rider, driver, amount, commission, cancelFeeBps: 2000, lockedAt: now(), expiresAt: new Date(clock + 3 * HOUR) }); };
        },
        arrive: () => { if (t.state !== 'Locked') err(5); return () => { t.state = 'Arrived'; }; },
        start: () => { if (t.state !== 'Locked' && t.state !== 'Arrived') err(5); return () => { t.state = 'Started'; }; },
        release: () => { if (t.state !== 'Started') err(5); assert.deepEqual(signed, [t.driver]); return () => { t.state = 'Released'; purse.set(t.driver, (purse.get(t.driver) ?? 0n) + t.amount - t.commission); }; },
        cancel_by_rider: () => { if (!['Locked', 'Arrived'].includes(t.state)) err(5); assert.deepEqual(signed, [t.rider]); return () => { const fee = t.state === 'Arrived' ? t.amount / 5n : 0n; t.state = 'Cancelled'; purse.set(t.rider, purse.get(t.rider) + t.amount - fee); purse.set(t.driver, (purse.get(t.driver) ?? 0n) + fee); }; },
        cancel_by_driver: () => { if (!['Locked', 'Arrived'].includes(t.state)) err(5); assert.deepEqual(signed, [t.driver]); return () => { t.state = 'Cancelled'; purse.set(t.rider, purse.get(t.rider) + t.amount); }; },
        expire: () => { if (!open) err(5); if (clock < t.expiresAt.getTime()) err(7); return () => { t.state = 'Frozen'; }; },
        resolve: () => { if (t.state !== 'Frozen') err(5); return () => { t.state = 'Resolved'; if (args[1].u32() === 1) purse.set(t.driver, (purse.get(t.driver) ?? 0n) + t.amount - t.commission); else purse.set(t.rider, purse.get(t.rider) + t.amount); }; },
      }[call]();
      const hash = randomBytes(32).toString('hex');
      waiting.set(hash, { call, apply });
      return { hash, envelope: hash };
    },
    async send({ hash }) {
      c.sent.push(waiting.get(hash).call);
      if (c.lose > 0) { c.lose -= 1; return; }
      if (c.drop) { const e = c.drop; c.drop = null; waiting.get(hash).apply(); results.set(hash, { ok: true, ledger: 9, feeStroops: 5000n }); throw e; }
      waiting.get(hash).apply();
      results.set(hash, { ok: true, ledger: 9, feeStroops: 5000n });
    },
    result: async (hash) => (c.hold ? null : results.get(hash) ?? null),
    usdc: async (k) => (purse.has(k) ? purse.get(k) : null),
    contractUsdc: async () => [...trips.values()].filter((t) => ['Locked', 'Arrived', 'Started', 'Frozen'].includes(t.state)).reduce((s, t) => s + t.amount, 0n),
    exists: async () => true, events: async () => [], prepareTrust: async () => { throw new Error('not here'); }, prepareUsdc: async () => { throw new Error('not here'); },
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
async function scene({ fareNgn = 4500, usdc = 100n, testers = true, lockWaitMs = 1500 } = {}) {
  clock = Date.now();
  const rider = await person('RIDER', 'Ada'); const driverUser = await person('DRIVER', 'Tunde');
  const d = await prisma.driver.create({ data: { userId: driverUser.id, kycStatus: 'APPROVED' } });
  made.drivers.push(d.id);
  const r = await prisma.ride.create({ data: { riderId: rider.id, status: 'MATCHING', pickupLat: 6.5, pickupLng: 3.37, pickupAddress: 'Yaba', destLat: 6.44, destLng: 3.47, destAddress: 'Lekki', riderOfferNgn: fareNgn, fareEstimateNgn: fareNgn } });
  made.rides.push(r.id);
  const chain = fakeChain();
  chain.purse.set(rider.key, usdc * 10_000_000n); chain.purse.set(driverUser.key, 0n);
  const service = S.createEscrowService({ config: { contractId: CONTRACT, usdcIssuer: 'x', rpcUrl: 'x', testers: new Set(testers ? [rider.phone.slice(1), driverUser.phone.slice(1)] : []) }, masterSeed: seed, chain, rate: async () => ({ ngnPerUsdc: 1500, at: now().toISOString() }), fund: async () => {}, now, lockWaitMs });
  const input = { rideId: r.id, riderId: rider.id, driverId: d.id, driverUserId: driverUser.id, fareNgn };
  const tick = async (n = 1) => { for (let i = 0; i < n; i += 1) { const row = await escrowClient.latestForRide(r.id) ?? (await prisma.escrowTrip.findFirst({ where: { rideId: r.id } })); if (row) await service.step(row.id); } };
  const set = (data) => prisma.ride.update({ where: { id: r.id }, data });
  const row = () => prisma.escrowTrip.findFirst({ where: { rideId: r.id }, orderBy: { attempt: 'desc' }, include: { txs: true } });
  const lock = async () => { const done = service.lockFor(input); for (let i = 0; i < 6; i += 1) { await new Promise((x) => setTimeout(x, 40)); await tick(); } return done; };
  const book = async () => { const l = await lock(); await set({ status: 'DRIVER_ASSIGNED', driverId: d.id }); await tick(); return l; };
  return { rider, driver: { ...driverUser, driverId: d.id }, ride: r, chain, service, input, tick, set, row, lock, book, has: (k) => Number(chain.purse.get(k)) / 1e7 };
}

test.after(async () => {
  await prisma.escrowTrip.deleteMany({ where: { rideId: { in: made.rides } } });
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

test('off: the admin page says so, and the other Stellar paths are as they were', async () => {
  const server = http.createServer((req, res) => void handleStellarRoute(req, res, { jwtSecret: 's', adminApiKey: 'key-for-test', stellar: null, escrow: null }, new URL(req.url, 'http://x')).then((done) => { if (!done) { res.statusCode = 404; res.end('{}'); } }));
  await new Promise((r) => server.listen(0, r));
  const get = async (p) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: { 'x-admin-key': 'key-for-test' } }); return [r.status, await r.json()]; };
  assert.deepEqual(await get('/admin/stellar/escrow'), [200, { enabled: false }]);
  assert.deepEqual(await get('/admin/stellar'), [200, { enabled: false }]);
  assert.equal((await get('/admin/stellar/other'))[0], 404);
  server.close();
});
