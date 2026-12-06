// Pay with cash (Timi, 18 Nov 2026). Any rider may pay the driver in cash once the price is agreed: nothing is held.
// At the end Wheelers' share of the fare is taken from the driver's wallet, below zero if it has to (only a wallet
// marked mayOwe may go below zero). A driver owing more than ₦1,000 cannot take a ride until a deposit brings the
// wallet back (Timi, 6 Dec 2026): they still see requests, a tap is refused with "Top up your wallet to continue",
// the rider never sees them, and the bids they had out are taken back. A group trip's row is CASH too, and is never
// charged.
// Real Postgres; Redis in memory (the booking paths) or database 15 (presence).
//
//   npm -w @wheleers/config run build && npm -w @wheleers/db run build && npm -w @wheleers/api-gateway run build && npm -w @wheleers/wallet-service run build
//   node scripts/run-with-env.cjs node --test --test-force-exit test/cash-rides.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');

const { walletClient, driverClient, driverBidClient, driverPresence, adminAnalyticsClient, lagosToday } = require('../packages/db/dist/index.js');
const { RedisClient } = require('../apps/api-gateway/dist/redis/client.js');
const { calculateRideFees, CASH_OWED_LIMIT_NGN, depositNeededFor } = require('../packages/config/dist/index.js');
const { createRideEventsConsumer } = require('../apps/wallet-service/dist/consumers/ride-events.consumer.js');
const { handleRideMessage } = require('../apps/api-gateway/dist/websocket/handlers/ride.handler.js');
const { confirmRideWithOffer } = require('../apps/api-gateway/dist/rides/whatsapp-ride.service.js');
const { owedOf, OWES_MESSAGE, DRIVER_OWES_CODE, assertNotOwingPastLimit, pullBidsOfOwingDriver } = require('../apps/api-gateway/dist/rides/cash-owed.js');
const { withdrawDriverFromMarket } = require('../apps/api-gateway/dist/websocket/driver-offline-grace.js');
const { handleRideEvent, SEARCH_STATUS_DELAY_MS } = require('../apps/api-gateway/dist/kafka/consumer.js');
const { getSearchStatus, offeredDriverUsers } = require('../apps/api-gateway/dist/rides/search-status.js');
const { situationForRide } = require('../apps/api-gateway/dist/rides/search-situation.js');
const { handleWalletOverviewRoute } = require('../apps/api-gateway/dist/http/wallet.route.js');
const { createLocalAccessToken } = require('../apps/api-gateway/dist/auth/local.js');
const { matchDriver } = require('../apps/ride-service/dist/handlers/match-driver.handler.js');
const { createRideRequestedConsumer } = require('../apps/ride-service/dist/consumers/ride-requested.consumer.js');
const { createRideEventsProducer } = require('../apps/ride-service/dist/producers/ride-events.producer.js');
const http = require('node:http');
const { rideDetailsText } = require('../apps/api-gateway/dist/whatsapp/ride-card.js');
const bidState = require('../apps/api-gateway/dist/whatsapp-flows/bid-state.js');

const prisma = new PrismaClient();
const made = { users: [], rides: [], drivers: [] };
const realConsole = { ...console };
test.beforeEach(() => { console.log = console.info = console.warn = console.error = () => {}; });
test.afterEach(() => { Object.assign(console, realConsole); delete process.env.CASH_RIDES_ENABLED; });
test.after(async () => {
  await prisma.rideHold.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.transaction.deleteMany({ where: { OR: [{ wallet: { userId: { in: made.users } } }, { referenceId: { in: made.rides } }] } });
  await prisma.driverBid.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.wallet.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

// Wheelers' own wallet: the platform credit lands there (created by the code when missing).
const PLATFORM_USER_ID = '00000000-0000-0000-0000-000000000001';
const platformBalance = async () => Number((await prisma.wallet.findUnique({ where: { userId: PLATFORM_USER_ID } }))?.balanceNgn ?? 0);

async function user(role) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:cash:${id}`, role, name: `Cash ${role}`, phone: '+2348030000077' } });
  made.users.push(id);
  return id;
}
async function rider(balanceNgn = 0) {
  const id = await user('RIDER');
  await prisma.wallet.create({ data: { userId: id, balanceNgn } });
  return id;
}
async function driver({ balanceNgn = null, lat = null, lng = null } = {}) {
  const userId = await user('DRIVER');
  const d = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status: 'ONLINE', lastSeenAt: new Date(), vehicleModel: 'Corolla', vehiclePlate: 'KJA1', lat, lng } });
  made.drivers.push(d.id);
  if (balanceNgn !== null) await prisma.wallet.create({ data: { userId, balanceNgn, mayOwe: balanceNgn < 0 } });
  return { id: d.id, userId };
}
async function ride(riderId, extra = {}) {
  const r = await prisma.ride.create({
    data: { riderId, status: 'MATCHING', pickupLat: 6.6, pickupLng: 3.35, pickupAddress: 'Opebi', destLat: 6.5, destLng: 3.36, destAddress: 'Surulere', fareEstimateNgn: 5000, riderOfferNgn: 5000, ...extra },
  });
  made.rides.push(r.id);
  return r;
}
/** A cash trip the driver is on (what ride-service has when RIDE_COMPLETED goes out). */
async function cashTrip(d, extra = {}) {
  const riderId = await rider(0);
  return ride(riderId, { status: 'IN_PROGRESS', driverId: d.id, paymentMethod: 'CASH', agreedFareNgn: 5000, startedAt: new Date(), ...extra });
}
const balanceOf = async (userId) => Number((await prisma.wallet.findUnique({ where: { userId } })).balanceNgn);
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
function world() {
  const redis = memoryRedis();
  const published = [];
  const publisher = { publishRideEvent: async (e) => { published.push(e); }, publishWalletEvent: async () => {}, publishDriverEvent: async () => {}, publishNotificationEvent: async () => {} };
  return { redis, published, publisher, deps: { redisClient: redis, publisher } };
}
const bidRow = (r, d, amountNgn) => driverBidClient.record({ rideId: r.id, driverId: d.id, driverUserId: d.userId, riderId: r.riderId, amountNgn, etaSeconds: 300, distanceKm: 2 });
const appAccept = (w, riderId, r, d, fare, paymentMethod) => handleRideMessage('ride:accept_offer',
  { rideId: r.id, driverId: d.id, driverUserId: d.userId, agreedFareNgn: fare, paymentMethod },
  { userId: riderId, role: 'RIDER' }, w.publisher, {}, w.redis);

// ── The fee at the end ────────────────────────────────────────────────────

test('a cash trip ends: Wheelers\' share comes off the driver\'s wallet once, Wheelers is credited, the ride carries the split', async () => {
  const d = await driver({ balanceNgn: 2000 });
  const r = await cashTrip(d);
  const fees = calculateRideFees(5000, 4);
  const before = await platformBalance();

  const taken = await walletClient.takeCashRideFees({ rideId: r.id, fareNgn: 5000 });
  assert.equal(taken.applied, true);
  assert.equal(taken.owedNgn, fees.platformTotalNgn);
  assert.equal(await balanceOf(d.userId), 2000 - fees.platformTotalNgn);
  assert.equal(Math.round((await platformBalance() - before) * 100) / 100, fees.platformTotalNgn, 'Wheelers gets exactly what the driver gave');

  const credit = await prisma.transaction.findFirst({ where: { referenceId: r.id, type: 'PLATFORM_FEE', direction: 'CREDIT' } });
  assert.deepEqual([credit.metadata.kind, credit.metadata.paidInCash], ['ride_fee', true], 'counted as a ride fee in every report, marked cash');
  const row = await prisma.transaction.findFirst({ where: { referenceId: r.id, type: 'CASH_RIDE_FEE' } });
  assert.equal(row.direction, 'DEBIT');
  assert.equal(Number(row.amountNgn), fees.platformTotalNgn);
  const saved = await prisma.ride.findUnique({ where: { id: r.id } });
  assert.deepEqual([Number(saved.platformFeeNgn), Number(saved.commissionNgn), Number(saved.vatNgn)], [fees.platformTotalNgn, fees.commissionNgn, fees.vatNgn]);

  const again = await walletClient.takeCashRideFees({ rideId: r.id, fareNgn: 5000 });
  assert.deepEqual(again, { applied: false, reason: 'already_taken' }, 'a redelivered event takes nothing more');
  assert.equal(await balanceOf(d.userId), 2000 - fees.platformTotalNgn);
});

test('a driver with nothing in the wallet goes below zero by the fees (the wallet is marked as allowed to); one with no wallet gets one', async () => {
  const d = await driver({ balanceNgn: 0 });
  const r = await cashTrip(d);
  const fees = calculateRideFees(5000, 4);
  await walletClient.takeCashRideFees({ rideId: r.id, fareNgn: 5000 });
  const w = await prisma.wallet.findUnique({ where: { userId: d.userId } });
  assert.equal(Number(w.balanceNgn), -fees.platformTotalNgn);
  assert.equal(w.mayOwe, true);

  const noWallet = await driver();
  const r2 = await cashTrip(noWallet);
  assert.equal((await walletClient.takeCashRideFees({ rideId: r2.id, fareNgn: 5000 })).applied, true);
  assert.equal(await balanceOf(noWallet.userId), -fees.platformTotalNgn);
});

test('never charged: a wallet ride, a group trip (its row is CASH), a group seat, a ride that never started', async () => {
  const d = await driver({ balanceNgn: 1000 });
  const wallet = await cashTrip(d, { paymentMethod: 'WALLET' });
  const trip = await cashTrip(d);
  await prisma.ride.update({ where: { id: trip.id }, data: { groupRole: 'TRIP', groupTripId: trip.id } });
  const seat = await cashTrip(d, { groupRole: 'SEAT', groupTripId: trip.id });
  const notStarted = await cashTrip(d, { status: 'DRIVER_ASSIGNED', startedAt: null });
  assert.equal((await walletClient.takeCashRideFees({ rideId: wallet.id, fareNgn: 5000 })).reason, 'not_cash');
  assert.equal((await walletClient.takeCashRideFees({ rideId: trip.id, fareNgn: 15000 })).reason, 'not_cash');
  assert.equal((await walletClient.takeCashRideFees({ rideId: seat.id, fareNgn: 5000 })).reason, 'not_cash');
  assert.equal((await walletClient.takeCashRideFees({ rideId: notStarted.id, fareNgn: 5000 })).reason, 'not_finished');
  assert.equal(await balanceOf(d.userId), 1000, 'nothing taken');
});

test('wallet-service: RIDE_COMPLETED on a cash ride takes the fees once and tells the driver\'s app once', async () => {
  const d = await driver({ balanceNgn: 500 });
  const r = await cashTrip(d);
  const debited = [];
  const producer = { publishDebited: async (e) => { debited.push(e); }, publishCredited: async () => {}, publishLocked: async () => {}, publishUnlocked: async () => {}, publishHoldAdjusted: async () => {} };
  const consumer = createRideEventsConsumer({ walletRepository: walletClient, walletEventsProducer: producer, waitingClient: { payDriver: async () => null, giveBack: async () => null } });
  const event = {
    eventType: 'RIDE_COMPLETED', rideId: r.id, riderId: r.riderId, driverId: d.id, driverUserId: d.userId, fareNgn: 5000,
    distanceKm: 8, durationSeconds: 1200, endedBy: 'both_confirmed', completedAt: new Date().toISOString(), paymentMethod: 'CASH', timestamp: new Date().toISOString(),
  };
  await consumer.handle(event, {});
  await consumer.handle(event, {});   // redelivered
  const fees = calculateRideFees(5000, 4);
  assert.equal(await balanceOf(d.userId), 500 - fees.platformTotalNgn);
  assert.equal(debited.length, 1, 'one wallet update to the driver, not two');
  assert.deepEqual([debited[0].debitType, debited[0].amountNgn, debited[0].userId], ['cash_ride_fee', fees.platformTotalNgn, d.userId]);
});

test('the admin money check: a cash trip adds to "cash fees owed" on both sides, never to fares paid or driver payouts', async () => {
  const range = { from: lagosToday(), to: lagosToday() };
  const byKey = (checks) => Object.fromEntries(checks.map((c) => [c.key, c]));
  const before = byKey(await adminAnalyticsClient.reconcile(range));
  const d = await driver({ balanceNgn: 0 });
  const r = await cashTrip(d);
  await walletClient.takeCashRideFees({ rideId: r.id, fareNgn: 5000 });
  await prisma.ride.update({ where: { id: r.id }, data: { status: 'COMPLETED', completedAt: new Date(), fareFinalNgn: 5000 } });
  const after = byKey(await adminAnalyticsClient.reconcile(range));
  const owed = calculateRideFees(5000, 4).platformTotalNgn;
  const delta = (key, side) => Math.round((after[key][side].value - before[key][side].value) * 100) / 100;
  assert.deepEqual([delta('cashFees', 'left'), delta('cashFees', 'right')], [owed, owed]);
  assert.deepEqual([delta('fees', 'left'), delta('fees', 'right')], [owed, owed], 'Wheelers\' fee income counts it');
  assert.deepEqual([delta('fares', 'left'), delta('fares', 'right'), delta('payouts', 'left'), delta('payouts', 'right')], [0, 0, 0, 0]);
});

// ── What owing means ──────────────────────────────────────────────────────

test('the database still refuses a rider\'s wallet below zero; a driver who owes cannot spend or withdraw it', async () => {
  const riderId = await rider(100);
  await assert.rejects(prisma.wallet.update({ where: { userId: riderId }, data: { balanceNgn: -1 } }), /Wallet_balance_not_negative|check constraint/i);

  const d = await driver({ balanceNgn: -800 });
  const w = await prisma.wallet.findUnique({ where: { userId: d.userId } });
  await assert.rejects(walletClient.debit({ walletId: w.id, amountNgn: 100, type: 'WITHDRAWAL', referenceId: randomUUID() }), /Insufficient/);
  assert.equal(await balanceOf(d.userId), -800);
});

test('a deposit clears what is owed first; the rest is theirs', async () => {
  const d = await driver({ balanceNgn: -1400 });
  const w = await prisma.wallet.findUnique({ where: { userId: d.userId } });
  await walletClient.creditDeposit({ walletId: w.id, amountNgn: depositNeededFor(1400) + 2000, providerFeeNgn: 0, referenceId: `test-cash-${randomUUID()}` });
  const after = await balanceOf(d.userId);
  assert.ok(after >= 2000 && after < 2100, `back above zero with the rest (${after})`);
  await prisma.transaction.deleteMany({ where: { walletId: w.id } });
});

test('owing: up to ₦1,000 is fine; past it, a deposit to get back to ₦0 (fees in) and a refused bid', async () => {
  assert.equal(CASH_OWED_LIMIT_NGN, 1000);
  assert.deepEqual(owedOf(250), { owedNgn: 0, paused: false, depositNgn: 0 });
  assert.equal(owedOf(-1000).paused, false, 'exactly ₦1,000 owed still drives');
  const past = owedOf(-1400);
  assert.equal(past.paused, true);
  assert.equal(past.depositNgn, depositNeededFor(1400));
  assert.equal(OWES_MESSAGE, 'Top up your wallet to continue.', 'no amount in the words (Timi, 6 Dec)');

  const owing = await driver({ balanceNgn: -1400 });
  const fine = await driver({ balanceNgn: -1000 });
  await assert.rejects(assertNotOwingPastLimit(owing.userId), (error) => error.message === OWES_MESSAGE && error.code === DRIVER_OWES_CODE && error.code === 'DRIVER_OWES');
  await assertNotOwingPastLimit(fine.userId);
  await assertNotOwingPastLimit((await driver()).userId);   // no wallet: owes nothing
});

test('a driver owing past ₦1,000 is found to LOOK: marked owing, after those who can take the ride, never in place of one; at ₦1,000 they are a driver like any other', async () => {
  // Far from any other test's drivers: Lekki Free Trade Zone.
  const at = { lat: 6.4321, lng: 3.9876 };
  const north = (km) => ({ lat: at.lat + km / 111, lng: at.lng });
  const owing = await driver({ balanceNgn: -1001, ...north(0.1) });      // the nearest of all
  const atLimit = await driver({ balanceNgn: -1000, ...north(0.3) });
  const clean = await driver({ ...north(0.6) });
  const mine = (rows) => rows.filter((row) => [owing.id, atLimit.id, clean.id].includes(row.id)).map((row) => [row.id, row.owing === true]);
  const all = [[atLimit.id, false], [clean.id, false], [owing.id, true]];
  const look = async (label) => {
    assert.deepEqual(mine(await driverClient.findNearby(at.lat, at.lng, 2, 50)), all, `${label}: those who can take it nearest first, then the one who owes`);
    assert.deepEqual(mine(await driverClient.findNearby(at.lat, at.lng, 2, 1)), [[atLimit.id, false], [owing.id, true]], `${label}: a limit of one is one who can take it; the one who owes is extra`);
  };
  await look('Postgres');

  // No cap on those who owe (Timi, 6 Dec 2026): thirty of them near, all thirty are found, and still one taker.
  const many = [];
  for (let i = 0; i < 30; i += 1) many.push(await driver({ balanceNgn: -1500, ...north(0.8 + i * 0.01) }));
  const manyIds = new Set(many.map((d) => d.id));
  const lookMany = async (label, limit) => {
    const rows = await driverClient.findNearby(at.lat, at.lng, 2, limit);
    assert.equal(rows.filter((row) => manyIds.has(row.id) && row.owing === true).length, 30, `${label}: every one who owes is found`);
    assert.equal(rows.filter((row) => !row.owing).length, Math.min(limit, 2), `${label}: the limit still holds for those who can take it`);
  };
  await lookMany('Postgres', 1);

  // Redis presence answers who is near; the database says, in the same read, who owes.
  const redis = new RedisClient(process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15');
  await redis.connect();
  driverPresence.configure((...args) => redis.send(...args));
  try {
    await driverPresence.noteLocation(owing.id, north(0.1).lat, at.lng, Date.now());
    await driverPresence.noteLocation(atLimit.id, north(0.3).lat, at.lng, Date.now());
    await driverPresence.noteLocation(clean.id, north(0.6).lat, at.lng, Date.now());
    await look('Redis presence');
    for (const [i, d] of many.entries()) await driverPresence.noteLocation(d.id, north(0.8 + i * 0.01).lat, at.lng, Date.now());
    // Presence reads the nearest limit × 5 (at least 25) before the database is asked: 10 here covers all 33.
    await lookMany('Redis presence', 10);
  } finally {
    driverPresence.configure(null);
    await redis.send('FLUSHDB').catch(() => {});
    await redis.disconnect().catch(() => {});
  }

  // The matcher: the same order, the mark carried; topped up, the mark is gone on the next look.
  const env = { MATCH_RADIUS_KM: '2', MAX_MATCH_ATTEMPTS: '50' };
  const match = async () => {
    const result = await matchDriver({ rideEnv: env, onlineDrivers: new Map(), rideRequested: { rideId: randomUUID(), pickup: { ...at, address: 'Test pickup' } } });
    return result.drivers.filter((d) => [owing.id, atLimit.id, clean.id].includes(d.driverId)).map((d) => [d.driverId, d.owing === true]);
  };
  assert.deepEqual(await match(), all);
  await prisma.wallet.update({ where: { userId: owing.userId }, data: { balanceNgn: 0 } });
  assert.deepEqual(await match(), [[owing.id, false], [atLimit.id, false], [clean.id, false]], 'topped up: nearest, and able to take it');
});

// ── Booking with cash ─────────────────────────────────────────────────────

test('app: a rider with an empty wallet books with cash: nothing held, the acceptance says CASH', async () => {
  const w = world();
  const riderId = await rider(0);
  const r = await ride(riderId);
  const d = await driver();
  await bidRow(r, d, 4500);
  const reply = await appAccept(w, riderId, r, d, 4500, 'cash');
  assert.equal(reply.type, 'ride:accept_offer:accepted', JSON.stringify(reply));
  const acceptance = w.published.find((e) => e.eventType === 'RIDE_OFFER_ACCEPTED');
  assert.deepEqual([acceptance.paymentMethod, acceptance.agreedFareNgn], ['CASH', 4500]);
  assert.equal(await prisma.rideHold.findUnique({ where: { rideId: r.id } }), null);
});

test('app: cash after a wallet try on the same ride gives the held money back', async () => {
  const w = world();
  const riderId = await rider(6000);
  const r = await ride(riderId);
  const d = await driver();
  await bidRow(r, d, 4500);
  const wallet = await prisma.wallet.findUnique({ where: { userId: riderId } });
  await walletClient.createRideHold({ rideId: r.id, walletId: wallet.id, riderId, driverUserId: d.userId, amountNgn: 4500 });
  assert.equal(await balanceOf(riderId), 1500);
  const reply = await appAccept(w, riderId, r, d, 4500, 'CASH');
  assert.equal(reply.type, 'ride:accept_offer:accepted');
  assert.equal(await balanceOf(riderId), 6000, 'the hold is let go');
  assert.equal((await prisma.rideHold.findUnique({ where: { rideId: r.id } })).status, 'RELEASED');
});

test('cash switched off (CASH_RIDES_ENABLED=false): the app and the page/chat are told to pay from the wallet', async () => {
  process.env.CASH_RIDES_ENABLED = 'false';
  const w = world();
  const riderId = await rider(0);
  const r = await ride(riderId);
  const d = await driver();
  const row = await bidRow(r, d, 4500);
  const reply = await appAccept(w, riderId, r, d, 4500, 'cash');
  assert.deepEqual([reply.type, reply.payload.reason], ['ride:accept_offer:rejected', 'cash_unavailable']);

  await bidState.storeWhatsappRide(w.redis, r.id, { riderId, phone: '+2348030000077', pickupAddress: 'Opebi', destinationAddress: 'Surulere', offerNgn: 5000, suggestedFareNgn: 5000, paymentMethod: 'WALLET', createdAt: new Date().toISOString() });
  await bidState.addBid(w.redis, r.id, { bidId: row.id, driverId: d.id, driverUserId: d.userId, counterOfferNgn: 4500, driverName: 'Cash Driver', driverRating: 5, vehiclePlate: 'KJA1', vehicleModel: 'Corolla', etaSeconds: 300, distanceKm: 2, receivedAt: new Date().toISOString() });
  assert.equal((await confirmRideWithOffer(w.deps, riderId, r.id, row.id, { method: 'CASH' })).code, 'CASH_UNAVAILABLE');
  assert.equal(w.published.length, 0, 'nothing booked');
});

test('page/chat: cash books with no wallet check; the ride row says CASH; the chat card says pay in cash', async () => {
  const w = world();
  const riderId = await rider(0);
  const r = await ride(riderId);
  const d = await driver();
  const row = await bidRow(r, d, 4500);
  await bidState.storeWhatsappRide(w.redis, r.id, { riderId, phone: '+2348030000077', pickupAddress: 'Opebi', destinationAddress: 'Surulere', offerNgn: 5000, suggestedFareNgn: 5000, paymentMethod: 'WALLET', createdAt: new Date().toISOString() });
  await bidState.addBid(w.redis, r.id, { bidId: row.id, driverId: d.id, driverUserId: d.userId, counterOfferNgn: 4500, driverName: 'Cash Driver', driverRating: 5, vehiclePlate: 'KJA1', vehicleModel: 'Corolla', etaSeconds: 300, distanceKm: 2, receivedAt: new Date().toISOString() });

  assert.equal((await confirmRideWithOffer(w.deps, riderId, r.id, row.id)).code, 'WALLET_SHORT', 'the wallet way still asks for money');
  const result = await confirmRideWithOffer(w.deps, riderId, r.id, row.id, { method: 'CASH', expectedFareNgn: 4500 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.ride.paidInCash, true);
  assert.equal((await prisma.ride.findUnique({ where: { id: r.id } })).paymentMethod, 'CASH');
  assert.equal(w.published.find((e) => e.eventType === 'RIDE_OFFER_ACCEPTED').paymentMethod, 'CASH');
  assert.equal(await prisma.rideHold.findUnique({ where: { rideId: r.id } }), null);
  assert.match(rideDetailsText(result.ride), /Fare ₦4,500 · \*pay your driver in cash\* when you arrive/);
});

test('a driver owing past ₦1,000 cannot bid (driver:accept)', async () => {
  const w = world();
  const riderId = await rider(0);
  const r = await ride(riderId);
  const owing = await driver({ balanceNgn: -2500 });
  // Taking the rider's price and naming their own go through the one door.
  for (const agreedFareNgn of [5000, 6200]) {
    await assert.rejects(
      handleRideMessage('driver:accept', { rideId: r.id, agreedFareNgn, etaSeconds: 300 }, { userId: owing.userId, driverId: owing.id, role: 'DRIVER' }, w.publisher, {}, w.redis),
      (error) => error.message === 'Top up your wallet to continue.' && error.code === 'DRIVER_OWES' && !/₦|\d/.test(error.message),
    );
  }
  assert.equal(w.published.length, 0);
  assert.equal(await prisma.driverBid.count({ where: { rideId: r.id } }), 0, 'no bid is kept: the rider has nothing to see');
});

// ── A driver who owes sees requests; the rider never sees them (Timi, 6 Dec 2026) ───────────────

async function testRedis() {
  const client = new RedisClient(process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15');
  await client.connect();
  return client;
}
function gateway(redisClient) {
  const toApp = [];
  return {
    toApp,
    deps: {
      registry: { sendToUser: async (userId, type, payload) => { toApp.push({ userId, type, payload }); }, hasUser: () => true, isUserConnected: async () => true },
      redisClient,
      publisher: { publishRideEvent: async () => {}, publishNotificationEvent: async () => {}, publishWalletEvent: async () => {}, publishDriverEvent: async () => {} },
    },
  };
}

test('the ride service: one who owes gets the request marked watchOnly; a search that reached only them has reached nobody and keeps looking', async () => {
  const PICK = { lat: 9.2731, lng: 7.5986, address: 'Test pickup far from Lagos' };
  const DROP = { lat: 9.2579, lng: 7.6951, address: 'Test drop' };
  const riderId = await rider(0);
  const r = await ride(riderId, { pickupLat: PICK.lat, pickupLng: PICK.lng, pickupAddress: PICK.address, destLat: DROP.lat, destLng: DROP.lng, destAddress: DROP.address, riderOfferNgn: 3000, fareEstimateNgn: 3000, distanceKm: 8, paymentMethod: 'WALLET' });
  const owing = await driver({ balanceNgn: -3000, lat: PICK.lat + 0.005, lng: PICK.lng });
  const far = { lat: PICK.lat + 0.5, lng: PICK.lng };
  const taker = await driver({ ...far });

  const state = { onlineDrivers: new Map(), assignedDriversByRideId: new Map(), rideParticipantsByRideId: new Map(), gpsByRideId: new Map(), routeByRideId: new Map(), pendingMatchesByRideId: new Map() };
  // The real producer over a list: what goes on the wire, one event per driver.
  const wire = [];
  const producer = createRideEventsProducer({ send: async (_topic, value) => { wire.push(value); }, sendBatch: async (batch) => { for (const m of batch) wire.push(m.value); } });
  const consumer = createRideRequestedConsumer({ state, rideEnv: { MATCH_RADIUS_KM: '5', MAX_MATCH_ATTEMPTS: '5' }, rideEventsProducer: producer });
  const offers = () => wire.filter((e) => e.eventType === 'RIDE_OFFER_SENT' && e.rideId === r.id).map((e) => [e.driverId, e.watchOnly === true, e.repriced === true]);
  await consumer.handle(JSON.stringify({ eventType: 'RIDE_REQUESTED', rideId: r.id, riderId, pickup: PICK, destination: DROP, stops: [], fareEstimateNgn: 3000, paymentMethod: 'WALLET', riderOfferNgn: 3000, suggestedFareNgn: 3000, minOfferNgn: 2000, ratePerKmNgn: 300, timestamp: new Date().toISOString() }), { topic: 'ride.events' });
  try {
    assert.deepEqual(offers(), [[owing.id, true, false]], 'the one who owes is shown it, marked');
    assert.equal(await consumer.rescanEmptySearches(), 0, 'nobody who can take it yet');
    assert.equal(offers().length, 1, 'and the one who owes is not sent it again every thirty seconds');

    // A driver who can take it drives in: the search reaches them.
    await prisma.driver.update({ where: { id: taker.id }, data: { lat: PICK.lat + 0.01, lng: PICK.lng, lastSeenAt: new Date() } });
    assert.equal(await consumer.rescanEmptySearches(), 1);
    assert.deepEqual(offers()[1], [taker.id, false, false]);
    assert.equal(await consumer.rescanEmptySearches(), 0, 'reached someone: the rescan is done');

    // The rider changes the price: both hear it, the mark stays on the one who owes.
    await consumer.handle(JSON.stringify({ eventType: 'RIDE_RIDER_COUNTER_OFFER', rideId: r.id, riderId, counterOfferNgn: 3500, timestamp: new Date().toISOString() }), { topic: 'ride.events' });
    assert.deepEqual(offers().slice(2).sort(), [[owing.id, true, true], [taker.id, false, true]].sort());

    // An operator sends it to the one who owes (the live map's Nudge): shown, still marked.
    await consumer.handle(JSON.stringify({ eventType: 'RIDE_DISPATCH_DIRECTED', rideId: r.id, driverId: owing.id, driverUserId: owing.userId, timestamp: new Date().toISOString() }), { topic: 'ride.events' });
    assert.deepEqual(offers().slice(4), [[owing.id, true, false]]);
    assert.equal(state.pendingMatchesByRideId.get(r.id).candidates.filter((d) => d.driverId === owing.id).length, 1, 'in the list once');
  } finally {
    for (const p of state.pendingMatchesByRideId.values()) if (p.timeout) clearTimeout(p.timeout);
  }
});

test('the ride service: one who owed when the search reached them and has topped up is sent it again as a driver who can take it', async () => {
  const PICK = { lat: 9.4731, lng: 7.7986, address: 'Test pickup far from Lagos 2' };
  const DROP = { lat: 9.4579, lng: 7.8951, address: 'Test drop 2' };
  const riderId = await rider(0);
  const r = await ride(riderId, { pickupLat: PICK.lat, pickupLng: PICK.lng, pickupAddress: PICK.address, destLat: DROP.lat, destLng: DROP.lng, destAddress: DROP.address, riderOfferNgn: 3000, fareEstimateNgn: 3000, distanceKm: 8, paymentMethod: 'WALLET' });
  const owing = await driver({ balanceNgn: -3000, lat: PICK.lat + 0.005, lng: PICK.lng });
  const state = { onlineDrivers: new Map(), assignedDriversByRideId: new Map(), rideParticipantsByRideId: new Map(), gpsByRideId: new Map(), routeByRideId: new Map(), pendingMatchesByRideId: new Map() };
  const wire = [];
  const producer = createRideEventsProducer({ send: async (_topic, value) => { wire.push(value); }, sendBatch: async (batch) => { for (const m of batch) wire.push(m.value); } });
  const consumer = createRideRequestedConsumer({ state, rideEnv: { MATCH_RADIUS_KM: '5', MAX_MATCH_ATTEMPTS: '5' }, rideEventsProducer: producer });
  await consumer.handle(JSON.stringify({ eventType: 'RIDE_REQUESTED', rideId: r.id, riderId, pickup: PICK, destination: DROP, stops: [], fareEstimateNgn: 3000, paymentMethod: 'WALLET', riderOfferNgn: 3000, suggestedFareNgn: 3000, minOfferNgn: 2000, ratePerKmNgn: 300, timestamp: new Date().toISOString() }), { topic: 'ride.events' });
  try {
    await prisma.wallet.update({ where: { userId: owing.userId }, data: { balanceNgn: 500 } });
    assert.equal(await consumer.rescanEmptySearches(), 1);
    assert.deepEqual(wire.filter((e) => e.eventType === 'RIDE_OFFER_SENT').map((e) => [e.driverId, e.watchOnly === true]), [[owing.id, true], [owing.id, false]]);
    assert.deepEqual(state.pendingMatchesByRideId.get(r.id).candidates.map((c) => [c.driverId, c.owing === true]), [[owing.id, false]], 'once in the search, as they are now');
    assert.equal(await consumer.rescanEmptySearches(), 0);
  } finally {
    for (const p of state.pendingMatchesByRideId.values()) if (p.timeout) clearTimeout(p.timeout);
  }
});

test('the gateway: one who owes gets the card; the rider is not told they have it, their no is not counted, and their card closes with the search', async () => {
  const redis = await testRedis();
  try {
    const riderId = await rider(0);
    const r = await ride(riderId);
    const takerA = await driver(); const takerB = await driver();
    const owing = await driver({ balanceNgn: -2000 });
    const { deps, toApp } = gateway(redis);
    const closes = new Date(Date.now() + 1_800_000).toISOString();
    const sent = (d, extra = {}) => ({ eventType: 'RIDE_OFFER_SENT', rideId: r.id, riderId, driverId: d.id, driverUserId: d.userId, pickup: { address: 'Opebi' }, destination: { address: 'Surulere' }, riderOfferNgn: 5000, expiresAt: closes, bidsCloseAt: closes, ...extra });
    const wait = () => new Promise((resolve) => setTimeout(resolve, SEARCH_STATUS_DELAY_MS + 100));

    // Only the one who owes has it: their app shows the card, the rider hears nothing.
    await handleRideEvent(sent(owing, { watchOnly: true }), deps, new Map());
    await wait();
    assert.deepEqual(toApp.filter((m) => m.type === 'ride:offer').map((m) => m.userId), [owing.userId], 'the card, as any driver gets it');
    assert.equal(toApp.filter((m) => m.type === 'ride:search_status').length, 0);
    assert.equal((await getSearchStatus(redis, r.id)).driversNotified, null, 'nobody the rider is told about');
    assert.deepEqual(await offeredDriverUsers(redis, r.id), [owing.userId], 'but among those the request reached, so their card closes when it ends');

    // Two who can take it: the rider's count is two, not three.
    await handleRideEvent(sent(takerA), deps, new Map());
    await handleRideEvent(sent(takerB), deps, new Map());
    await handleRideEvent(sent(owing, { watchOnly: true, repriced: true }), deps, new Map());
    await wait();
    assert.equal((await getSearchStatus(redis, r.id)).driversNotified, 2);
    assert.deepEqual(toApp.filter((m) => m.type === 'ride:search_status').map((m) => m.payload.driversNotified), [2]);

    // The one who owes says no: not a driver who passed at this price. One who could have taken it says no: counted.
    const no = (d) => ({ eventType: 'RIDE_DRIVER_REJECTED', rideId: r.id, riderId, driverId: d.id, reason: 'manual_reject', timestamp: new Date().toISOString() });
    await handleRideEvent(no(owing), deps, new Map());
    assert.equal((await situationForRide(redis, r.id, { offerNgn: 5000, usualNgn: 5000, asks: [] })).declined, 0);
    await handleRideEvent(no(takerA), deps, new Map());
    assert.equal((await situationForRide(redis, r.id, { offerNgn: 5000, usualNgn: 5000, asks: [] })).declined, 1);
  } finally {
    await redis.send('FLUSHDB').catch(() => {});
    await redis.disconnect().catch(() => {});
  }
});

test('crossing the limit takes back the bids they had out: each rider\'s list drops the offer, the driver\'s cards say so, once', async () => {
  const d = await driver({ balanceNgn: -1500 });
  const other = await driver({ balanceNgn: 200 });
  const r1 = await ride(await rider(0)); const r2 = await ride(await rider(0));
  await bidRow(r1, d, 5200); await bidRow(r2, d, 5400); await bidRow(r1, other, 5000);
  const sentTo = []; const dropped = [];
  const registry = { sendToUser: async (userId, type, payload) => { sentTo.push({ userId, type, payload }); } };
  const pull = (userId) => withdrawDriverFromMarket(registry, userId, async (rideId, riderId, driverId) => { dropped.push([rideId, riderId, driverId]); }, 'driver_owes');
  const redis = memoryRedis();

  // Both gateway processes hear the same balance news: one of them does it.
  assert.deepEqual(await Promise.all([pullBidsOfOwingDriver(redis, d.userId, pull), pullBidsOfOwingDriver(redis, d.userId, pull)]), [true, false]);
  const status = async (r, who) => (await prisma.driverBid.findFirst({ where: { rideId: r.id, driverUserId: who.userId } })).status;
  assert.deepEqual([await status(r1, d), await status(r2, d), await status(r1, other)], ['WITHDRAWN', 'WITHDRAWN', 'PENDING'], 'theirs only');
  assert.deepEqual(dropped.sort(), [[r1.id, r1.riderId, d.id], [r2.id, r2.riderId, d.id]].sort(), 'off the ride page\'s and the chat\'s list too');
  const told = (type) => sentTo.filter((m) => m.type === type).map((m) => [m.userId, m.payload.rideId, m.payload.driverId ?? null, m.payload.reason]).sort();
  assert.deepEqual(told('ride:driver_rejected'), [[r1.riderId, r1.id, d.id, 'driver_unavailable'], [r2.riderId, r2.id, d.id, 'driver_unavailable']].sort(), 'each rider\'s offers drop theirs');
  assert.deepEqual(told('ride:bid_withdrawn'), [[d.userId, r1.id, null, 'driver_owes'], [d.userId, r2.id, null, 'driver_owes']].sort(), 'their own cards stop waiting on the rider');
});

test('the wallet overview asks for the same pull whenever a driver past the limit loads it (a missed balance notice); never for one who is not', async () => {
  const past = await driver({ balanceNgn: -1200 });
  const fine = await driver({ balanceNgn: -900 });
  const SECRET = 'test-secret-that-is-at-least-32-characters-long';
  const asked = [];
  const server = http.createServer((req, res) => { void handleWalletOverviewRoute(req, res, { jwtSecret: SECRET, publisher: {}, paymentsClient: {}, onDriverOwing: (userId) => asked.push(userId) }); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const overview = async (userId) => (await fetch(`http://127.0.0.1:${server.address().port}/wallet/overview`, { headers: { authorization: `Bearer ${createLocalAccessToken(userId, SECRET)}` } })).json();
    const a = await overview(past.userId);
    assert.deepEqual([a.driverPaused, a.owedNgn], [true, 1200]);
    assert.equal((await overview(fine.userId)).driverPaused, false);
    assert.deepEqual(asked, [past.userId]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
