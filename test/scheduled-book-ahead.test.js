// Rides for later work like rides for now (Timi, 23 Dec 2026).
//
//   The search opens at booking (SCHEDULED_BOOK_AHEAD=on), the same bids and accept. A deal sealed more than 15 min
//   before pickup waits as BOOKED: money held, the driver free for other rides. 15 min before it goes live (a normal
//   match). The booked driver offline then (or still on another trip 10 min before): cancelled, money back. Drivers
//   see "Scheduled ride · 9:30 AM", every approved offline driver is alerted, it is wallet only, and both sides are
//   reminded from an hour out every 10 min, then at 5 and 2 min.
//
// Real Postgres; Redis database 15 for the gateway's pushes.
//
//   npm run build
//   node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/scheduled-book-ahead.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');

const { walletClient, scheduledRideClient } = require('../packages/db/dist/index.js');
const { dueReminderStep, dueDayReminder, SCHEDULED_CANCEL_REASONS, bookAheadApplies, lagosTime } = require('../packages/config/dist/index.js');
const { RedisClient } = require('../apps/api-gateway/dist/redis/client.js');
const { createRideRequestedConsumer } = require('../apps/ride-service/dist/consumers/ride-requested.consumer.js');
const { createRideEventsProducer } = require('../apps/ride-service/dist/producers/ride-events.producer.js');
const { runBookedTick } = require('../apps/ride-service/dist/handlers/scheduled-rides.handler.js');
const { handleRideMessage } = require('../apps/api-gateway/dist/websocket/handlers/ride.handler.js');
const { handleRideEvent } = require('../apps/api-gateway/dist/kafka/consumer.js');
const { cashAllowedFor } = require('../apps/api-gateway/dist/rides/cash-no-show.js');
const { acceptOfferInApp } = require('../apps/api-gateway/dist/rides/app-accept.js');

const prisma = new PrismaClient();
const made = { users: [], rides: [], drivers: [], scheduled: [] };
const realConsole = { ...console };
test.beforeEach(() => { console.log = console.info = console.warn = console.error = () => {}; });
test.afterEach(() => { Object.assign(console, realConsole); delete process.env.SCHEDULED_BOOK_AHEAD; delete process.env.CASH_RIDES_ENABLED; });
test.after(async () => {
  await prisma.rideHold.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.transaction.deleteMany({ where: { OR: [{ wallet: { userId: { in: made.users } } }, { referenceId: { in: made.rides } }] } });
  await prisma.driverBid.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.scheduledRide.deleteMany({ where: { id: { in: made.scheduled } } });
  await prisma.rideStop.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.wallet.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

const MIN = 60_000;
const PICK = { lat: 9.6731, lng: 7.9986, address: 'Test pickup for later' };
const DROP = { lat: 9.6579, lng: 8.0951, address: 'Test drop for later' };

async function user(role, name) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:later:${id}`, role, name: name ?? `Later ${role}`, phone: '+2348030000088' } });
  made.users.push(id);
  return id;
}
async function rider(balanceNgn = 20_000) {
  const id = await user('RIDER', 'Ada Obi');
  await prisma.wallet.create({ data: { userId: id, balanceNgn } });
  return id;
}
async function driver({ status = 'ONLINE', lat = PICK.lat + 0.005, lng = PICK.lng } = {}) {
  const userId = await user('DRIVER', 'Tunde Bello');
  const d = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status, lastSeenAt: new Date(), vehicleModel: 'Corolla', vehiclePlate: 'KJA1', lat, lng } });
  made.drivers.push(d.id);
  await prisma.wallet.create({ data: { userId, balanceNgn: 0 } });
  return { id: d.id, userId };
}
async function ride(riderId, extra = {}) {
  const r = await prisma.ride.create({
    data: { riderId, status: 'MATCHING', pickupLat: PICK.lat, pickupLng: PICK.lng, pickupAddress: PICK.address, destLat: DROP.lat, destLng: DROP.lng, destAddress: DROP.address, fareEstimateNgn: 5000, riderOfferNgn: 5000, paymentMethod: 'WALLET', channel: 'APP', ...extra },
  });
  made.rides.push(r.id);
  return r;
}
async function forLater(riderId, rideId, scheduledFor, extra = {}) {
  const s = await prisma.scheduledRide.create({
    data: { riderId, scheduledFor, status: 'DISPATCHED', requestedRideId: rideId, pickupLat: PICK.lat, pickupLng: PICK.lng, pickupAddress: PICK.address, destLat: DROP.lat, destLng: DROP.lng, destAddress: DROP.address, fareEstimateNgn: 5000, ...extra },
  });
  made.scheduled.push(s.id);
  return s;
}
function rideService() {
  const state = { onlineDrivers: new Map(), assignedDriversByRideId: new Map(), rideParticipantsByRideId: new Map(), gpsByRideId: new Map(), routeByRideId: new Map(), pendingMatchesByRideId: new Map() };
  const wire = [];
  const producer = createRideEventsProducer({ send: async (_topic, value) => { wire.push(value); }, sendBatch: async (batch) => { for (const m of batch) wire.push(m.value); } });
  const consumer = createRideRequestedConsumer({ state, rideEnv: { MATCH_RADIUS_KM: '5', MAX_MATCH_ATTEMPTS: '5' }, rideEventsProducer: producer, assignRetryDelaysMs: [10] });
  const stop = () => { for (const p of state.pendingMatchesByRideId.values()) if (p.timeout) clearTimeout(p.timeout); };
  return { state, wire, producer, consumer, stop };
}
const accepted = (r, d, riderId, fare = 5000) => JSON.stringify({ eventType: 'RIDE_OFFER_ACCEPTED', rideId: r.id, riderId, driverId: d.id, driverUserId: d.userId, agreedFareNgn: fare, paymentMethod: 'WALLET', timestamp: new Date().toISOString() });
async function testRedis() {
  const client = new RedisClient(process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15');
  await client.connect();
  return client;
}
function gateway(redisClient) {
  const toApp = [];
  const pushes = [];
  const rideEvents = [];
  return {
    toApp, pushes, rideEvents,
    deps: {
      registry: { sendToUser: async (userId, type, payload) => { toApp.push({ userId, type, payload }); }, hasUser: () => true, isUserConnected: async () => true },
      redisClient,
      publisher: {
        publishRideEvent: async (e) => { rideEvents.push(e); },
        publishNotificationEvent: async (e) => { if (e.eventType === 'PUSH_SEND') pushes.push(e); },
        publishWalletEvent: async () => {},
        publishDriverEvent: async () => {},
      },
    },
  };
}

// ── The reminder steps ──────────────────────────────────────────────────────

test('reminders: every 10 min from an hour out, then 5 and 2; a missed step said once; nothing inside 2 min', () => {
  assert.equal(dueReminderStep(75, 90), null, 'between 90 min and an hour: nothing new');
  assert.equal(dueReminderStep(60, null), 60);
  assert.equal(dueReminderStep(59.5, 60), null, 'the same step is never said twice');
  assert.equal(dueReminderStep(50, 60), 50);
  assert.equal(dueReminderStep(45, null), 50, 'booked at 45 min: the nearest passed step, at once');
  assert.equal(dueReminderStep(25, null), 30, 'sealed 25 min before: one reminder now');
  assert.equal(dueReminderStep(20, 30), 20);
  assert.equal(dueReminderStep(7, null), 10, 'sealed 7 min before: one now');
  assert.equal(dueReminderStep(5, 10), 5);
  assert.equal(dueReminderStep(2, 5), 2, 'the 2 min one');
  assert.equal(dueReminderStep(1.2, 5), null, 'never inside the last 2 minutes');
  assert.equal(dueReminderStep(1.9, 2), null);
});

test('drivers from two hours out (29 Dec 2026): 120 and 90 are the driver\'s alone, the rider\'s start at 60', () => {
  const { driverOnlyReminder } = require('../packages/config/dist/index.js');
  assert.equal(dueReminderStep(130, null), null, 'more than two hours out: nothing yet');
  assert.equal(dueReminderStep(120, null), 120);
  assert.equal(dueReminderStep(100, null), 120, 'booked 100 min before: the 2 h step at once');
  assert.equal(dueReminderStep(100, 120), null);
  assert.equal(dueReminderStep(90, 120), 90);
  assert.equal(dueReminderStep(75, null), 90, 'booked 75 min before: the 90 min step at once');
  assert.equal(dueReminderStep(60, 90), 60);
  assert.equal(driverOnlyReminder(120), true);
  assert.equal(driverOnlyReminder(90), true);
  assert.equal(driverOnlyReminder(60), false, 'an hour out: both');
  assert.equal(driverOnlyReminder(10), false);
});

test('book-ahead rule: on, more than 15 min away, the app or the WhatsApp page; never a group', () => {
  const now = Date.now();
  process.env.SCHEDULED_BOOK_AHEAD = 'on';
  assert.equal(bookAheadApplies({ scheduledFor: new Date(now + 16 * MIN), channel: 'APP' }, now), true);
  assert.equal(bookAheadApplies({ scheduledFor: new Date(now + 14 * MIN), channel: 'APP' }, now), false, 'inside 15 min: live at once');
  assert.equal(bookAheadApplies({ scheduledFor: new Date(now + 3 * 60 * MIN), channel: 'WHATSAPP' }, now), true, 'WhatsApp too (23 Dec 2026)');
  assert.equal(bookAheadApplies({ scheduledFor: new Date(now + 3 * 60 * MIN), channel: 'APP', groupRole: 'TRIP' }, now), false);
  assert.equal(bookAheadApplies({ scheduledFor: null, channel: 'APP' }, now), false, 'a ride for now');
  delete process.env.SCHEDULED_BOOK_AHEAD;
  assert.equal(bookAheadApplies({ scheduledFor: new Date(now + 3 * 60 * MIN), channel: 'APP' }, now), false, 'switch off: as before');
});

// ── The ride service ────────────────────────────────────────────────────────

test('a ride for later: its row keeps the pickup time, every offer says scheduled, and every approved offline driver is alerted', async () => {
  const riderId = await rider();
  const r = await ride(riderId);
  const online = await driver();
  const offline = await driver({ status: 'OFFLINE', lat: 6.4, lng: 3.4 });
  const at = new Date(Date.now() + 3 * 60 * MIN);
  const svc = rideService();
  try {
    await svc.consumer.handle(JSON.stringify({ eventType: 'RIDE_REQUESTED', rideId: r.id, riderId, pickup: PICK, destination: DROP, stops: [], fareEstimateNgn: 5000, paymentMethod: 'WALLET', riderOfferNgn: 5000, suggestedFareNgn: 5000, minOfferNgn: 3500, ratePerKmNgn: 300, channel: 'APP', scheduled: true, scheduledFor: at.toISOString(), timestamp: new Date().toISOString() }), { topic: 'ride.events' });
    // (The row was made by the test, so the create is skipped: its time is written by the dispatcher's event on a real ride.)
    const offer = svc.wire.find((e) => e.eventType === 'RIDE_OFFER_SENT' && e.driverId === online.id);
    assert.ok(offer, 'the online driver nearby got the request');
    assert.equal(offer.scheduled, true);
    assert.equal(offer.scheduledFor, at.toISOString());
    const pushToOnline = svc.wire.find((e) => e.eventType === 'PUSH_SEND' && e.userId === online.userId);
    assert.match(pushToOnline.title, /^Scheduled ride · /);
    const pushToOffline = svc.wire.find((e) => e.eventType === 'PUSH_SEND' && e.userId === offline.userId);
    assert.ok(pushToOffline, 'the offline driver, far away, got a push');
    assert.match(pushToOffline.title, /^Scheduled ride · /);
    assert.match(pushToOffline.body, /Go online to bid\.$/);
    assert.equal(pushToOffline.data.scheduled, 'true');
    assert.equal(pushToOffline.data.type, 'ride:request');
    assert.ok(svc.state.pendingMatchesByRideId.get(r.id).directedDriverIds.has(offline.id), 'held for them: sent the moment they go online');
  } finally { svc.stop(); }
});

test('a ride for now alerts no offline driver', async () => {
  const riderId = await rider();
  const r = await ride(riderId);
  const offline = await driver({ status: 'OFFLINE', lat: 6.4, lng: 3.4 });
  const svc = rideService();
  try {
    await svc.consumer.handle(JSON.stringify({ eventType: 'RIDE_REQUESTED', rideId: r.id, riderId, pickup: PICK, destination: DROP, stops: [], fareEstimateNgn: 5000, paymentMethod: 'WALLET', riderOfferNgn: 5000, suggestedFareNgn: 5000, minOfferNgn: 3500, ratePerKmNgn: 300, channel: 'APP', timestamp: new Date().toISOString() }), { topic: 'ride.events' });
    assert.equal(svc.wire.filter((e) => e.eventType === 'PUSH_SEND' && e.userId === offline.userId).length, 0);
  } finally { svc.stop(); }
});

test('booked ahead: accepted 3 h before pickup, the ride waits as BOOKED (RIDE_BOOKED, not a match) and the driver stays free', async () => {
  process.env.SCHEDULED_BOOK_AHEAD = 'on';
  const riderId = await rider();
  const at = new Date(Date.now() + 3 * 60 * MIN);
  const r = await ride(riderId, { scheduledFor: at });
  const d = await driver();
  const svc = rideService();
  try {
    await svc.consumer.handle(accepted(r, d, riderId), { topic: 'ride.events' });
    const row = await prisma.ride.findUnique({ where: { id: r.id } });
    assert.equal(row.status, 'BOOKED');
    assert.equal(row.driverId, d.id);
    assert.equal(Number(row.agreedFareNgn), 5000);
    assert.equal(svc.wire.filter((e) => e.eventType === 'RIDE_DRIVER_ASSIGNED').length, 0, 'nothing goes live');
    const booked = svc.wire.find((e) => e.eventType === 'RIDE_BOOKED');
    assert.equal(booked.scheduledFor, at.toISOString());
    assert.equal(booked.driverId, d.id);
    assert.equal((await prisma.driver.findUnique({ where: { id: d.id } })).status, 'ONLINE', 'free for other rides');
  } finally { svc.stop(); }
});

test('booked ahead: the same driver cannot be booked for another ride within an hour of it', async () => {
  process.env.SCHEDULED_BOOK_AHEAD = 'on';
  const at = new Date(Date.now() + 3 * 60 * MIN);
  const d = await driver();
  const first = await ride(await rider(), { scheduledFor: at, status: 'BOOKED', driverId: d.id, agreedFareNgn: 5000 });
  assert.ok(first);
  const riderB = await rider();
  const second = await ride(riderB, { scheduledFor: new Date(at.getTime() + 40 * MIN) });
  const svc = rideService();
  try {
    await svc.consumer.handle(accepted(second, d, riderB), { topic: 'ride.events' });
    assert.equal((await prisma.ride.findUnique({ where: { id: second.id } })).status, 'MATCHING', 'still choosing');
    const failed = svc.wire.find((e) => e.eventType === 'RIDE_ASSIGNMENT_FAILED');
    assert.equal(failed.reason, 'driver_busy');
  } finally { svc.stop(); }
});

test('switch off, or pickup inside 15 min: accepting a ride for later is a normal match, as before', async () => {
  const riderId = await rider();
  const r = await ride(riderId, { scheduledFor: new Date(Date.now() + 3 * 60 * MIN) });
  const d = await driver();
  const svc = rideService();
  try {
    await svc.consumer.handle(accepted(r, d, riderId), { topic: 'ride.events' });
    assert.equal((await prisma.ride.findUnique({ where: { id: r.id } })).status, 'DRIVER_ASSIGNED');
  } finally { svc.stop(); }

  process.env.SCHEDULED_BOOK_AHEAD = 'on';
  const riderB = await rider();
  const soon = await ride(riderB, { scheduledFor: new Date(Date.now() + 12 * MIN) });
  const d2 = await driver();
  const svc2 = rideService();
  try {
    await svc2.consumer.handle(accepted(soon, d2, riderB), { topic: 'ride.events' });
    assert.equal((await prisma.ride.findUnique({ where: { id: soon.id } })).status, 'DRIVER_ASSIGNED');
    assert.equal(svc2.wire.filter((e) => e.eventType === 'RIDE_BOOKED').length, 0);
  } finally { svc2.stop(); }
});

test('an early search nobody took is searched again 15 min before pickup', async () => {
  process.env.SCHEDULED_BOOK_AHEAD = 'on';
  const riderId = await rider();
  const at = new Date(Date.now() + 4 * 60 * MIN);
  const r = await ride(riderId, { scheduledFor: at });
  const s = await forLater(riderId, r.id, at);
  const svc = rideService();
  try {
    await svc.consumer.handle(JSON.stringify({ eventType: 'RIDE_BID_TIMEOUT', rideId: r.id, riderId, timestamp: new Date().toISOString() }), { topic: 'ride.events' });
    const row = await prisma.scheduledRide.findUnique({ where: { id: s.id } });
    assert.equal(row.status, 'SCHEDULED');
    assert.equal(row.requestedRideId, null);
    assert.equal(row.dispatchAt.getTime(), at.getTime() - 15 * MIN);
    const due = await scheduledRideClient.findDueForDispatch(new Date(), 50, new Date(at.getTime() - 14 * MIN));
    assert.ok(due.some((x) => x.id === s.id), 'due at its retry time');
  } finally { svc.stop(); }
});

test('a ride for later booked ahead is due for its search at once (dispatchAt now), whatever its pickup time', async () => {
  const riderId = await rider();
  const s = await prisma.scheduledRide.create({ data: { riderId, scheduledFor: new Date(Date.now() + 2 * 86_400_000), status: 'SCHEDULED', dispatchAt: new Date(Date.now() - 1000), pickupLat: PICK.lat, pickupLng: PICK.lng, pickupAddress: PICK.address, destLat: DROP.lat, destLng: DROP.lng, destAddress: DROP.address } });
  made.scheduled.push(s.id);
  const due = await scheduledRideClient.findDueForDispatch(new Date(Date.now() + 5 * MIN), 500);
  assert.ok(due.some((x) => x.id === s.id));
});

// ── Go live, and the reminders ──────────────────────────────────────────────

async function bookedRide({ minutes, driverStatus = 'ONLINE', pickupAt }) {
  const riderId = await rider();
  const d = await driver({ status: driverStatus });
  const at = pickupAt ?? new Date(Date.now() + minutes * MIN);
  const r = await ride(riderId, { scheduledFor: at, status: 'BOOKED', driverId: d.id, agreedFareNgn: 5000 });
  const wallet = await prisma.wallet.findUnique({ where: { userId: riderId } });
  await walletClient.createRideHold({ rideId: r.id, walletId: wallet.id, riderId, driverUserId: d.userId, amountNgn: 5000 });
  const s = await forLater(riderId, r.id, at);
  return { riderId, d, at, r, s };
}
function tickProducer() {
  const wire = [];
  return { wire, producer: createRideEventsProducer({ send: async (_t, v) => { wire.push(v); }, sendBatch: async (batch) => { for (const m of batch) wire.push(m.value); } }) };
}

test('go live: 15 min before pickup a booked ride becomes a normal match with its driver', async () => {
  const { r, d } = await bookedRide({ minutes: 14 });
  const { wire, producer } = tickProducer();
  await runBookedTick(producer);
  const row = await prisma.ride.findUnique({ where: { id: r.id } });
  assert.equal(row.status, 'DRIVER_ASSIGNED');
  const assigned = wire.find((e) => e.eventType === 'RIDE_DRIVER_ASSIGNED' && e.rideId === r.id);
  assert.equal(assigned.driverId, d.id);
  assert.equal(assigned.agreedFareNgn, 5000);
  assert.equal(assigned.paymentMethod, 'WALLET');
});

// An hour before (Timi, 27 Dec 2026: "screen should change at least an hour before, so he can come and pick up").
test('go live an hour before: 50 min out a booked ride is a match with its driver; 70 min out it still waits', async () => {
  const near = await bookedRide({ minutes: 50 });
  const far = await bookedRide({ minutes: 70 });
  const { wire, producer } = tickProducer();
  await runBookedTick(producer);
  assert.equal((await prisma.ride.findUnique({ where: { id: near.r.id } })).status, 'DRIVER_ASSIGNED');
  assert.ok(wire.find((e) => e.eventType === 'RIDE_DRIVER_ASSIGNED' && e.rideId === near.r.id));
  assert.equal((await prisma.ride.findUnique({ where: { id: far.r.id } })).status, 'BOOKED');
  assert.equal(wire.find((e) => e.eventType === 'RIDE_DRIVER_ASSIGNED' && e.rideId === far.r.id), undefined);
});

test('an hour before, the booked driver offline: the ride waits (not cancelled) and goes live once they are online', async () => {
  const { r, d } = await bookedRide({ minutes: 40, driverStatus: 'OFFLINE' });
  const { wire, producer } = tickProducer();
  await runBookedTick(producer);
  assert.equal((await prisma.ride.findUnique({ where: { id: r.id } })).status, 'BOOKED', 'still booked, money still held');
  assert.equal(wire.find((e) => e.eventType === 'RIDE_CANCELLED' && e.rideId === r.id), undefined);
  await prisma.driver.update({ where: { id: d.id }, data: { status: 'ONLINE' } });
  await runBookedTick(producer);
  assert.equal((await prisma.ride.findUnique({ where: { id: r.id } })).status, 'DRIVER_ASSIGNED');
  assert.ok(wire.find((e) => e.eventType === 'RIDE_DRIVER_ASSIGNED' && e.rideId === r.id));
});

test('SCHEDULED_START_MINUTES=15 is the old way: 40 min out the ride stays booked', async () => {
  process.env.SCHEDULED_START_MINUTES = '15';
  try {
    const { r } = await bookedRide({ minutes: 40 });
    const { producer } = tickProducer();
    await runBookedTick(producer);
    assert.equal((await prisma.ride.findUnique({ where: { id: r.id } })).status, 'BOOKED');
  } finally {
    delete process.env.SCHEDULED_START_MINUTES;
  }
});

test('go live: the booked driver offline then, the ride is cancelled, the rider refunded, the driver told why', async () => {
  const { r, d, s } = await bookedRide({ minutes: 14, driverStatus: 'OFFLINE' });
  const { wire, producer } = tickProducer();
  await runBookedTick(producer);
  const row = await prisma.ride.findUnique({ where: { id: r.id } });
  assert.equal(row.status, 'CANCELLED');
  assert.equal(row.cancelReason, SCHEDULED_CANCEL_REASONS.driverOffline);
  const cancelled = wire.find((e) => e.eventType === 'RIDE_CANCELLED' && e.rideId === r.id);
  assert.equal(cancelled.cancelledBy, 'system');
  assert.equal(cancelled.driverId, undefined, 'no driver named: nothing puts them online or re-matches it');
  assert.equal((await prisma.scheduledRide.findUnique({ where: { id: s.id } })).status, 'CANCELLED');
  const push = wire.find((e) => e.eventType === 'PUSH_SEND' && e.userId === d.userId);
  assert.equal(push.title, 'Scheduled ride cancelled');
  assert.equal(wire.filter((e) => e.eventType === 'RIDE_DRIVER_ASSIGNED' && e.rideId === r.id).length, 0);
});

test('go live: the booked driver on another trip waits for them, until 10 min before', async () => {
  const late = await bookedRide({ minutes: 14 });
  const other = await ride(await rider(), { status: 'IN_PROGRESS', driverId: late.d.id });
  assert.ok(other);
  const { wire, producer } = tickProducer();
  await runBookedTick(producer);
  assert.equal((await prisma.ride.findUnique({ where: { id: late.r.id } })).status, 'BOOKED', 'still theirs');
  await runBookedTick(producer, new Date(late.at.getTime() - 9 * MIN));
  const row = await prisma.ride.findUnique({ where: { id: late.r.id } });
  assert.equal(row.status, 'CANCELLED');
  assert.equal(row.cancelReason, SCHEDULED_CANCEL_REASONS.driverBusy);
  assert.ok(wire.some((e) => e.eventType === 'RIDE_CANCELLED' && e.rideId === late.r.id));
});

test('reminders to both: one per step, the nearest passed step first, never twice', async () => {
  const { r, d, riderId } = await bookedRide({ minutes: 45 });
  const { wire, producer } = tickProducer();
  await runBookedTick(producer);
  const first = wire.filter((e) => e.eventType === 'SCHEDULED_RIDE_REMINDER' && e.rideId === r.id);
  assert.equal(first.length, 1);
  assert.equal(first[0].minutesLeft, 45);
  // From an hour out the ride is live (Timi, 27 Dec 2026): its driver is online, so this pass started it.
  assert.equal(first[0].live, true);
  assert.equal(first[0].riderId, riderId);
  assert.equal(first[0].driverUserId, d.userId);
  assert.equal((await prisma.ride.findUnique({ where: { id: r.id } })).remindedAtMin, 50);
  await runBookedTick(producer);
  assert.equal(wire.filter((e) => e.eventType === 'SCHEDULED_RIDE_REMINDER' && e.rideId === r.id).length, 1, 'not again for the same step');
});

test('two hours out: the driver alone is reminded (driverOnly), offline or not; from an hour the rider too', async () => {
  const { r } = await bookedRide({ minutes: 119, driverStatus: 'OFFLINE' });
  const { wire, producer } = tickProducer();
  await runBookedTick(producer);
  const two = wire.filter((e) => e.eventType === 'SCHEDULED_RIDE_REMINDER' && e.rideId === r.id);
  assert.equal(two.length, 1);
  assert.equal(two[0].driverOnly, true);
  assert.equal(two[0].driverOffline, true);
  assert.equal((await prisma.ride.findUnique({ where: { id: r.id } })).remindedAtMin, 120);
  await runBookedTick(producer, new Date(Date.now() + 30 * MIN));
  const ninety = wire.filter((e) => e.eventType === 'SCHEDULED_RIDE_REMINDER' && e.rideId === r.id);
  assert.equal(ninety.length, 2);
  assert.equal(ninety[1].driverOnly, true);
  assert.equal((await prisma.ride.findUnique({ where: { id: r.id } })).remindedAtMin, 90);
  // An hour out: for both (the driver offline: the ride waits for them, it is not live).
  await runBookedTick(producer, new Date(Date.now() + 60 * MIN));
  const hour = wire.filter((e) => e.eventType === 'SCHEDULED_RIDE_REMINDER' && e.rideId === r.id);
  assert.equal(hour.length, 3);
  assert.equal(hour[2].driverOnly, undefined);
  assert.equal((await prisma.ride.findUnique({ where: { id: r.id } })).remindedAtMin, 60);
});

test('a reminder to a booked driver who is offline says so', async () => {
  const { r } = await bookedRide({ minutes: 40, driverStatus: 'OFFLINE' });
  const { wire, producer } = tickProducer();
  await runBookedTick(producer);
  const reminder = wire.find((e) => e.eventType === 'SCHEDULED_RIDE_REMINDER' && e.rideId === r.id);
  assert.equal(reminder.driverOffline, true);
});

// ── The gateway ─────────────────────────────────────────────────────────────

test('wallet only: cash is never offered or taken on a ride for later', async () => {
  process.env.CASH_RIDES_ENABLED = 'true';
  const riderId = await rider();
  const later = await ride(riderId, { scheduledFor: new Date(Date.now() + 3 * 60 * MIN) });
  const now = await ride(riderId);
  assert.equal(await cashAllowedFor(riderId, later.id), false);
  assert.equal(await cashAllowedFor(riderId, now.id), true, 'a ride for now still may');
  const d = await driver();
  const reply = await acceptOfferInApp({ publisher: { publishRideEvent: async () => {}, publishWalletEvent: async () => {} } }, riderId, { rideId: later.id, driverId: d.id, driverUserId: d.userId, paymentMethod: 'CASH', agreedFareNgn: 5000 });
  assert.equal(reply.type, 'ride:accept_offer:rejected');
  assert.equal(reply.payload.reason, 'cash_unavailable');
  assert.equal(reply.payload.message, 'Scheduled rides are paid from your wallet.');
});

test('the rider cancels a booked ride: free, money back at once, the driver told; no new search', async () => {
  const redis = await testRedis();
  try {
    const { r, d, riderId, s } = await bookedRide({ minutes: 180 });
    const { deps, pushes, rideEvents } = gateway(redis);
    const reply = await handleRideMessage('ride:cancel', { rideId: r.id }, { userId: riderId, privyDid: '', role: 'RIDER' }, deps.publisher, {}, redis);
    assert.equal(reply.type, 'ride:cancel:accepted');
    const row = await prisma.ride.findUnique({ where: { id: r.id } });
    assert.equal(row.status, 'CANCELLED');
    assert.equal(row.cancelledBy, 'rider');
    assert.equal((await prisma.rideHold.findUnique({ where: { rideId: r.id } })).status, 'RELEASED');
    assert.equal(Number((await prisma.wallet.findUnique({ where: { userId: riderId } })).lockedNgn), 0);
    assert.equal((await prisma.scheduledRide.findUnique({ where: { id: s.id } })).status, 'CANCELLED');
    const event = rideEvents.find((e) => e.eventType === 'RIDE_CANCELLED');
    assert.equal(event.cancelledBy, 'rider');
    assert.equal(event.driverId, undefined);
    const push = pushes.find((p) => p.userId === d.userId);
    assert.equal(push.title, 'Scheduled ride cancelled');
    assert.match(push.body, /^Ada cancelled the /);
  } finally { await redis.disconnect?.().catch?.(() => {}); }
});

test('the driver cancels a booked ride: it ends (never a new search) and the rider is refunded', async () => {
  const redis = await testRedis();
  try {
    const { r, d } = await bookedRide({ minutes: 180 });
    const { deps, rideEvents } = gateway(redis);
    const reply = await handleRideMessage('ride:cancel', { rideId: r.id }, { userId: d.userId, driverId: d.id, privyDid: '', role: 'DRIVER' }, deps.publisher, {}, redis);
    assert.equal(reply.type, 'ride:cancel:accepted');
    const row = await prisma.ride.findUnique({ where: { id: r.id } });
    assert.equal(row.status, 'CANCELLED');
    assert.equal(row.cancelReason, SCHEDULED_CANCEL_REASONS.driverCancelled);
    const event = rideEvents.find((e) => e.eventType === 'RIDE_CANCELLED');
    assert.equal(event.cancelledBy, 'system', 'not "driver": that would send it back to matching');
    assert.equal(event.reason, SCHEDULED_CANCEL_REASONS.driverCancelled);
    assert.equal((await prisma.rideHold.findUnique({ where: { rideId: r.id } })).status, 'RELEASED');
  } finally { await redis.disconnect?.().catch?.(() => {}); }
});

test('the gateway: the driver card says scheduled; booked, both are told and the other bidders hear it is taken', async () => {
  const redis = await testRedis();
  try {
    const riderId = await rider();
    const at = new Date(Date.now() + 3 * 60 * MIN);
    const r = await ride(riderId, { scheduledFor: at });
    const d = await driver();
    const loser = await driver();
    const { deps, toApp, pushes } = gateway(redis);
    const closes = new Date(Date.now() + 300_000).toISOString();
    await handleRideEvent({ eventType: 'RIDE_OFFER_SENT', rideId: r.id, riderId, driverId: d.id, driverUserId: d.userId, pickup: PICK, destination: DROP, stops: [], fareEstimateNgn: 5000, paymentMethod: 'WALLET', riderOfferNgn: 5000, suggestedFareNgn: 5000, ratePerKmNgn: 300, expiresAt: closes, bidsCloseAt: closes, scheduled: true, scheduledFor: at.toISOString(), timestamp: new Date().toISOString() }, deps, new Map());
    const card = toApp.find((m) => m.type === 'ride:offer' && m.userId === d.userId);
    assert.equal(card.payload.scheduled, true);
    assert.equal(card.payload.scheduledFor, at.toISOString());

    await prisma.driverBid.create({ data: { rideId: r.id, riderId, driverId: loser.id, driverUserId: loser.userId, amountNgn: 5200, etaSeconds: 300, status: 'PENDING' } });
    await handleRideEvent({ eventType: 'RIDE_BOOKED', rideId: r.id, riderId, driverId: d.id, driverUserId: d.userId, driverName: 'Tunde Bello', driverRating: 4.8, vehiclePlate: 'KJA1', vehicleModel: 'Corolla', agreedFareNgn: 5000, paymentMethod: 'WALLET', scheduledFor: at.toISOString(), offeredDriverUserIds: [], timestamp: new Date().toISOString() }, deps, new Map());
    const toRider = toApp.find((m) => m.type === 'ride:booked' && m.userId === riderId);
    assert.equal(toRider.payload.scheduledFor, at.toISOString());
    assert.equal(toRider.payload.driverName, 'Tunde Bello');
    assert.ok(toApp.find((m) => m.type === 'ride:booked' && m.userId === d.userId));
    assert.ok(toApp.find((m) => m.type === 'ride:bid_lost' && m.userId === loser.userId));
    const riderPush = pushes.find((p) => p.userId === riderId);
    assert.equal(riderPush.title, 'Ride booked');
    assert.match(riderPush.body, /^Tunde picks you up /);
    const driverPush = pushes.find((p) => p.userId === d.userId);
    assert.equal(driverPush.title, 'Scheduled ride booked');
  } finally { await redis.disconnect?.().catch?.(() => {}); }
});

test('the gateway: a reminder reaches both; an offline booked driver is told to go online by go-live', async () => {
  const redis = await testRedis();
  try {
    const { r, d, riderId, at } = await bookedRide({ minutes: 40 });
    const { deps, pushes } = gateway(redis);
    await handleRideEvent({ eventType: 'SCHEDULED_RIDE_REMINDER', rideId: r.id, riderId, driverId: d.id, driverUserId: d.userId, scheduledFor: at.toISOString(), minutesLeft: 40, live: false, driverOffline: true, timestamp: new Date().toISOString() }, deps, new Map());
    const toRider = pushes.find((p) => p.userId === riderId);
    assert.equal(toRider.title, 'Your ride is in 40 min');
    assert.match(toRider.body, /^Tunde picks you up at /);
    const toDriver = pushes.find((p) => p.userId === d.userId);
    assert.equal(toDriver.title, 'Scheduled ride in 40 min');
    assert.equal(toDriver.body, `Go online by ${lagosTime(new Date(at.getTime() - 15 * MIN))} or it will be cancelled.`);
  } finally { await redis.disconnect?.().catch?.(() => {}); }
});

test('the gateway: a two-hour reminder goes to the driver only, telling an offline driver to come online', async () => {
  // A stand-in Redis (none on a laptop): every claim succeeds, nothing is stored.
  const redis = new Proxy({}, { get: (_t, name) => (name === 'then' ? undefined : async () => (String(name).startsWith('setIf') ? true : null)) });
  const { r, d, riderId, at } = await bookedRide({ minutes: 120, driverStatus: 'OFFLINE' });
  const { deps, pushes, toApp } = gateway(redis);
  await handleRideEvent({ eventType: 'SCHEDULED_RIDE_REMINDER', rideId: r.id, riderId, driverId: d.id, driverUserId: d.userId, scheduledFor: at.toISOString(), minutesLeft: 120, live: false, driverOffline: true, driverOnly: true, timestamp: new Date().toISOString() }, deps, new Map());
  assert.equal(pushes.filter((p) => p.userId === riderId).length, 0, 'the rider hears nothing two hours out');
  assert.equal(toApp.filter((m) => m.userId === riderId).length, 0);
  const toDriver = pushes.find((p) => p.userId === d.userId);
  assert.equal(toDriver.title, 'Scheduled ride in 2 h');
  assert.match(toDriver.body, new RegExp(`^Go online now\\. Pick up .+ at ${lagosTime(at).replace(/ /g, '\\s')}, .+\\. Not online by ${lagosTime(new Date(at.getTime() - 15 * MIN)).replace(/ /g, '\\s')}: cancelled\\.$`));
  const { hoursAndMinutes } = require('../apps/api-gateway/dist/kafka/consumer.js');
  assert.equal(hoursAndMinutes(120), '2 h');
  assert.equal(hoursAndMinutes(90), '1 h 30 min');
  assert.equal(hoursAndMinutes(45), '45 min');
});

test('the gateway: a booked driver not coming, the rider hears their money is back', async () => {
  const redis = await testRedis();
  try {
    const { r, riderId } = await bookedRide({ minutes: 14 });
    await prisma.ride.update({ where: { id: r.id }, data: { status: 'CANCELLED', cancelReason: SCHEDULED_CANCEL_REASONS.driverOffline, cancelledBy: 'system' } });
    const { deps, pushes } = gateway(redis);
    await handleRideEvent({ eventType: 'RIDE_CANCELLED', rideId: r.id, riderId, reason: SCHEDULED_CANCEL_REASONS.driverOffline, cancelledBy: 'system', timestamp: new Date().toISOString() }, deps, new Map());
    const push = pushes.find((p) => p.userId === riderId && p.title === 'Ride cancelled');
    assert.ok(push);
    assert.match(push.body, /^Your driver can't make your .+ ride\. ₦[\d,]+ is back in your wallet\.$/);
  } finally { await redis.disconnect?.().catch?.(() => {}); }
});

test('Upcoming lists a booked ride with its driver and a ride still searching; one gone live or ended is left out', async () => {
  const { handleListScheduledRidesRoute } = require('../apps/api-gateway/dist/http/ride.route.js');
  const { createLocalAccessToken } = require('../apps/api-gateway/dist/auth/local.js');
  const { riderId, s } = await bookedRide({ minutes: 180 });
  const searching = await ride(riderId, { scheduledFor: new Date(Date.now() + 200 * MIN) });
  const s2 = await forLater(riderId, searching.id, new Date(Date.now() + 200 * MIN));
  const live = await ride(riderId, { scheduledFor: new Date(Date.now() + 10 * MIN), status: 'IN_PROGRESS' });
  const s3 = await forLater(riderId, live.id, new Date(Date.now() + 10 * MIN));
  const secret = 'test-secret-upcoming-scheduled-rides-0123456789';
  const req = { headers: { authorization: `Bearer ${createLocalAccessToken(riderId, secret)}` } };
  let body = '';
  const res = { statusCode: 0, setHeader() {}, writeHead(code) { this.statusCode = code; return this; }, end(chunk) { body = String(chunk ?? ''); } };
  await handleListScheduledRidesRoute(req, res, { jwtSecret: secret }, new URL('http://x/scheduled-rides?limit=20'));
  const { items } = JSON.parse(body);
  const ids = items.map((i) => i.id);
  assert.ok(ids.includes(s.id) && ids.includes(s2.id) && !ids.includes(s3.id), JSON.stringify(ids));
  const booked = items.find((i) => i.id === s.id);
  assert.equal(booked.rideStatus, 'BOOKED');
  assert.equal(booked.booking.driverName, 'Tunde');
  assert.equal(booked.booking.agreedFareNgn, 5000);
  assert.equal(items.find((i) => i.id === s2.id).rideStatus, 'MATCHING');
});

test('reminder pushes say whether the ride is live, so a tap opens the trip or where it waits', async () => {
  const redis = await testRedis();
  try {
    const { r, d, riderId, at } = await bookedRide({ minutes: 10 });
    const { deps, pushes } = gateway(redis);
    await handleRideEvent({ eventType: 'SCHEDULED_RIDE_REMINDER', rideId: r.id, riderId, driverId: d.id, driverUserId: d.userId, scheduledFor: at.toISOString(), minutesLeft: 10, live: true, timestamp: new Date().toISOString() }, deps, new Map());
    assert.equal(pushes.find((p) => p.userId === riderId).data.live, 'true');
    assert.equal(pushes.find((p) => p.userId === d.userId).data.live, 'true');
    assert.equal(pushes.find((p) => p.userId === d.userId).data.type, 'ride:scheduled_reminder');
  } finally { await redis.disconnect?.().catch?.(() => {}); }
});

// ── The day reminders: 8 PM the evening before, 7 AM on the day (Timi, 25 Dec 2026) ──────────────────────────────

const HOUR = 60 * MIN;
/** hh:mm Lagos (UTC+1) on a day `days` after today's Lagos date, as a Date. */
function lagosAt(days, hh, mm = 0) {
  const lagosNow = Date.now() + HOUR;
  const dayStart = lagosNow - (lagosNow % (24 * HOUR)) - HOUR;
  return new Date(dayStart + days * 24 * HOUR + hh * HOUR + mm * MIN);
}

test('day reminders: booked Monday for Sunday 9:30 AM, the evening before at 8 PM and the morning at 7 AM, once each', () => {
  const pickup = lagosAt(6, 9, 30);
  const booked = lagosAt(0, 10);
  const evening = lagosAt(5, 20);
  const morning = lagosAt(6, 7);
  assert.equal(dueDayReminder(pickup, booked, new Date(evening.getTime() - MIN), null), null, 'not before 8 PM');
  const e = dueDayReminder(pickup, booked, evening, null);
  assert.deepEqual(e, { kind: 'evening', step: 13.5 * 60 });
  assert.equal(dueDayReminder(pickup, booked, new Date(evening.getTime() + 30 * MIN), e.step), null, 'never twice');
  assert.equal(dueDayReminder(pickup, booked, new Date(morning.getTime() - MIN), e.step), null, 'the night is quiet');
  const m = dueDayReminder(pickup, booked, morning, e.step);
  assert.deepEqual(m, { kind: 'morning', step: 150 });
  assert.equal(dueDayReminder(pickup, booked, new Date(morning.getTime() + 5 * MIN), m.step), null);
  assert.equal(dueReminderStep(60, m.step), 60, "the hour's reminders still follow");
});

test('day reminders: a late pass still says it (evening until midnight); missed, the morning one still comes', () => {
  const pickup = lagosAt(3, 10);
  const booked = lagosAt(0, 9);
  assert.equal(dueDayReminder(pickup, booked, lagosAt(2, 23, 30), null).kind, 'evening');
  assert.equal(dueDayReminder(pickup, booked, lagosAt(3, 0, 30), null), null, 'after midnight no evening one');
  assert.equal(dueDayReminder(pickup, booked, lagosAt(3, 7, 10), null).kind, 'morning');
});

test('day reminders: only for a ride booked before them; an early pickup has no morning one', () => {
  const pickup = lagosAt(3, 9, 30);
  assert.equal(dueDayReminder(pickup, lagosAt(2, 21), lagosAt(2, 21, 5), null), null, 'booked at 9 PM: no evening one');
  assert.equal(dueDayReminder(pickup, lagosAt(2, 21), lagosAt(3, 7), null).kind, 'morning', 'but the morning one');
  assert.equal(dueDayReminder(pickup, lagosAt(3, 7, 30), lagosAt(3, 7, 35), null), null, 'booked at 7:30 AM: none');
  const early = lagosAt(3, 8);
  assert.equal(dueDayReminder(early, lagosAt(0, 9), lagosAt(3, 7), null), null, '8 AM pickup: no morning one (the hour starts at 7)');
  assert.equal(dueDayReminder(early, lagosAt(0, 9), lagosAt(2, 20), null).kind, 'evening');
  const dawn = lagosAt(3, 5);
  assert.equal(dueDayReminder(dawn, lagosAt(0, 9), lagosAt(2, 20), null).kind, 'evening', '5 AM pickup: the evening before');
  assert.equal(dueDayReminder(dawn, lagosAt(0, 9), lagosAt(3, 7), null), null);
});

test('day reminders on the tick: the evening one goes once to both, as a day reminder', async () => {
  const pickupAt = lagosAt(3, 9, 30);
  const { r, d, riderId } = await bookedRide({ pickupAt });
  const { wire, producer } = tickProducer();
  const evening = lagosAt(2, 20, 1);
  await runBookedTick(producer, evening);
  await runBookedTick(producer, new Date(evening.getTime() + MIN));
  const sent = wire.filter((e) => e.eventType === 'SCHEDULED_RIDE_REMINDER' && e.rideId === r.id);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'evening');
  assert.equal(sent[0].riderId, riderId);
  assert.equal(sent[0].driverUserId, d.userId);
  assert.equal(sent[0].live, false);
  assert.equal((await prisma.ride.findUnique({ where: { id: r.id } })).remindedAtMin, 13.5 * 60);
  await runBookedTick(producer, lagosAt(3, 7));
  const morning = wire.filter((e) => e.eventType === 'SCHEDULED_RIDE_REMINDER' && e.rideId === r.id && e.kind === 'morning');
  assert.equal(morning.length, 1);
});

test('the gateway: the evening reminder says tomorrow and the time; the driver hears when to be online', async () => {
  const redis = await testRedis();
  try {
    const pickupAt = lagosAt(3, 9, 30);
    const { r, d, riderId, at } = await bookedRide({ pickupAt });
    const { deps, pushes } = gateway(redis);
    await handleRideEvent({ eventType: 'SCHEDULED_RIDE_REMINDER', rideId: r.id, riderId, driverId: d.id, driverUserId: d.userId, scheduledFor: at.toISOString(), minutesLeft: 810, live: false, kind: 'evening', timestamp: new Date().toISOString() }, deps, new Map());
    const toRider = pushes.find((p) => p.userId === riderId);
    assert.equal(toRider.title, 'Your ride is tomorrow, 9:30 AM');
    assert.equal(toRider.body, 'Tunde picks you up. Corolla, KJA1.');
    const toDriver = pushes.find((p) => p.userId === d.userId);
    assert.equal(toDriver.title, 'Scheduled ride tomorrow, 9:30 AM');
    assert.equal(toDriver.body, `Pick up Ada at ${PICK.address}. Be online by 9:15 AM.`);
  } finally { await redis.disconnect?.().catch?.(() => {}); }
});
