// Waiting is free (Timi, 11 Dec 2026): WAITING_PRICE is off (the default). After the 5 free minutes nobody is asked
// for a price, nothing is charged or held, and Start is never stopped. The old waiting tests run with the switch on.
// Through the real app route, the real ride page route, the chat tap, the real ride:start socket, Redis (database 15)
// and a real Postgres.
//
//   node scripts/run-with-env.cjs node --test --test-force-exit test/waiting-free.test.js

process.env.WAITING_PRICE = 'off'; // the laptop .env may say otherwise; set after load, read at call time
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const WebSocket = require('../apps/api-gateway/node_modules/ws');

const { RedisClient } = require('../apps/api-gateway/dist/redis/client.js');
const { SocketRegistry } = require('../apps/api-gateway/dist/websocket/registry.js');
const { createGatewayWebSocketServer } = require('../apps/api-gateway/dist/websocket/server.js');
const { handleWaitingDealRoute } = require('../apps/api-gateway/dist/http/ride.route.js');
const { handleRidePageRoute } = require('../apps/api-gateway/dist/http/ride-page.route.js');
const { setWaitingDealHook, actOnWaiting, waitingNow: waitNow } = require('../apps/api-gateway/dist/rides/waiting-deal.js');
const { settleWaitingAtStart, waitingView } = require('../apps/api-gateway/dist/rides/waiting.js');
const chat = require('../apps/api-gateway/dist/whatsapp/waiting-deal-chat.js');
const { sayFreeWaitingOver } = require('../apps/api-gateway/dist/kafka/consumer.js');
const { createRideEventsConsumer } = require('../apps/wallet-service/dist/consumers/ride-events.consumer.js');
const gt = require('../apps/api-gateway/dist/rides/group-trip.js');
const local = require('../apps/api-gateway/dist/auth/local.js');
const { waitingClient, waitingReference } = require('../packages/db/dist/index.js');
const { waitingPriceOn, WAITING_RATES_NGN } = require('../packages/config/dist/index.js');

const REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15';
const JWT_SECRET = 'test-secret-that-is-at-least-32-characters-long';
const prisma = new PrismaClient();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const minutesAgo = (m, s = 0) => new Date(Date.now() - (m * 60 + s) * 1000);
const FREE = 'Waiting is free now.';

const clients = [];
async function redis() {
  const client = new RedisClient(REDIS_URL);
  await client.connect();
  clients.push(client);
  return client;
}

const made = { users: [], rides: [] };
async function user(role, name, balanceNgn) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:waiting-free:${id}`, role, name } });
  if (balanceNgn !== undefined) await prisma.wallet.create({ data: { userId: id, balanceNgn } });
  made.users.push(id);
  return id;
}
async function waitingTrip({ arrivedAt, balanceNgn = 0, agreed = false }) {
  const riderId = await user('RIDER', 'Ada Obi', balanceNgn);
  const driverUserId = await user('DRIVER', 'Tunde Bakare', 0);
  const driver = await prisma.driver.create({ data: { userId: driverUserId, kycStatus: 'APPROVED' } });
  const ride = await prisma.ride.create({ data: {
    riderId, driverId: driver.id, status: 'ARRIVED', arrivedAt, paymentMethod: 'WALLET',
    ...(agreed ? { waitingRateNgn: 60, waitingAgreedAt: minutesAgo(3, 30) } : {}),
    pickupLat: 6.5, pickupLng: 3.37, pickupAddress: 'Yaba', destLat: 6.62, destLng: 3.5, destAddress: 'Ikorodu',
  } });
  made.rides.push(ride.id);
  return { rideId: ride.id, riderId, driverUserId, driverId: driver.id };
}

const told = [];
let g;
let commandRedis;
test.before(async () => {
  console.info = () => {};
  console.warn = () => {};
  console.error = () => {};
  commandRedis = await redis();
  await commandRedis.send('FLUSHDB');
  const registry = new SocketRegistry({ instanceId: `waiting-free-${randomUUID()}`, commandRedis, subscriberRedis: await redis() });
  await registry.start();
  const server = http.createServer((req, res) => {
    const m = /^\/rides\/([^/]+)\/waiting$/.exec(new URL(req.url, 'http://x').pathname);
    if (m && req.method === 'POST') return void handleWaitingDealRoute(req, res, { jwtSecret: JWT_SECRET, redisClient: commandRedis }, m[1]);
    res.statusCode = 404; res.end();
  });
  createGatewayWebSocketServer({
    server, jwtSecret: JWT_SECRET, allowedOrigins: new Set(), idleTimeoutMs: 60_000, registry,
    publisher: { publishRideEvent: async () => {}, publishDriverEvent: async () => {} },
    routePlanner: {}, redis: commandRedis,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  setWaitingDealHook(async (change) => { told.push(change); });
  g = { server, registry, port: server.address().port };
});

async function act(userId, rideId, body) {
  const res = await fetch(`http://127.0.0.1:${g.port}/rides/${rideId}/waiting`, {
    method: 'POST',
    headers: { authorization: `Bearer ${local.createLocalAccessToken(userId, JWT_SECRET)}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
async function pageAct(userId, body) {
  const bearer = local.createWalletPageToken(userId, 'ride', JWT_SECRET, local.RIDE_PAGE_TOKEN_TTL_SECONDS);
  const raw = [Buffer.from(JSON.stringify(body))];
  const req = { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { for (const c of raw) yield c; } };
  const res = { statusCode: 200, body: null, headers: {}, setHeader() {}, writeHead(code) { this.statusCode = code; return this; }, end(text) { this.body = text ? JSON.parse(text) : null; } };
  await handleRidePageRoute(req, res, { jwtSecret: JWT_SECRET, redisClient: commandRedis }, new URL('http://x/ride-page/waiting'));
  return { status: res.statusCode, body: res.body };
}

const sockets = [];
function open(userId) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${g.port}/ws?token=${local.createLocalAccessToken(userId, JWT_SECRET)}`);
    socket.inbox = [];
    socket.on('message', (raw) => socket.inbox.push(JSON.parse(raw.toString())));
    socket.once('open', () => { sockets.push(socket); resolve(socket); });
    socket.once('error', reject);
  });
}
async function start(socket, trip) {
  socket.inbox.length = 0;
  socket.send(JSON.stringify({ type: 'ride:start', payload: { rideId: trip.rideId, riderId: trip.riderId, lockedFareNgn: 5000, paymentMethod: 'WALLET', canConfirmWaiting: true } }));
  const end = Date.now() + 4000;
  while (Date.now() < end) {
    const hit = socket.inbox.find((m) => m.type === 'ride:start:accepted' || m.type === 'error');
    if (hit) return hit.type === 'error' ? hit.payload.code ?? hit.payload.message : 'STARTED';
    await sleep(20);
  }
  throw new Error('no answer to ride:start');
}

test('the switch: off unless exactly "on"', () => {
  assert.equal(waitingPriceOn(), false);
  const was = process.env.WAITING_PRICE;
  try {
    for (const [v, want] of [[undefined, false], ['', false], ['off', false], ['true', false], ['on', true], ['ON', true]]) {
      if (v === undefined) delete process.env.WAITING_PRICE; else process.env.WAITING_PRICE = v;
      assert.equal(waitingPriceOn(), want, String(v));
    }
  } finally { process.env.WAITING_PRICE = was; }
});

test('the app route: every offer and accept is refused 409 WAITING_FREE, whoever sends it, whenever', async () => {
  for (const minutes of [3, 8]) {
    const trip = await waitingTrip({ arrivedAt: minutesAgo(minutes) });
    for (const who of [trip.riderId, trip.driverUserId]) {
      for (const body of [{ action: 'offer', ngn: 60 }, { action: 'accept', ngn: 60 }]) {
        const r = await act(who, trip.rideId, body);
        assert.equal(r.status, 409);
        assert.deepEqual([r.body.error, r.body.code], [FREE, 'WAITING_FREE']);
      }
    }
    const row = await waitingClient.state(trip.rideId);
    assert.deepEqual([row.waitingRateNgn, row.waitingOfferNgn, row.waitingOfferCount], [null, null, 0], 'nothing was written');
  }
  assert.equal(told.length, 0, 'nobody was told of an offer');
});

test('the ride page: the same refusal in the page error shape', async () => {
  const trip = await waitingTrip({ arrivedAt: minutesAgo(8) });
  for (const body of [{ action: 'offer', ngn: 70 }, { action: 'accept', ngn: 70 }]) {
    const r = await pageAct(trip.riderId, body);
    assert.equal(r.status, 409);
    assert.deepEqual([r.body.error, r.body.code], [FREE, 'WAITING_FREE']);
  }
  assert.equal((await waitingClient.state(trip.rideId)).waitingRateNgn, null);
});

test('the chat: old Keep/price/Accept taps get the one line and change nothing; Cancel ride still cancels', async () => {
  const sent = [];
  const realFetch = global.fetch;
  global.fetch = async (url, init) => {
    if (String(url).startsWith('https://graph.facebook.com/')) { sent.push(JSON.parse(init.body)); return new Response('{}', { status: 200 }); }
    return realFetch(url, init);
  };
  try {
    const meta = { metaAccessToken: 't', metaPhoneNumberId: 'p' };
    const trip = await waitingTrip({ arrivedAt: minutesAgo(8) });
    let cancelled = 0;
    for (const id of ['wait_rate:50', 'wait_ok:70']) {
      await chat.handleWaitingDealTap(meta, trip.riderId, '+2348000000000', id, async () => { cancelled += 1; });
      assert.equal(sent.at(-1).text.body, FREE, id);
    }
    assert.equal((await waitingClient.state(trip.rideId)).waitingRateNgn, null);
    await chat.handleWaitingDealTap(meta, trip.riderId, '+2348000000000', 'wait_cancel', async () => { cancelled += 1; });
    assert.equal(cancelled, 1);
  } finally {
    global.fetch = realFetch;
  }
});

test('the start: an agreed rate, canConfirmWaiting and an empty wallet still STARTS; no fee, no hold, no stop', async () => {
  const trip = await waitingTrip({ arrivedAt: minutesAgo(15), balanceNgn: 0, agreed: true });
  assert.equal(await start(await open(trip.driverUserId), trip), 'STARTED');
  const row = await waitingClient.state(trip.rideId);
  assert.equal(row.waitingFeeNgn, null);
  assert.equal(row.waitingStoppedAt, null);
  assert.equal(await prisma.walletReservation.count({ where: { userId: trip.riderId } }), 0);
  assert.equal(await prisma.transaction.count({ where: { referenceId: trip.rideId, type: 'WAITING_FEE' } }), 0);
  assert.equal(await settleWaitingAtStart(trip.rideId, { canConfirmWaiting: true }), null);
});

test('no WAITING_UNPAID, ever: settleWaitingAtStart returns at once even with a rate and a long wait', async () => {
  const trip = await waitingTrip({ arrivedAt: minutesAgo(30), balanceNgn: 0, agreed: true });
  assert.equal(await settleWaitingAtStart(trip.rideId, { canConfirmWaiting: true }), null);
  const row = await waitingClient.state(trip.rideId);
  assert.deepEqual([row.waitingFeeNgn, row.waitingStoppedAt], [null, null]);
});

test('the waiting block keeps its shape and says nothing is agreed', async () => {
  const trip = await waitingTrip({ arrivedAt: minutesAgo(9), agreed: true });
  const view = waitingView(await prisma.ride.findUnique({ where: { id: trip.rideId } }));
  assert.equal(view.freeSeconds, 300);
  assert.equal(view.ngnPerMinute, 0);
  assert.ok(view.arrivedAt && view.now);
  assert.deepEqual(view.deal, { rates: WAITING_RATES_NGN, baseFreeSeconds: 300, rateNgn: null, agreedAt: null, offer: null, offersLeft: 0 });
  for (const k of ['stoppedAt', 'minutes', 'feeNgn', 'paid']) assert.ok(k in view, k);
  assert.equal(waitingView({ arrivedAt: null }), null);
  const now = await waitNow(trip.rideId);
  assert.equal(now.waiting.deal.rateNgn, null);
});

test('actOnWaiting itself refuses first, before any ride lookup', async () => {
  await assert.rejects(actOnWaiting(randomUUID(), randomUUID(), { action: 'offer', ngn: 999 }), (e) => e.status === 409 && e.code === 'WAITING_FREE' && e.message === FREE);
});

test('a group seat: "Continue without them" goes through even with an agreed price; a seat starts free', async () => {
  const seat = await waitingTrip({ arrivedAt: minutesAgo(7), balanceNgn: 0, agreed: true });
  const seatStarts = await waitingTrip({ arrivedAt: minutesAgo(15), balanceNgn: 0, agreed: true });
  await prisma.ride.update({ where: { id: seatStarts.rideId }, data: { groupRole: 'SEAT' } });
  assert.equal(await start(await open(seatStarts.driverUserId), seatStarts), 'STARTED', 'a seat starts through the same ride:start');
  assert.equal(await prisma.walletReservation.count({ where: { userId: seatStarts.riderId } }), 0);
  assert.equal(await prisma.transaction.count({ where: { referenceId: seatStarts.rideId, type: 'WAITING_FEE' } }), 0);
  await prisma.ride.update({ where: { id: seat.rideId }, data: { waitingAgreedAt: minutesAgo(1) } });
  const events = [];
  const deps = { redis: commandRedis, publisher: { publishRideEvent: async (e) => { events.push(e); }, publishGroupRideEvent: async (e) => { events.push(e); } }, schedule: () => {} };
  const tripId = randomUUID();
  await commandRedis.set(`gt:seat:${seat.rideId}`, tripId, 600);
  await gt.skipSeat(deps, seat.driverId, seat.rideId); // 1 minute after agreeing: AGREED when the switch is on
  assert.deepEqual(events.filter((e) => e.eventType === 'RIDE_CANCELLED').map((e) => [e.rideId, e.cancelledBy]), [[seat.rideId, 'system']]);
  assert.equal(await settleWaitingAtStart(seat.rideId, { canConfirmWaiting: true }), null, 'its start charges nothing');
});

test('free waiting over: with the switch off nobody is told (no chat, no push, no key); on, the same ride is', async () => {
  const pushes = [];
  const sends = [];
  const deps = {
    redisClient: commandRedis,
    publisher: { publishNotificationEvent: async (e) => { pushes.push(e); return true; } },
    whatsappNotifier: undefined,
    sendWhatsapp: async (m) => { sends.push(m); },
  };
  const trip = await waitingTrip({ arrivedAt: minutesAgo(6) });
  const keys = async () => (await commandRedis.send('KEYS', `ride:${trip.rideId}:free-wait-over:*`)) ?? [];
  const to = new Date();
  const from = new Date(to.getTime() - 2 * 60_000);
  await sayFreeWaitingOver(deps, from, to);
  const mine = () => pushes.filter((p) => p.data?.rideId === trip.rideId);
  assert.deepEqual([mine().length, sends.length, (await keys()).length], [0, 0, 0]);

  process.env.WAITING_PRICE = 'on';
  try {
    await sayFreeWaitingOver(deps, from, to);
  } finally { process.env.WAITING_PRICE = 'off'; }
  assert.equal((await keys()).length, 1, 'the control: on, the ride is found and claimed');
  assert.equal(mine().length, 1, 'the control: on, the app rider is pushed');
});

test('a fee held before the switch went off is still paid to the driver at the end', async () => {
  const trip = await waitingTrip({ arrivedAt: minutesAgo(9, 30), balanceNgn: 1000, agreed: false });
  await prisma.ride.update({ where: { id: trip.rideId }, data: { waitingRateNgn: 70, waitingAgreedAt: new Date(Date.now() - 4.5 * 60_000 - 0) } });
  process.env.WAITING_PRICE = 'on';
  try {
    assert.equal(await start(await open(trip.driverUserId), trip), 'STARTED');
  } finally { process.env.WAITING_PRICE = 'off'; }
  const w = async (id) => { const r = await prisma.wallet.findUnique({ where: { userId: id } }); return { balance: Number(r.balanceNgn), locked: Number(r.lockedNgn) }; };
  const held = await prisma.walletReservation.findUnique({ where: { referenceId: waitingReference(trip.rideId) } });
  assert.equal(held.status, 'ACTIVE', 'made while the switch was on');
  const fee = (await w(trip.riderId)).locked;
  assert.ok(fee > 0);

  const consumer = createRideEventsConsumer({ walletRepository: { completeRideHoldWithDriverPayout: async () => null, cancelRideHold: async () => null }, walletEventsProducer: new Proxy({}, { get: () => async () => {} }) });
  await consumer.handle({ eventType: 'RIDE_COMPLETED', rideId: trip.rideId, riderId: trip.riderId, driverId: randomUUID(), driverUserId: trip.driverUserId, fareNgn: 5000, distanceKm: 20, durationSeconds: 1800, endedBy: 'both_confirmed', paymentMethod: 'WALLET', completedAt: new Date().toISOString(), timestamp: new Date().toISOString() }, {});
  assert.equal(waitingPriceOn(), false);
  assert.deepEqual(await w(trip.driverUserId), { balance: fee, locked: 0 }, 'the driver is paid');
  assert.equal((await w(trip.riderId)).locked, 0);
});

test.after(async () => {
  setWaitingDealHook(undefined);
  for (const s of sockets) { try { s.terminate(); } catch { /* closed */ } }
  await g.registry.shutdown().catch(() => {});
  await new Promise((resolve) => g.server.close(resolve));
  await prisma.userActivityEvent.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.walletReservation.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.transaction.deleteMany({ where: { referenceId: { in: made.rides } } });
  await prisma.wallet.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
  for (const c of clients) await c.disconnect().catch(() => {});
});
