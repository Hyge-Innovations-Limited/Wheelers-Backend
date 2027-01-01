// Requests for offline Always online drivers (Timi, 1 Jan 2027): after 30 s with no bid, the offline Yes drivers of
// the area get "New ride near you … Tap to go online", and the ride is held for them. Pure rules, then the real
// loaders and the ride service against a real Postgres.
//
//   npm run build
//   node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/offline-request-alerts.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');

const alerts = require('../apps/ride-service/dist/handlers/offline-request-alerts.js');
const { createRideRequestedConsumer } = require('../apps/ride-service/dist/consumers/ride-requested.consumer.js');

const prisma = new PrismaClient();
const made = { users: [], drivers: [], rides: [] };
const realConsole = { ...console };
test.beforeEach(() => { console.log = console.info = console.warn = () => {}; });
test.afterEach(() => { Object.assign(console, realConsole); });
test.after(async () => {
  await prisma.driverLocationPoint.deleteMany({ where: { driverId: { in: made.drivers } } });
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

// Somewhere no real driver is: the middle of the Sahara.
const PICK = { lat: 23.4162, lng: 25.6628, address: '12 Sand Road, Dune, Nowhere' };
const DROP = { lat: 23.5, lng: 25.7, address: 'Far Oasis, Nowhere' };
const NOW = Date.parse('2027-01-01T20:00:00Z');
const ON = { mode: 'on', testers: new Set() };
const km = (k) => k / 111; // degrees of latitude

// ---- pure rules -------------------------------------------------------------------------------------------

const cand = (over = {}) => ({
  id: 'd1', userId: 'u1', phone: '+2348030000001', lat: null, lng: null, lastSeenAt: null,
  standbyLat: null, standbyLng: null, standbySeenAt: null, ...over,
});
const pick = (candidates, { areas = new Map(), lastSent = new Map(), config = ON, now = NOW } = {}) =>
  alerts.pickDrivers(PICK, candidates, areas, lastSent, config, now).map((d) => d.id);

test('config: off by default, testers by phone, junk is off', () => {
  assert.equal(alerts.offlineRequestsConfig({}).mode, 'off');
  assert.equal(alerts.offlineRequestsConfig({ OFFLINE_REQUESTS: 'junk' }).mode, 'off');
  const t = alerts.offlineRequestsConfig({ OFFLINE_REQUESTS: 'testers', OFFLINE_REQUESTS_TESTERS: '08030000001, +2349015208215' });
  assert.equal(t.mode, 'testers');
  assert.deepEqual([...t.testers], ['2348030000001', '2349015208215']);
  assert.equal(alerts.offlineRequestsConfig({ OFFLINE_REQUESTS: 'on' }).mode, 'on');
});

test('pickDrivers: fresh spot within 5 km, else the area within 3 km; off, testers and 10 minutes respected', () => {
  const fresh = (k, minsAgo = 10, kind = 'online') => cand(kind === 'online'
    ? { lat: PICK.lat + km(k), lng: PICK.lng, lastSeenAt: new Date(NOW - minsAgo * 60_000) }
    : { standbyLat: PICK.lat + km(k), standbyLng: PICK.lng, standbySeenAt: new Date(NOW - minsAgo * 60_000) });
  assert.deepEqual(pick([fresh(4)]), ['d1'], 'online spot 4 km, 10 min ago');
  assert.deepEqual(pick([fresh(4, 30, 'standby')]), ['d1'], 'rough spot 4 km, 30 min ago');
  assert.deepEqual(pick([fresh(6)]), [], 'fresh but 6 km');
  assert.deepEqual(pick([fresh(1, 61)]), [], 'close but 61 min old, no area');
  assert.deepEqual(pick([fresh(20, 5)], { areas: new Map([['d1', [[PICK.lat + km(2.5), PICK.lng]]]]) }), ['d1'], 'far now, but 2.5 km is their area');
  assert.deepEqual(pick([cand()], { areas: new Map([['d1', [[PICK.lat + km(3.5), PICK.lng]]]]) }), [], 'area 3.5 km away');
  assert.deepEqual(pick([fresh(1)], { config: { mode: 'off', testers: new Set() } }), []);
  assert.deepEqual(pick([fresh(1)], { config: { mode: 'testers', testers: new Set(['2349015208215']) } }), [], 'not a tester');
  assert.deepEqual(pick([fresh(1)], { config: { mode: 'testers', testers: new Set(['2348030000001']) } }), ['d1'], 'tester');
  assert.deepEqual(pick([fresh(1)], { lastSent: new Map([['d1', NOW - 9 * 60_000]]) }), [], 'one 9 min ago');
  assert.deepEqual(pick([fresh(1)], { lastSent: new Map([['d1', NOW - 10 * 60_000]]) }), ['d1'], '10 min on');
});

test('the words: short places and the rider\'s price', () => {
  assert.deepEqual(alerts.alertText({ pickup: PICK, destination: DROP, riderOfferNgn: 4500 }), {
    title: 'New ride near you',
    body: '12 Sand Road → Far Oasis · ₦4,500. Tap to go online.',
  });
});

// ---- real loaders and the ride service --------------------------------------------------------------------

async function user(role) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:offline-alerts:${id}`, role, name: `Alert ${role}`, phone: '+2348030000077' } });
  made.users.push(id);
  return id;
}
async function driver(extra = {}, points = []) {
  const userId = await user('DRIVER');
  const d = await prisma.driver.create({
    data: { userId, kycStatus: 'APPROVED', status: 'OFFLINE', autoOnlineAt: new Date(Date.now() - 86_400_000), lastSeenAt: new Date(Date.now() - 5 * 3_600_000), lat: PICK.lat + km(30), lng: PICK.lng, ...extra },
  });
  made.drivers.push(d.id);
  for (const [lat, lng, daysAgo] of points) {
    await prisma.driverLocationPoint.create({ data: { driverId: d.id, lat, lng, source: 'online', recordedAt: new Date(Date.now() - daysAgo * 86_400_000) } });
  }
  return { id: d.id, userId };
}
async function ride(riderId) {
  const r = await prisma.ride.create({
    data: { riderId, status: 'MATCHING', pickupLat: PICK.lat, pickupLng: PICK.lng, pickupAddress: PICK.address, destLat: DROP.lat, destLng: DROP.lng, destAddress: DROP.address, fareEstimateNgn: 4500, riderOfferNgn: 4500, paymentMethod: 'WALLET', channel: 'APP' },
  });
  made.rides.push(r.id);
  return r;
}
const requested = (r, riderId) => JSON.stringify({ eventType: 'RIDE_REQUESTED', rideId: r.id, riderId, pickup: PICK, destination: DROP, stops: [], fareEstimateNgn: 4500, paymentMethod: 'WALLET', riderOfferNgn: 4500, suggestedFareNgn: 4500, minOfferNgn: 3000, ratePerKmNgn: 300, channel: 'APP', timestamp: new Date().toISOString() });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function rideService() {
  const state = { onlineDrivers: new Map(), assignedDriversByRideId: new Map(), rideParticipantsByRideId: new Map(), gpsByRideId: new Map(), routeByRideId: new Map(), pendingMatchesByRideId: new Map() };
  const pushes = [];
  const producer = new Proxy({ pushUsers: async (p) => { pushes.push(p); } }, { get: (t, k) => t[k] ?? (async () => {}) });
  const offlineAlerts = alerts.createOfflineRequestAlerts({ pushUsers: producer.pushUsers, config: () => ON, afterMs: 30 });
  const consumer = createRideRequestedConsumer({ state, rideEnv: { MATCH_RADIUS_KM: '5', MAX_MATCH_ATTEMPTS: '5' }, rideEventsProducer: producer, assignRetryDelaysMs: [10], offlineAlerts });
  const stop = () => { for (const p of state.pendingMatchesByRideId.values()) if (p.timeout) clearTimeout(p.timeout); };
  return { state, pushes, consumer, stop };
}

test('a ride with no bid after the wait: the area\'s offline Yes drivers get it, held for them; not the others', async () => {
  const area = await driver({}, [[PICK.lat + km(1), PICK.lng, 3]]);        // drove here 3 days ago
  const nearNow = await driver({ lat: PICK.lat + km(2), lng: PICK.lng, lastSeenAt: new Date() }); // offline, seen just now
  const oldArea = await driver({}, [[PICK.lat + km(1), PICK.lng, 20]]);     // 20 days ago: not their area now
  const tappedOff = await driver({ autoOnlineOffByDriverAt: new Date() }, [[PICK.lat, PICK.lng, 1]]);
  const noYes = await driver({ autoOnlineAt: null }, [[PICK.lat, PICK.lng, 1]]);
  const online = await driver({ status: 'ONLINE' }, [[PICK.lat, PICK.lng, 1]]);

  const riderId = await user('RIDER');
  const r = await ride(riderId);
  const svc = rideService();
  try {
    await svc.consumer.handle(requested(r, riderId), { topic: 'ride.events' });
    assert.equal(svc.pushes.length, 0, 'nothing before the wait');
    await wait(400);
    assert.equal(svc.pushes.length, 1);
    const [push] = svc.pushes;
    const to = new Set(push.userIds);
    assert.ok(to.has(area.userId) && to.has(nearNow.userId));
    for (const d of [oldArea, tappedOff, noYes, online]) assert.equal(to.has(d.userId), false);
    assert.deepEqual(push.data, { type: 'auto_online', open: 'driver_home', rideId: r.id });
    assert.equal(push.inApp, false);
    assert.equal(push.title, 'New ride near you');
    const held = svc.state.pendingMatchesByRideId.get(r.id).directedDriverIds;
    assert.ok(held.has(area.id) && held.has(nearNow.id) && !held.has(oldArea.id));
  } finally {
    svc.stop();
  }
});

test('a bid in the wait, or the search gone: nothing sent', async () => {
  await driver({}, [[PICK.lat, PICK.lng, 1]]);
  const riderId = await user('RIDER');
  const svc = rideService();
  try {
    const bidOn = await ride(riderId);
    await svc.consumer.handle(requested(bidOn, riderId), { topic: 'ride.events' });
    svc.state.pendingMatchesByRideId.get(bidOn.id).counterOfferDrivers.set('someone', {});
    const gone = await ride(riderId);
    await svc.consumer.handle(requested(gone, riderId), { topic: 'ride.events' });
    svc.state.pendingMatchesByRideId.delete(gone.id);
    await wait(400);
    assert.equal(svc.pushes.length, 0);
  } finally {
    svc.stop();
  }
});
