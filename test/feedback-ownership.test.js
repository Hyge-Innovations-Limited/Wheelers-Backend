// REPRO (issue-hunter, 11 Dec 2026): feedback:submit trusts the payload rideId, revieweeId and reviewerRole.
// Feedback has no FK to Ride, so a stranger can rate any driver with a random rideId, and a driver can rate themselves.
// Expected after the fix: only the ride's own rider (rating the ride's driver) or the ride's own driver (rating the ride's
// rider), on a COMPLETED (or DISPUTED) ride, ever gets an event out; the reviewee is the ride's other party.
// The "control" tests are what real clients send today and must keep passing before AND after the fix.
//
//   set +H && node scripts/run-with-env.cjs node --test --test-force-exit test/feedback-ownership.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { handleRideMessage } = require('../apps/api-gateway/dist/websocket/handlers/ride.handler.js');

const prisma = new PrismaClient();
const made = { users: [], drivers: [], rides: [] };
const realConsole = { ...console };
test.beforeEach(() => { console.log = console.info = console.warn = console.error = () => {}; });
test.afterEach(() => { Object.assign(console, realConsole); });
test.after(async () => {
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

async function user(role) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:fbspoof:${id}`, role, name: `FB ${role}` } });
  made.users.push(id);
  return id;
}
async function driver() {
  const userId = await user('DRIVER');
  const d = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status: 'ONLINE', vehicleModel: 'Corolla', vehiclePlate: 'FB1' } });
  made.drivers.push(d.id);
  return { id: d.id, userId, auth: { userId, driverId: d.id, role: 'DRIVER' } };
}
async function rideOf(riderId, d, status = 'COMPLETED', extra = {}) {
  const r = await prisma.ride.create({
    data: { riderId, driverId: d.id, status, pickupLat: 6.6, pickupLng: 3.35, pickupAddress: 'Opebi', destLat: 6.5, destLng: 3.36, destAddress: 'Surulere', fareEstimateNgn: 5000, riderOfferNgn: 5000, agreedFareNgn: 5000, ...extra },
  });
  made.rides.push(r.id);
  return r;
}
/** Send feedback:submit through the real handler; report whether it threw and which events went out. */
async function submit(auth, payload) {
  const events = [];
  const pub = { publishComplianceEvent: async (e) => { events.push(e); }, publishRideEvent: async () => {} };
  let threw = null;
  await handleRideMessage('feedback:submit', payload, auth, pub, {}, undefined).catch((e) => { threw = e; });
  return { events, threw };
}

// ---- the holes ----------------------------------------------------------------------------------------------------

test('a rating for a rideId that does not exist is refused', async () => {
  const d = await driver();
  const stranger = { userId: await user('RIDER'), role: 'RIDER' };
  const { events } = await submit(stranger, { rideId: randomUUID(), reviewerRole: 'rider', revieweeId: d.userId, rating: 1 });
  assert.deepEqual(events, [], 'a rating for a ride that does not exist was published against the driver');
});

test('a rating from someone who is not on the ride is refused, even on a completed ride', async () => {
  const d = await driver();
  const victimRider = await user('RIDER');
  const r = await rideOf(victimRider, d);
  const stranger = { userId: await user('RIDER'), role: 'RIDER' };
  const { events } = await submit(stranger, { rideId: r.id, reviewerRole: 'rider', revieweeId: d.userId, rating: 1 });
  assert.deepEqual(events, [], 'a non-party rated the ride\'s driver');
});

test('a driver rating themselves on a made-up ride is refused', async () => {
  const d = await driver();
  const { events } = await submit(d.auth, { rideId: randomUUID(), reviewerRole: 'rider', revieweeId: d.userId, rating: 5 });
  assert.deepEqual(events, [], 'a driver\'s own rating was raised by themselves');
});

test('the real rider naming a different reviewee: the rating still lands on the ride\'s own driver', async () => {
  const d = await driver(); const other = await driver();
  const riderId = await user('RIDER');
  const r = await rideOf(riderId, d);
  const { events, threw } = await submit({ userId: riderId, role: 'RIDER' }, { rideId: r.id, reviewerRole: 'rider', revieweeId: other.userId, rating: 1 });
  assert.equal(threw, null);
  assert.equal(events.length, 1);
  assert.equal(events[0].revieweeId, d.userId, 'the rating landed on a driver who was not on the ride');
});

test('a stranger rating a ride that is in progress is refused', async () => {
  const d = await driver();
  const riderId = await user('RIDER');
  const r = await rideOf(riderId, d, 'IN_PROGRESS');
  const stranger = { userId: await user('RIDER'), role: 'RIDER' };
  const { events } = await submit(stranger, { rideId: r.id, reviewerRole: 'rider', revieweeId: d.userId, rating: 1 });
  assert.deepEqual(events, [], 'a non-party rated an in-progress ride');
});

test('a ride that has only been assigned cannot be rated yet', async () => {
  const d = await driver();
  const riderId = await user('RIDER');
  const r = await rideOf(riderId, d, 'DRIVER_ASSIGNED');
  const { events } = await submit({ userId: riderId, role: 'RIDER' }, { rideId: r.id, reviewerRole: 'rider', revieweeId: d.userId, rating: 1 });
  assert.deepEqual(events, [], 'a rating was accepted before the trip started');
});

test('IN_PROGRESS: the real rider and the real driver can rate (the stars show before the row turns COMPLETED)', async () => {
  const d = await driver();
  const riderId = await user('RIDER');
  const r = await rideOf(riderId, d, 'IN_PROGRESS');
  const a = await submit({ userId: riderId, role: 'RIDER' }, { rideId: r.id, reviewerRole: 'rider', rating: 5 });
  assert.equal(a.threw, null); assert.equal(a.events.length, 1);
  assert.equal(a.events[0].reviewerRole, 'rider'); assert.equal(a.events[0].revieweeId, d.userId);
  const b = await submit(d.auth, { rideId: r.id, reviewerRole: 'DRIVER', rating: 4 });
  assert.equal(b.threw, null); assert.equal(b.events.length, 1);
  assert.equal(b.events[0].reviewerRole, 'driver'); assert.equal(b.events[0].revieweeId, riderId);
});

test('a DISPUTED ride can be rated by its rider', async () => {
  const d = await driver();
  const riderId = await user('RIDER');
  const r = await rideOf(riderId, d, 'DISPUTED');
  const { events, threw } = await submit({ userId: riderId, role: 'RIDER' }, { rideId: r.id, reviewerRole: 'rider', rating: 3 });
  assert.equal(threw, null); assert.equal(events.length, 1);
  assert.equal(events[0].revieweeId, d.userId);
});

test('a driver rating the group TRIP row rates the group account (TRIP.riderId)', async () => {
  const d = await driver();
  const groupAccount = await user('RIDER');
  const r = await rideOf(groupAccount, d, 'COMPLETED', { groupRole: 'TRIP' });
  const { events, threw } = await submit(d.auth, { rideId: r.id, reviewerRole: 'DRIVER', rating: 5 });
  assert.equal(threw, null); assert.equal(events.length, 1);
  assert.equal(events[0].reviewerRole, 'driver'); assert.equal(events[0].revieweeId, groupAccount);
});

test('a completed ride with no driver on it is refused for its rider, with a plain refusal', async () => {
  const riderId = await user('RIDER');
  const r = await prisma.ride.create({ data: { riderId, status: 'COMPLETED', pickupLat: 6.6, pickupLng: 3.35, pickupAddress: 'Opebi', destLat: 6.5, destLng: 3.36, destAddress: 'Surulere', fareEstimateNgn: 5000, riderOfferNgn: 5000 } });
  made.rides.push(r.id);
  const { events, threw } = await submit({ userId: riderId, role: 'RIDER' }, { rideId: r.id, reviewerRole: 'rider', revieweeId: randomUUID(), rating: 1 });
  assert.deepEqual(events, []);
  assert.match(threw.message, /cannot be rated/);
});

test('a cancelled ride cannot be used to rate the driver', async () => {
  const d = await driver();
  const riderId = await user('RIDER');
  const r = await rideOf(riderId, d, 'CANCELLED');
  const { events } = await submit({ userId: riderId, role: 'RIDER' }, { rideId: r.id, reviewerRole: 'rider', revieweeId: d.userId, rating: 1 });
  assert.deepEqual(events, [], 'a rating was accepted on a cancelled ride');
});

test('a rider sending reviewerRole DRIVER is still recorded as a rider', async () => {
  const d = await driver();
  const riderId = await user('RIDER');
  const r = await rideOf(riderId, d);
  const { events, threw } = await submit({ userId: riderId, role: 'RIDER' }, { rideId: r.id, reviewerRole: 'DRIVER', revieweeId: d.userId, rating: 1 });
  assert.equal(threw, null);
  assert.equal(events.length, 1);
  assert.equal(events[0].reviewerRole, 'rider', 'a rider was recorded as a driver reviewer');
});

// ---- controls: every real client today (must pass now and after the fix) -------------------------------------------

test('CONTROL rider app / MCP rate_ride: rider rates the ride\'s driver (reviewerRole "rider", revieweeId = driver user id, feedbackId given) on a COMPLETED ride', async () => {
  const d = await driver();
  const riderId = await user('RIDER');
  const r = await rideOf(riderId, d);
  const feedbackId = randomUUID();
  const { events, threw } = await submit({ userId: riderId, role: 'RIDER' }, { feedbackId, rideId: r.id, reviewerRole: 'rider', revieweeId: d.userId, rating: 4, comment: 'Clean car' });
  assert.equal(threw, null);
  assert.equal(events.length, 1);
  assert.equal(events[0].revieweeId, d.userId); assert.equal(events[0].reviewerRole, 'rider'); assert.equal(events[0].reviewerId, riderId);
});

test('CONTROL driver app: driver rates the ride\'s rider (reviewerRole "DRIVER", no feedbackId, no comment) on a COMPLETED ride', async () => {
  const d = await driver();
  const riderId = await user('RIDER');
  const r = await rideOf(riderId, d);
  const { events, threw } = await submit(d.auth, { rideId: r.id, revieweeId: riderId, rating: 5, reviewerRole: 'DRIVER' });
  assert.equal(threw, null);
  assert.equal(events.length, 1);
  assert.equal(events[0].revieweeId, riderId); assert.equal(events[0].reviewerRole, 'driver'); assert.equal(events[0].reviewerId, d.userId);
});

test('CONTROL a rider who also has a driver profile rates the driver of the ride they booked', async () => {
  const d = await driver();
  const me = await driver(); // a user with a Driver row, riding as a rider
  const r = await rideOf(me.userId, d);
  const { events, threw } = await submit(me.auth, { rideId: r.id, reviewerRole: 'rider', revieweeId: d.userId, rating: 5 });
  assert.equal(threw, null);
  assert.equal(events.length, 1);
  assert.equal(events[0].revieweeId, d.userId);
});

test('CONTROL group seat: the seat\'s own rider rates the driver on the seat ride row (COMPLETED)', async () => {
  const d = await driver();
  const seatRider = await user('RIDER');
  const trip = await rideOf(await user('RIDER'), d, 'COMPLETED', { groupRole: 'TRIP' });
  const seat = await rideOf(seatRider, d, 'COMPLETED', { groupRole: 'SEAT', groupTripId: trip.id });
  const { events, threw } = await submit({ userId: seatRider, role: 'RIDER' }, { rideId: seat.id, reviewerRole: 'rider', revieweeId: d.userId, rating: 5 });
  assert.equal(threw, null);
  assert.equal(events.length, 1);
});
