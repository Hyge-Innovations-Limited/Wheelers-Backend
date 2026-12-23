// Scheduled rides booked on WhatsApp work the new way (Timi, 23 Dec 2026): the search starts at booking, a driver
// chosen more than 15 min ahead is booked (the chat says "Ride booked", not the live card), the rider is free to ride
// now, the trip card comes at go-live, and the page lists and cancels the booked ride for free.
//
//   node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/scheduled-book-ahead-whatsapp.test.js
process.env.SEARCH_PROVIDER = 'google';
process.env.ROUTING_PROVIDER = 'google';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');

const { walletClient } = require('../packages/db/dist/index.js');
const { bookAheadApplies, scheduledRetryAt } = require('../packages/config/dist/index.js');
const local = require('../apps/api-gateway/dist/auth/local.js');
const bidState = require('../apps/api-gateway/dist/whatsapp-flows/bid-state.js');
const { handleRidePageRoute } = require('../apps/api-gateway/dist/http/ride-page.route.js');
const { handleRideEvent } = require('../apps/api-gateway/dist/kafka/consumer.js');
const { confirmRideWithOffer } = require('../apps/api-gateway/dist/rides/whatsapp-ride.service.js');
const { rideBookedAheadText } = require('../apps/api-gateway/dist/whatsapp/ride-card.js');

const prisma = new PrismaClient();
const JWT_SECRET = 'test-secret-that-is-at-least-32-characters-long';
const MIN = 60_000;
const made = { users: [], rides: [], drivers: [], scheduled: [] };
const realConsole = { ...console };
const PICK = { lat: 6.5095, lng: 3.3711, address: '12 Herbert Macaulay Way, Yaba, Lagos' };
const DROP = { lat: 6.4281, lng: 3.4219, address: 'Adeola Odeku Street, Victoria Island, Lagos' };

function memoryRedis() {
  const store = new Map();
  return {
    store,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async set(k, v) { store.set(k, v); },
    async del(k) { store.delete(k); },
    async setIfNotExists(k, v) { if (store.has(k)) return false; store.set(k, v); return true; },
    async send(cmd, key) { if (cmd === 'INCR') { const n = Number(store.get(`n:${key}`) ?? 0) + 1; store.set(`n:${key}`, String(n)); return n; } return null; },
  };
}
async function rider(balanceNgn = 20_000) {
  const id = randomUUID();
  const phone = `+23480${Math.floor(1e8 + Math.random() * 9e8)}`;
  await prisma.user.create({ data: { id, privyDid: `whatsapp:${phone}`, role: 'RIDER', name: 'Ada Obi', phone, privacyConsent: 'AGREED' } });
  await prisma.wallet.create({ data: { userId: id, balanceNgn } });
  made.users.push(id);
  return { id, phone };
}
async function driver(status = 'ONLINE') {
  const userId = randomUUID();
  await prisma.user.create({ data: { id: userId, privyDid: `test:wa-later:${userId}`, role: 'DRIVER', name: 'Tunde Bello', phone: '+2348030000077' } });
  made.users.push(userId);
  const d = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status, lastSeenAt: new Date(), vehicleModel: 'Corolla', vehiclePlate: 'KJA1', lat: PICK.lat, lng: PICK.lng } });
  made.drivers.push(d.id);
  await prisma.wallet.create({ data: { userId, balanceNgn: 0 } });
  return { id: d.id, userId };
}
async function waSearch(redis, r, scheduledFor) {
  const ride = await prisma.ride.create({ data: { riderId: r.id, status: 'MATCHING', channel: 'WHATSAPP', scheduledFor, pickupLat: PICK.lat, pickupLng: PICK.lng, pickupAddress: PICK.address, destLat: DROP.lat, destLng: DROP.lng, destAddress: DROP.address, fareEstimateNgn: 5000, riderOfferNgn: 5000, paymentMethod: 'WALLET' } });
  made.rides.push(ride.id);
  await bidState.storeWhatsappRide(redis, ride.id, { riderId: r.id, phone: r.phone, pickupAddress: PICK.address, pickupLat: PICK.lat, pickupLng: PICK.lng, destinationAddress: DROP.address, destinationLat: DROP.lat, destinationLng: DROP.lng, stops: [], distanceKm: 11, durationSeconds: 1500, offerNgn: 5000, suggestedFareNgn: 5000, priceReason: null, paymentMethod: 'WALLET', createdAt: new Date().toISOString() });
  await bidState.setActiveRide(redis, r.id, ride.id);
  return ride;
}
async function bidOn(redis, ride, d, amount = 6000) {
  const bid = await prisma.driverBid.create({ data: { rideId: ride.id, riderId: ride.riderId, driverId: d.id, driverUserId: d.userId, amountNgn: amount, etaSeconds: 300, distanceKm: 1.2, status: 'PENDING' } });
  await bidState.addBid(redis, ride.id, { bidId: bid.id, driverId: d.id, driverUserId: d.userId, counterOfferNgn: amount, driverName: 'Tunde Bello', driverRating: 4.9, vehiclePlate: 'KJA1', vehicleModel: 'Corolla', etaSeconds: 300, receivedAt: new Date().toISOString() });
  return bid.id;
}
function gateway(redis) {
  const chat = [];
  const pushes = [];
  const rideEvents = [];
  return {
    chat, pushes, rideEvents,
    deps: {
      registry: { sendToUser: async () => {}, hasUser: () => false, isUserConnected: async () => false },
      redisClient: redis,
      whatsappNotifier: { metaAccessToken: '', metaPhoneNumberId: '' },
      ridePageChat: async (e) => { chat.push(e); },
      publisher: {
        publishRideEvent: async (e) => { rideEvents.push(e); },
        publishNotificationEvent: async (e) => { if (e.eventType === 'PUSH_SEND') pushes.push(e); },
        publishWalletEvent: async () => {},
        publishDriverEvent: async () => {},
      },
    },
  };
}
async function page(deps, userId, method, path, body) {
  const bearer = local.createWalletPageToken(userId, 'ride', JWT_SECRET, local.RIDE_PAGE_TOKEN_TTL_SECONDS);
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = { method, headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { for (const c of raw) yield c; } };
  const res = { statusCode: 200, body: null, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, writeHead(code) { this.statusCode = code; return this; }, end(text) { this.body = text ? JSON.parse(text) : null; } };
  await handleRidePageRoute(req, res, deps, new URL(`http://x${path}`));
  return { status: res.statusCode, body: res.body };
}

test.beforeEach(() => { process.env.SCHEDULED_BOOK_AHEAD = 'on'; console.log = console.info = console.warn = () => {}; });
test.afterEach(() => { delete process.env.SCHEDULED_BOOK_AHEAD; Object.assign(console, realConsole); });
test.after(async () => {
  await prisma.scheduledRide.deleteMany({ where: { riderId: { in: made.users } } }).catch(() => {});
  await prisma.driverBid.deleteMany({ where: { rideId: { in: made.rides } } }).catch(() => {});
  await prisma.rideHold?.deleteMany?.({ where: { rideId: { in: made.rides } } }).catch(() => {});
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } }).catch(() => {});
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } }).catch(() => {});
  await prisma.wallet.deleteMany({ where: { userId: { in: made.users } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch(() => {});
  await prisma.$disconnect();
});

test('the rule now covers the WhatsApp page; a retry time 15 min before, none when under 2 min away', () => {
  const now = Date.now();
  assert.equal(bookAheadApplies({ scheduledFor: new Date(now + 3 * 60 * MIN), channel: 'WHATSAPP' }, now), true);
  assert.equal(bookAheadApplies({ scheduledFor: new Date(now + 14 * MIN), channel: 'WHATSAPP' }, now), false);
  const at = new Date(now + 3 * 60 * MIN);
  assert.equal(scheduledRetryAt(at, now).getTime(), at.getTime() - 15 * MIN);
  assert.equal(scheduledRetryAt(new Date(now + 16 * MIN), now), null);
  delete process.env.SCHEDULED_BOOK_AHEAD;
  assert.equal(bookAheadApplies({ scheduledFor: at, channel: 'WHATSAPP' }, now), false, 'switch off: as before');
});

test('booked on the page: the search starts now (dispatchAt now, no delay); switch off: the usual lead time', async () => {
  const redis = memoryRedis();
  const queue = { added: [], async add(name, data, opts) { this.added.push({ name, data, opts }); }, async remove() {} };
  const plan = { planRoute: async () => ({ distanceKm: 11.4, durationSeconds: 1680, suggestedFareNgn: 5200, minOfferNgn: 4700, ratePerKmNgn: 420, priceReason: null, geometry: { coordinates: [], bounds: { northEast: DROP, southWest: PICK } } }) };
  const deps = { jwtSecret: JWT_SECRET, redisClient: redis, publisher: { publishRideEvent: async () => {}, publishNotificationEvent: async () => {} }, paymentsClient: {}, googleMapsApiKey: 'k', routePlanner: plan, scheduling: { dispatcherQueue: queue, leadTimeMs: 10 * MIN } };
  const r = await rider();
  await bidState.markWhatsappInbound(redis, r.id);
  const when = new Date(Date.now() + 5 * 60 * MIN).toISOString();
  const booked = await page(deps, r.id, 'POST', '/ride-page/schedule', { pickup: PICK, destination: DROP, scheduledFor: when });
  assert.equal(booked.status, 201, JSON.stringify(booked.body));
  const row = await prisma.scheduledRide.findUnique({ where: { id: booked.body.item.id } });
  made.scheduled.push(row.id);
  assert.ok(row.dispatchAt && Math.abs(row.dispatchAt.getTime() - Date.now()) < 10_000, 'search at once');
  assert.equal(queue.added[0].opts.delay, 0);

  delete process.env.SCHEDULED_BOOK_AHEAD;
  const later = new Date(Date.now() + 9 * 60 * MIN).toISOString();
  const old = await page(deps, r.id, 'POST', '/ride-page/schedule', { pickup: PICK, destination: DROP, scheduledFor: later });
  const oldRow = await prisma.scheduledRide.findUnique({ where: { id: old.body.item.id } });
  assert.equal(oldRow.dispatchAt, null);
  assert.ok(queue.added[1].opts.delay > 8 * 60 * MIN);
});

test('accepting in WhatsApp 3 h ahead: booked ahead (no live card), a driver on a trip may be booked', async () => {
  const redis = memoryRedis();
  const r = await rider();
  const d = await driver('ON_RIDE');
  const at = new Date(Date.now() + 3 * 60 * MIN);
  const ride = await waSearch(redis, r, at);
  const bidId = await bidOn(redis, ride, d);
  const sent = [];
  const result = await confirmRideWithOffer({ redisClient: redis, publisher: { publishRideEvent: async (e) => { sent.push(e); } } }, r.id, ride.id, bidId);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.ride.bookedAheadFor, at.toISOString());
  assert.equal(sent[0].eventType, 'RIDE_OFFER_ACCEPTED');
  const text = rideBookedAheadText(result.ride);
  assert.match(text, /^\*Ride booked\.\* Tunde \(Corolla, KJA1\) picks you up /);
  assert.match(text, /₦6,000 is held in your wallet\./);
  assert.match(text, /Cancelling is free\./);
});

test('a WhatsApp ride for now (or inside 15 min): a driver on a trip is still refused, no booked-ahead mark', async () => {
  const redis = memoryRedis();
  const r = await rider();
  const d = await driver('ON_RIDE');
  const ride = await waSearch(redis, r, new Date(Date.now() + 10 * MIN));
  const bidId = await bidOn(redis, ride, d);
  const result = await confirmRideWithOffer({ redisClient: redis, publisher: { publishRideEvent: async () => {}, publishNotificationEvent: async () => {} } }, r.id, ride.id, bidId);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'DRIVER_AWAY');
});

test('booked: the WhatsApp rider is free to ride now; at go-live the chat gets the trip card, once', async () => {
  const redis = memoryRedis();
  const r = await rider();
  const d = await driver();
  const at = new Date(Date.now() + 3 * 60 * MIN);
  const ride = await waSearch(redis, r, at);
  await prisma.ride.update({ where: { id: ride.id }, data: { status: 'BOOKED', driverId: d.id, agreedFareNgn: 6000 } });
  const { deps, chat } = gateway(redis);
  const base = { rideId: ride.id, riderId: r.id, driverId: d.id, driverUserId: d.userId, driverName: 'Tunde Bello', driverRating: 4.9, vehiclePlate: 'KJA1', vehicleModel: 'Corolla', agreedFareNgn: 6000, paymentMethod: 'WALLET', timestamp: new Date().toISOString() };
  await handleRideEvent({ ...base, eventType: 'RIDE_BOOKED', scheduledFor: at.toISOString(), offeredDriverUserIds: [] }, deps, new Map());
  assert.equal(await bidState.getActiveRide(redis, r.id), null, 'free to book a ride now');
  assert.equal(chat.length, 0, 'nothing live yet');

  await prisma.ride.update({ where: { id: ride.id }, data: { status: 'DRIVER_ASSIGNED' } });
  const assigned = { ...base, eventType: 'RIDE_DRIVER_ASSIGNED', etaSeconds: 600, offeredDriverUserIds: [] };
  await handleRideEvent(assigned, deps, new Map());
  const cards = chat.filter((e) => e.kind === 'ride_confirmed');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].ride.bookedAheadFor, undefined, 'the real trip card');
  assert.equal(cards[0].ride.driverName, 'Tunde Bello');
  assert.equal(cards[0].ride.pickupAddress, PICK.address);
  assert.equal(await bidState.getActiveRide(redis, r.id), ride.id, 'the live trip is the chat\'s ride again');
  await handleRideEvent(assigned, deps, new Map());
  assert.equal(chat.filter((e) => e.kind === 'ride_confirmed').length, 1, 'once');
});

test('the page lists the booked ride with its driver, and cancels it free: money back, no new search', async () => {
  const redis = memoryRedis();
  const r = await rider(0);
  const d = await driver();
  const at = new Date(Date.now() + 3 * 60 * MIN);
  const ride = await prisma.ride.create({ data: { riderId: r.id, status: 'BOOKED', channel: 'WHATSAPP', scheduledFor: at, driverId: d.id, agreedFareNgn: 6000, pickupLat: PICK.lat, pickupLng: PICK.lng, pickupAddress: PICK.address, destLat: DROP.lat, destLng: DROP.lng, destAddress: DROP.address, fareEstimateNgn: 5000, paymentMethod: 'WALLET' } });
  made.rides.push(ride.id);
  await prisma.wallet.update({ where: { userId: r.id }, data: { balanceNgn: 6000 } });
  const wallet = await prisma.wallet.findUnique({ where: { userId: r.id } });
  await walletClient.createRideHold({ rideId: ride.id, walletId: wallet.id, riderId: r.id, driverUserId: d.userId, amountNgn: 6000 });
  const s = await prisma.scheduledRide.create({ data: { riderId: r.id, scheduledFor: at, status: 'DISPATCHED', requestedRideId: ride.id, channel: 'WHATSAPP', pickupLat: PICK.lat, pickupLng: PICK.lng, pickupAddress: PICK.address, destLat: DROP.lat, destLng: DROP.lng, destAddress: DROP.address, fareEstimateNgn: 5000 } });
  made.scheduled.push(s.id);
  const events = [];
  const deps = { jwtSecret: JWT_SECRET, redisClient: redis, publisher: { publishRideEvent: async (e) => { events.push(e); }, publishNotificationEvent: async () => {} }, paymentsClient: {} };

  const listed = await page(deps, r.id, 'GET', '/ride-page/scheduled');
  const item = listed.body.scheduled.find((i) => i.id === s.id);
  assert.equal(item.status, 'BOOKED');
  assert.equal(item.booking.driverName, 'Tunde');
  assert.equal(item.fareNgn, 6000);

  const other = await rider();
  assert.equal((await page(deps, other.id, 'POST', `/ride-page/scheduled/${s.id}/cancel`)).status, 404, 'only their own');
  const cancelled = await page(deps, r.id, 'POST', `/ride-page/scheduled/${s.id}/cancel`);
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal((await prisma.ride.findUnique({ where: { id: ride.id } })).status, 'CANCELLED');
  assert.equal(Number((await prisma.wallet.findUnique({ where: { userId: r.id } })).balanceNgn), 6000, 'money back');
  const cancel = events.find((e) => e.eventType === 'RIDE_CANCELLED');
  assert.equal(cancel.cancelledBy, 'rider');
  assert.equal(cancel.driverId, undefined, 'no new search, nobody put back online');
  assert.ok(!cancelled.body.scheduled.some((i) => i.id === s.id));
});
