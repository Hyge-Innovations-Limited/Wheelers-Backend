// A driver's offer on a ride for later stays when they go offline or take another trip, and they hear the rider's
// new price by push (Timi, 27 Dec 2026: "let their bids stay glued instead of cancelled if they go offline", "let them
// be notified if the rider sends an offer"). Also: the cards say the planned distance and time (they read "--"),
// Dispatch lists rides for later still looking, and a person's activity reads in words.
//
// Real Postgres.
//
//   npm run build
//   node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/scheduled-bids-stay.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');

const { driverBidClient, driverLocationClient } = require('../packages/db/dist/index.js');
const { withdrawDriverFromMarket, keepsBidOnRide } = require('../apps/api-gateway/dist/websocket/driver-offline-grace.js');
const { listedRidesNear, openRequestsForOffline, awayBiddersOnListedRide } = require('../apps/api-gateway/dist/rides/scheduled-listing.js');
const { handleRideEvent } = require('../apps/api-gateway/dist/kafka/consumer.js');
const { RedisClient } = require('../apps/api-gateway/dist/redis/client.js');
const { describeActivity } = require('../apps/api-gateway/dist/admin/activity-words.js');

const prisma = new PrismaClient();
const made = { users: [], rides: [], drivers: [], scheduled: [] };
const realConsole = { ...console };
test.beforeEach(() => { console.log = console.info = console.warn = console.error = () => {}; process.env.SCHEDULED_BOOK_AHEAD = 'on'; });
test.afterEach(() => { Object.assign(console, realConsole); delete process.env.SCHEDULED_BOOK_AHEAD; });
test.after(async () => {
  await prisma.scheduledRide.deleteMany({ where: { id: { in: made.scheduled } } });
  await prisma.driverBid.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.rideStop.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.wallet.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

const MIN = 60_000;
// Far from any real test data.
const PICK = { lat: 9.6131, lng: 7.7386, address: 'Glued test pickup' };
const DROP = { lat: 9.5979, lng: 7.8351, address: 'Glued test drop' };

async function user(role, name) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:glued:${id}`, role, name, phone: '+2348030000091' } });
  made.users.push(id);
  return id;
}
async function driver(status = 'ONLINE') {
  const uid = await user('DRIVER', 'Tunde Bello');
  const d = await prisma.driver.create({ data: { userId: uid, kycStatus: 'APPROVED', status, lastSeenAt: new Date(), vehicleModel: 'Corolla', vehiclePlate: 'KJA1', lat: PICK.lat + 0.005, lng: PICK.lng } });
  made.drivers.push(d.id);
  return { id: d.id, userId: uid };
}
async function ride(riderId, extra = {}) {
  const r = await prisma.ride.create({
    data: { riderId, status: 'MATCHING', pickupLat: PICK.lat, pickupLng: PICK.lng, pickupAddress: PICK.address, destLat: DROP.lat, destLng: DROP.lng, destAddress: DROP.address, fareEstimateNgn: 5000, riderOfferNgn: 5000, paymentMethod: 'WALLET', channel: 'APP', ...extra },
  });
  made.rides.push(r.id);
  return r;
}
async function bid(r, d, amountNgn = 5500) {
  return driverBidClient.record({ rideId: r.id, driverId: d.id, driverUserId: d.userId, riderId: r.riderId, amountNgn, etaSeconds: 300 });
}
const statusOf = async (r, d) => (await prisma.driverBid.findUnique({ where: { rideId_driverId: { rideId: r.id, driverId: d.id } } })).status;
const inMin = (m) => new Date(Date.now() + m * MIN);

test('going offline: the offer on a ride for later stays, the one on a ride for now goes; owing still takes both', async () => {
  const riderId = await user('RIDER', 'Ada Obi');
  const later = await ride(riderId, { scheduledFor: inMin(300) });
  const now = await ride(riderId);
  const d = await driver();
  await bid(later, d);
  await bid(now, d);
  const told = [];
  const registry = { sendToUser: (userId, type, payload) => { told.push({ userId, type, payload }); } };

  await withdrawDriverFromMarket(registry, d.userId);
  assert.equal(await statusOf(later, d), 'PENDING', 'ride for later: kept');
  assert.equal(await statusOf(now, d), 'WITHDRAWN', 'ride for now: as before');
  assert.deepEqual(told.filter((m) => m.type === 'ride:bid_withdrawn').map((m) => m.payload.rideId), [now.id], 'only the pulled bid is told');

  await withdrawDriverFromMarket(registry, d.userId, undefined, 'driver_owes');
  assert.equal(await statusOf(later, d), 'WITHDRAWN', 'owing past the cash limit: every bid goes, as before');
});

test('kept only while the ride for later is still listed and open; WhatsApp and group rides for later as before', () => {
  const base = { channel: 'APP', groupRole: null, status: 'MATCHING' };
  assert.equal(keepsBidOnRide({ ...base, scheduledFor: inMin(300) }), true);
  assert.equal(keepsBidOnRide({ ...base, scheduledFor: inMin(10) }), false, 'past go-live');
  assert.equal(keepsBidOnRide({ ...base, scheduledFor: null }), false, 'a ride for now');
  assert.equal(keepsBidOnRide({ ...base, scheduledFor: inMin(300), channel: 'WHATSAPP' }), false);
  assert.equal(keepsBidOnRide({ ...base, scheduledFor: inMin(300), groupRole: 'SEAT' }), false);
  assert.equal(keepsBidOnRide({ ...base, scheduledFor: inMin(300), status: 'BOOKED' }), false);
  process.env.SCHEDULED_BOOK_AHEAD = 'off';
  assert.equal(keepsBidOnRide({ ...base, scheduledFor: inMin(300) }), false, 'switch off: as before');
});

test('winning another ride: offers on rides for later stay, other offers go as before', async () => {
  const riderId = await user('RIDER', 'Ada Obi');
  const won = await ride(riderId);
  const later = await ride(riderId, { scheduledFor: inMin(300) });
  const other = await ride(riderId);
  const d = await driver();
  for (const r of [won, later, other]) await bid(r, d);
  const gone = await driverBidClient.withdrawAllPendingForDriver(d.userId, won.id, (r) => keepsBidOnRide(r));
  assert.deepEqual(gone.map((b) => b.rideId), [other.id]);
  assert.equal(await statusOf(later, d), 'PENDING');
  assert.equal(await statusOf(won, d), 'PENDING', 'the won ride is never touched here');
});

test('the rider\'s new price reaches offline / on-trip bidders by push, not online ones; only the ride\'s own rider', async () => {
  const riderId = await user('RIDER', 'Ada Obi');
  const later = await ride(riderId, { scheduledFor: inMin(300) });
  const off = await driver('OFFLINE');
  const busy = await driver('ON_RIDE');
  const on = await driver('ONLINE');
  for (const d of [off, busy, on]) await bid(later, d);

  const away = await awayBiddersOnListedRide(later.id, riderId);
  assert.deepEqual(new Set(away.map((a) => a.driverUserId)), new Set([off.userId, busy.userId]));
  assert.deepEqual(await awayBiddersOnListedRide(later.id, randomUUID()), [], 'someone else\'s change: nobody');
  assert.deepEqual((await awayBiddersOnListedRide(later.id, riderId, off.id)).map((a) => a.driverUserId), [off.userId], 'answered one driver: that one');
  const now = await ride(riderId);
  await bid(now, off);
  assert.deepEqual(await awayBiddersOnListedRide(now.id, riderId), [], 'a ride for now: as before');

  const redisClient = new RedisClient(process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15');
  await redisClient.connect();
  try {
    const pushes = [];
    const deps = {
      registry: { sendToUser: async () => {}, hasUser: () => true, isUserConnected: async () => true },
      redisClient,
      publisher: { publishRideEvent: async () => {}, publishNotificationEvent: async (e) => { pushes.push(e); }, publishWalletEvent: async () => {}, publishDriverEvent: async () => {} },
    };
    const event = { eventType: 'RIDE_RIDER_COUNTER_OFFER', rideId: later.id, riderId, counterOfferNgn: 6200, timestamp: new Date().toISOString() };
    await handleRideEvent(event, deps, new Map());
    const mine = pushes.filter((p) => p.data?.type === 'ride:scheduled_bid_update');
    assert.deepEqual(new Set(mine.map((p) => p.userId)), new Set([off.userId, busy.userId]));
    assert.equal(mine[0].title, 'New price ₦6,200');
    assert.equal(mine[0].body, `${PICK.address} → ${DROP.address}`);
    await handleRideEvent(event, deps, new Map());
    assert.equal(pushes.filter((p) => p.data?.type === 'ride:scheduled_bid_update').length, 2, 'the same event again: no second push');
  } finally { await redisClient.disconnect?.().catch?.(() => {}); }
});

test('cards of a ride for later say the planned distance and time (they read "--"); the offline card says the driver\'s offer', async () => {
  const riderId = await user('RIDER', 'Ada Obi');
  const later = await ride(riderId, { scheduledFor: inMin(300), plannedDistanceKm: 12.4 });
  const booking = await prisma.scheduledRide.create({
    data: { riderId, scheduledFor: later.scheduledFor, pickupLat: PICK.lat, pickupLng: PICK.lng, pickupAddress: PICK.address, destLat: DROP.lat, destLng: DROP.lng, destAddress: DROP.address, plannedDistanceKm: 12.4, plannedDurationSeconds: 1860, requestedRideId: later.id, status: 'DISPATCHED' },
  });
  made.scheduled.push(booking.id);
  const d = await driver('OFFLINE');

  const card = (await listedRidesNear(PICK, d.userId)).find((c) => c.rideId === later.id);
  assert.equal(card.plannedDistanceKm, 12.4);
  assert.equal(card.plannedDurationSeconds, 1860);

  let seen = (await openRequestsForOffline(PICK, d.userId)).find((c) => c.rideId === later.id);
  assert.equal(seen.yourOfferNgn, undefined, 'no offer yet');
  await bid(later, d, 6100);
  seen = (await openRequestsForOffline(PICK, d.userId)).find((c) => c.rideId === later.id);
  assert.equal(seen.yourOfferNgn, 6100);
  assert.equal(seen.viewOnly, true);
});

test('Dispatch lists a ride for later still looking however long ago it was booked; an old ride for now stays out', async () => {
  const riderId = await user('RIDER', 'Ada Obi');
  const old = new Date(Date.now() - 5 * 60 * MIN);
  const later = await ride(riderId, { scheduledFor: inMin(600), createdAt: old });
  const stale = await ride(riderId, { createdAt: old });
  const rows = await driverLocationClient.unmatchedRides(new Date(Date.now() - 60 * MIN));
  const ids = rows.map((r) => r.id);
  assert.ok(ids.includes(later.id));
  assert.ok(!ids.includes(stale.id));
  assert.equal(rows.find((r) => r.id === later.id).scheduledFor.getTime(), later.scheduledFor.getTime());
});

test('a person\'s activity reads in words, the raw name kept as the technical line', () => {
  const driverUserId = randomUUID();
  const riderId = randomUUID();
  const offer = { eventType: 'RIDE_COUNTER_OFFER', source: 'ride.events', metadata: { driverUserId, riderId, counterOfferNgn: 6500 } };
  assert.equal(describeActivity({ ...offer, userId: driverUserId }).what, 'Made an offer: ₦6,500');
  assert.equal(describeActivity({ ...offer, userId: riderId }).what, 'A driver offered ₦6,500');
  assert.equal(describeActivity({ ...offer, userId: riderId }).technical, 'RIDE_COUNTER_OFFER');
  assert.equal(describeActivity({ ...offer, userId: riderId }).where, 'Server');

  const push = describeActivity({ userId: riderId, eventType: 'PUSH_SEND', source: 'notification.events', metadata: { title: 'Driver found', body: 'Tunde is coming' } });
  assert.equal(push.what, 'Sent a phone notification: "Driver found" · Tunde is coming');

  const failed = describeActivity({ userId: riderId, eventType: 'request_failed', source: 'app', metadata: { action: 'Entered a referral code', detail: 'DEJI', message: 'That code is not valid.', method: 'POST', path: '/referrals/apply', status: 400 } });
  assert.deepEqual(failed, { what: 'Entered a referral code: DEJI', ok: false, message: 'That code is not valid.', ourFault: false, where: 'App', technical: 'request_failed · POST /referrals/apply 400' });

  assert.equal(describeActivity({ userId: riderId, eventType: 'some_new_thing', source: 'whatsapp', metadata: null }).what, 'Some new thing');
  assert.equal(describeActivity({ userId: riderId, eventType: 'RIDE_CANCELLED', source: 'ride.events', metadata: { cancelledBy: 'RIDER' } }).what, 'Ride cancelled by the rider');
});
