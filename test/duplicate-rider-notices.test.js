// A redelivered RIDE_ARRIVED / RIDE_STARTED tells the rider once (11 Dec 2026): an app rider gets one socket event and
// one push per driver; a group seat's other riders get one WhatsApp text. Redis down keeps today's behaviour: send.
// Against the local Postgres; Redis is a small in-memory fake.
//
//   node scripts/run-with-env.cjs node --test --test-force-exit test/duplicate-rider-notices.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { handleRideEvent } = require('../apps/api-gateway/dist/kafka/consumer.js');

const prisma = new PrismaClient();
const made = { users: [], rides: [], drivers: [] };
const realConsole = { ...console };
test.beforeEach(() => { console.log = console.info = console.warn = console.error = () => {}; });
test.afterEach(() => { Object.assign(console, realConsole); });

function memoryRedis({ down = false } = {}) {
  const store = new Map();
  const boom = () => Promise.reject(new Error('redis down'));
  return {
    store,
    async get(k) { if (down) return boom(); return store.has(k) ? store.get(k) : null; },
    async set(k, v) { if (down) return boom(); store.set(k, v); },
    async del(k) { store.delete(k); },
    async setIfNotExists(k, v) { if (down) return boom(); if (store.has(k)) return false; store.set(k, v); return true; },
    async send() { return null; },
  };
}

async function user(role, extra = {}) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:dup:${id}`, role, name: `Dup ${role}`, ...extra } });
  made.users.push(id);
  return id;
}
async function driver() {
  const userId = await user('DRIVER');
  const d = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status: 'ON_RIDE', vehicleModel: 'Corolla', vehiclePlate: 'DUP1', lat: 6.52, lng: 3.38, lastSeenAt: new Date() } });
  made.drivers.push(d.id);
  return { id: d.id, userId };
}
async function ride(riderId, driverId, extra = {}) {
  const r = await prisma.ride.create({ data: { riderId, driverId, status: 'ARRIVED', pickupLat: 6.52, pickupLng: 3.38, pickupAddress: 'Ilemere Rd', destLat: 6.6, destLng: 3.5, destAddress: 'Ikorodu', riderOfferNgn: 4500, fareEstimateNgn: 4500, distanceKm: 3, paymentMethod: 'WALLET', ...extra } });
  made.rides.push(r.id);
  return r;
}

test('two RIDE_ARRIVED for an app rider: one socket event and one PUSH_SEND; a second driver is still news', async () => {
  const riderId = await user('RIDER'); const d = await driver(); const d2 = await driver();
  const r = await ride(riderId, d.id);
  const redis = memoryRedis();
  const socket = []; const pushes = [];
  const deps = { registry: { sendToUser: async (...a) => { socket.push(a); } }, redisClient: redis, publisher: { publishNotificationEvent: async (e) => { if (e.eventType === 'PUSH_SEND') pushes.push(e); } } };
  const arrived = (driverId) => handleRideEvent({ eventType: 'RIDE_ARRIVED', rideId: r.id, riderId, driverId, timestamp: new Date().toISOString() }, deps, new Map());
  await arrived(d.id); await arrived(d.id);
  assert.equal(pushes.length, 1); assert.equal(socket.filter((s) => s[1] === 'ride:driver_arrived').length, 1);
  await arrived(d2.id);
  assert.equal(pushes.length, 2, 'another driver arriving is news');
});

test('RIDE_ARRIVED with Redis down still tells the app rider (today\'s behaviour)', async () => {
  const riderId = await user('RIDER'); const d = await driver();
  const r = await ride(riderId, d.id);
  const pushes = [];
  const deps = { registry: { sendToUser: async () => {} }, redisClient: memoryRedis({ down: true }), publisher: { publishNotificationEvent: async (e) => { if (e.eventType === 'PUSH_SEND') pushes.push(e); } } };
  await handleRideEvent({ eventType: 'RIDE_ARRIVED', rideId: r.id, riderId, driverId: d.id, timestamp: new Date().toISOString() }, deps, new Map());
  assert.equal(pushes.length, 1);
});

async function groupSeat(redis) {
  const a = await user('RIDER'); const b = await user('RIDER', { phone: `+234802${Math.floor(1000000 + Math.random() * 8999999)}` });
  const d = await driver();
  const tripId = randomUUID();
  const ra = await ride(a, d.id, { status: 'IN_PROGRESS', groupTripId: tripId, groupRole: 'SEAT' });
  const rb = await ride(b, d.id, { status: 'DRIVER_ASSIGNED', channel: 'WHATSAPP', groupTripId: tripId, groupRole: 'SEAT' });
  const seat = (x, riderId) => ({ rideId: x.id, riderId, offerNgn: 9000, seatPriceNgn: 6000, soloSeconds: 1000, extraSeconds: 0 });
  const trip = { tripId, seats: [seat(ra, a), seat(rb, b)], totalNgn: 12000, createdAt: new Date().toISOString(), deadline: new Date().toISOString(),
    stops: [{ rideId: ra.id, kind: 'pickup', lat: 6.52, lng: 3.38, address: 'A' }, { rideId: rb.id, kind: 'pickup', lat: 6.52, lng: 3.38, address: 'B' }] };
  await redis.set(`gt:trip:${tripId}`, JSON.stringify(trip));
  await redis.set(`gt:seat:${ra.id}`, tripId); await redis.set(`gt:seat:${rb.id}`, tripId);
  return { a, ra, d };
}

async function startedTexts(redis, mk) {
  const { a, ra, d } = await mk;
  const texts = []; const realFetch = global.fetch;
  global.fetch = async (_u, init) => { const body = JSON.parse(init.body); if (body.type === 'text') texts.push(body.text.body); return { ok: true, status: 200, text: async () => '', json: async () => ({ messages: [{ id: 'wamid.X' }] }) }; };
  const deps = { registry: { sendToUser: async () => {} }, redisClient: redis, publisher: { publishNotificationEvent: async () => {} }, whatsappNotifier: { metaAccessToken: 't', metaPhoneNumberId: '1' } };
  try {
    const started = () => handleRideEvent({ eventType: 'RIDE_STARTED', rideId: ra.id, riderId: a, driverId: d.id, startedAt: new Date().toISOString(), timestamp: new Date().toISOString() }, deps, new Map());
    await started(); await started();
  } finally { global.fetch = realFetch; }
  return texts.filter((t) => /You're next/.test(t));
}

test('two RIDE_STARTED for a group seat: the next seat\'s WhatsApp text goes once', async () => {
  const redis = memoryRedis();
  assert.equal((await startedTexts(redis, groupSeat(redis))).length, 1);
});

test('two RIDE_STARTED for a group seat with Redis down still send (today\'s behaviour)', async () => {
  const live = memoryRedis(); const mk = groupSeat(live);
  const down = memoryRedis({ down: true });
  // The trip records are read through the fake: copy them in, then let setIfNotExists fail.
  down.get = async (k) => live.store.get(k) ?? null;
  assert.ok((await startedTexts(down, mk)).length >= 1);
});

test.after(async () => {
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } }).catch(() => {});
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch(() => {});
  await prisma.$disconnect();
});
