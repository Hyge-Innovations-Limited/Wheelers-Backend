// Regression: payload shapes sent by every past app version for ride:start, ride:end, ride:cancel and feedback:submit
// are still accepted after payload identities were replaced by the ride row.
//   set +H && node scripts/run-with-env.cjs node --test --test-force-exit tests/regression/old-app-ownership-payloads.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { RedisClient } = require('../../apps/api-gateway/dist/redis/client.js');
const { handleRideMessage } = require('../../apps/api-gateway/dist/websocket/handlers/ride.handler.js');

const prisma = new PrismaClient();
let redis;
const made = { users: [], drivers: [], rides: [] };
const realConsole = { ...console };
test.before(async () => { redis = new RedisClient(process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15'); await redis.connect(); });
test.beforeEach(() => { console.log = console.info = console.warn = console.error = () => {}; process.env.FACE_CHECK = 'off'; });
test.afterEach(() => { Object.assign(console, realConsole); });
test.after(async () => {
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
  await redis.disconnect().catch(() => {});
});

async function user(role) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:rspoof:${id}`, role, name: `RS ${role}` } });
  made.users.push(id);
  return id;
}
async function driver() {
  const userId = await user('DRIVER');
  const d = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status: 'ON_RIDE', vehicleModel: 'Corolla', vehiclePlate: 'RS1', lastSeenAt: new Date() } });
  made.drivers.push(d.id);
  return { id: d.id, userId, auth: { userId, driverId: d.id, role: 'DRIVER' } };
}
async function rideOf(riderId, d, status, extra = {}) {
  const r = await prisma.ride.create({
    data: { riderId, driverId: d?.id ?? null, status, pickupLat: 6.6, pickupLng: 3.35, pickupAddress: 'Opebi', destLat: 6.5, destLng: 3.36, destAddress: 'Surulere', fareEstimateNgn: 5000, riderOfferNgn: 5000, agreedFareNgn: 5000, ...extra },
  });
  made.rides.push(r.id);
  return r;
}
const publisher = () => { const p = { events: [], publishRideEvent: async (e) => { p.events.push(e); }, publishComplianceEvent: async (e) => { p.events.push(e); } }; return p; };
const send = (type, payload, auth, pub) => handleRideMessage(type, payload, auth, pub, {}, redis);


// ---- oldest driver app (33aa9ff): ride:start / ride:end with riderId '' and driverId '' -----------------------------
test('oldest driver app: ride:start with riderId "" and driverId "" is not refused and goes out for the ride\'s rider', async () => {
  const d = await driver(); const real = await user('RIDER');
  const r = await rideOf(real, d, 'ARRIVED');
  const pub = publisher();
  const out = await send('ride:start', { rideId: r.id, riderId: '', driverId: '', lockedFareNgn: 5000 }, d.auth, pub);
  assert.equal(out.type, 'ride:start:accepted');
  assert.equal(pub.events[0].riderId, real);
  assert.equal(pub.events[0].driverId, d.id);
});

test('oldest driver app: ride:end with riderId "" and no fareNgn goes out for the ride\'s rider', async () => {
  const d = await driver(); const real = await user('RIDER');
  const r = await rideOf(real, d, 'IN_PROGRESS');
  const pub = publisher();
  const out = await send('ride:end', { rideId: r.id, riderId: '', driverId: '', endedBy: 'both_confirmed' }, d.auth, pub);
  assert.equal(out.type, 'ride:end:accepted');
  assert.equal(pub.events[0].riderId, real);
});

// ---- oldest rider app (892d4c0): ride:cancel with wallets, stage, reason ------------------------------------------
test('oldest rider app: ride:cancel with driverWallet, riderWallet, cancelStage and reason on a booked ride is accepted for the ride\'s driver', async () => {
  const d = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, d, 'DRIVER_ASSIGNED');
  const pub = publisher();
  const out = await send('ride:cancel', { rideId: r.id, driverId: d.id, driverWallet: '0xabc', riderWallet: '0xdef', cancelStage: 'AFTER_MATCH', reason: 'Changed my mind' }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(out.type, 'ride:cancel:accepted');
  assert.equal(pub.events[0].driverId, d.id);
});

test('rider cancel before a match with an old payload naming a driver id: accepted, no driver named on a ride with no driver', async () => {
  const rider = await user('RIDER'); const other = await driver();
  const r = await rideOf(rider, null, 'MATCHING');
  const pub = publisher();
  const out = await send('ride:cancel', { rideId: r.id, driverId: other.id, cancelStage: 'BEFORE_MATCH', reason: 'x' }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(out.type, 'ride:cancel:accepted');
  assert.notEqual(pub.events[0].driverId, other.id);
});

// ---- driver app cancel (86ffa4d): { rideId, reason? } only, assigned driver ---------------------------------------
test('driver app: ride:cancel with only rideId (no driverId in payload) names the signed-in driver', async () => {
  const d = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, d, 'DRIVER_ASSIGNED');
  const pub = publisher();
  const out = await send('ride:cancel', { rideId: r.id }, d.auth, pub);
  assert.equal(out.type, 'ride:cancel:accepted');
  assert.equal(pub.events[0].driverId, d.id);
});

// ---- ratings: stored roles are lowercase and match the signed-in party ------------------------------------------
test('driver rating (reviewerRole "DRIVER", first driver app 960f2a4) is published as lowercase driver; rider rating as lowercase rider', async () => {
  const d = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, d, 'COMPLETED');
  const pub = publisher();
  await send('feedback:submit', { rideId: r.id, revieweeId: rider, rating: 5, reviewerRole: 'DRIVER' }, d.auth, pub);
  await send('feedback:submit', { feedbackId: randomUUID(), rideId: r.id, reviewerRole: 'rider', revieweeId: d.userId, rating: 4 }, { userId: rider, role: 'RIDER' }, pub);
  assert.deepEqual(pub.events.map((e) => [e.reviewerRole, e.revieweeId]), [['driver', rider], ['rider', d.userId]]);
});
