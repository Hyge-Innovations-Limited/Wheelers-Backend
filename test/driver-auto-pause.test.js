// Always-online drivers, step 5: "online but not there". Five requests in a row closed with no answer pause an
// Always online driver for 2 hours. Real Postgres; Redis played by a small fake with the commands used.
//
//   npm -w @wheleers/kafka-schemas run build && npm -w @wheleers/db run build && npm -w @wheleers/api-gateway run build
//   node scripts/run-with-env.cjs node --test --test-force-exit test/driver-auto-pause.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma } = require('@wheleers/db');
const { createLocalAccessToken } = require('../apps/api-gateway/dist/auth/local.js');
const driverRoutes = require('../apps/api-gateway/dist/http/driver.route.js');
const pause = require('../apps/api-gateway/dist/drivers/auto-pause.js');

const SECRET = 'test-secret-auto-pause-0123456789abcdef';
const made = { users: [], drivers: [], rides: [] };
const env = { AUTO_ONLINE: process.env.AUTO_ONLINE, AUTO_ONLINE_PASS_PAUSE: process.env.AUTO_ONLINE_PASS_PAUSE };
const realConsole = { ...console };
test.beforeEach(() => {
  console.log = console.info = console.warn = () => {};
  process.env.AUTO_ONLINE = 'on';
  process.env.AUTO_ONLINE_PASS_PAUSE = '5';
});
test.afterEach(() => {
  Object.assign(console, realConsole);
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
});
test.after(async () => {
  await prisma.driverBid.deleteMany({ where: { driverId: { in: made.drivers } } }).catch(() => {});
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } }).catch(() => {});
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch(() => {});
  await prisma.$disconnect();
});

const NOW = new Date('2027-01-01T10:00:00.000Z');
const at = (min) => new Date(NOW.getTime() + min * 60_000);

async function user(role) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:auto-pause:${id}`, role, name: 'Pause Test' } });
  made.users.push(id);
  return id;
}
async function driver(extra = {}) {
  const userId = await user('DRIVER');
  const row = await prisma.driver.create({
    data: { userId, kycStatus: 'APPROVED', status: 'ONLINE', vehicleModel: 'Corolla', vehiclePlate: 'KJA-123-XY', autoOnlineAt: at(-1000), ...extra },
  });
  made.drivers.push(row.id);
  return { id: row.id, userId, token: createLocalAccessToken(userId, SECRET) };
}
let riderId;
async function ride(extra = {}) {
  riderId ??= await user('RIDER');
  const row = await prisma.ride.create({
    data: { riderId, status: 'CANCELLED', pickupLat: 6.5, pickupLng: 3.38, pickupAddress: 'A', destLat: 6.6, destLng: 3.39, destAddress: 'B', ...extra },
  });
  made.rides.push(row.id);
  return row.id;
}

function fakeRedis() {
  const kv = new Map();
  const hashes = new Map();
  const redis = {
    kv, hashes,
    async get(k) { return kv.has(k) ? kv.get(k) : null; },
    async set(k, v) { kv.set(k, String(v)); },
    async setIfNotExists(k, v) { if (kv.has(k)) return false; kv.set(k, String(v)); return true; },
    async del(k) { kv.delete(k); hashes.delete(k); },
    async send(cmd, ...a) {
      const h = (k) => { if (!hashes.has(k)) hashes.set(k, new Map()); return hashes.get(k); };
      switch (cmd) {
        case 'HSET': h(a[0]).set(a[1], a[2]); return 1;
        case 'HGETALL': return [...(hashes.get(a[0]) ?? new Map())].flat();
        case 'HDEL': return hashes.get(a[0])?.delete(a[1]) ? 1 : 0;
        case 'GET': return kv.has(a[0]) ? kv.get(a[0]) : null;
        case 'SET': kv.set(a[0], a[1]); return 'OK';
        case 'INCRBY': { const n = Number(kv.get(a[0]) ?? 0) + Number(a[1]); kv.set(a[0], String(n)); return n; }
        case 'DEL': for (const k of a) { kv.delete(k); hashes.delete(k); } return 1;
        case 'EXPIRE': return 1;
        case 'INCR': { const n = Number(kv.get(a[0]) ?? 0) + 1; kv.set(a[0], String(n)); return n; }
        default: return null;
      }
    },
  };
  return redis;
}
function world() {
  const redis = fakeRedis();
  const driverEvents = [];
  const notes = [];
  const told = [];
  return {
    redis, driverEvents, notes, told,
    deps: {
      redis,
      publisher: {
        publishDriverEvent: async (e) => { driverEvents.push(e); },
        publishNotificationEvent: async (e) => { notes.push(e); },
        publishRideEvent: async () => {},
      },
      tell: (userId, type, payload) => { told.push({ userId, type, payload }); },
    },
  };
}
/** Show a request that closes `closesIn` minutes after `when`. */
const show = (w, d, rideId, when, closesIn = 1, extra = {}) =>
  pause.noteOfferShown(w.deps, { driverId: d.id, driverUserId: d.userId, rideId, closesAt: at(when + closesIn).toISOString(), ...extra }, at(when));

test('4 passes: nothing; the 5th closed request pauses at the next one, which is not shown', async () => {
  const d = await driver();
  const w = world();
  // Shown at minutes 0-8, each closing a minute later: at minute 8 four have closed (1,3,5,7): 4 passes, no pause.
  for (let i = 0; i < 5; i += 1) assert.deepEqual(await show(w, d, await ride(), i * 2), { paused: false });
  // At minute 12 the fifth has closed too.
  assert.deepEqual(await show(w, d, await ride(), 12), { paused: true });

  const row = await prisma.driver.findUnique({ where: { id: d.id } });
  assert.equal(row.autoOnlinePausedUntil.toISOString(), at(12 + 120).toISOString());
  assert.equal(row.autoOnlineOffByDriverAt, null, 'a pause is never their own Go Offline');
  assert.deepEqual(w.driverEvents.map((e) => [e.eventType, e.reason]), [['DRIVER_OFFLINE', 'inactivity']]);
  assert.equal(w.notes.length, 1);
  assert.equal(w.notes[0].title, pause.PAUSED_PUSH.title);
  assert.equal(w.notes[0].data.open, 'driver_home');
  assert.equal(w.told[0].type, 'driver:auto_paused');
  assert.equal(w.redis.kv.size + w.redis.hashes.size, 0, 'run cleared');
});

test('taken by another driver or cancelled before it closed: not counted', async () => {
  const d = await driver();
  const w = world();
  for (let i = 0; i < 5; i += 1) {
    const extra = i % 2 ? { matchedAt: at(i * 2 + 0.5), status: 'COMPLETED' } : { cancelledAt: at(i * 2 + 0.2) };
    await show(w, d, await ride(extra), i * 2);
  }
  assert.deepEqual(await show(w, d, await ride(), 20), { paused: false });
  assert.equal(w.driverEvents.length, 0);
});

test('a bid, a decline or their own Go online starts the run again', async () => {
  const d = await driver();
  const w = world();
  const rides = [];
  for (let i = 0; i < 4; i += 1) { rides.push(await ride()); await show(w, d, rides[i], i * 2); }
  // They bid on the last of the four: the three before it no longer count.
  await prisma.driverBid.create({ data: { rideId: rides[3], driverId: d.id, driverUserId: d.userId, riderId, amountNgn: 3000, etaSeconds: 120 } });
  await show(w, d, await ride(), 8);
  await show(w, d, await ride(), 10);
  assert.deepEqual(await show(w, d, await ride(), 20), { paused: false }, '3 passes after the bid');

  await pause.noteDriverThere(w.redis, d.id); // a decline (driver:reject manual_reject) calls this
  assert.equal(w.redis.kv.size + w.redis.hashes.size, 0);

  // Their own Go online over HTTP (manual) clears the run too.
  for (let i = 0; i < 3; i += 1) await show(w, d, await ride(), 30 + i * 2);
  const res = await driverRoutes.handlePostDriverOnlineRoute(...(() => {
    const body = Buffer.from(JSON.stringify({ lat: 6.5244, lng: 3.3792, source: 'manual' }));
    const req = { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${d.token}` }, async *[Symbol.asyncIterator]() { yield body; } };
    const out = { statusCode: 0, setHeader() {}, writeHead(c) { out.statusCode = c; }, end() {} };
    w.res = out;
    return [req, out, { jwtSecret: SECRET, redisClient: w.redis, publisher: w.deps.publisher }];
  })());
  assert.equal(res, undefined);
  assert.equal(w.res.statusCode, 200);
  assert.equal(w.redis.hashes.has(`autopause:shown:${d.id}`), false);
});

test('not counted: AUTO_ONLINE not on, AUTO_ONLINE_PASS_PAUSE unset or 0, no Yes, watch-only, mid-trip, for later', async () => {
  const cases = [
    [{ env: { AUTO_ONLINE: 'shadow' } }],
    [{ env: { AUTO_ONLINE_PASS_PAUSE: '0' } }],
    [{ env: { AUTO_ONLINE_PASS_PAUSE: '' } }],
    [{ driver: { autoOnlineAt: null } }],
    [{ offer: { watchOnly: true } }],
    [{ offer: { afterCurrentTrip: true } }],
    [{ offer: { scheduled: true } }],
  ];
  for (const [c] of cases) {
    Object.assign(process.env, c.env ?? {});
    const d = await driver(c.driver ?? {});
    const w = world();
    for (let i = 0; i < 7; i += 1) assert.deepEqual(await show(w, d, await ride(), i * 2, 1, c.offer ?? {}), { paused: false });
    assert.equal(w.driverEvents.length, 0, JSON.stringify(c));
    assert.equal(w.redis.hashes.size, 0, JSON.stringify(c));
    process.env.AUTO_ONLINE = 'on';
    process.env.AUTO_ONLINE_PASS_PAUSE = '5';
  }
});

test('AUTO_ONLINE_PASS_PAUSE sets how many; already paused by another process: paused once', async () => {
  assert.equal(pause.passPauseLimit({}), 0, 'off unless the server sets it');
  assert.equal(pause.passPauseLimit({ AUTO_ONLINE_PASS_PAUSE: '3' }), 3);
  assert.equal(pause.passPauseLimit({ AUTO_ONLINE_PASS_PAUSE: '0' }), 0);
  assert.equal(pause.passPauseLimit({ AUTO_ONLINE_PASS_PAUSE: 'x' }), 0);

  process.env.AUTO_ONLINE_PASS_PAUSE = '2';
  const d = await driver({ autoOnlinePausedUntil: at(60) });
  const w = world();
  await show(w, d, await ride(), 0);
  await show(w, d, await ride(), 2);
  assert.deepEqual(await show(w, d, await ride(), 10), { paused: true });
  assert.equal(w.driverEvents.length, 0, 'the other process already took them offline and told them');
  assert.equal((await prisma.driver.findUnique({ where: { id: d.id } })).autoOnlinePausedUntil.toISOString(), at(60).toISOString());
});
