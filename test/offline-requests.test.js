// Offline drivers see requests to look at, and where they are is kept while the app is open (Timi, 25 Dec 2026:
// "they should see it regardless if offline but not be able to act"; "track drivers even if they're not online, so
// I can put them to a request").
//
// Real Postgres.
//
//   npm run build
//   node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/offline-requests.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { PrismaClient } = require('@prisma/client');

const { openRequestsForOffline } = require('../apps/api-gateway/dist/rides/scheduled-listing.js');
const { handlePostOfflineRequestsRoute } = require('../apps/api-gateway/dist/http/driver.route.js');
const { resolvePosition } = require('../apps/api-gateway/dist/http/live-map.route.js');
const { createLocalAccessToken } = require('../apps/api-gateway/dist/auth/local.js');

const prisma = new PrismaClient();
const made = { users: [], rides: [], drivers: [] };
const realConsole = { ...console };
test.beforeEach(() => { console.log = console.info = console.warn = console.error = () => {}; process.env.SCHEDULED_BOOK_AHEAD = 'on'; });
test.afterEach(() => { Object.assign(console, realConsole); delete process.env.SCHEDULED_BOOK_AHEAD; });
test.after(async () => {
  await prisma.rideStop.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driverLocationPoint?.deleteMany?.({ where: { driverId: { in: made.drivers } } }).catch(() => {});
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.wallet.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

const MIN = 60_000;
// Far from any real test data, so these reads see only these rides.
const PICK = { lat: 10.1731, lng: 8.4986, address: 'Offline test pickup' };
const DROP = { lat: 10.1579, lng: 8.5951, address: 'Offline test drop' };
const SECRET = 'test-secret-offline-requests-0123456789abcdef';

async function user(role, name) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:offline:${id}`, role, name, phone: '+2348030000090' } });
  made.users.push(id);
  return id;
}
async function driver({ status = 'OFFLINE', kycStatus = 'APPROVED' } = {}) {
  const userId = await user('DRIVER', 'Tunde Bello');
  const d = await prisma.driver.create({ data: { userId, kycStatus, status, lat: 6.5, lng: 3.3, lastSeenAt: new Date(Date.now() - 3 * 86_400_000), vehicleModel: 'Corolla', vehiclePlate: 'KJA1' } });
  made.drivers.push(d.id);
  return { id: d.id, userId };
}
async function ride(riderId, extra = {}) {
  const r = await prisma.ride.create({
    data: { riderId, status: 'MATCHING', pickupLat: PICK.lat, pickupLng: PICK.lng, pickupAddress: PICK.address, destLat: DROP.lat, destLng: DROP.lng, destAddress: DROP.address, fareEstimateNgn: 5000, riderOfferNgn: 5500, distanceKm: 11, paymentMethod: 'WALLET', channel: 'APP', ...extra },
  });
  made.rides.push(r.id);
  return r;
}
async function post(userId, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.headers = { authorization: `Bearer ${createLocalAccessToken(userId, SECRET)}`, 'content-type': 'application/json' };
  let out = '';
  const res = { statusCode: 0, setHeader() {}, writeHead(code) { this.statusCode = code; return this; }, end(chunk) { out = String(chunk ?? ''); } };
  await handlePostOfflineRequestsRoute(req, res, { jwtSecret: SECRET });
  return { status: res.statusCode, body: out ? JSON.parse(out) : null };
}

test('an offline driver sees rides for now searching near and rides for later from anywhere, each to look at only', async () => {
  const riderId = await user('RIDER', 'Ada Obi');
  const near = await ride(riderId);
  const far = await ride(riderId, { pickupLat: PICK.lat + 0.3 });
  const stale = await ride(riderId);
  await prisma.$executeRaw`UPDATE "Ride" SET "updatedAt" = now() - interval '20 minutes', "createdAt" = now() - interval '20 minutes' WHERE id = ${stale.id}`;
  const booked = await ride(riderId, { status: 'DRIVER_ASSIGNED' });
  const later = await ride(riderId, { scheduledFor: new Date(Date.now() + 5 * 60 * MIN), pickupLat: PICK.lat + 0.5 });
  const point = { lat: PICK.lat + 0.01, lng: PICK.lng };
  const items = await openRequestsForOffline(point);
  const ids = items.map((x) => x.rideId);
  assert.ok(ids.includes(near.id), 'searching, 1 km away');
  assert.ok(ids.includes(later.id), 'a ride for later 55 km away');
  for (const gone of [far, stale, booked]) assert.equal(ids.includes(gone.id), false);
  assert.ok(items.every((x) => x.viewOnly === true));
  const card = items.find((x) => x.rideId === near.id);
  assert.equal(card.riderOfferNgn, 5500);
  assert.equal(card.riderName, 'Ada');
  assert.equal(card.scheduled, undefined, 'a ride for now is not marked scheduled');
  assert.ok(Date.parse(card.expiresAt) > Date.now(), 'its search clock');
  assert.equal(items.find((x) => x.rideId === later.id).scheduled, true);
  assert.equal((await openRequestsForOffline(point, riderId)).some((x) => x.rideId === near.id), false, "never the driver's own");
});

test('the route keeps where an offline driver is (never their matching position) and returns the requests', async () => {
  const riderId = await user('RIDER', 'Ada Obi');
  const r = await ride(riderId);
  const d = await driver();
  const { status, body } = await post(d.userId, { lat: PICK.lat + 0.01, lng: PICK.lng });
  assert.equal(status, 200);
  assert.ok(body.items.some((x) => x.rideId === r.id));
  const row = await prisma.driver.findUnique({ where: { id: d.id } });
  assert.equal(row.appOpenLat, PICK.lat + 0.01);
  assert.equal(row.appOpenLng, PICK.lng);
  assert.ok(row.appOpenSeenAt && Date.now() - row.appOpenSeenAt.getTime() < 60_000);
  assert.equal(row.lat, 6.5, 'matching position untouched');
  assert.ok(Date.now() - row.lastSeenAt.getTime() > 86_400_000, 'never looks online');
  assert.equal(row.standbyLat, null, 'not the alerts they did not agree to');
});

test('not approved: kept on the map, sees nothing; online: nothing kept; no fix: refused', async () => {
  const riderId = await user('RIDER', 'Ada Obi');
  await ride(riderId);
  const pending = await driver({ kycStatus: 'PENDING' });
  const a = await post(pending.userId, { lat: PICK.lat, lng: PICK.lng });
  assert.equal(a.status, 200);
  assert.deepEqual(a.body.items, []);
  assert.equal((await prisma.driver.findUnique({ where: { id: pending.id } })).appOpenLat, PICK.lat);
  const online = await driver({ status: 'ONLINE' });
  await post(online.userId, { lat: PICK.lat, lng: PICK.lng });
  assert.equal((await prisma.driver.findUnique({ where: { id: online.id } })).appOpenLat, null);
  assert.equal((await post(online.userId, { lat: 0, lng: 0 })).status, 400);
});

test('Live map: an offline driver shows where the app last was when that is newest; on shift the heartbeat wins', () => {
  const now = Date.now();
  const base = { lat: 6.5, lng: 3.3, lastSeenAt: new Date(now - 86_400_000), standbyEnabled: false, standbyLat: null, standbyLng: null, standbySeenAt: null };
  const app = { appOpenLat: 6.6, appOpenLng: 3.4, appOpenSeenAt: new Date(now - MIN) };
  const off = resolvePosition({ status: 'OFFLINE', ...base, ...app }, now);
  assert.deepEqual([off.presence, off.source, off.lat], ['offline', 'app', 6.6]);
  const older = resolvePosition({ status: 'OFFLINE', ...base, ...app, appOpenSeenAt: new Date(now - 2 * 86_400_000) }, now);
  assert.equal(older.source, 'online');
  const on = resolvePosition({ status: 'ONLINE', ...base, lastSeenAt: new Date(now - 10_000), ...app }, now);
  assert.deepEqual([on.presence, on.source], ['online', 'online']);
  assert.equal(resolvePosition({ status: 'OFFLINE', ...base }, now).source, 'online', 'no app fix: as before');
});
