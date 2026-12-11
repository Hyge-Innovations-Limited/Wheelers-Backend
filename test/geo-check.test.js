// Where the driver was at "I've arrived" and "Start trip" (Timi, 11 Dec 2026: warn, never stop). The ride handler is the
// real entry point; the server works the distance out itself, records one GeoCheck per tap, and never delays or breaks
// the tap. Against the local Postgres and Redis.
//
//   node scripts/run-with-env.cjs node --test --test-force-exit test/geo-check.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { RedisClient } = require('../apps/api-gateway/dist/redis/client.js');
const { handleRideMessage } = require('../apps/api-gateway/dist/websocket/handlers/ride.handler.js');
const { geoChecksIdle, judgeTap, geoRadiusM, noteGeoCheck } = require('../apps/api-gateway/dist/rides/geo-check.js');
const { driverPresence } = require('../packages/db/dist/index.js');
const { handleAdminGeoChecksRoute } = require('../apps/api-gateway/dist/http/admin-geo-checks.route.js');

const prisma = new PrismaClient();
let redis;
const made = { users: [], drivers: [], rides: [] };
const realConsole = { ...console };
const PICKUP = { lat: 6.6, lng: 3.35 };
// A point this many metres north of the pickup (1 degree of latitude is about 111,195 m).
const north = (m) => ({ lat: PICKUP.lat + m / 111_195, lng: PICKUP.lng });

test.before(async () => { redis = new RedisClient(process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15'); await redis.connect(); });
test.beforeEach(() => { console.log = console.info = console.warn = console.error = () => {}; process.env.FACE_CHECK = 'off'; delete process.env.GEO_CHECK; });
test.afterEach(() => { Object.assign(console, realConsole); delete process.env.GEO_CHECK; });
test.after(async () => {
  await prisma.geoCheck.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
  await redis.disconnect().catch(() => {});
});

async function user(role) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:geo:${id}`, role, name: `Geo ${role}` } });
  made.users.push(id);
  return id;
}
async function driver(position) {
  const userId = await user('DRIVER');
  // The stream is the driver's newest location point (its own recordedAt); lastSeenAt is always fresh here, as a pong makes it.
  const d = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status: 'ON_RIDE', vehicleModel: 'Corolla', vehiclePlate: 'GEO1', lastSeenAt: new Date(), ...(position ? { lat: position.lat, lng: position.lng } : {}) } });
  made.drivers.push(d.id);
  if (position) await prisma.driverLocationPoint.create({ data: { driverId: d.id, lat: position.lat, lng: position.lng, recordedAt: position.at ?? new Date() } });
  return { id: d.id, userId, auth: { userId, driverId: d.id, role: 'DRIVER' } };
}
async function booked(d, extra = {}) {
  const riderId = await user('RIDER');
  const r = await prisma.ride.create({
    data: { riderId, driverId: d.id, status: 'DRIVER_ASSIGNED', pickupLat: PICKUP.lat, pickupLng: PICKUP.lng, pickupAddress: 'Opebi', destLat: 6.5, destLng: 3.36, destAddress: 'Surulere', fareEstimateNgn: 5000, riderOfferNgn: 5000, agreedFareNgn: 5000, matchedAt: new Date(), ...extra },
  });
  made.rides.push(r.id);
  return r;
}
const publisher = () => { const p = { events: [], publishRideEvent: async (e) => { p.events.push(e); } }; return p; };
const arrive = async (d, r, fields, pub = publisher(), { keepDedupe = false } = {}) => {
  if (!keepDedupe) await redis.send('DEL', `geo:tap:${r.id}:${d.id}:arrive`);
  const out = await handleRideMessage('ride:arrived', { rideId: r.id, ...fields }, d.auth, pub, {}, redis);
  await geoChecksIdle();
  return { out, pub };
};
const rows = (r) => prisma.geoCheck.findMany({ where: { rideId: r.id }, orderBy: { createdAt: 'asc' } });
const fix = (at, extra = {}) => ({ lat: at.lat, lng: at.lng, accuracyM: 8, fixAt: new Date().toISOString(), mocked: false, ...extra });

test('near: a fix at the pickup is recorded near, with the distance and the radius', async () => {
  const d = await driver(); const r = await booked(d);
  const { out, pub } = await arrive(d, r, fix(north(40)));
  assert.equal(out.type, 'ride:arrived:ack');
  assert.equal(pub.events[0].eventType, 'RIDE_ARRIVED');
  const [row] = await rows(r);
  assert.equal(row.result, 'near'); assert.equal(row.kind, 'arrive');
  assert.ok(Math.abs(row.distanceM - 40) <= 2, `distance ${row.distanceM}`);
  assert.equal(row.radiusM, 108); assert.equal(row.driverId, d.id);
});

test('far: past 100 m plus the accuracy (at most 30), still arrives, rider told; the app\'s own far flag is not trusted', async () => {
  const d = await driver(); const r = await booked(d);
  const { pub } = await arrive(d, r, fix(north(300), { far: true }));
  assert.equal(pub.events.length, 1, 'arrival goes on');
  // 125 m with accuracy 8: past 108. With accuracy 80 the radius is 100 + 30 = 130, so 125 m is near.
  await arrive(d, r, fix(north(125), { accuracyM: 8, far: false }));
  await arrive(d, r, fix(north(125), { accuracyM: 80 }));
  const got = await rows(r);
  assert.deepEqual(got.map((x) => x.result), ['far', 'far', 'near']);
  assert.equal(got[2].radiusM, 130, 'accuracy adds at most 30 m');
  assert.equal(got[0].appFar, true); assert.equal(got[1].appFar, false, 'what the app said is kept, the verdict is ours');
});

test('the app saying it warned the driver changes nothing: near stays near, the verdict is the server\'s own', async () => {
  const d = await driver(); const r = await booked(d);
  await arrive(d, r, fix(north(20), { far: true }));
  assert.equal((await rows(r))[0].result, 'near');
});

test('fake: the phone says mocked; recorded fake, nothing refused', async () => {
  const d = await driver(); const r = await booked(d);
  const { pub } = await arrive(d, r, fix(north(10), { mocked: true }));
  assert.equal(pub.events.length, 1);
  const [row] = await rows(r);
  assert.equal(row.result, 'fake'); assert.equal(row.mocked, true);
});

test('mismatch: a fix over 300 m from the newest location point (under 60 s old) is recorded mismatch; an old point is ignored', async () => {
  const fresh = await driver({ ...north(2_500) }); const r1 = await booked(fresh);
  const { pub } = await arrive(fresh, r1, fix(north(20)));
  assert.equal(pub.events.length, 1);
  const [m] = await rows(r1);
  assert.equal(m.result, 'mismatch'); assert.ok(m.streamDistanceM > 2_000);

  const stale = await driver({ ...north(2_500), at: new Date(Date.now() - 5 * 60_000) }); const r2 = await booked(stale);
  await arrive(stale, r2, fix(north(20)));
  assert.equal((await rows(r2))[0].result, 'near', 'a stream position five minutes old says nothing');

  const agree = await driver({ ...north(250) }); const r3 = await booked(agree);
  await arrive(agree, r3, fix(north(20)));
  assert.equal((await rows(r3))[0].result, 'near', 'under 300 m apart (230 m) is fine');
  const apart = await driver({ ...north(400) }); const r4 = await booked(apart);
  await arrive(apart, r4, fix(north(20)));
  assert.equal((await rows(r4))[0].result, 'mismatch', '380 m apart is over 300');
});

test('mismatch uses the point\'s own age: lastSeenAt fresh (a pong) but the newest point 5 minutes old is not a mismatch', async () => {
  const d = await driver({ ...north(2_500), at: new Date(Date.now() - 5 * 60_000) });
  assert.ok((await prisma.driver.findUnique({ where: { id: d.id } })).lastSeenAt > new Date(Date.now() - 60_000), 'lastSeenAt is fresh');
  const r = await booked(d);
  await arrive(d, r, fix(north(20)));
  const [row] = await rows(r);
  assert.equal(row.result, 'near'); assert.equal(row.streamDistanceM, null);
});

test('a fix whose coordinates equal the pickup pin exactly is fake; 1 m away (not equal) is near', async () => {
  const d = await driver(); const r = await booked(d);
  await arrive(d, r, fix(PICKUP));
  await arrive(d, r, fix(north(1)));
  assert.deepEqual((await rows(r)).map((x) => x.result), ['fake', 'near']);
});

test('fixAt must be believable: 5 or 20 minutes old is stale, in the future by a minute is nofix; no time given is allowed', async () => {
  const d = await driver(); const r = await booked(d);
  const at = (ms) => new Date(Date.now() + ms).toISOString();
  await arrive(d, r, fix(north(40), { fixAt: at(-5 * 60_000) }));
  await arrive(d, r, fix(north(40), { fixAt: at(60_000) }));
  await arrive(d, r, fix(north(40), { fixAt: at(-20 * 60_000) }));
  await arrive(d, r, fix(north(40), { fixAt: at(10_000) }));
  await arrive(d, r, { lat: north(40).lat, lng: north(40).lng, accuracyM: 5 });
  const got = await rows(r);
  // Over 60 s old is stale (5 and 20 minutes); a time in the future is not believable (nofix); no time given is allowed.
  assert.deepEqual(got.map((x) => x.result), ['stale', 'nofix', 'stale', 'near', 'near']);
  assert.equal(got[1].distanceM, null);
});

test('accuracy is clamped to 0..5000; 0,0 and non-finite positions are nofix', async () => {
  const d = await driver(); const r = await booked(d);
  await arrive(d, r, fix(north(40), { accuracyM: 90_000 }));
  await arrive(d, r, { lat: 0, lng: 0, accuracyM: 5 });
  await arrive(d, r, { lat: Infinity, lng: 3.3, accuracyM: 5 });
  await arrive(d, r, { lat: NaN, lng: NaN });
  const got = await rows(r);
  assert.equal(got[0].accuracyM, 5_000); assert.equal(got[0].radiusM, 130);
  assert.deepEqual(got.slice(1).map((x) => x.result), ['nofix', 'nofix', 'nofix']);
});

test('only a live ride is recorded: a finished or cancelled one is not', async () => {
  const d = await driver();
  const live = await booked(d, { status: 'DRIVER_EN_ROUTE' });
  const done = await booked(d, { status: 'COMPLETED' });
  const cancelled = await booked(d, { status: 'CANCELLED' });
  await arrive(d, live, fix(north(10))).catch(() => {});
  for (const r of [done, cancelled]) { noteGeoCheck('arrive', r, d.id, fix(north(10)), redis); }
  await geoChecksIdle();
  assert.equal((await rows(live)).length, 1);
  assert.equal((await rows(done)).length, 0); assert.equal((await rows(cancelled)).length, 0);
});

test('the same tap twice in 10 seconds is one row (Redis SET NX); with Redis down it is still recorded', async () => {
  const d = await driver(); const r = await booked(d);
  await arrive(d, r, fix(north(10)));
  await arrive(d, r, fix(north(10)), publisher(), { keepDedupe: true });
  assert.equal((await rows(r)).length, 1);
  const down = { setIfNotExists: () => Promise.reject(new Error('Redis client is not connected')) };
  noteGeoCheck('arrive', r, d.id, fix(north(10)), down); await geoChecksIdle();
  assert.equal((await rows(r)).length, 2, 'Redis down: recorded anyway');
});

test('at most 50 rows are kept for a ride', async () => {
  const d = await driver(); const r = await booked(d);
  await prisma.geoCheck.createMany({ data: Array.from({ length: 50 }, () => ({ rideId: r.id, driverId: d.id, kind: 'arrive', result: 'near', radiusM: 100, pickupLat: 6.6, pickupLng: 3.35 })) });
  await arrive(d, r, fix(north(10)));
  assert.equal((await rows(r)).length, 50);
});

test('nofix: the app sent fields but no usable position; oldapp: it sent none at all', async () => {
  const d = await driver(); const r = await booked(d);
  await arrive(d, r, { mocked: false, far: false });
  await arrive(d, r, { lat: 'x', lng: null, accuracyM: 5 });
  await arrive(d, r, { lat: 123, lng: 3.3 });
  await arrive(d, r, {});
  const got = await rows(r);
  assert.deepEqual(got.map((x) => x.result), ['nofix', 'nofix', 'nofix', 'oldapp']);
  assert.equal(got[3].distanceM, null);
});

test('start trip: the same record, kind start; a far start still starts', async () => {
  const d = await driver(); const r = await booked(d, { status: 'ARRIVED' });
  const pub = publisher();
  const out = await handleRideMessage('ride:start', { rideId: r.id, riderId: r.riderId, lockedFareNgn: 5000, ...fix(north(900), { far: true }) }, d.auth, pub, {}, redis);
  await geoChecksIdle();
  assert.equal(out.type, 'ride:start:accepted');
  assert.equal(pub.events[0].eventType, 'RIDE_STARTED');
  const [row] = await rows(r);
  assert.equal(row.kind, 'start'); assert.equal(row.result, 'far');
  // An old app starting a trip is still allowed and recorded.
  const r2 = await booked(d, { status: 'ARRIVED' });
  await handleRideMessage('ride:start', { rideId: r2.id, riderId: r2.riderId, lockedFareNgn: 5000 }, d.auth, publisher(), {}, redis);
  await geoChecksIdle();
  assert.equal((await rows(r2))[0].result, 'oldapp');
});

test('a group seat is judged against that seat\'s own pickup', async () => {
  const d = await driver();
  const seat = await booked(d, { groupRole: 'SEAT', pickupLat: 6.61, pickupLng: 3.36 });
  await arrive(d, seat, { lat: 6.61, lng: 3.36 + 0.0003, accuracyM: 5 });
  const [row] = await rows(seat);
  assert.equal(row.result, 'near'); assert.equal(row.pickupLat, 6.61);
  // The trip's own pickup (6.6, 3.35) is over a kilometre away: against it this would be far.
  assert.ok(judgeTap({ lat: 6.61, lng: 3.36 }, PICKUP, null).distanceM > 1_000);
});

test('GEO_CHECK=off records nothing and the arrival is as before', async () => {
  process.env.GEO_CHECK = 'off';
  const d = await driver(); const r = await booked(d);
  const { pub } = await arrive(d, r, fix(north(500)));
  assert.equal(pub.events.length, 1);
  assert.equal((await rows(r)).length, 0);
});

test('the arrival is published, and the tap acked, when the database write fails', async () => {
  const d = await driver(); const r = await booked(d);
  const { prisma: gatewayPrisma } = require('../packages/db/dist/index.js');
  const real = gatewayPrisma.geoCheck.create;
  let warned = 0;
  gatewayPrisma.geoCheck.create = async () => { throw new Error('db down'); };
  console.warn = () => { warned += 1; };
  try {
    const { out, pub } = await arrive(d, r, fix(north(10)));
    assert.equal(out.type, 'ride:arrived:ack');
    assert.equal(pub.events[0].eventType, 'RIDE_ARRIVED');
    assert.equal(warned, 1, 'one warning');
  } finally { gatewayPrisma.geoCheck.create = real; }
  assert.equal((await rows(r)).length, 0);
});

test('the recording does not hold the tap up', async () => {
  const d = await driver(); const r = await booked(d);
  const { prisma: gatewayPrisma } = require('../packages/db/dist/index.js');
  const real = gatewayPrisma.geoCheck.create;
  gatewayPrisma.geoCheck.create = () => new Promise((resolve) => setTimeout(() => resolve({}), 1_500));
  try {
    const started = Date.now();
    await handleRideMessage('ride:arrived', { rideId: r.id, ...fix(north(10)) }, d.auth, publisher(), {}, redis);
    assert.ok(Date.now() - started < 1_000, 'did not wait for the write');
    await geoChecksIdle();
  } finally { gatewayPrisma.geoCheck.create = real; }
});

test('radius rule: 100 m plus the accuracy, the accuracy counted to 30 at most', () => {
  assert.equal(geoRadiusM(null), 100); assert.equal(geoRadiusM(12), 112); assert.equal(geoRadiusM(500), 130); assert.equal(geoRadiusM(-5), 100);
});

async function serve(deps) {
  const server = http.createServer(async (req, res) => { const url = new URL(req.url, 'http://x'); if (!(await handleAdminGeoChecksRoute(req, res, deps, url))) { res.statusCode = 404; res.end('{}'); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const get = (path, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers }).then(async (x) => ({ status: x.status, body: await x.json().catch(() => null) }));
  return { get, close: () => new Promise((r) => server.close(r)) };
}

test('admin reads: the ride\'s checks and the driver\'s counts, behind the admin door', async () => {
  const d = await driver(); const r = await booked(d);
  await arrive(d, r, fix(north(10)));
  await arrive(d, r, fix(north(400)));
  await arrive(d, r, fix(north(10), { mocked: true }));
  await prisma.geoCheck.create({ data: { rideId: r.id, driverId: d.id, kind: 'arrive', result: 'far', radiusM: 100, pickupLat: 6.6, pickupLng: 3.35, createdAt: new Date(Date.now() - 60 * 86_400_000) } });
  await arrive(d, r, fix(north(10), { fixAgeMs: 90_000 })); await arrive(d, r, fix(north(10), { accuracyM: 300 }));
  const s = await serve({ jwtSecret: 'x'.repeat(40), adminApiKey: 'geo-test-admin-key' });
  try {
    const counted = (await s.get(`/admin/drivers/${d.id}/geo-checks`, { 'x-admin-key': 'geo-test-admin-key' })).body.last30Days;
    assert.equal(counted.stale, 1); assert.equal(counted.coarse, 1);
    assert.equal(counted.near + counted.far + counted.fake + counted.mismatch + counted.nofix + counted.oldapp + counted.stale + counted.coarse, counted.total, 'the buckets add up');
    assert.equal((await s.get(`/admin/rides/${r.id}/geo-checks`)).status, 401);
    assert.equal((await s.get(`/admin/drivers/${d.id}/geo-checks`)).status, 401);
    const key = { 'x-admin-key': 'geo-test-admin-key' };
    const ride = await s.get(`/admin/rides/${r.id}/geo-checks`, key);
    assert.equal(ride.status, 200);
    assert.equal(ride.body.checks.length, 6);
    assert.deepEqual(Object.keys(ride.body.checks[0]).sort(), ['accuracyM', 'appFar', 'at', 'distanceM', 'fixAt', 'kind', 'lat', 'lng', 'mocked', 'radiusM', 'result', 'streamDistanceM'].sort());
    assert.deepEqual(ride.body.checks.map((c) => c.result).sort(), ['coarse', 'fake', 'far', 'far', 'near', 'stale']);
    assert.ok(ride.body.checks[0].at <= ride.body.checks[3].at, 'oldest first');
    const drv = await s.get(`/admin/drivers/${d.id}/geo-checks`, key);
    assert.equal(drv.body.total, 6); assert.equal(drv.body.far, 2); assert.equal(drv.body.fake, 1); assert.equal(drv.body.mismatch, 0);
    assert.equal(drv.body.last30Days.total, 5); assert.equal(drv.body.last30Days.far, 1); assert.equal(drv.body.last30Days.near, 1);
    assert.equal((await s.get(`/admin/rides/${randomUUID()}/geo-checks`, key)).body.checks.length, 0);
    assert.equal((await s.get('/admin/rides/%E0%A4%A/geo-checks', key)).status, 400, 'a malformed id is a 400');
  } finally { await s.close(); }
});

test('admin read: the newest 200 are shown, oldest first', async () => {
  const d = await driver(); const r = await booked(d);
  const base = Date.now() - 10_000_000;
  await prisma.geoCheck.createMany({ data: Array.from({ length: 205 }, (_, i) => ({ rideId: r.id, driverId: d.id, kind: 'arrive', result: 'near', distanceM: i, radiusM: 100, pickupLat: 6.6, pickupLng: 3.35, createdAt: new Date(base + i * 1000) })) });
  const s = await serve({ jwtSecret: 'x'.repeat(40), adminApiKey: 'geo-test-admin-key' });
  try {
    const { body } = await s.get(`/admin/rides/${r.id}/geo-checks`, { 'x-admin-key': 'geo-test-admin-key' });
    assert.equal(body.checks.length, 200);
    assert.equal(body.checks[0].distanceM, 5); assert.equal(body.checks[199].distanceM, 204);
  } finally { await s.close(); }
});

test('geo.none (denied, off, timeout, error) is nofix, not oldapp; a message with no geo at all is still oldapp', async () => {
  const d = await driver(); const r = await booked(d);
  for (const why of ['denied', 'off', 'timeout', 'error']) await arrive(d, r, { geo: { none: why } });
  await arrive(d, r, {});
  await arrive(d, r, { geo: { none: 'whatever' } }); // not one of the four: counts as not sent
  assert.deepEqual((await rows(r)).map((x) => x.result), ['nofix', 'nofix', 'nofix', 'nofix', 'oldapp', 'oldapp']);
  assert.equal((await rows(r))[0].distanceM, null);
});

test('fixAgeMs, the phone\'s own word, judges the age: over 60 s is stale; a fixAt that looks off beside it is ignored, the distance and near/far kept', async () => {
  const d = await driver(); const r = await booked(d);
  const off = new Date(Date.now() - 3 * 3_600_000).toISOString(); // a phone clock three hours behind
  await arrive(d, r, fix(north(40), { fixAt: off, fixAgeMs: 2_000 }));
  await arrive(d, r, fix(north(300), { fixAt: new Date(Date.now() + 3_600_000).toISOString(), fixAgeMs: 500 }));
  await arrive(d, r, fix(north(40), { fixAgeMs: 11 * 60_000 }));
  await arrive(d, r, fix(north(40), { fixAt: off })); // no fixAgeMs: fixAt is used, as before
  const got = await rows(r);
  assert.deepEqual(got.map((x) => x.result), ['near', 'far', 'stale', 'stale']);
  assert.ok(Math.abs(got[0].distanceM - 40) <= 2); assert.equal(got[2].distanceM, null);
});

test('a fixAgeMs far too big to be a date (1e16) still records exactly one stale row, with no fixAt', async () => {
  const d = await driver(); const r = await booked(d);
  await arrive(d, r, fix(north(40), { fixAgeMs: 1e16 }));
  const got = await rows(r);
  assert.equal(got.length, 1); assert.equal(got[0].result, 'stale'); assert.equal(got[0].fixAt, null);
});

test('mismatch grows with the point\'s age: 300 m + 25 m/s of its age', async () => {
  // A point 50 s old may be 300 + 1250 = 1550 m from the fix; 1200 m is fine, 2000 m is not.
  const ok = await driver({ ...north(1_200), at: new Date(Date.now() - 50_000) }); const r1 = await booked(ok);
  await arrive(ok, r1, fix(north(0 + 5)));
  assert.equal((await rows(r1))[0].result, 'near');
  const bad = await driver({ ...north(2_000), at: new Date(Date.now() - 50_000) }); const r2 = await booked(bad);
  await arrive(bad, r2, fix(north(5)));
  assert.equal((await rows(r2))[0].result, 'mismatch');
  // Fresh point: back to 300 m.
  const fresh = await driver({ ...north(700) }); const r3 = await booked(fresh);
  await arrive(fresh, r3, fix(north(5)));
  assert.equal((await rows(r3))[0].result, 'mismatch');
});

test('arrived and start on a cancelled or completed ride are refused, nothing published, nothing recorded; a live ride goes on as before', async () => {
  const d = await driver();
  for (const status of ['CANCELLED', 'COMPLETED', 'DISPUTED']) {
    const r = await booked(d, { status });
    const pub = publisher();
    await assert.rejects(handleRideMessage('ride:arrived', { rideId: r.id, ...fix(north(10)) }, d.auth, pub, {}, redis), (e) => /already ended/.test(e.message) && e.code === 'RIDE_ENDED' && e.details.rideId === r.id && !('rideId' in e));
    await assert.rejects(handleRideMessage('ride:start', { rideId: r.id, riderId: r.riderId, lockedFareNgn: 5000, ...fix(north(10)) }, d.auth, pub, {}, redis), /already ended/);
    await geoChecksIdle();
    assert.equal(pub.events.length, 0, `${status}: the rider is not told`);
    assert.equal((await rows(r)).length, 0);
  }
  for (const status of ['DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED']) {
    const r = await booked(d, { status });
    const { out, pub } = await arrive(d, r, fix(north(10)));
    assert.equal(out.type, 'ride:arrived:ack'); assert.equal(pub.events[0].eventType, 'RIDE_ARRIVED');
  }
});

test('Redis that never answers: the tap returns at once and the row still lands after about 500 ms', async () => {
  const d = await driver(); const r = await booked(d);
  const hung = { setIfNotExists: () => new Promise(() => {}), send: () => new Promise(() => {}) };
  const started = Date.now();
  const out = await handleRideMessage('ride:arrived', { rideId: r.id, ...fix(north(10)) }, d.auth, publisher(), {}, hung);
  assert.equal(out.type, 'ride:arrived:ack');
  assert.ok(Date.now() - started < 400, 'the tap did not wait');
  assert.equal((await rows(r)).length, 0, 'not yet');
  await geoChecksIdle();
  const waited = Date.now() - started;
  assert.ok(waited >= 450 && waited < 2_000, `waited ${waited}`);
  assert.equal((await rows(r)).length, 1);
});

test('fixAgeMs: fixAt is stored as now minus the age; the mismatch allowance follows the gap between the fix time and the point time', async () => {
  const d = await driver({ ...north(1_000), at: new Date(Date.now() - 5_000) }); const r = await booked(d);
  const before = Date.now();
  await arrive(d, r, fix(north(5), { fixAt: new Date(Date.now() + 3_600_000).toISOString(), fixAgeMs: 40_000 }));
  const [row] = await rows(r);
  // Fix 40 s old, point 5 s old: 35 s apart, 300 + 25 x 35 = 1175 m allowed; 995 m apart is fine.
  assert.equal(row.result, 'near');
  assert.ok(Math.abs(row.fixAt.getTime() - (before - 40_000)) < 3_000, 'fixAt = now - fixAgeMs, not the phone\'s fixAt');
  // The same gap with a fix taken right now is only 5 s from the point: 425 m allowed, so a 995 m gap is a mismatch.
  const d2 = await driver({ ...north(1_000), at: new Date(Date.now() - 5_000) }); const r2 = await booked(d2);
  await arrive(d2, r2, fix(north(5), { fixAgeMs: 0 }));
  assert.equal((await rows(r2))[0].result, 'mismatch');
});

test('a fix over 60 s old is stale, with its age kept; 30 s old is still used', async () => {
  const d = await driver(); const r = await booked(d);
  const before = Date.now();
  await arrive(d, r, fix(north(10), { fixAgeMs: 90_000 }));
  await arrive(d, r, fix(north(10), { fixAgeMs: 30_000 }));
  const got = await rows(r);
  assert.deepEqual(got.map((x) => x.result), ['stale', 'near']);
  assert.equal(got[0].distanceM, null);
  assert.ok(Math.abs(got[0].fixAt.getTime() - (before - 90_000)) < 3_000, 'the age is kept in fixAt');
  assert.ok(got[0].lat !== null);
});

test('mismatch uses the Redis presence position (its own time) when the stream has nothing', async () => {
  const d = await driver(); const r = await booked(d);
  driverPresence.configure((...a) => redis.send(...a));
  try {
    await driverPresence.noteLocation(d.id, north(2_500).lat, north(2_500).lng);
    await arrive(d, r, fix(north(20)));
    const [row] = await rows(r);
    assert.equal(row.result, 'mismatch'); assert.ok(row.streamDistanceM > 2_000);
    // A position written 4 minutes ago still counts, with a wide allowance (300 m + 25 m/s x 240 s = 6300 m).
    await driverPresence.noteLocation(d.id, north(2_500).lat, north(2_500).lng, Date.now() - 4 * 60_000);
    await arrive(d, r, fix(north(20)));
    assert.equal((await rows(r))[1].result, 'near');
  } finally { await driverPresence.remove(d.id); driverPresence.configure(null); }
});

test('presence newer than a stream point wins; Redis presence down or hung never blocks or throws the recording', async () => {
  const d = await driver({ ...north(2_500), at: new Date(Date.now() - 60_000) }); const r = await booked(d);
  driverPresence.configure((...a) => redis.send(...a));
  try {
    await driverPresence.noteLocation(d.id, north(30).lat, north(30).lng); // now, near the fix
    await arrive(d, r, fix(north(20)));
    assert.equal((await rows(r))[0].result, 'near', 'the fresher presence point agrees; the older stream point is not used');
  } finally { await driverPresence.remove(d.id); }
  driverPresence.configure(() => Promise.reject(new Error('redis down')));
  await arrive(d, r, fix(north(20)));
  driverPresence.configure(() => new Promise(() => {}));
  const started = Date.now();
  await arrive(d, r, fix(north(20)));
  driverPresence.configure(null);
  assert.ok(Date.now() - started < 2_500);
  assert.equal((await rows(r)).length, 3, 'all three recorded');
});

test('a fix with accuracy over 150 m is never near: coarse, accuracy kept', async () => {
  const d = await driver(); const r = await booked(d);
  await arrive(d, r, fix(north(10), { accuracyM: 200 }));
  await arrive(d, r, fix(north(10), { accuracyM: 150 }));
  await arrive(d, r, fix(PICKUP, { accuracyM: 200 }));
  const got = await rows(r);
  assert.deepEqual(got.map((x) => x.result), ['coarse', 'near', 'fake']); // the pin's own coordinates are fake even when coarse
  assert.equal(got[0].accuracyM, 200);
});

test('fixAt is stored only when within a day of now', async () => {
  const d = await driver(); const r = await booked(d);
  await arrive(d, r, fix(north(10), { fixAt: new Date(Date.now() + 3 * 86_400_000).toISOString() }));
  await arrive(d, r, fix(north(10), { fixAt: new Date(Date.now() - 3 * 86_400_000).toISOString() }));
  await arrive(d, r, fix(north(10), { fixAgeMs: 2 * 86_400_000 }));
  const got = await rows(r);
  assert.deepEqual(got.map((x) => x.fixAt), [null, null, null]);
});

test('the dedupe key is freed when the write fails, so the next tap is recorded', async () => {
  const d = await driver(); const r = await booked(d);
  const { prisma: gatewayPrisma } = require('../packages/db/dist/index.js');
  const real = gatewayPrisma.geoCheck.create;
  gatewayPrisma.geoCheck.create = async () => { throw new Error('db down'); };
  try { await arrive(d, r, fix(north(10))); } finally { gatewayPrisma.geoCheck.create = real; }
  assert.equal(await redis.get(`geo:tap:${r.id}:${d.id}:arrive`), null, 'key freed');
  await arrive(d, r, fix(north(10)), publisher(), { keepDedupe: true });
  assert.equal((await rows(r)).length, 1, 'the retry was recorded');
});

test('rows are capped per kind: 25 arrive rows do not stop a start row, and the 26th arrive is dropped', async () => {
  const d = await driver(); const r = await booked(d, { status: 'ARRIVED' });
  await prisma.geoCheck.createMany({ data: Array.from({ length: 25 }, () => ({ rideId: r.id, driverId: d.id, kind: 'arrive', result: 'near', radiusM: 100, pickupLat: 6.6, pickupLng: 3.35 })) });
  await arrive(d, r, fix(north(10)));
  noteGeoCheck('start', r, d.id, fix(north(10)), redis); await geoChecksIdle();
  const got = await rows(r);
  assert.equal(got.filter((x) => x.kind === 'arrive').length, 25);
  assert.equal(got.filter((x) => x.kind === 'start').length, 1);
});

test('the not-recorded warning carries the error code or name, never its message (it can hold lat/lng)', async () => {
  const d = await driver(); const r = await booked(d);
  const { prisma: gatewayPrisma } = require('../packages/db/dist/index.js');
  const real = gatewayPrisma.geoCheck.create;
  const logged = [];
  console.warn = (...a) => logged.push(JSON.stringify(a));
  gatewayPrisma.geoCheck.create = async () => { throw Object.assign(new Error('bad row lat 6.5123 lng 3.3456'), { code: 'P2002' }); };
  try { await arrive(d, r, fix(north(10))); } finally { gatewayPrisma.geoCheck.create = real; }
  const text = logged.join(' ');
  assert.match(text, /P2002/); assert.doesNotMatch(text, /6\.5123|3\.3456|bad row/);
});
