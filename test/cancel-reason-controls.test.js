// A NUL in a cancel reason made Postgres refuse ride-service's status write: the row stayed DRIVER_ASSIGNED with the
// driver on it while the gateway had told everyone it was cancelled. Controls go out of the reason at every step.
//   set +H && node scripts/run-with-env.cjs node --test --test-force-exit --test-concurrency=1 test/cancel-reason-controls.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { RedisClient } = require('../apps/api-gateway/dist/redis/client.js');
const { handleRideMessage } = require('../apps/api-gateway/dist/websocket/handlers/ride.handler.js');
const { TOPICS } = require('../packages/kafka-schemas/dist/index.js');
const { createTripLifecycleHandler } = require('../apps/ride-service/dist/handlers/trip-lifecycle.handler.js');

const prisma = new PrismaClient();
let redis;
const made = { users: [], drivers: [], rides: [] };
const realConsole = { ...console };
const CTX = { topic: TOPICS.RIDE_EVENTS, partition: 0, offset: '0', timestamp: new Date().toISOString(), headers: {} };
const lifecycle = createTripLifecycleHandler({});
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
  await prisma.user.create({ data: { id, privyDid: `test:ctl:${id}`, role, name: 'CT' } });
  made.users.push(id);
  return id;
}
async function driver() {
  const userId = await user('DRIVER');
  const d = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status: 'ON_RIDE', vehicleModel: 'Corolla', vehiclePlate: 'CT1', lastSeenAt: new Date() } });
  made.drivers.push(d.id);
  return { id: d.id, userId };
}
async function rideOf(riderId, d, status) {
  const r = await prisma.ride.create({ data: { riderId, driverId: d?.id ?? null, status, pickupLat: 6.6, pickupLng: 3.35, pickupAddress: 'A', destLat: 6.5, destLng: 3.36, destAddress: 'B', fareEstimateNgn: 5000, riderOfferNgn: 5000, agreedFareNgn: 5000 } });
  made.rides.push(r.id);
  return r;
}
const publisher = () => { const p = { events: [], publishRideEvent: async (e) => { p.events.push(e); } }; return p; };

test('HOLE: a socket rider cancel with a NUL in the reason publishes a reason without it', async () => {
  const d = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, d, 'DRIVER_ASSIGNED');
  const pub = publisher();
  await handleRideMessage('ride:cancel', { rideId: r.id, reason: 'x\u0000y' }, { userId: rider, role: 'RIDER' }, pub, {}, redis);
  assert.equal(pub.events[0].reason, 'xy');
});

test('CONTROL a normal reason is unchanged; newline and tab pass through', async () => {
  const rider = await user('RIDER');
  const a = await rideOf(rider, null, 'MATCHING'); const b = await rideOf(rider, null, 'MATCHING');
  const pub = publisher();
  await handleRideMessage('ride:cancel', { rideId: a.id, reason: 'Changed my mind' }, { userId: rider, role: 'RIDER' }, pub, {}, redis);
  await handleRideMessage('ride:cancel', { rideId: b.id, reason: 'line one\n\tline two' }, { userId: rider, role: 'RIDER' }, pub, {}, redis);
  assert.equal(pub.events[0].reason, 'Changed my mind');
  assert.equal(pub.events[1].reason, 'line one\n\tline two');
});

test('HOLE: ride-service given a RIDE_CANCELLED with a NUL reason still writes CANCELLED and sets the driver ONLINE', async () => {
  const d = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, d, 'DRIVER_ASSIGNED');
  await lifecycle.handleRideEvent({ eventType: 'RIDE_CANCELLED', rideId: r.id, riderId: rider, driverId: d.id, cancelledBy: 'rider', reason: 'bad\u0000text', timestamp: new Date().toISOString() }, CTX);
  const row = await prisma.ride.findUnique({ where: { id: r.id } });
  assert.equal(row.status, 'CANCELLED');
  assert.equal(row.cancelReason, 'badtext');
  assert.equal((await prisma.driver.findUnique({ where: { id: d.id } })).status, 'ONLINE');
});

test('CONTROL ride-service keeps a normal reason with newline and tab', async () => {
  const rider = await user('RIDER');
  const r = await rideOf(rider, null, 'MATCHING');
  await lifecycle.handleRideEvent({ eventType: 'RIDE_CANCELLED', rideId: r.id, riderId: rider, cancelledBy: 'rider', reason: 'a\nb\tc', timestamp: new Date().toISOString() }, CTX);
  assert.equal((await prisma.ride.findUnique({ where: { id: r.id } })).cancelReason, 'a\nb\tc');
});

test('HOLE: the write with the reason throws once: the retry without it still ends the row CANCELLED, keeps the old reason, driver ONLINE', async () => {
  const { rideClient } = require('@wheleers/db');
  const d = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, d, 'DRIVER_ASSIGNED');
  await prisma.ride.update({ where: { id: r.id }, data: { cancelReason: 'old reason' } });
  const real = rideClient.cancel;
  let threw = 0;
  rideClient.cancel = (id, data) => { if (data.cancelReason !== undefined) { threw++; return Promise.reject(new Error('db refused the reason')); } return real(id, data); };
  try {
    await lifecycle.handleRideEvent({ eventType: 'RIDE_CANCELLED', rideId: r.id, riderId: rider, driverId: d.id, cancelledBy: 'rider', reason: 'Changed my mind', timestamp: new Date().toISOString() }, CTX);
  } finally { rideClient.cancel = real; }
  assert.equal(threw, 1);
  const row = await prisma.ride.findUnique({ where: { id: r.id } });
  assert.equal(row.status, 'CANCELLED');
  assert.equal(row.cancelReason, 'old reason');
  assert.equal((await prisma.driver.findUnique({ where: { id: d.id } })).status, 'ONLINE');
});
