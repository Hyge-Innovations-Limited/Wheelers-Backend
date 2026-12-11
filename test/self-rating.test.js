// A user who is both rider and driver can accept their own request; they must never rate themselves.
//   set +H && node scripts/run-with-env.cjs node --test --test-force-exit test/self-rating.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { handleRideMessage } = require('../apps/api-gateway/dist/websocket/handlers/ride.handler.js');
const { complianceClient } = require('../packages/db/dist/index.js');

const prisma = new PrismaClient();
const made = { users: [], drivers: [], rides: [] };
const realConsole = { ...console };
test.beforeEach(() => { console.log = console.info = console.warn = console.error = () => {}; });
test.afterEach(() => { Object.assign(console, realConsole); });
test.after(async () => {
  await prisma.feedback.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

async function user(role) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:selfrate:${id}`, role, name: 'SR' } });
  made.users.push(id);
  return id;
}
async function driver() {
  const userId = await user('DRIVER');
  const d = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status: 'ONLINE', vehicleModel: 'Corolla', vehiclePlate: 'SR1' } });
  made.drivers.push(d.id);
  return { id: d.id, userId, auth: { userId, driverId: d.id, role: 'DRIVER' } };
}
async function rideOf(riderId, d, status = 'COMPLETED') {
  const r = await prisma.ride.create({ data: { riderId, driverId: d.id, status, pickupLat: 6.6, pickupLng: 3.35, pickupAddress: 'A', destLat: 6.5, destLng: 3.36, destAddress: 'B', fareEstimateNgn: 5000, riderOfferNgn: 5000, agreedFareNgn: 5000 } });
  made.rides.push(r.id);
  return r;
}
async function submit(auth, payload) {
  const events = [];
  const pub = { publishComplianceEvent: async (e) => { events.push(e); }, publishRideEvent: async () => {} };
  let threw = null;
  await handleRideMessage('feedback:submit', payload, auth, pub, {}, undefined).catch((e) => { threw = e; });
  return { events, threw };
}

test('HOLE: a user who is rider and driver of the same ride cannot rate themselves (handler)', async () => {
  const me = await driver();
  const r = await rideOf(me.userId, me);
  const { events, threw } = await submit(me.auth, { rideId: r.id, reviewerRole: 'rider', rating: 5 });
  assert.deepEqual(events, [], 'a self-rating was published');
  assert.match(String(threw && threw.message), /This ride cannot be rated\./);
});

test('HOLE: recordFeedbackAndAggregate stores nothing when reviewer equals reviewee and moves no rating', async () => {
  const me = await driver();
  const r = await rideOf(me.userId, me);
  const before = await prisma.driver.findUnique({ where: { id: me.id } });
  const res = await complianceClient.recordFeedbackAndAggregate({ id: randomUUID(), rideId: r.id, reviewerId: me.userId, reviewerRole: 'rider', revieweeId: me.userId, rating: 1 });
  assert.equal(res, null);
  assert.equal(await prisma.feedback.count({ where: { rideId: r.id } }), 0);
  const after = await prisma.driver.findUnique({ where: { id: me.id } });
  assert.equal(after.rating, before.rating); assert.equal(after.ratingCount, before.ratingCount);
});

test('CONTROL rider app payload {rideId, rating, comment, feedbackId}: rider rates the driver and the rating is stored and moves', async () => {
  const d = await driver(); const riderId = await user('RIDER');
  const r = await rideOf(riderId, d);
  const out = await submit({ userId: riderId, role: 'RIDER' }, { feedbackId: randomUUID(), rideId: r.id, reviewerRole: 'rider', revieweeId: d.userId, rating: 4, comment: 'ok' });
  assert.equal(out.threw, null); assert.equal(out.events.length, 1);
  const e = out.events[0];
  const res = await complianceClient.recordFeedbackAndAggregate({ id: e.feedbackId, rideId: e.rideId, reviewerId: e.reviewerId, reviewerRole: e.reviewerRole, revieweeId: e.revieweeId, rating: e.rating });
  assert.equal(res.applied, true);
  assert.equal((await prisma.driver.findUnique({ where: { id: d.id } })).ratingCount, 1);
});

test('CONTROL driver app payload: approved driver rates their own normal rider', async () => {
  const d = await driver(); const riderId = await user('RIDER');
  const r = await rideOf(riderId, d);
  const out = await submit(d.auth, { rideId: r.id, revieweeId: riderId, rating: 5, reviewerRole: 'DRIVER' });
  assert.equal(out.threw, null); assert.equal(out.events.length, 1);
  const e = out.events[0];
  const res = await complianceClient.recordFeedbackAndAggregate({ id: e.feedbackId, rideId: e.rideId, reviewerId: e.reviewerId, reviewerRole: e.reviewerRole, revieweeId: e.revieweeId, rating: e.rating });
  assert.equal(res.applied, true);
  assert.equal((await prisma.user.findUnique({ where: { id: riderId } })).riderRatingCount, 1);
});

test('CONTROL a rider who has a driver profile rates the OTHER driver of the ride they booked', async () => {
  const d = await driver(); const me = await driver();
  const r = await rideOf(me.userId, d);
  const { events, threw } = await submit(me.auth, { rideId: r.id, reviewerRole: 'rider', rating: 5 });
  assert.equal(threw, null); assert.equal(events.length, 1); assert.equal(events[0].revieweeId, d.userId);
});

test('CONTROL MCP rate_ride shape (rideId, rating, comment only)', async () => {
  const d = await driver(); const riderId = await user('RIDER');
  const r = await rideOf(riderId, d);
  const { events, threw } = await submit({ userId: riderId, role: 'RIDER' }, { rideId: r.id, rating: 3, comment: 'fine' });
  assert.equal(threw, null); assert.equal(events.length, 1);
});
