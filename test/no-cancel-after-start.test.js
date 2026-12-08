/**
 * Once the driver has started the trip nobody can cancel it (Timi, 9 Dec 2026). A cancel gives the rider all their
 * money back, so a rider could cancel near the drop-off and ride free, and a cash driver could take the cash and
 * cancel instead of End so Wheelers' fees were never taken. From Start the only way out is End.
 *
 * Run:  npm run build
 *       node scripts/run-with-env.cjs env WHATSAPP_WELCOME_FORM=off node --test --test-force-exit test/no-cancel-after-start.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { handleRideMessage } = require('../apps/api-gateway/dist/websocket/handlers/ride.handler.js');
const { cancelWhatsappRide } = require('../apps/api-gateway/dist/rides/whatsapp-ride.service.js');
const { tripHasStarted, TRIP_STARTED_MESSAGE } = require('../apps/api-gateway/dist/rides/trip-started.js');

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
  await prisma.user.create({ data: { id, privyDid: `test:nocancel:${id}`, role, name: `No cancel ${role}`, phone: '+2348030000091' } });
  await prisma.wallet.create({ data: { userId: id, balanceNgn: 0 } });
  made.users.push(id);
  return id;
}
async function driver() {
  const userId = await user('DRIVER');
  const d = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status: 'ON_RIDE', vehicleModel: 'Corolla', vehiclePlate: 'KJA2' } });
  made.drivers.push(d.id);
  return { userId, driverId: d.id, role: 'DRIVER' };
}
async function trip(status, extra = {}) {
  const riderId = await user('RIDER');
  const d = await driver();
  const r = await prisma.ride.create({
    data: { riderId, driverId: d.driverId, status, pickupLat: 6.6, pickupLng: 3.35, pickupAddress: 'Opebi', destLat: 6.5, destLng: 3.36, destAddress: 'Surulere', fareEstimateNgn: 5000, riderOfferNgn: 5000, agreedFareNgn: 5000, ...extra },
  });
  made.rides.push(r.id);
  return { ride: r, rider: { userId: riderId, role: 'RIDER' }, driver: d };
}
function world() {
  const published = [];
  return { redis: memoryRedis(), published, publisher: { publishRideEvent: async (e) => { published.push(e); } } };
}
const cancel = (w, rideId, auth, reason = 'My plans changed') => handleRideMessage('ride:cancel', { rideId, reason }, auth, w.publisher, {}, w.redis);

test('the rider cannot cancel a trip in progress: refused with the Support line, nothing goes out', async () => {
  const w = world();
  const t = await trip('IN_PROGRESS');
  await assert.rejects(() => cancel(w, t.ride.id, t.rider), (e) => e.message === TRIP_STARTED_MESSAGE);
  assert.equal(w.published.length, 0, 'no RIDE_CANCELLED, so no refund');
  assert.equal((await prisma.ride.findUnique({ where: { id: t.ride.id } })).status, 'IN_PROGRESS');
});

test('a cash driver cannot cancel a trip in progress either (End is the only way out, so the fees are taken)', async () => {
  const w = world();
  const t = await trip('IN_PROGRESS', { paymentMethod: 'CASH' });
  await assert.rejects(() => cancel(w, t.ride.id, t.driver, 'driver_cancelled'), (e) => e.message === TRIP_STARTED_MESSAGE);
  assert.equal(w.published.length, 0);
});

test('just after Start, before the ride row says IN_PROGRESS: the gateway\'s started mark refuses it too', async () => {
  const w = world();
  const t = await trip('ARRIVED');
  await w.redis.set(`ride:started:${t.ride.id}`, '1');
  await assert.rejects(() => cancel(w, t.ride.id, t.rider), (e) => e.message === TRIP_STARTED_MESSAGE);
  assert.equal(w.published.length, 0);
});

test('a finished trip cannot be cancelled afterwards (the record and the rider\'s history stay as they are)', async () => {
  const w = world();
  const t = await trip('COMPLETED');
  await assert.rejects(() => cancel(w, t.ride.id, t.rider), (e) => e.message === TRIP_STARTED_MESSAGE);
  assert.equal(w.published.length, 0);
});

test('before Start nothing changes: the rider and the driver still cancel on the way and at the pickup', async () => {
  for (const status of ['DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED']) {
    const w = world();
    const t = await trip(status);
    assert.equal((await cancel(w, t.ride.id, t.rider)).type, 'ride:cancel:accepted', `rider at ${status}`);
    assert.equal(w.published.filter((e) => e.eventType === 'RIDE_CANCELLED').length, 1);

    const w2 = world();
    const t2 = await trip(status);
    assert.equal((await cancel(w2, t2.ride.id, t2.driver, 'rider_no_show')).type, 'ride:cancel:accepted', `driver at ${status}`);
    assert.equal(w2.published.filter((e) => e.eventType === 'RIDE_CANCELLED')[0].cancelledBy, 'driver');
  }
});

test('a WhatsApp link opened again after Start (the offers form) never cancels the trip', async () => {
  const w = world();
  const t = await trip('IN_PROGRESS');
  const result = await cancelWhatsappRide({ redisClient: w.redis, publisher: w.publisher }, t.rider.userId, t.ride.id, 'My plans changed');
  assert.deepEqual(result, { ok: false });
  assert.equal(w.published.length, 0);
});

test('tripHasStarted: the ride row or the started mark; nothing else', async () => {
  const redis = memoryRedis();
  assert.equal(await tripHasStarted(redis, null), false);
  assert.equal(await tripHasStarted(redis, { id: 'a', status: 'ARRIVED' }), false);
  assert.equal(await tripHasStarted(redis, { id: 'a', status: 'IN_PROGRESS' }), true);
  assert.equal(await tripHasStarted(redis, { id: 'a', status: 'COMPLETED' }), true);
  assert.equal(await tripHasStarted(null, { id: 'a', status: 'MATCHING' }), false);
  await redis.set('ride:started:a', '1');
  assert.equal(await tripHasStarted(redis, { id: 'a', status: 'ARRIVED' }), true);
  assert.equal(await tripHasStarted({ get: async () => { throw new Error('down'); } }, { id: 'b' }), false, 'Redis down: the row decides');
});
