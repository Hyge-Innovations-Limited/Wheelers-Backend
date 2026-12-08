/**
 * A rider who also has a driver profile cancels a ride they booked (Timi, 8 Dec 2026: "riders can't cancel
 * rides on the app, it says the ride is not theirs to cancel"). The server decided "rider or driver" from
 * whether the account has a driver profile, so such a rider was read as a driver, and no driver of that ride.
 * Who is cancelling is the ride's own answer: its rider, or its driver.
 *
 * Run:  npm run build
 *       node scripts/run-with-env.cjs node --test --test-force-exit test/rider-with-driver-profile-cancel.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { handleRideMessage } = require('../apps/api-gateway/dist/websocket/handlers/ride.handler.js');

const prisma = new PrismaClient();
const made = { users: [], rides: [], drivers: [] };
const realConsole = { ...console };
test.beforeEach(() => { console.log = console.info = console.warn = console.error = () => {}; });
test.afterEach(() => { Object.assign(console, realConsole); });
test.after(async () => {
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.wallet.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

function memoryRedis() {
  const store = new Map();
  return {
    store,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async set(k, v) { store.set(k, v); },
    async del(k) { store.delete(k); },
    async setIfNotExists(k, v) { if (store.has(k)) return false; store.set(k, v); return true; },
    async send() { return null; },
  };
}
async function user(role) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:both:${id}`, role, name: `Both ${role}`, phone: '+2348030000089' } });
  await prisma.wallet.create({ data: { userId: id, balanceNgn: 0 } });
  made.users.push(id);
  return id;
}
/** An account with a driver profile: what the socket knows it as. */
async function withDriverProfile() {
  const userId = await user('DRIVER');
  const d = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status: 'OFFLINE', vehicleModel: 'Corolla', vehiclePlate: 'KJA1' } });
  made.drivers.push(d.id);
  return { userId, driverId: d.id, role: 'DRIVER' };
}
async function ride(riderId, extra = {}) {
  const r = await prisma.ride.create({
    data: { riderId, status: 'MATCHING', pickupLat: 6.6, pickupLng: 3.35, pickupAddress: 'Opebi', destLat: 6.5, destLng: 3.36, destAddress: 'Surulere', fareEstimateNgn: 7900, riderOfferNgn: 7900, ...extra },
  });
  made.rides.push(r.id);
  return r;
}
function world() {
  const published = [];
  return { redis: memoryRedis(), published, publisher: { publishRideEvent: async (e) => { published.push(e); } } };
}
const cancel = (w, rideId, auth, reason = 'My plans changed') => handleRideMessage('ride:cancel', { rideId, reason }, auth, w.publisher, {}, w.redis);
const cancelled = (w, rideId) => w.published.filter((e) => e.eventType === 'RIDE_CANCELLED' && e.rideId === rideId);

test('a rider who also has a driver profile cancels their own search: it is cancelled, as the rider', async () => {
  const w = world();
  const me = await withDriverProfile();
  const r = await ride(me.userId);

  const answer = await cancel(w, r.id, me);

  assert.equal(answer.type, 'ride:cancel:accepted');
  const [event] = cancelled(w, r.id);
  assert.ok(event, 'the cancel went out');
  assert.equal(event.cancelledBy, 'rider');
  assert.equal(event.riderId, me.userId);
  assert.equal(event.driverId, undefined, 'no driver is named on a search with none');
  assert.equal(event.driverUserId, undefined, 'they are not a driver leaving a trip');
  assert.equal(event.reason, 'My plans changed');
});

test('the same rider cancels after a driver is booked: cancelled as the rider, and the ride\'s driver hears it', async () => {
  const w = world();
  const me = await withDriverProfile();
  const theirDriver = await withDriverProfile();
  const r = await ride(me.userId, { status: 'DRIVER_ASSIGNED', driverId: theirDriver.driverId });

  await cancel(w, r.id, me);

  const [event] = cancelled(w, r.id);
  assert.equal(event.cancelledBy, 'rider');
  assert.equal(event.riderId, me.userId);
  assert.equal(event.driverId, theirDriver.driverId);
});

test('a driver cancelling the trip they are on is still the driver, and the rider is still the ride\'s rider', async () => {
  const w = world();
  const riderId = await user('RIDER');
  const d = await withDriverProfile();
  const r = await ride(riderId, { status: 'DRIVER_ASSIGNED', driverId: d.driverId });

  await cancel(w, r.id, d, 'manual_cancel');

  const [event] = cancelled(w, r.id);
  assert.equal(event.cancelledBy, 'driver');
  assert.equal(event.riderId, riderId);
  assert.equal(event.driverId, d.driverId);
  assert.equal(event.driverUserId, d.userId);
});

test('nobody cancels a ride that is not theirs: a stranger, a driver who is not on it, another rider with a driver profile', async () => {
  const w = world();
  const riderId = await user('RIDER');
  const onIt = await withDriverProfile();
  const r = await ride(riderId, { status: 'DRIVER_ASSIGNED', driverId: onIt.driverId });
  const searching = await ride(riderId);

  const stranger = await user('RIDER');
  const otherDriver = await withDriverProfile();
  for (const [who, target] of [
    [{ userId: stranger, role: 'RIDER' }, r],
    [otherDriver, r],
    [otherDriver, searching],
    [{ userId: stranger, role: 'RIDER' }, searching],
  ]) {
    await assert.rejects(() => cancel(w, target.id, who), /not yours to cancel/);
  }
  assert.equal(w.published.length, 0, 'nothing went out');
});

test('a rider with no driver profile cancels as before', async () => {
  const w = world();
  const riderId = await user('RIDER');
  const r = await ride(riderId);

  await cancel(w, r.id, { userId: riderId, role: 'RIDER' });

  const [event] = cancelled(w, r.id);
  assert.equal(event.cancelledBy, 'rider');
  assert.equal(event.riderId, riderId);
});
