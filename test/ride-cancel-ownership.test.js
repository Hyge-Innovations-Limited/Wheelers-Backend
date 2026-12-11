// REPRO (issue-hunter, 11 Dec 2026): ride.handler.ts takes identities from the payload.
//  - ride:start / ride:end publish the payload riderId, so the assigned driver can name ANY rider, who then gets the
//    trip-started message / receipt / setActiveRide for a ride that is not theirs.
//  - ride:cancel with no ride row uses the payload driverId, so any rider can make any driver get a "Rider cancelled"
//    alert carrying free-text reason.
// Expected after the fix: the published riderId is always the ride row's riderId; no driverId is named from the payload
// when there is no ride row. Controls = what real clients send; they must pass before AND after.
//
//   set +H && node scripts/run-with-env.cjs node --test --test-force-exit test/ride-cancel-ownership.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { RedisClient } = require('../apps/api-gateway/dist/redis/client.js');
const { handleRideMessage } = require('../apps/api-gateway/dist/websocket/handlers/ride.handler.js');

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
const publisher = () => { const p = { events: [], publishRideEvent: async (e) => { p.events.push(e); } }; return p; };
const send = (type, payload, auth, pub) => handleRideMessage(type, payload, auth, pub, {}, redis);

// ---- hole 3: ride:cancel with no ride row ------------------------------------------------------------------------

test('ride:cancel with no ride row: the payload driverId is not named', async () => {
  const victim = await driver(); const rider = await user('RIDER');
  const pub = publisher();
  const out = await send('ride:cancel', { rideId: randomUUID(), driverId: victim.id, reason: 'free text from a stranger' }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(out.type, 'ride:cancel:accepted');
  assert.equal(pub.events.length, 1);
  assert.equal(pub.events[0].driverId, undefined, 'a RIDE_CANCELLED naming the victim driver was published');
});

test('CONTROL rider app: ride:cancel on a booked ride (row exists) names the ride\'s own driver, whatever the payload driverId says', async () => {
  const d = await driver(); const other = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, d, 'DRIVER_ASSIGNED');
  const pub = publisher();
  await send('ride:cancel', { rideId: r.id, driverId: other.id, reason: 'Changed my mind', cancelStage: 'AFTER_MATCH' }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(pub.events[0].driverId, d.id);
});

test('CONTROL rider app: ride:cancel of a search with no driver yet (row exists, no driverId in payload)', async () => {
  const rider = await user('RIDER');
  const r = await rideOf(rider, null, 'MATCHING');
  const pub = publisher();
  const out = await send('ride:cancel', { rideId: r.id, reason: 'Waiting too long' }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(out.type, 'ride:cancel:accepted');
  assert.equal(pub.events[0].riderId, rider);
});
