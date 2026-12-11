// REPRO (issue-hunter, 11 Dec 2026): ride.handler.ts takes identities from the payload.
//  - ride:start / ride:end publish the payload riderId, so the assigned driver can name ANY rider, who then gets the
//    trip-started message / receipt / setActiveRide for a ride that is not theirs.
//  - ride:cancel with no ride row uses the payload driverId, so any rider can make any driver get a "Rider cancelled"
//    alert carrying free-text reason.
// Expected after the fix: the published riderId is always the ride row's riderId; no driverId is named from the payload
// when there is no ride row. Controls = what real clients send; they must pass before AND after.
//
//   set +H && node scripts/run-with-env.cjs node --test --test-force-exit test/ride-start-end-ownership.test.js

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

// ---- hole 2: ride:start / ride:end riderId -----------------------------------------------------------------------

test('ride:start with a rider the ride does not belong to: goes out for the ride\'s own rider', async () => {
  const d = await driver(); const real = await user('RIDER'); const victim = await user('RIDER');
  const r = await rideOf(real, d, 'ARRIVED');
  const pub = publisher();
  await send('ride:start', { rideId: r.id, riderId: victim, lockedFareNgn: 5000 }, d.auth, pub).catch(() => {});
  assert.equal(pub.events.length, 1);
  assert.ok(pub.events.every((e) => e.riderId === real), `RIDE_STARTED went out for rider ${pub.events[0]?.riderId}, not the ride's rider`);
});

test('ride:end with a rider the ride does not belong to: goes out for the ride\'s own rider', async () => {
  const d = await driver(); const real = await user('RIDER'); const victim = await user('RIDER');
  const r = await rideOf(real, d, 'IN_PROGRESS');
  const pub = publisher();
  await send('ride:end', { rideId: r.id, riderId: victim, fareNgn: 5000, endedBy: 'both_confirmed' }, d.auth, pub).catch(() => {});
  assert.equal(pub.events.length, 1);
  assert.ok(pub.events.every((e) => e.riderId === real), `RIDE_COMPLETION_REQUESTED went out for rider ${pub.events[0]?.riderId}, not the ride's rider`);
});

// ---- controls: real senders (driver app startTrip / endTrip / groupSeat) -----------------------------------------

test('CONTROL driver app: ride:start with the ride\'s own riderId is accepted and goes out for that rider', async () => {
  const d = await driver(); const real = await user('RIDER');
  const r = await rideOf(real, d, 'ARRIVED');
  const pub = publisher();
  const out = await send('ride:start', { rideId: r.id, riderId: real, lockedFareNgn: 5000, canConfirmWaiting: true }, d.auth, pub);
  assert.equal(out.type, 'ride:start:accepted');
  assert.equal(pub.events[0].riderId, real);
});

test('CONTROL driver app: ride:end with the ride\'s own riderId, fareNgn and endedBy both_confirmed', async () => {
  const d = await driver(); const real = await user('RIDER');
  const r = await rideOf(real, d, 'IN_PROGRESS');
  const pub = publisher();
  const out = await send('ride:end', { rideId: r.id, riderId: real, fareNgn: 5000, endedBy: 'both_confirmed' }, d.auth, pub);
  assert.equal(out.type, 'ride:end:accepted');
  assert.equal(pub.events[0].riderId, real);
});

test('CONTROL group seat: driver app sends the SEAT\'s riderId (seat.riderId) with the seat ride id; the seat row\'s riderId is the same', async () => {
  const d = await driver(); const groupAcct = await user('RIDER'); const seatRider = await user('RIDER');
  const trip = await rideOf(groupAcct, d, 'ARRIVED', { groupRole: 'TRIP' });
  const seat = await rideOf(seatRider, d, 'IN_PROGRESS', { groupRole: 'SEAT', groupTripId: trip.id });
  const pub = publisher();
  const out = await send('ride:end', { rideId: seat.id, riderId: seatRider, fareNgn: 3000, endedBy: 'both_confirmed' }, d.auth, pub);
  assert.equal(out.type, 'ride:end:accepted');
  assert.equal(pub.events[0].riderId, seatRider, 'seat rider must equal Ride.riderId of the seat row');
});
