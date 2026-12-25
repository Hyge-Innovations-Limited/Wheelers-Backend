// Rides for later stay listed in drivers' normal feed (Timi, 25 Dec 2026: "keep searching, like Bolt").
//
//   A ride for later booked in the app stays open (MATCHING) until go-live, 15 min before pickup. A quiet search goes
//   back to the list, never ended; a bid or a new price wakes it; at go-live a sweep wakes it for a last normal search
//   that ends 10 min before pickup. It is never the rider's "current search", never stale, never superseded, and a
//   driver's offer on it can be accepted while that driver is offline. WhatsApp rides for later: as before.
//
// Real Postgres.
//
//   npm run build
//   node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/scheduled-listing.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');

const { rideClient } = require('../packages/db/dist/index.js');
const { matchDriver } = require('../apps/ride-service/dist/handlers/match-driver.handler.js');
const { isListed, listedUntil } = require('../packages/config/dist/index.js');
const { createRideRequestedConsumer } = require('../apps/ride-service/dist/consumers/ride-requested.consumer.js');
const { createRideEventsProducer } = require('../apps/ride-service/dist/producers/ride-events.producer.js');
const { listedRidesNear } = require('../apps/api-gateway/dist/rides/scheduled-listing.js');
const { acceptOfferInApp } = require('../apps/api-gateway/dist/rides/app-accept.js');
const { handleRideEvent } = require('../apps/api-gateway/dist/kafka/consumer.js');
const { RedisClient } = require('../apps/api-gateway/dist/redis/client.js');

const prisma = new PrismaClient();
const made = { users: [], rides: [], drivers: [] };
const realConsole = { ...console };
test.beforeEach(() => { console.log = console.info = console.warn = console.error = () => {}; process.env.SCHEDULED_BOOK_AHEAD = 'on'; });
test.afterEach(() => { Object.assign(console, realConsole); delete process.env.SCHEDULED_BOOK_AHEAD; });
test.after(async () => {
  await prisma.rideHold.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.transaction.deleteMany({ where: { OR: [{ wallet: { userId: { in: made.users } } }, { referenceId: { in: made.rides } }] } });
  await prisma.driverBid.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.rideStop.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.wallet.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

const MIN = 60_000;
// Far from any real test data, so the feed reads only these rides.
const PICK = { lat: 9.7731, lng: 7.8986, address: 'Listed test pickup' };
const DROP = { lat: 9.7579, lng: 7.9951, address: 'Listed test drop' };

async function user(role, name) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:listed:${id}`, role, name, phone: '+2348030000089' } });
  made.users.push(id);
  return id;
}
async function rider(balanceNgn = 20_000) {
  const id = await user('RIDER', 'Ada Obi');
  await prisma.wallet.create({ data: { userId: id, balanceNgn } });
  return id;
}
async function driver({ status = 'ONLINE', userId } = {}) {
  const uid = userId ?? await user('DRIVER', 'Tunde Bello');
  const d = await prisma.driver.create({ data: { userId: uid, kycStatus: 'APPROVED', status, lastSeenAt: status === 'OFFLINE' ? new Date(Date.now() - 6 * 60 * MIN) : new Date(), vehicleModel: 'Corolla', vehiclePlate: 'KJA1', lat: PICK.lat + 0.005, lng: PICK.lng } });
  made.drivers.push(d.id);
  if (!userId) await prisma.wallet.create({ data: { userId: uid, balanceNgn: 0 } });
  return { id: d.id, userId: uid };
}
async function ride(riderId, extra = {}) {
  const r = await prisma.ride.create({
    data: { riderId, status: 'MATCHING', pickupLat: PICK.lat, pickupLng: PICK.lng, pickupAddress: PICK.address, destLat: DROP.lat, destLng: DROP.lng, destAddress: DROP.address, fareEstimateNgn: 5000, riderOfferNgn: 5000, distanceKm: 11, paymentMethod: 'WALLET', channel: 'APP', ...extra },
  });
  made.rides.push(r.id);
  return r;
}
const inMin = (m) => new Date(Date.now() + m * MIN);
function rideService() {
  const state = { onlineDrivers: new Map(), assignedDriversByRideId: new Map(), rideParticipantsByRideId: new Map(), gpsByRideId: new Map(), routeByRideId: new Map(), pendingMatchesByRideId: new Map() };
  const wire = [];
  const producer = createRideEventsProducer({ send: async (_topic, value) => { wire.push(value); }, sendBatch: async (batch) => { for (const m of batch) wire.push(m.value); } });
  const consumer = createRideRequestedConsumer({ state, rideEnv: { MATCH_RADIUS_KM: '5', MAX_MATCH_ATTEMPTS: '5' }, rideEventsProducer: producer, assignRetryDelaysMs: [10] });
  const stop = () => { for (const p of state.pendingMatchesByRideId.values()) if (p.timeout) clearTimeout(p.timeout); };
  return { state, wire, consumer, stop };
}
const timeoutsFor = (wire, rideId) => wire.map((e) => (typeof e === 'string' ? JSON.parse(e) : e)).filter((e) => e.eventType === 'RIDE_BID_TIMEOUT' && e.rideId === rideId);
const bid = (r, d, riderId) => JSON.stringify({ eventType: 'RIDE_COUNTER_OFFER', rideId: r.id, riderId, driverId: d.id, driverUserId: d.userId, counterOfferNgn: 5500, driverName: 'Tunde Bello', driverRating: 4.8, vehiclePlate: 'KJA1', vehicleModel: 'Corolla', etaSeconds: 300, timestamp: new Date().toISOString() });
/** Ends the search now: runs its 5-min timer's callback, then waits for its reads. */
async function endSearchNow(svc, rideId) {
  const pending = svc.state.pendingMatchesByRideId.get(rideId);
  assert.ok(pending?.timeout, 'a search is running');
  pending.timeout._onTimeout();
  await new Promise((resolve) => setTimeout(resolve, 600));
}

// ── The rule ────────────────────────────────────────────────────────────────

test('listed: an app ride for later more than 16 min out; never WhatsApp, a group, or with the switch off', () => {
  const app = { scheduledFor: inMin(120), channel: 'APP', groupRole: null };
  assert.equal(isListed(app), true);
  assert.equal(listedUntil(app), app.scheduledFor.getTime() - 15 * MIN);
  assert.equal(isListed({ ...app, scheduledFor: inMin(15.5) }), false, 'go-live a minute away or past');
  assert.equal(listedUntil({ ...app, channel: 'WHATSAPP' }), null);
  assert.equal(listedUntil({ ...app, groupRole: 'TRIP' }), null);
  assert.equal(listedUntil({ ...app, scheduledFor: null }), null);
  process.env.SCHEDULED_BOOK_AHEAD = 'off';
  assert.equal(listedUntil(app), null);
});

// ── The search's end ────────────────────────────────────────────────────────

test('a listed ride gone quiet goes back to the list: no timeout, still open, nothing kept in memory', async () => {
  const riderId = await rider();
  const r = await ride(riderId, { scheduledFor: inMin(180) });
  const d = await driver();
  const svc = rideService();
  try {
    await svc.consumer.handle(bid(r, d, riderId), { topic: 'ride.events' });
    await endSearchNow(svc, r.id);
    assert.equal(timeoutsFor(svc.wire, r.id).length, 0);
    assert.equal((await prisma.ride.findUnique({ where: { id: r.id } })).status, 'MATCHING');
    assert.equal(svc.state.pendingMatchesByRideId.has(r.id), false);
  } finally { svc.stop(); }
});

test('a ride for now still ends at its timeout, as before', async () => {
  const riderId = await rider();
  const r = await ride(riderId);
  const d = await driver();
  const svc = rideService();
  try {
    await svc.consumer.handle(bid(r, d, riderId), { topic: 'ride.events' });
    await endSearchNow(svc, r.id);
    assert.equal(timeoutsFor(svc.wire, r.id).length, 1);
  } finally { svc.stop(); }
});

test('a WhatsApp ride for later still ends at its timeout, as before', async () => {
  const riderId = await rider();
  const r = await ride(riderId, { scheduledFor: inMin(180), channel: 'WHATSAPP' });
  const d = await driver();
  const svc = rideService();
  try {
    await svc.consumer.handle(bid(r, d, riderId), { topic: 'ride.events' });
    await endSearchNow(svc, r.id);
    assert.equal(timeoutsFor(svc.wire, r.id).length, 1);
  } finally { svc.stop(); }
});

test('past go-live with 4 min still to its end: searched once more, not ended', async () => {
  const riderId = await rider();
  const r = await ride(riderId, { scheduledFor: inMin(14) });
  const d = await driver();
  const svc = rideService();
  try {
    await svc.consumer.handle(bid(r, d, riderId), { topic: 'ride.events' });
    const first = svc.state.pendingMatchesByRideId.get(r.id).timeout;
    await endSearchNow(svc, r.id);
    assert.equal(timeoutsFor(svc.wire, r.id).length, 0);
    const again = svc.state.pendingMatchesByRideId.get(r.id);
    assert.ok(again?.timeout && again.timeout !== first, 'a new search is running');
  } finally { svc.stop(); }
});

test('the last search ending near 10 min before pickup ends the ride, as any search', async () => {
  const riderId = await rider();
  const r = await ride(riderId, { scheduledFor: inMin(11) });
  const d = await driver();
  const svc = rideService();
  try {
    await svc.consumer.handle(bid(r, d, riderId), { topic: 'ride.events' });
    await endSearchNow(svc, r.id);
    assert.equal(timeoutsFor(svc.wire, r.id).length, 1);
  } finally { svc.stop(); }
});

// ── Go-live ─────────────────────────────────────────────────────────────────

test('go-live sweep: wakes app rides 10-16 min out; not one still listed, not WhatsApp, not one already searching', async () => {
  const riderId = await rider();
  const due = await ride(riderId, { scheduledFor: inMin(15) });
  const listed = await ride(riderId, { scheduledFor: inMin(120) });
  const chat = await ride(riderId, { scheduledFor: inMin(15), channel: 'WHATSAPP' });
  const late = await ride(riderId, { scheduledFor: inMin(8) });
  const svc = rideService();
  try {
    await svc.consumer.wakeDueListedRides();
    assert.equal(svc.state.pendingMatchesByRideId.has(due.id), true);
    assert.equal(svc.state.pendingMatchesByRideId.has(listed.id), false);
    assert.equal(svc.state.pendingMatchesByRideId.has(chat.id), false);
    assert.equal(svc.state.pendingMatchesByRideId.has(late.id), false);
    const timer = svc.state.pendingMatchesByRideId.get(due.id).timeout;
    await svc.consumer.wakeDueListedRides();
    assert.equal(svc.state.pendingMatchesByRideId.get(due.id).timeout, timer, 'a running search is left alone');
  } finally { svc.stop(); }
});

// ── Never stale, never the current search ───────────────────────────────────

test('stale sweep: a listed ride is kept, a ride for now (no pickup time) is still swept', async () => {
  const riderId = await rider();
  const old = new Date(Date.now() - 60 * MIN);
  const listed = await ride(riderId, { scheduledFor: inMin(180) });
  const now = await ride(riderId);
  const chat = await ride(riderId, { scheduledFor: inMin(180), channel: 'WHATSAPP' });
  await prisma.$executeRaw`UPDATE "Ride" SET "updatedAt" = ${old} WHERE id IN (${listed.id}, ${now.id}, ${chat.id})`;
  const keepAfter = new Date(Date.now() + 10 * MIN - 2 * MIN);
  const stale = (await rideClient.findStaleUnmatched(new Date(Date.now() - 7 * MIN), 5000, undefined, keepAfter)).map((x) => x.id);
  assert.equal(stale.includes(listed.id), false);
  assert.equal(stale.includes(now.id), true, 'NOT(null > x) must not drop rides for now');
  assert.equal(stale.includes(chat.id), true);
  const before = (await rideClient.findStaleUnmatched(new Date(Date.now() - 7 * MIN), 5000)).map((x) => x.id);
  assert.equal(before.includes(listed.id), true, 'no keepListedAfter: by age alone, as before');
});

test("an app ride for later is not the rider's current search and holds no other booking; switch off: as before", async () => {
  const riderId = await rider();
  const listed = await ride(riderId, { scheduledFor: inMin(180) });
  assert.equal(await rideClient.findActiveByRider(riderId), null);
  assert.equal(await rideClient.findOtherLiveRide(riderId), null);
  // Its last search too: it stays on the Scheduled screen until a driver is chosen.
  await ride(riderId, { scheduledFor: inMin(14) });
  assert.equal(await rideClient.findActiveByRider(riderId), null);
  const now = await ride(riderId);
  assert.equal((await rideClient.findActiveByRider(riderId))?.id, now.id, 'a ride for now still is');
  await prisma.ride.update({ where: { id: now.id }, data: { status: 'CANCELLED' } });
  const chat = await ride(riderId, { scheduledFor: inMin(180), channel: 'WHATSAPP' });
  assert.equal((await rideClient.findActiveByRider(riderId))?.id, chat.id, 'WhatsApp: as before');
  await prisma.ride.update({ where: { id: chat.id }, data: { status: 'CANCELLED' } });
  process.env.SCHEDULED_BOOK_AHEAD = 'off';
  assert.ok(await rideClient.findActiveByRider(riderId), 'switch off: an open ride for later counts, as before');
  assert.ok(listed);
});

// ── The drivers' feed ───────────────────────────────────────────────────────

test("drivers' feed: listed rides as request cards, however far; not WhatsApp, going live, or the driver's own", async () => {
  const riderId = await rider();
  const near = await ride(riderId, { scheduledFor: inMin(240), riderOfferNgn: 6500 });
  const farLater = await ride(riderId, { scheduledFor: inMin(240), pickupLat: PICK.lat + 0.5 });
  const far = await ride(riderId, { scheduledFor: inMin(50), pickupLat: PICK.lat + 0.5 });
  const nearSoon = await ride(riderId, { scheduledFor: inMin(50) });
  const chat = await ride(riderId, { scheduledFor: inMin(240), channel: 'WHATSAPP' });
  const live = await ride(riderId, { scheduledFor: inMin(14) });
  const point = { lat: PICK.lat + 0.01, lng: PICK.lng };
  const items = await listedRidesNear(point);
  const ids = items.map((x) => x.rideId);
  assert.ok(ids.includes(near.id));
  assert.ok(ids.includes(farLater.id), '55 km away, 4 h off: seen (Timi, 25 Dec 2026: any distance)');
  assert.ok(ids.includes(nearSoon.id), 'inside the last hour: still seen nearby');
  assert.ok(ids.includes(far.id), '55 km away, 50 min off: seen too (Timi: regardless of any edge case)');
  for (const gone of [chat, live]) assert.equal(ids.includes(gone.id), false);
  const card = items.find((x) => x.rideId === near.id);
  assert.equal(card.scheduled, true);
  assert.equal(card.listed, true);
  assert.equal(card.riderOfferNgn, 6500);
  assert.equal(card.paymentMethod, 'WALLET');
  assert.equal(card.riderName, 'Ada');
  assert.equal(card.expiresAt, new Date(near.scheduledFor.getTime() - 15 * MIN).toISOString());
  assert.equal((await listedRidesNear(point, riderId)).some((x) => x.rideId === near.id), false, "not the driver's own");
  process.env.SCHEDULED_BOOK_AHEAD = 'off';
  assert.deepEqual((await listedRidesNear(point)).filter((x) => x.rideId === near.id), []);
});

// ── Accepting an offer made hours ago ───────────────────────────────────────

test('the rider accepts an offer on a listed ride while its driver is offline: booked ahead', async () => {
  const riderId = await rider();
  const r = await ride(riderId, { scheduledFor: inMin(240) });
  const d = await driver({ status: 'OFFLINE' });
  const row = await prisma.driverBid.create({ data: { rideId: r.id, driverId: d.id, driverUserId: d.userId, riderId, amountNgn: 5500, etaSeconds: 300 } });
  const events = [];
  const result = await acceptOfferInApp({ publisher: { publishRideEvent: async (e) => { events.push(e); }, publishWalletEvent: async () => {} } }, riderId, { rideId: r.id, driverId: d.id, driverUserId: d.userId, bidId: row.id, paymentMethod: 'WALLET', agreedFareNgn: 5500 });
  assert.notEqual(result.payload?.reason, 'driver_unavailable', JSON.stringify(result.payload));
  assert.ok(events.some((e) => e.eventType === 'RIDE_OFFER_ACCEPTED'), JSON.stringify(result));
});

// ── The rider hears of an offer ─────────────────────────────────────────────

test("an offer on an app ride for later is its own event (never merged into another search); a ride for now's is as before", async () => {
  const redisClient = new RedisClient(process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15');
  await redisClient.connect();
  try {
    const riderId = await rider();
    const later = await ride(riderId, { scheduledFor: inMin(240) });
    const now = await ride(riderId);
    const d = await driver();
    const toApp = [];
    const deps = {
      registry: { sendToUser: async (userId, type, payload) => { toApp.push({ userId, type, payload }); }, hasUser: () => true, isUserConnected: async () => true },
      redisClient,
      publisher: { publishRideEvent: async () => {}, publishNotificationEvent: async () => {}, publishWalletEvent: async () => {}, publishDriverEvent: async () => {} },
    };
    for (const r of [later, now]) await handleRideEvent(JSON.parse(bid(r, d, riderId)), deps, new Map());
    const typeFor = (rideId) => toApp.filter((m) => m.userId === riderId && m.payload?.rideId === rideId && /offer/.test(m.type)).map((m) => m.type);
    assert.deepEqual(typeFor(later.id), ['ride:scheduled_offer']);
    assert.deepEqual(typeFor(now.id), ['ride:counter_offer']);
  } finally { await redisClient.disconnect?.().catch?.(() => {}); }
});

test('every search of a ride for later goes to drivers however far, to the end; a ride for now as before', async () => {
  const riderId = await rider();
  const d = await driver();
  await prisma.driver.update({ where: { id: d.id }, data: { lat: PICK.lat + 0.4, lng: PICK.lng, lastSeenAt: new Date() } });
  const ask = (extra) => matchDriver({
    rideEnv: { MATCH_RADIUS_KM: '5', MAX_MATCH_ATTEMPTS: '5' },
    onlineDrivers: new Map(),
    rideRequested: { eventType: 'RIDE_REQUESTED', rideId: randomUUID(), riderId, pickup: PICK, destination: DROP, timestamp: new Date().toISOString(), ...extra },
  });
  const got = (result) => result.ok && result.drivers.some((x) => x.driverId === d.id);
  assert.equal(got(await ask({ scheduled: true, scheduledFor: inMin(240).toISOString() })), true, '44 km away, 4 h off');
  assert.equal(got(await ask({ scheduled: true, scheduledFor: inMin(14).toISOString() })), true, 'its last search at go-live too');
  assert.equal(got(await ask({})), false, 'a ride for now: the normal radius');
});
