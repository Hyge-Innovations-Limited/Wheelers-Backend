// A rider could resend ride:cancel on a CANCELLED ride naming any past bidder with uncapped text: each resend alerted
// that driver and put them ONLINE. Now: a repeat names nobody from the row, only open bidders are named, reason is
// capped at 200, the same cancel within 30 s is published once. The cleanup publish itself still happens.
//   set +H && node scripts/run-with-env.cjs node --test --test-force-exit test/ride-cancel-spam.test.js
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
  await prisma.driverBid.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
  await redis.disconnect().catch(() => {});
});

async function user(role) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:cspam:${id}`, role, name: `CS ${role}` } });
  made.users.push(id);
  return id;
}
async function driver() {
  const userId = await user('DRIVER');
  const d = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status: 'ON_RIDE', vehicleModel: 'Corolla', vehiclePlate: 'CS1', lastSeenAt: new Date() } });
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
async function bid(ride, d, status) {
  await prisma.driverBid.create({ data: { rideId: ride.id, driverId: d.id, driverUserId: d.userId, riderId: ride.riderId, amountNgn: 5000, etaSeconds: 120, status } });
}
const publisher = () => { const p = { events: [], publishRideEvent: async (e) => { p.events.push(e); } }; return p; };
const send = (type, payload, auth, pub, r = redis) => handleRideMessage(type, payload, auth, pub, {}, r);

// ---- the holes ----------------------------------------------------------------------------------------------------

test('HOLE: a re-cancel on a CANCELLED ride does not name the ride\'s past driver', async () => {
  const d = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, d, 'CANCELLED', { cancelledBy: 'rider' });
  const pub = publisher();
  const out = await send('ride:cancel', { rideId: r.id, driverId: d.id, reason: 'again' }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(out.type, 'ride:cancel:accepted');
  assert.equal(pub.events.length, 1, 'the cleanup publish still goes out');
  assert.equal(pub.events[0].driverId, undefined, 'the past driver was named again');
});

test('HOLE: a past bidder whose bid is no longer open is not named', async () => {
  const d = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, null, 'MATCHING');
  await bid(r, d, 'CANCELLED');
  const pub = publisher();
  await send('ride:cancel', { rideId: r.id, driverId: d.id }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(pub.events[0].driverId, undefined);
});

test('HOLE: on a CANCELLED row, a second rider cancel within 30 s publishes nothing and both are answered', async () => {
  const rider = await user('RIDER');
  const r = await rideOf(rider, null, 'CANCELLED', { cancelStage: 'BEFORE_MATCH', cancelledBy: 'system' });
  const pub = publisher();
  const a = await send('ride:cancel', { rideId: r.id }, { userId: rider, role: 'RIDER' }, pub);
  const b = await send('ride:cancel', { rideId: r.id }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(a.type, 'ride:cancel:accepted'); assert.equal(b.type, 'ride:cancel:accepted');
  assert.equal(pub.events.length, 1, 'a second cancel was published');
});

test('CONTROL a live row always publishes: two rider cancels on a MATCHING row both go out', async () => {
  const rider = await user('RIDER');
  const r = await rideOf(rider, null, 'MATCHING');
  const pub = publisher();
  await send('ride:cancel', { rideId: r.id }, { userId: rider, role: 'RIDER' }, pub);
  await send('ride:cancel', { rideId: r.id }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(pub.events.length, 2);
});

test('HOLE/CONTROL re-match: a driver cancels, is re-matched to the same ride, cancels again within 30 s: published and naming them', async () => {
  const d = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, d, 'DRIVER_ASSIGNED');
  const pub = publisher();
  await send('ride:cancel', { rideId: r.id }, d.auth, pub);
  await prisma.ride.update({ where: { id: r.id }, data: { driverId: null, status: 'MATCHING' } });
  await prisma.ride.update({ where: { id: r.id }, data: { driverId: d.id, status: 'DRIVER_ASSIGNED' } });
  await send('ride:cancel', { rideId: r.id }, d.auth, pub);
  assert.equal(pub.events.length, 2, 'the second real cancel was swallowed');
  assert.equal(pub.events[1].driverId, d.id); assert.equal(pub.events[1].cancelledBy, 'driver');
});

test('CONTROL the publisher throws once on a CANCELLED row: the key is released and the retry publishes', async () => {
  const rider = await user('RIDER');
  const r = await rideOf(rider, null, 'CANCELLED', { cancelStage: 'BEFORE_MATCH', cancelledBy: 'system' });
  const pub = publisher();
  let failed = false;
  const flaky = { events: pub.events, publishRideEvent: async (e) => { if (!failed) { failed = true; throw new Error('kafka down'); } pub.events.push(e); } };
  await assert.rejects(send('ride:cancel', { rideId: r.id }, { userId: rider, role: 'RIDER' }, flaky), /kafka down/);
  const out = await send('ride:cancel', { rideId: r.id }, { userId: rider, role: 'RIDER' }, flaky);
  assert.equal(out.type, 'ride:cancel:accepted');
  assert.equal(pub.events.length, 1, 'the retry was swallowed by the dedupe key');
});

test('CONTROL a long reason cancelling an unbooked group seat writes a 200-character cancelReason on the row', async () => {
  const rider = await user('RIDER');
  const r = await rideOf(rider, null, 'MATCHING', { groupRole: 'SEAT' });
  const pub = publisher();
  await send('ride:cancel', { rideId: r.id, reason: 'y'.repeat(5000) }, { userId: rider, role: 'RIDER' }, pub);
  const row = await prisma.ride.findUnique({ where: { id: r.id } });
  assert.equal(row.status, 'CANCELLED');
  assert.equal(row.cancelReason.length, 200);
  assert.equal(pub.events[0].reason.length, 200);
});

test('HOLE: a 5000-character reason is capped at 200', async () => {
  const rider = await user('RIDER');
  const r = await rideOf(rider, null, 'MATCHING');
  const pub = publisher();
  const out = await send('ride:cancel', { rideId: r.id, reason: 'x'.repeat(5000) }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(out.type, 'ride:cancel:accepted');
  assert.equal(pub.events[0].reason.length, 200);
});

test('HOLE: a DECLINED bidder now on another IN_PROGRESS ride is not named', async () => {
  const d = await driver(); const rider = await user('RIDER'); const other = await user('RIDER');
  const r = await rideOf(rider, null, 'MATCHING');
  await bid(r, d, 'DECLINED');
  await rideOf(other, d, 'IN_PROGRESS');
  const pub = publisher();
  await send('ride:cancel', { rideId: r.id, driverId: d.id, reason: 'x' }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(pub.events.length, 1, 'the cleanup publish still goes out');
  assert.equal(pub.events[0].driverId, undefined, 'a driver mid-trip elsewhere was named');
});

// ---- controls: real senders ---------------------------------------------------------------------------------------

test('CONTROL rider app {rideId, driverId, cancelStage, reason}: first cancel after match names the ride\'s driver', async () => {
  const d = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, d, 'DRIVER_ASSIGNED');
  const pub = publisher();
  await send('ride:cancel', { rideId: r.id, driverId: d.id, cancelStage: 'AFTER_MATCH', reason: 'Changed my mind' }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(pub.events.length, 1); assert.equal(pub.events[0].driverId, d.id); assert.equal(pub.events[0].reason, 'Changed my mind');
});

test('CONTROL ride page {rideId, driverId, reason}: a driver with an OPEN bid on a search with no driver is named', async () => {
  const d = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, null, 'MATCHING');
  await bid(r, d, 'PENDING');
  const pub = publisher();
  await send('ride:cancel', { rideId: r.id, driverId: d.id, reason: 'Waiting too long' }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(pub.events[0].driverId, d.id);
});

test('CONTROL a DECLINED bid is still open (the driver can bid again) and is named', async () => {
  const d = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, null, 'MATCHING');
  await bid(r, d, 'DECLINED');
  const pub = publisher();
  await send('ride:cancel', { rideId: r.id, driverId: d.id }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(pub.events[0].driverId, d.id);
});

test('CONTROL driver app {rideId, reason?}: the booked driver cancelling is named as themselves; a different second driver is not swallowed', async () => {
  const d = await driver(); const d2 = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, d, 'DRIVER_ASSIGNED');
  const pub = publisher();
  await send('ride:cancel', { rideId: r.id }, d.auth, pub);
  assert.equal(pub.events.length, 1); assert.equal(pub.events[0].driverId, d.id); assert.equal(pub.events[0].cancelledBy, 'driver');
  await prisma.ride.update({ where: { id: r.id }, data: { driverId: d2.id, status: 'DRIVER_ASSIGNED' } });
  await send('ride:cancel', { rideId: r.id }, d2.auth, pub);
  assert.equal(pub.events.length, 2);
});

test('CONTROL MCP {rideId, reason?}: a rider cancel with only rideId', async () => {
  const rider = await user('RIDER');
  const r = await rideOf(rider, null, 'REQUESTED');
  const pub = publisher();
  const out = await send('ride:cancel', { rideId: r.id }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(out.type, 'ride:cancel:accepted'); assert.equal(pub.events.length, 1); assert.equal(pub.events[0].riderId, rider);
});

test('CONTROL a timed-out row (CANCELLED, no driver) with a pending accept still gets the cleanup publish', async () => {
  const rider = await user('RIDER');
  const r = await rideOf(rider, null, 'CANCELLED', { cancelStage: 'BEFORE_MATCH', cancelledBy: 'system', cancelReason: 'search_timed_out' });
  const pub = publisher();
  const out = await send('ride:cancel', { rideId: r.id, reason: 'Rider cancelled' }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(out.type, 'ride:cancel:accepted');
  assert.equal(pub.events.length, 1); assert.equal(pub.events[0].eventType, 'RIDE_CANCELLED'); assert.equal(pub.events[0].cancelledBy, 'rider');
});

test('CONTROL Redis unavailable: the cancel is still published (even on a CANCELLED row)', async () => {
  const rider = await user('RIDER');
  const r = await rideOf(rider, null, 'CANCELLED', { cancelStage: 'BEFORE_MATCH', cancelledBy: 'system' });
  const broken = { setIfNotExists: async () => { throw new Error('down'); }, get: async () => null, set: async () => undefined, del: async () => undefined, send: async () => null };
  const pub = publisher();
  const out = await send('ride:cancel', { rideId: r.id }, { userId: rider, role: 'RIDER' }, pub, broken).catch((e) => e);
  assert.equal(pub.events.length, 1, String(out && out.message));
});

test('CONTROL a PENDING bidder whose only other ride is finished is still named', async () => {
  const d = await driver(); const rider = await user('RIDER'); const other = await user('RIDER');
  const r = await rideOf(rider, null, 'MATCHING');
  await bid(r, d, 'PENDING');
  await rideOf(other, d, 'COMPLETED');
  const pub = publisher();
  await send('ride:cancel', { rideId: r.id, driverId: d.id }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(pub.events[0].driverId, d.id);
});

test('CONTROL the row\'s own assigned driver is still named on a live row (their active ride is this one)', async () => {
  const d = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, d, 'DRIVER_EN_ROUTE');
  const pub = publisher();
  await send('ride:cancel', { rideId: r.id, driverId: d.id }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(pub.events[0].driverId, d.id);
});

test('HOLE: the former driver of an already CANCELLED row cancelling again publishes nothing and is answered', async () => {
  const d = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, d, 'CANCELLED', { cancelledBy: 'rider', cancelStage: 'AFTER_MATCH' });
  const pub = publisher();
  const out = await send('ride:cancel', { rideId: r.id, reason: 'again' }, d.auth, pub);
  assert.equal(out.type, 'ride:cancel:accepted');
  assert.deepEqual(pub.events, [], 'a driver cancel on a dead ride was published');
});

test('HOLE: 199 "a" then an emoji then more text: well-formed, at most 200 code points, on the event and the seat row', async () => {
  const rider = await user('RIDER');
  const r = await rideOf(rider, null, 'MATCHING', { groupRole: 'SEAT' });
  const pub = publisher();
  const long = 'a'.repeat(199) + '\u{1F600}' + 'zzz';
  await send('ride:cancel', { rideId: r.id, reason: long }, { userId: rider, role: 'RIDER' }, pub);
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const row = await prisma.ride.findUnique({ where: { id: r.id } });
  for (const text of [pub.events[0].reason, row.cancelReason]) {
    assert.equal(lone.test(text), false, 'a lone surrogate was kept');
    assert.equal(Array.from(text).length, 200);
    assert.equal(text, 'a'.repeat(199) + '\u{1F600}');
  }
});

test('HOLE: a lone surrogate in the reason is dropped, not stored', async () => {
  const rider = await user('RIDER');
  const r = await rideOf(rider, null, 'MATCHING');
  const pub = publisher();
  await send('ride:cancel', { rideId: r.id, reason: 'ab\uD83Dcd' }, { userId: rider, role: 'RIDER' }, pub);
  assert.equal(pub.events[0].reason, 'abcd');
});

test('CONTROL a live-row driver bail still publishes, naming the driver', async () => {
  const d = await driver(); const rider = await user('RIDER');
  const r = await rideOf(rider, d, 'DRIVER_EN_ROUTE');
  const pub = publisher();
  await send('ride:cancel', { rideId: r.id, reason: 'car trouble' }, d.auth, pub);
  assert.equal(pub.events.length, 1); assert.equal(pub.events[0].cancelledBy, 'driver'); assert.equal(pub.events[0].driverId, d.id);
});
