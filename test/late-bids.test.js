// Bid again (Timi, 30 Nov 2026): a driver bids on a search that ended, for as long as the ride is not taken, cancelled
// or replaced. The rider is told once; yes runs the SAME search again and the ordinary accept books it; no closes it for
// everyone. And cash riders who do not show: counted only when the server sees it, wallet only after two.
// Through the real socket handler, the real consumer, the real ride service, a real Postgres and Redis (database 15).
//
//   node scripts/run-with-env.cjs node --test --test-force-exit test/late-bids.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma, rideClient, driverBidClient, riderNoShowClient, walletClient, SEARCH_TIMED_OUT_REASON } = require('@wheleers/db');
const { RedisClient } = require('../apps/api-gateway/dist/redis/client.js');
const { handleRideMessage } = require('../apps/api-gateway/dist/websocket/handlers/ride.handler.js');
const { handleRideEvent } = require('../apps/api-gateway/dist/kafka/consumer.js');
const late = require('../apps/api-gateway/dist/rides/late-bids.js');
const { noteCashNoShow, cashAllowedFor } = require('../apps/api-gateway/dist/rides/cash-no-show.js');
const { confirmRideWithOffer } = require('../apps/api-gateway/dist/rides/whatsapp-ride.service.js');
const { markSearchEnded, isSearchEnded } = require('../apps/api-gateway/dist/rides/booking-lock.js');
const bidState = require('../apps/api-gateway/dist/whatsapp-flows/bid-state.js');
const { createRideRequestedConsumer } = require('../apps/ride-service/dist/consumers/ride-requested.consumer.js');

const made = { users: [], rides: [], drivers: [] };
const YABA = { lat: 6.5095, lng: 3.3711, address: '31 Herbert Macaulay Way, Yaba, Lagos' };
const LEKKI = { lat: 6.4474, lng: 3.4723, address: '12 Admiralty Way, Lekki Phase 1, Lagos' };
let redis;
let events = [];
let pushes = [];
const publisher = {
  publishRideEvent: async (e) => { events.push(e); }, publishWalletEvent: async () => {}, publishDriverEvent: async () => {},
  publishNotificationEvent: async (e) => { pushes.push(e); }, publishComplianceEvent: async () => {},
};
const deps = () => ({ redisClient: redis, publisher });
const minutesAgo = (m) => new Date(Date.now() - m * 60_000);

async function user(role, extra = {}) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:late-bids:${id}`, role, name: role === 'DRIVER' ? 'Tunde Bakare' : 'Ada Obi', ...extra } });
  made.users.push(id);
  return id;
}
async function driver({ at = { lat: YABA.lat + 0.005, lng: YABA.lng }, ...extra } = {}) {
  const userId = await user('DRIVER');
  const d = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status: 'ONLINE', lastSeenAt: new Date(), lat: at.lat, lng: at.lng, vehicleModel: 'Corolla', vehiclePlate: 'KJA482XY', ...extra } });
  made.drivers.push(d.id);
  return { id: d.id, userId };
}
async function endedRide(riderId, extra = {}) {
  const ride = await prisma.ride.create({ data: {
    riderId, status: 'CANCELLED', cancelStage: 'BEFORE_MATCH', cancelReason: SEARCH_TIMED_OUT_REASON, cancelledBy: 'system', cancelledAt: minutesAgo(1), createdAt: minutesAgo(6),
    pickupLat: YABA.lat, pickupLng: YABA.lng, pickupAddress: YABA.address, destLat: LEKKI.lat, destLng: LEKKI.lng, destAddress: LEKKI.address,
    fareEstimateNgn: 4200, riderOfferNgn: 4200, bookingSuggestedFareNgn: 5000, distanceKm: 18, durationSeconds: 2400, channel: 'APP', ...extra,
  } }).catch(async () => prisma.ride.create({ data: {
    riderId, status: 'CANCELLED', cancelStage: 'BEFORE_MATCH', cancelReason: SEARCH_TIMED_OUT_REASON, cancelledBy: 'system', cancelledAt: minutesAgo(1), createdAt: minutesAgo(6),
    pickupLat: YABA.lat, pickupLng: YABA.lng, pickupAddress: YABA.address, destLat: LEKKI.lat, destLng: LEKKI.lng, destAddress: LEKKI.address,
    fareEstimateNgn: 4200, riderOfferNgn: 4200, bookingSuggestedFareNgn: 5000, distanceKm: 18, durationSeconds: 2400, ...extra,
  } }));
  made.rides.push(ride.id);
  await markSearchEnded(redis, ride.id);
  return ride;
}
const bid = (d, ride, amount, isLate = true) => handleRideMessage('driver:accept',
  { rideId: ride.id, riderId: ride.riderId, etaSeconds: 300, agreedFareNgn: amount, ...(isLate ? { late: true } : {}) },
  { userId: d.userId, driverId: d.id, role: 'DRIVER' }, publisher, {}, redis);
const row = (d, ride) => prisma.driverBid.findUnique({ where: { rideId_driverId: { rideId: ride.id, driverId: d.id } } });
const standing = async (ride) => (await prisma.ride.findUnique({ where: { id: ride.id } })).status;

const sockets = [];
const consumerDeps = (extra = {}) => ({
  registry: { sendToUser: async (userId, type, payload) => { sockets.push({ userId, type, payload }); }, isUserConnected: async () => false, hasUser: () => false, sendToOwnSockets: async () => {}, sendToPage: async () => {} },
  redisClient: redis, publisher, ...extra,
});
/** The last RIDE_COUNTER_OFFER through the real consumer. */
const deliver = (extra) => handleRideEvent(events.filter((e) => e.eventType === 'RIDE_COUNTER_OFFER').at(-1), consumerDeps(extra), new Map());

test.before(async () => {
  console.info = console.log = console.warn = () => {};
  redis = new RedisClient(process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15');
  await redis.connect();
  await redis.send('FLUSHDB');
});
test.beforeEach(() => { process.env.LATE_BIDS_ENABLED = 'true'; events = []; pushes = []; sockets.length = 0; });
test.after(async () => {
  await prisma.riderNoShow.deleteMany({ where: { riderId: { in: made.users } } });
  await prisma.rideHold.deleteMany({ where: { rideId: { in: made.rides } } }).catch(() => {});
  await prisma.driverBid.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.ride.deleteMany({ where: { riderId: { in: made.users } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.walletReservation.deleteMany({ where: { userId: { in: made.users } } }).catch(() => {});
  await prisma.wallet.deleteMany({ where: { userId: { in: made.users } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
  await redis.disconnect().catch(() => {});
});

test('off (the default), or an older app: an ended search refuses bids exactly as before', async () => {
  const ride = await endedRide(await user('RIDER'));
  const d = await driver();
  await assert.rejects(bid(d, ride, 4500, false), /no longer open/, 'an older app');
  delete process.env.LATE_BIDS_ENABLED;
  await assert.rejects(bid(d, ride, 4500), /no longer open/, 'switched off');
  assert.equal(await row(d, ride), null);
  assert.deepEqual(await late.endedRequestsFor({ id: d.id, lat: null, lng: null }, [ride.id]), []);
  assert.equal(await late.lateViewFor(ride.riderId), null);
});

test('open for days; closed the moment it is taken, cancelled by the rider, replaced, or the account is gone', async () => {
  const d = await driver();
  const old = await endedRide(await user('RIDER'), { createdAt: minutesAgo(3 * 24 * 60) });
  assert.equal((await bid(d, old, 4500)).type, 'driver:accept:accepted', 'three days old and nobody took it');

  for (const [why, data] of [
    ['taken', { status: 'DRIVER_ASSIGNED', cancelStage: null, cancelReason: null }],
    ['done', { status: 'COMPLETED', cancelStage: null, cancelReason: null }],
    ['cancelled by the rider', { cancelReason: 'Changed my mind', cancelledBy: 'rider' }],
    ['a group seat', { groupRole: 'SEAT' }],
  ]) {
    const ride = await endedRide(await user('RIDER'));
    await prisma.ride.update({ where: { id: ride.id }, data });
    await assert.rejects(bid(await driver(), ride, 4500), /no longer open/, why);
  }
  const replaced = await endedRide(await user('RIDER'));
  const newer = await endedRide(replaced.riderId, { createdAt: new Date() });
  await assert.rejects(bid(await driver(), replaced, 4500), /no longer open/, 'a newer search is the one that counts');
  assert.equal((await bid(await driver(), newer, 4500)).type, 'driver:accept:accepted');

  const gone = await endedRide(await user('RIDER'));
  await prisma.user.update({ where: { id: gone.riderId }, data: { privyDid: `deleted:${gone.riderId}` } });
  await assert.rejects(bid(await driver(), gone, 4500), /no longer open/);
});

test('a late bid holds nothing, books nothing and never touches the rider\'s active ride; the rider is told once', async () => {
  const riderId = await user('RIDER', { phone: `+23480${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}` });
  const ride = await endedRide(riderId, { channel: 'WHATSAPP' });
  const phone = (await prisma.user.findUnique({ where: { id: riderId } })).phone;
  await bidState.setPhoneLookup(redis, riderId, phone);
  await bidState.markWhatsappInbound(redis, riderId);
  const sent = [];
  const real = global.fetch;
  global.fetch = async (url, init) => (String(url).startsWith('https://graph.facebook.com/') ? (sent.push(JSON.parse(init.body)), new Response('{}', { status: 200 })) : real(url, init));
  const notifier = { whatsappNotifier: { metaAccessToken: 't', metaPhoneNumberId: '1', ridePageUrl: () => 'https://app.test/ride' } };
  try {
    await bid(await driver(), ride, 4500);
    await deliver(notifier);
    await bid(await driver(), ride, 4700);
    await deliver(notifier);
  } finally { global.fetch = real; }
  assert.equal(sent.length, 1, 'one message, two bids');
  assert.equal(sent[0].interactive.action.parameters.display_text, 'See offer');
  assert.equal(sent[0].interactive.body.text, '*A driver can take you*\n31 Herbert Macaulay Way → 12 Admiralty Way\nTunde · ₦4,500');
  assert.equal(await standing(ride), 'CANCELLED');
  assert.equal(await bidState.getActiveRide(redis, riderId), null, 'still free to book anything');
  assert.equal(await bidState.getRideMeta(redis, ride.id), null);
  assert.equal(await prisma.rideHold.count({ where: { rideId: ride.id } }), 0);
  assert.equal(events.filter((e) => e.eventType === 'RIDE_OFFER_ACCEPTED').length, 0);
  assert.equal((await late.lateViewFor(riderId)).offers.length, 2);
});

test('an app rider: a push only to an app that can show it; at night an old search wakes nobody', async () => {
  const ride = await endedRide(await user('RIDER'));
  await bid(await driver(), ride, 4500);
  await deliver();
  assert.equal(pushes.length, 0, 'an older app: no push to nothing');
  await late.noteLateApp(redis, ride.riderId);
  await bid(await driver(), ride, 4600);
  await deliver();
  assert.equal(pushes.filter((p) => p.data?.type === 'ride:late_offer').length, late.quietNow(ride.createdAt) ? 0 : 1);
  assert.ok(sockets.some((s) => s.type === 'ride:late_offer' && s.userId === ride.riderId));
  const night = new Date('2026-11-30T22:30:00Z'); // 11:30 at night in Lagos
  assert.equal(late.quietNow(new Date(night.getTime() - 2 * 3600e3), night), true);
  assert.equal(late.quietNow(new Date(night.getTime() - 10 * 60e3), night), false, 'a search from minutes ago is told');
  assert.equal(late.quietNow(new Date('2026-11-30T09:00:00Z'), new Date('2026-11-30T12:00:00Z')), false);
});

test('the rider sees only drivers who are online and free now, nearest first', async () => {
  const ride = await endedRide(await user('RIDER'));
  const near = await driver();
  const far = await driver({ at: { lat: YABA.lat + 0.03, lng: YABA.lng } });
  const offline = await driver();
  const busy = await driver();
  for (const d of [far, near, offline, busy]) await bid(d, ride, 4500);
  await prisma.driver.update({ where: { id: offline.id }, data: { status: 'OFFLINE' } });
  const other = await endedRide(await user('RIDER'));
  await prisma.ride.update({ where: { id: other.id }, data: { status: 'IN_PROGRESS', driverId: busy.id, cancelReason: null, cancelStage: null } });
  assert.deepEqual((await late.lateViewFor(ride.riderId)).offers.map((o) => o.driverId), [near.id, far.id]);
});

test('yes: the same search runs again, through the real ride service, and the ordinary app accept books it', async () => {
  const riderId = await user('RIDER');
  await prisma.wallet.create({ data: { userId: riderId, balanceNgn: 10000 } });
  const ride = await endedRide(riderId, { createdAt: minutesAgo(26 * 60) });
  const d = await driver();
  await bid(d, ride, 4500);
  const first = await late.reopenLate(deps(), riderId, ride.id, 'app');
  assert.equal(first.ok, true);
  assert.deepEqual(first.waitingFor, [], 'a fresh bid is ready to accept');
  assert.equal(await standing(ride), 'MATCHING');
  assert.equal(await isSearchEnded(redis, ride.id), false);
  assert.equal((await rideClient.findActiveByRider(riderId)).id, ride.id, 'a day-old search is the rider\'s active ride again');
  assert.equal((await late.reopenLate(deps(), riderId, ride.id, 'app')).ok, false, 'a second phone opens nothing more');

  // The ride service takes it from the row: the driver who bid has it, with a full five minutes.
  const state = { onlineDrivers: new Map(), assignedDriversByRideId: new Map(), rideParticipantsByRideId: new Map(), gpsByRideId: new Map(), routeByRideId: new Map(), pendingMatchesByRideId: new Map() };
  const produced = [];
  const producer = new Proxy({}, { get: (_t, name) => async (payload) => { produced.push({ name: String(name), payload }); } });
  const service = createRideRequestedConsumer({ state, rideEnv: { MATCH_RADIUS_KM: '5', MAX_MATCH_ATTEMPTS: '200' }, rideEventsProducer: producer });
  const directed = events.filter((e) => e.eventType === 'RIDE_DISPATCH_DIRECTED');
  assert.equal(directed.length, 1);
  await service.handle(JSON.stringify(directed[0]), { topic: 'ride.events' });
  const offered = produced.filter((p) => p.name === 'broadcastRideOffer').flatMap((p) => p.payload.drivers.map((x) => x.driverId));
  assert.ok(offered.includes(d.id));
  const clock = Date.parse(produced.filter((p) => p.name === 'broadcastRideOffer').at(-1).payload.expiresAt) - Date.now();
  assert.ok(clock > 4.5 * 60_000 && clock <= 5 * 60_000 + 2000, `five minutes again, not what was left of yesterday's (${clock})`);
  for (const p of state.pendingMatchesByRideId.values()) if (p.timeout) clearTimeout(p.timeout);

  const answer = await handleRideMessage('ride:accept_offer', { rideId: ride.id, driverId: d.id, driverUserId: d.userId, agreedFareNgn: 4500, paymentMethod: 'wallet_balance' }, { userId: riderId, role: 'RIDER' }, publisher, {}, redis);
  assert.equal(answer.type, 'ride:accept_offer:accepted');
  assert.equal(Number((await walletClient.rideHoldOf(ride.id)).amountNgn ?? 4500), 4500);
  assert.equal((await rideClient.assignDriver(ride.id, d.id, { agreedFareNgn: 4500, riderId })).count, 1);
  assert.equal(await standing(ride), 'DRIVER_ASSIGNED');
  await assert.rejects(bid(await driver(), ride, 4000), /no longer open/, 'taken: closed to everyone else');
});

test('yes on the ride page: its search is live there with the offer in it, and its own accept books it', async () => {
  const riderId = await user('RIDER', { phone: `+23481${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}` });
  await prisma.wallet.create({ data: { userId: riderId, balanceNgn: 10000 } });
  const ride = await endedRide(riderId, { channel: 'WHATSAPP' });
  const d = await driver();
  await bid(d, ride, 4500);
  assert.equal((await late.reopenLate(deps(), riderId, ride.id, 'page')).ok, true);
  assert.equal(await bidState.getActiveRide(redis, riderId), ride.id);
  const bids = await bidState.getBids(redis, ride.id);
  assert.deepEqual(bids.map((b) => [b.driverId, b.counterOfferNgn]), [[d.id, 4500]]);
  const booked = await confirmRideWithOffer(deps(), riderId, ride.id, bids[0].bidId, { expectedFareNgn: 4500 });
  assert.equal(booked.ok, true, JSON.stringify(booked));
  assert.equal(events.filter((e) => e.eventType === 'RIDE_OFFER_ACCEPTED').length, 1);
});

test('an old bid, or a driver who has moved, is asked for again: not on the table until they send it', async () => {
  const ride = await endedRide(await user('RIDER'));
  const old = await driver();
  const moved = await driver();
  const fresh = await driver();
  for (const d of [old, moved, fresh]) await bid(d, ride, 4500);
  await prisma.$executeRaw`UPDATE "DriverBid" SET "updatedAt" = ${minutesAgo(20)} WHERE "rideId" = ${ride.id} AND "driverId" = ${old.id}`;
  await prisma.driver.update({ where: { id: moved.id }, data: { lat: YABA.lat + 0.03 } });
  const opened = await late.reopenLate(deps(), ride.riderId, ride.id, 'app');
  assert.equal(opened.ok, true);
  assert.equal(opened.waitingFor.length, 2);
  assert.deepEqual([(await row(old, ride)).status, (await row(moved, ride)).status, (await row(fresh, ride)).status], ['EXPIRED', 'EXPIRED', 'PENDING']);
  assert.equal(pushes.filter((p) => /Send your price again/.test(p.body)).length, 2);
  // They send it: an ordinary bid on an ordinary search.
  assert.equal((await bid(moved, ride, 4800, false)).type, 'driver:accept:accepted');
  assert.equal((await row(moved, ride)).status, 'PENDING');
});

test('yes is refused when the rider has a ride, when it is not theirs, or when every driver has left; nothing is opened', async () => {
  const ride = await endedRide(await user('RIDER'));
  const d = await driver();
  await bid(d, ride, 4500);
  assert.deepEqual(await late.reopenLate(deps(), await user('RIDER'), ride.id, 'app'), { ok: false, code: 'GONE' });
  await prisma.driver.update({ where: { id: d.id }, data: { status: 'OFFLINE' } });
  assert.deepEqual(await late.reopenLate(deps(), ride.riderId, ride.id, 'app'), { ok: false, code: 'NO_DRIVERS' });
  await prisma.driver.update({ where: { id: d.id }, data: { status: 'ONLINE' } });
  await bidState.setActiveRide(redis, ride.riderId, randomUUID());
  assert.deepEqual(await late.reopenLate(deps(), ride.riderId, ride.id, 'page'), { ok: false, code: 'BUSY' });
  await bidState.clearActiveRide(redis, ride.riderId);
  assert.equal(await standing(ride), 'CANCELLED');
});

test('"I don\'t need a ride": closed for every driver, told, and nothing can open or book it again', async () => {
  const ride = await endedRide(await user('RIDER'));
  const d = await driver();
  await bid(d, ride, 4500);
  const told = [];
  assert.equal(await late.closeLate({ ...deps(), tellDriver: async (userId, type, payload) => { told.push([userId, type, payload.reason]); } }, await user('RIDER'), ride.id), false, 'not someone else\'s');
  assert.equal(await late.closeLate({ ...deps(), tellDriver: async (userId, type, payload) => { told.push([userId, type, payload.reason]); } }, ride.riderId, ride.id), true);
  assert.deepEqual(told, [[d.userId, 'ride:bid_timeout', 'rider_cancelled']]);
  assert.equal((await row(d, ride)).status, 'CANCELLED');
  await assert.rejects(bid(d, ride, 4500), /no longer open/);
  assert.deepEqual(await late.reopenLate(deps(), ride.riderId, ride.id, 'app'), { ok: false, code: 'GONE' });
  assert.equal((await rideClient.assignDriver(ride.id, d.id, { riderId: ride.riderId })).count, 0);
});

test('two things at once: a yes and a no — exactly one wins', async () => {
  for (let i = 0; i < 5; i += 1) {
    const ride = await endedRide(await user('RIDER'));
    await bid(await driver(), ride, 4500);
    const [yes, no] = await Promise.all([late.reopenLate(deps(), ride.riderId, ride.id, 'app'), late.closeLate(deps(), ride.riderId, ride.id)]);
    assert.notEqual(yes.ok, no, `yes ${yes.ok}, no ${no}`);
    assert.equal(await standing(ride), yes.ok ? 'MATCHING' : 'CANCELLED');
  }
});

test('the driver\'s list: areas only, what happened to each, and what can be bid on; a request they never bid on too', async () => {
  const d = await driver();
  const open = await endedRide(await user('RIDER'));
  await bid(d, open, 4500);
  const never = await endedRide(await user('RIDER'));
  const taken = await endedRide(await user('RIDER'));
  await driverBidClient.record({ rideId: taken.id, driverId: d.id, driverUserId: d.userId, riderId: taken.riderId, amountNgn: 4000, etaSeconds: 60 });
  await prisma.driverBid.updateMany({ where: { rideId: taken.id }, data: { status: 'LOST', resolvedAt: new Date() } });
  await prisma.ride.update({ where: { id: taken.id }, data: { status: 'COMPLETED', matchedAt: new Date(), cancelReason: null, cancelStage: null } });
  const list = await late.endedRequestsFor({ id: d.id, lat: YABA.lat, lng: YABA.lng }, [never.id]);
  const by = Object.fromEntries(list.map((r) => [r.rideId, r]));
  assert.deepEqual([by[open.id].state, by[open.id].sent, by[open.id].yourBidNgn, by[open.id].riderOfferNgn], ['open', true, 4500, 4200]);
  assert.deepEqual([by[never.id].state, by[never.id].yourBidNgn], ['open', null]);
  assert.deepEqual([by[taken.id].state, by[taken.id].offer], ['taken', null]);
  assert.doesNotMatch(JSON.stringify(list), /Herbert Macaulay|Admiralty|6\.50950|3\.37110/, 'no street, no exact point');
  assert.ok(by[open.id].pickupArea && by[open.id].destArea);

  // Forty lost bids do not push an open one out; a story lasts ten minutes; their own trip is never "taken".
  const lost = await Promise.all(Array.from({ length: 40 }, async () => {
    const r = await endedRide(await user('RIDER'));
    await prisma.ride.update({ where: { id: r.id }, data: { status: 'COMPLETED', cancelReason: null, cancelStage: null, cancelledAt: null, matchedAt: new Date(Date.now() - 20 * 60_000) } });
    await driverBidClient.record({ rideId: r.id, driverId: d.id, driverUserId: d.userId, riderId: r.riderId, amountNgn: 4000, etaSeconds: 60 });
    await prisma.driverBid.updateMany({ where: { rideId: r.id }, data: { status: 'LOST', resolvedAt: new Date(Date.now() - 20 * 60_000) } });
    return r.id;
  }));
  const own = await endedRide(await user('RIDER'));
  await prisma.ride.update({ where: { id: own.id }, data: { status: 'DRIVER_EN_ROUTE', driverId: d.id, cancelReason: null, cancelStage: null } });
  const again = (await late.endedRequestsFor({ id: d.id, lat: null, lng: null }, [own.id, lost[0], never.id])).map((r) => r.rideId);
  assert.ok(again.includes(open.id) && again.includes(never.id));
  assert.ok(!again.includes(own.id) && !again.includes(lost[0]) && !again.includes(lost[39]));
});

test('cash no-show: only a cash ride, Arrived, the free minutes over, the driver\'s phone at the pickup; two, and cash is off until cleared', async () => {
  const riderId = await user('RIDER');
  const d = await driver({ at: { lat: YABA.lat + 0.001, lng: YABA.lng } });
  const waiting = (extra = {}) => ({ id: randomUUID(), riderId, driverId: d.id, status: 'ARRIVED', paymentMethod: 'CASH', arrivedAt: minutesAgo(6), pickupLat: YABA.lat, pickupLng: YABA.lng, groupRole: null, ...extra });
  for (const [why, ride] of [
    ['wallet ride', waiting({ paymentMethod: 'WALLET' })], ['inside the free minutes', waiting({ arrivedAt: minutesAgo(3) })],
    ['never arrived', waiting({ status: 'DRIVER_EN_ROUTE' })], ['driver far away', waiting({ pickupLat: YABA.lat + 0.05 })], ['group', waiting({ groupRole: 'SEAT' })],
  ]) assert.equal(await noteCashNoShow(ride), false, why);
  await prisma.driver.update({ where: { id: d.id }, data: { lastSeenAt: minutesAgo(10) } });
  assert.equal(await noteCashNoShow(waiting()), false, 'a phone not seen lately proves nothing');
  await prisma.driver.update({ where: { id: d.id }, data: { lastSeenAt: new Date() } });
  assert.equal(await riderNoShowClient.count(riderId), 0);

  const one = waiting();
  assert.equal(await noteCashNoShow(one), true);
  assert.equal(await noteCashNoShow(one), true);
  assert.equal(await riderNoShowClient.count(riderId), 1, 'the same ride counts once');
  assert.equal(await cashAllowedFor(riderId), true);
  await noteCashNoShow(waiting());
  assert.equal(await cashAllowedFor(riderId), false);
  const refused = await handleRideMessage('ride:accept_offer', { rideId: randomUUID(), driverId: d.id, driverUserId: d.userId, agreedFareNgn: 4500, paymentMethod: 'cash' }, { userId: riderId, role: 'RIDER' }, publisher, {}, redis);
  assert.equal(refused.payload.reason, 'cash_unavailable');
  await riderNoShowClient.clear(riderId);
  assert.equal(await cashAllowedFor(riderId), true, 'support gave it back');
});
