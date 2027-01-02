// Always-online drivers, step 2: going online over HTTP and off-by-driver state.
// Socket `driver:online` / `driver:offline` and `POST /drivers/me/online` /
// `POST /drivers/me/offline` share the same checks, events and off-by-driver rule.
// Against a real Postgres; dedupe and rate limit use an in-memory Redis fake.
//
//   npm -w @wheleers/db run build && npm -w @wheleers/api-gateway run build
//   node scripts/run-with-env.cjs node --test --test-force-exit test/driver-online-http.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma } = require('@wheleers/db');

const { createLocalAccessToken } = require('../apps/api-gateway/dist/auth/local.js');
const driverRoutes = require('../apps/api-gateway/dist/http/driver.route.js');
const { handleDriverMessage } = require('../apps/api-gateway/dist/websocket/handlers/driver.handler.js');
const { lagosToday } = require('../apps/api-gateway/dist/http/driver-papers.route.js');

const SECRET = 'test-secret-driver-online-0123456789abcdef';
const HOME = { lat: 6.5244, lng: 3.3792 };
const PIN = { lat: 6.5158, lng: 3.3896 };
const made = { users: [], drivers: [] };

const realConsole = { ...console };
test.beforeEach(() => { console.log = console.info = console.warn = console.error = () => {}; });
test.afterEach(() => {
  Object.assign(console, realConsole);
  delete process.env.DRIVER_TEST_PINS;
  delete process.env.DRIVER_PAPERS_REQUIRED_FROM;
});
test.after(async () => {
  await prisma.driverShift.deleteMany({ where: { driverId: { in: made.drivers } } }).catch(() => {});
  await prisma.driverLocationPoint.deleteMany({ where: { driverId: { in: made.drivers } } }).catch(() => {});
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch(() => {});
  await prisma.$disconnect();
});

async function user(role = 'DRIVER') {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:driver-online:${id}`, role, name: 'Online Test' } });
  made.users.push(id);
  return id;
}

async function driver({ kycStatus = 'APPROVED', ...extra } = {}) {
  const userId = await user('DRIVER');
  const row = await prisma.driver.create({
    data: {
      userId,
      kycStatus,
      status: 'OFFLINE',
      vehicleModel: 'Corolla',
      vehiclePlate: 'KJA-123-XY',
      ...extra,
    },
  });
  made.drivers.push(row.id);
  return { id: row.id, userId, token: createLocalAccessToken(userId, SECRET) };
}

function fakeHttp(method, { token, body } = {}) {
  const raw = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
  const req = {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    async *[Symbol.asyncIterator]() { for (const chunk of raw) yield chunk; },
  };
  const res = {
    statusCode: 0,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    writeHead(code) { this.statusCode = code; },
    end(text) {
      this.raw = text ? String(text) : '';
      this.body = this.raw ? JSON.parse(this.raw) : null;
    },
  };
  return { req, res };
}

async function call(handler, method, { token, body, deps } = {}) {
  const { req, res } = fakeHttp(method, { token, body });
  await handler(req, res, { jwtSecret: SECRET, ...(deps ?? {}) });
  return { status: res.statusCode, body: res.body, raw: res.raw };
}

const postOnline = (token, body, deps) => call(driverRoutes.handlePostDriverOnlineRoute, 'POST', { token, body, deps });
const postOffline = (token, body, deps) => call(driverRoutes.handlePostDriverOfflineRoute, 'POST', { token, body, deps });

function fakeRedis() {
  const store = new Map();
  const ttls = new Map();
  const counts = new Map();
  const redis = {
    store,
    ttls,
    counts,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async set(key, value, ttl) {
      store.set(key, String(value));
      if (ttl) ttls.set(key, ttl);
    },
    async setIfNotExists(key, value, ttl) {
      if (store.has(key)) return false;
      store.set(key, String(value));
      if (ttl) ttls.set(key, ttl);
      return true;
    },
    async del(key) { store.delete(key); },
    async send(...args) {
      const [cmd] = args;
      if (cmd === 'EVAL') {
        const [, script, _numkeys, key, source, ttl] = args;
        if (!script.includes("current == 'auto'")) return null;
        // The online claim script, run atomically like Redis does.
        const current = store.has(key) ? store.get(key) : null;
        if (current === null || (current === 'auto' && source === 'manual')) {
          store.set(key, source);
          ttls.set(key, Number(ttl));
          return 1;
        }
        return 0;
      }
      if (cmd === 'INCR') { const key = args[1]; const n = (counts.get(key) ?? 0) + 1; counts.set(key, n); return n; }
      if (cmd === 'EXPIRE') return 1;
      return null;
    },
  };
  return redis;
}

function fakePublisher() {
  const events = [];
  return {
    events,
    async publishDriverEvent(event) { events.push(event); },
  };
}

async function setFlags(driverId, patch) {
  await prisma.driver.update({ where: { id: driverId }, data: patch });
}

const rowOf = (driverId) => prisma.driver.findUnique({ where: { id: driverId } });

/* ── HTTP online ───────────────────────────────────────────────────────── */

test('HTTP manual online publishes the same event as the socket, uses the token driver and profile car, and clears both blocks', async () => {
  const me = await driver();
  const other = await driver();
  await setFlags(me.id, {
    autoOnlineOffByDriverAt: new Date(),
    autoOnlinePausedUntil: new Date(Date.now() + 120_000),
  });
  const httpPub = fakePublisher();
  const httpRes = await postOnline(me.token, {
    lat: HOME.lat,
    lng: HOME.lng,
    source: 'manual',
    driverId: other.id,
    userId: other.userId,
    vehiclePlate: 'FORGED-PLATE',
    vehicleModel: 'Forged Model',
  }, { publisher: httpPub, redisClient: fakeRedis() });
  assert.equal(httpRes.status, 200);
  assert.deepEqual(httpRes.body, { accepted: true, driverId: me.id });
  assert.equal(httpPub.events.length, 1);
  const httpEvent = httpPub.events[0];
  assert.deepEqual(
    {
      eventType: httpEvent.eventType,
      driverId: httpEvent.driverId,
      userId: httpEvent.userId,
      lat: httpEvent.lat,
      lng: httpEvent.lng,
      vehiclePlate: httpEvent.vehiclePlate,
      vehicleModel: httpEvent.vehicleModel,
    },
    {
      eventType: 'DRIVER_ONLINE',
      driverId: me.id,
      userId: me.userId,
      lat: HOME.lat,
      lng: HOME.lng,
      vehiclePlate: 'KJA-123-XY',
      vehicleModel: 'Corolla',
    },
  );
  assert.equal(typeof httpEvent.timestamp, 'string');
  assert.ok(!Number.isNaN(Date.parse(httpEvent.timestamp)));
  assert.equal(await prisma.driver.count({ where: { id: other.id, status: 'ONLINE' } }), 0);
  let row = await rowOf(me.id);
  assert.equal(row.autoOnlineOffByDriverAt, null);
  assert.equal(row.autoOnlinePausedUntil, null);

  // Socket manual: the same event fields (other than the driver's own ids), clears both flags too.
  const socket = await driver();
  await setFlags(socket.id, {
    autoOnlineOffByDriverAt: new Date(),
    autoOnlinePausedUntil: new Date(Date.now() + 120_000),
  });
  const socketPub = fakePublisher();
  const socketRes = await handleDriverMessage(
    'driver:online',
    { lat: HOME.lat, lng: HOME.lng },
    { userId: socket.userId, driverId: socket.id, role: 'DRIVER' },
    socketPub,
    fakeRedis(),
  );
  assert.deepEqual(socketRes, { type: 'driver:online:accepted', payload: { driverId: socket.id } });
  assert.equal(socketPub.events.length, 1);
  const socketEvent = socketPub.events[0];
  assert.deepEqual(Object.keys(socketEvent).sort(), Object.keys(httpEvent).sort());
  assert.deepEqual(
    {
      eventType: socketEvent.eventType,
      driverId: socketEvent.driverId,
      userId: socketEvent.userId,
      lat: socketEvent.lat,
      lng: socketEvent.lng,
      vehiclePlate: socketEvent.vehiclePlate,
      vehicleModel: socketEvent.vehicleModel,
    },
    {
      eventType: 'DRIVER_ONLINE',
      driverId: socket.id,
      userId: socket.userId,
      lat: HOME.lat,
      lng: HOME.lng,
      vehiclePlate: 'KJA-123-XY',
      vehicleModel: 'Corolla',
    },
  );
  row = await rowOf(socket.id);
  assert.equal(row.autoOnlineOffByDriverAt, null);
  assert.equal(row.autoOnlinePausedUntil, null);
});

test('HTTP online honours DRIVER_TEST_PINS like the socket', async () => {
  const d = await driver();
  process.env.DRIVER_TEST_PINS = `${d.id}@${PIN.lat},${PIN.lng}`;
  const pub = fakePublisher();
  const res = await postOnline(d.token, { lat: HOME.lat, lng: HOME.lng, source: 'manual' }, { publisher: pub });
  assert.equal(res.status, 200);
  assert.equal(pub.events.length, 1);
  assert.equal(pub.events[0].lat, PIN.lat);
  assert.equal(pub.events[0].lng, PIN.lng);
});

test('HTTP auto online is blocked 409 OFF_BY_DRIVER after Go Offline and 409 PAUSED while paused; unblocked or past pause proceeds', async () => {
  const offByDriver = await driver({ autoOnlineOffByDriverAt: new Date() });
  const pub1 = fakePublisher();
  const blocked = await postOnline(offByDriver.token, { ...HOME, source: 'auto' }, { publisher: pub1, redisClient: fakeRedis() });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, 'OFF_BY_DRIVER');
  assert.equal(typeof blocked.body.error, 'string');
  assert.equal(pub1.events.length, 0, 'nothing published');
  assert.ok((await rowOf(offByDriver.id)).autoOnlineOffByDriverAt, 'flag left in place');

  const paused = await driver({ autoOnlinePausedUntil: new Date(Date.now() + 120_000) });
  const pub2 = fakePublisher();
  const pausedRes = await postOnline(paused.token, { ...HOME, source: 'auto' }, { publisher: pub2, redisClient: fakeRedis() });
  assert.equal(pausedRes.status, 409);
  assert.equal(pausedRes.body.code, 'PAUSED');
  assert.equal(typeof pausedRes.body.error, 'string');
  assert.equal(pub2.events.length, 0);
  assert.ok((await rowOf(paused.id)).autoOnlinePausedUntil, 'pause left in place');

  // Both flags: off-by-driver is the reason.
  const both = await driver({
    autoOnlineOffByDriverAt: new Date(),
    autoOnlinePausedUntil: new Date(Date.now() + 120_000),
  });
  const bothRes = await postOnline(both.token, { ...HOME, source: 'auto' }, { publisher: fakePublisher() });
  assert.equal(bothRes.status, 409);
  assert.equal(bothRes.body.code, 'OFF_BY_DRIVER');

  // Clear: auto works and does not mark the app as group-trip or face-check capable.
  const clear = await driver();
  const redis = fakeRedis();
  const pub3 = fakePublisher();
  const ok = await postOnline(clear.token, { ...HOME, source: 'auto' }, { publisher: pub3, redisClient: redis });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { accepted: true, driverId: clear.id });
  assert.equal(pub3.events.length, 1);
  assert.equal(pub3.events[0].eventType, 'DRIVER_ONLINE');
  assert.equal(redis.store.has(`gt:driverapp:${clear.userId}`), false);
  assert.equal(redis.store.has(`face:capable:${clear.userId}`), false);

  // A pause that has ended no longer blocks.
  const past = await driver({ autoOnlinePausedUntil: new Date(Date.now() - 1000) });
  const pub4 = fakePublisher();
  const pastRes = await postOnline(past.token, { ...HOME, source: 'auto' }, { publisher: pub4 });
  assert.equal(pastRes.status, 200);
  assert.equal(pub4.events.length, 1);
});

test('HTTP manual clears off-by-driver and pause and proceeds even while auto is blocked', async () => {
  const d = await driver({
    autoOnlineOffByDriverAt: new Date(),
    autoOnlinePausedUntil: new Date(Date.now() + 120_000),
  });
  const pub = fakePublisher();
  const res = await postOnline(d.token, { ...HOME, source: 'manual' }, { publisher: pub, redisClient: fakeRedis() });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { accepted: true, driverId: d.id });
  assert.equal(pub.events.length, 1);
  const row = await rowOf(d.id);
  assert.equal(row.autoOnlineOffByDriverAt, null);
  assert.equal(row.autoOnlinePausedUntil, null);

  // Auto then works straight after.
  const pub2 = fakePublisher();
  const auto = await postOnline(d.token, { ...HOME, source: 'auto' }, { publisher: pub2, redisClient: fakeRedis() });
  assert.equal(auto.status, 200);
  assert.equal(pub2.events.length, 1);
});

/* ── errors and checks ────────────────────────────────────────────────── */

test('HTTP online rejects bad lat/lng/source with 400, no driver with 404, missing token with 401', async () => {
  const d = await driver();
  for (const body of [
    {},
    null,
    [],
    { lat: HOME.lat, lng: HOME.lng },
    { lat: HOME.lat, lng: HOME.lng, source: 'wake' },
    { lat: HOME.lat, lng: HOME.lng, source: 'MANUAL' },
    { lat: '6.5244', lng: '3.3792', source: 'manual' },
    { lat: null, lng: HOME.lng, source: 'manual' },
    { lat: HOME.lat, lng: undefined, source: 'manual' },
    { lat: 91, lng: HOME.lng, source: 'manual' },
    { lat: HOME.lat, lng: 181, source: 'manual' },
    { lat: Number.NaN, lng: HOME.lng, source: 'manual' },
    '{not json',
  ]) {
    const res = await postOnline(d.token, body, { publisher: fakePublisher() });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal((await postOnline(undefined, { ...HOME, source: 'manual' })).status, 401);
  assert.equal((await postOnline('not-a-token', { ...HOME, source: 'manual' })).status, 401);

  const userWithoutDriver = await user('DRIVER');
  const token = createLocalAccessToken(userWithoutDriver, SECRET);
  const noDriver = await postOnline(token, { ...HOME, source: 'manual' }, { publisher: fakePublisher() });
  assert.equal(noDriver.status, 404);
});

test('HTTP online refuses unapproved KYC and missing required papers with 403 NOT_APPROVED and leaves the blocks alone', async () => {
  for (const status of ['PENDING', 'SUBMITTED', 'REJECTED']) {
    const d = await driver({ kycStatus: status, autoOnlineOffByDriverAt: new Date() });
    const pub = fakePublisher();
    const res = await postOnline(d.token, { ...HOME, source: 'manual' }, { publisher: pub, redisClient: fakeRedis() });
    assert.equal(res.status, 403, status);
    assert.equal(res.body.code, 'NOT_APPROVED', status);
    assert.equal(typeof res.body.error, 'string');
    assert.equal(pub.events.length, 0, `${status}: nothing published`);
    assert.ok((await rowOf(d.id)).autoOnlineOffByDriverAt, `${status}: offByDriver not cleared`);
  }

  // From a day papers are required, a fresh approved driver missing them is refused.
  process.env.DRIVER_PAPERS_REQUIRED_FROM = new Date(lagosToday().getTime() - 86_400_000).toISOString().slice(0, 10);
  const papers = await driver();
  const pub = fakePublisher();
  const res = await postOnline(papers.token, { ...HOME, source: 'manual' }, { publisher: pub });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'NOT_APPROVED');
  assert.match(res.body.error, /papers/i);
  assert.equal(pub.events.length, 0);

  // Auto is refused by the same gate.
  const autoPub = fakePublisher();
  const auto = await postOnline(papers.token, { ...HOME, source: 'auto' }, { publisher: autoPub });
  assert.equal(auto.status, 403);
  assert.equal(auto.body.code, 'NOT_APPROVED');
  assert.equal(autoPub.events.length, 0);
});

test('HTTP online is rate-limited per driver with 429', async () => {
  const d = await driver();
  const redis = fakeRedis();
  const pub = fakePublisher();
  let limited = null;
  for (let i = 0; i < 120 && !limited; i += 1) {
    const res = await postOnline(d.token, { ...HOME, source: 'manual' }, { publisher: pub, redisClient: redis });
    if (res.status === 429) limited = res;
    else assert.equal(res.status, 200);
  }
  assert.ok(limited, 'a driver cannot go online without limit');
  assert.equal(limited.body.code, 'RATE_LIMITED');

  const other = await driver();
  const ok = await postOnline(other.token, { ...HOME, source: 'manual' }, { publisher: pub, redisClient: redis });
  assert.equal(ok.status, 200, 'the limit is per driver');
});

/* ── socket golden paths ──────────────────────────────────────────────── */

test('socket driver:online golden: accepted response, sent car, group/face notes, unapproved refused', async () => {
  const d = await driver();
  const redis = fakeRedis();
  const pub = fakePublisher();
  const res = await handleDriverMessage(
    'driver:online',
    { lat: HOME.lat, lng: HOME.lng, vehiclePlate: 'SENT-1', vehicleModel: 'Sent Model', groupTrips: true, faceChecks: true },
    { userId: d.userId, driverId: d.id, role: 'DRIVER' },
    pub,
    redis,
  );
  assert.deepEqual(res, { type: 'driver:online:accepted', payload: { driverId: d.id } });
  assert.equal(pub.events.length, 1);
  assert.equal(pub.events[0].eventType, 'DRIVER_ONLINE');
  assert.equal(pub.events[0].vehiclePlate, 'SENT-1');
  assert.equal(pub.events[0].vehicleModel, 'Sent Model');
  assert.equal(redis.store.get(`gt:driverapp:${d.userId}`), '1');
  assert.equal(redis.store.get(`face:capable:${d.userId}`), '1');

  const pending = await driver({ kycStatus: 'PENDING' });
  const pendingPub = fakePublisher();
  await assert.rejects(
    handleDriverMessage('driver:online', { lat: HOME.lat, lng: HOME.lng }, { userId: pending.userId, driverId: pending.id, role: 'DRIVER' }, pendingPub),
    (error) => error.code === 'KYC_REQUIRED',
  );
  assert.equal(pendingPub.events.length, 0);

  // A socket online clears both blocks only after the checks pass.
  await setFlags(pending.id, {
    autoOnlineOffByDriverAt: new Date(),
    autoOnlinePausedUntil: new Date(Date.now() + 120_000),
  });
  await assert.rejects(
    handleDriverMessage('driver:online', { lat: HOME.lat, lng: HOME.lng }, { userId: pending.userId, driverId: pending.id, role: 'DRIVER' }, pendingPub),
    (error) => error.code === 'KYC_REQUIRED',
  );
  assert.ok((await rowOf(pending.id)).autoOnlineOffByDriverAt, 'unapproved online did not clear offByDriver');
  assert.ok((await rowOf(pending.id)).autoOnlinePausedUntil, 'unapproved online did not clear pause');
});

test('socket driver:offline manual sets offByDriverAt; app_closed, inactivity and admin do not; response/event stay the same', async () => {
  for (const reason of ['app_closed', 'inactivity', 'admin']) {
    const d = await driver();
    await setFlags(d.id, { autoOnlinePausedUntil: new Date(Date.now() + 120_000) });
    const pub = fakePublisher();
    const res = await handleDriverMessage(
      'driver:offline',
      { reason },
      { userId: d.userId, driverId: d.id, role: 'DRIVER' },
      pub,
      fakeRedis(),
    );
    assert.deepEqual(res, { type: 'driver:offline:accepted', payload: { driverId: d.id, pausedUntil: null } });
    assert.equal(pub.events.length, 1);
    assert.equal(pub.events[0].eventType, 'DRIVER_OFFLINE');
    assert.equal(pub.events[0].reason, reason);
    const row = await rowOf(d.id);
    assert.equal(row.autoOnlineOffByDriverAt, null, `${reason} must not set offByDriverAt`);
    assert.ok(row.autoOnlinePausedUntil, 'accidental offline leaves the pause alone');
  }

  const manual = await driver();
  const pub = fakePublisher();
  const res = await handleDriverMessage(
    'driver:offline',
    { reason: 'manual' },
    { userId: manual.userId, driverId: manual.id, role: 'DRIVER' },
    pub,
    fakeRedis(),
  );
  assert.deepEqual(res, { type: 'driver:offline:accepted', payload: { driverId: manual.id, pausedUntil: null } });
  assert.equal(pub.events[0].reason, 'manual');
  const first = (await rowOf(manual.id)).autoOnlineOffByDriverAt;
  assert.ok(first);
  assert.ok(Math.abs(first.getTime() - Date.now()) < 60_000);

  // A second tap is the same offline spell: the first timestamp stays.
  await new Promise((resolve) => setTimeout(resolve, 20));
  await handleDriverMessage(
    'driver:offline',
    { reason: 'manual' },
    { userId: manual.userId, driverId: manual.id, role: 'DRIVER' },
    fakePublisher(),
    fakeRedis(),
  );
  assert.equal((await rowOf(manual.id)).autoOnlineOffByDriverAt.getTime(), first.getTime());
});

/* ── HTTP offline shares the offline body ─────────────────────────────── */

test('HTTP offline publishes the shared DRIVER_OFFLINE event; manual sets offByDriverAt, accidental reasons do not', async () => {
  const manual = await driver();
  const pub = fakePublisher();
  const manualRes = await postOffline(
    manual.token,
    { reason: 'manual' },
    { publisher: pub, redisClient: fakeRedis() },
  );
  assert.equal(manualRes.status, 200);
  assert.equal(manualRes.body.offline, true);
  assert.ok(manualRes.body.offByDriverAt);
  assert.equal(pub.events.length, 1);
  assert.equal(pub.events[0].eventType, 'DRIVER_OFFLINE');
  assert.equal(pub.events[0].driverId, manual.id);
  assert.equal(pub.events[0].reason, 'manual');
  assert.equal((await rowOf(manual.id)).autoOnlineOffByDriverAt.toISOString(), manualRes.body.offByDriverAt);

  for (const reason of ['app_closed', 'inactivity', 'admin']) {
    const d = await driver();
    const p = fakePublisher();
    const res = await postOffline(d.token, { reason }, { publisher: p, redisClient: fakeRedis() });
    assert.equal(res.status, 200);
    assert.equal(res.body.offline, true);
    assert.equal(res.body.offByDriverAt, null);
    assert.equal(p.events.length, 1);
    assert.equal(p.events[0].reason, reason);
    assert.equal((await rowOf(d.id)).autoOnlineOffByDriverAt, null);
  }
});

/* ── 10 s dedupe ──────────────────────────────────────────────────────── */

test('racing online requests publish once; manual after auto still publishes; offline clears the dedupe', async () => {
  const racing = await driver();
  const redis = fakeRedis();
  const pub = fakePublisher();
  const burst = await Promise.all(Array.from({ length: 5 }, () => postOnline(
    racing.token,
    { ...HOME, source: 'manual' },
    { publisher: pub, redisClient: redis },
  )));
  assert.ok(burst.every((res) => res.status === 200), 'every racer gets accepted');
  assert.equal(pub.events.filter((e) => e.eventType === 'DRIVER_ONLINE').length, 1, 'published once');
  assert.equal(redis.ttls.get(`driver:online:published:${racing.id}`), 10, 'the dedupe lives about 10 seconds');

  // Auto publishes, then a manual tap just after: the manual must not be swallowed.
  const afterAuto = await driver();
  const redis2 = fakeRedis();
  const pub2 = fakePublisher();
  const autoRes = await postOnline(afterAuto.token, { ...HOME, source: 'auto' }, { publisher: pub2, redisClient: redis2 });
  assert.equal(autoRes.status, 200);
  const manualRes = await postOnline(afterAuto.token, { ...HOME, source: 'manual' }, { publisher: pub2, redisClient: redis2 });
  assert.equal(manualRes.status, 200);
  assert.equal(pub2.events.filter((e) => e.eventType === 'DRIVER_ONLINE').length, 2, 'manual after auto still publishes');

  // And an auto just after that manual is a duplicate, not a second publish.
  const autoAgain = await postOnline(afterAuto.token, { ...HOME, source: 'auto' }, { publisher: pub2, redisClient: redis2 });
  assert.equal(autoAgain.status, 200);
  assert.equal(pub2.events.filter((e) => e.eventType === 'DRIVER_ONLINE').length, 2);

  // Racing manual taps after an auto still publish only one.
  const racingManual = await driver();
  const redis3 = fakeRedis();
  const pub3 = fakePublisher();
  await postOnline(racingManual.token, { ...HOME, source: 'auto' }, { publisher: pub3, redisClient: redis3 });
  const burst2 = await Promise.all(Array.from({ length: 5 }, () => postOnline(
    racingManual.token,
    { ...HOME, source: 'manual' },
    { publisher: pub3, redisClient: redis3 },
  )));
  assert.ok(burst2.every((res) => res.status === 200));
  assert.equal(pub3.events.filter((e) => e.eventType === 'DRIVER_ONLINE').length, 2, 'auto + one manual');

  // Going offline ends the dedupe so the next online publishes.
  const off = await postOffline(afterAuto.token, { reason: 'manual' }, { publisher: pub2, redisClient: redis2 });
  assert.equal(off.status, 200);
  const back = await postOnline(afterAuto.token, { ...HOME, source: 'manual' }, { publisher: pub2, redisClient: redis2 });
  assert.equal(back.status, 200);
  assert.equal(pub2.events.filter((e) => e.eventType === 'DRIVER_ONLINE').length, 3, 'online after offline publishes');
});

test('the socket publishes every driver:online, as before: a reconnect seconds later still re-announces (missed requests are re-sent)', async () => {
  const d = await driver();
  const redis = fakeRedis();
  const pub = fakePublisher();
  const auth = { userId: d.userId, driverId: d.id, role: 'DRIVER' };
  const first = await handleDriverMessage('driver:online', { lat: HOME.lat, lng: HOME.lng }, auth, pub, redis);
  assert.deepEqual(first, { type: 'driver:online:accepted', payload: { driverId: d.id } });
  await handleDriverMessage('driver:online', { lat: HOME.lat, lng: HOME.lng }, auth, pub, redis);
  await handleDriverMessage('driver:online', { lat: HOME.lat, lng: HOME.lng, source: 'auto' }, auth, pub, redis);
  assert.equal(pub.events.filter((e) => e.eventType === 'DRIVER_ONLINE').length, 3, 'tap, reconnect, auto reconnect');
  // After an HTTP wake, the app's socket still announces itself.
  const httpRes = await postOnline(d.token, { ...HOME, source: 'auto' }, { publisher: pub, redisClient: redis });
  assert.equal(httpRes.status, 200);
  await handleDriverMessage('driver:online', { lat: HOME.lat, lng: HOME.lng, source: 'auto' }, auth, pub, redis);
  assert.equal(pub.events.filter((e) => e.eventType === 'DRIVER_ONLINE').length, 5);
});

/* ── socket source 'auto' (the app's restore on launch and its reconnects) ─ */

test("socket driver:online source 'auto': refused after a Go Offline tap or in the pause, flags kept; no source stays manual", async () => {
  const auth = (d) => ({ userId: d.userId, driverId: d.id, role: 'DRIVER' });
  const off = await driver({ autoOnlineOffByDriverAt: new Date() });
  await assert.rejects(
    handleDriverMessage('driver:online', { lat: HOME.lat, lng: HOME.lng, source: 'auto' }, auth(off), fakePublisher(), fakeRedis()),
    (error) => error.code === 'OFF_BY_DRIVER',
  );
  assert.ok((await rowOf(off.id)).autoOnlineOffByDriverAt, 'an automatic online never clears the tap');

  const paused = await driver({ autoOnlinePausedUntil: new Date(Date.now() + 60 * 60_000) });
  await assert.rejects(
    handleDriverMessage('driver:online', { lat: HOME.lat, lng: HOME.lng, source: 'auto' }, auth(paused), fakePublisher(), fakeRedis()),
    (error) => error.code === 'PAUSED',
  );

  const free = await driver();
  const pub = fakePublisher();
  const ok = await handleDriverMessage('driver:online', { lat: HOME.lat, lng: HOME.lng, source: 'auto' }, auth(free), pub, fakeRedis());
  assert.equal(ok.type, 'driver:online:accepted');
  assert.equal(pub.events[0].eventType, 'DRIVER_ONLINE');

  // An old app (no source) is a tap: it clears the flag as before.
  await handleDriverMessage('driver:online', { lat: HOME.lat, lng: HOME.lng }, auth(off), fakePublisher(), fakeRedis());
  assert.equal((await rowOf(off.id)).autoOnlineOffByDriverAt, null);
});

/* ── Heartbeat brings a Yes driver back (Timi, 1 Jan 2027, option C) ───── */

test('a heartbeat from a Yes driver the server took offline puts them back online; never for the others', async () => {
  const { driverPresence } = require('@wheleers/db');
  const postLocation = (token, deps) => call(driverRoutes.handlePostDriverLocationRoute, 'POST', { token, body: { lat: HOME.lat, lng: HOME.lng }, deps });
  const onlines = (pub, d) => pub.events.filter((e) => e.eventType === 'DRIVER_ONLINE' && e.driverId === d.id);
  const yes = { autoOnlineAt: new Date(Date.now() - 86_400_000) };
  const ds = {
    back: await driver(yes),
    notYes: await driver(),
    paused: await driver({ ...yes, autoOnlinePausedUntil: new Date(Date.now() + 3_600_000) }),
    pending: await driver({ ...yes, kycStatus: 'PENDING' }),
    onRide: await driver({ ...yes, status: 'ON_RIDE' }),
  };
  process.env.AUTO_ONLINE = 'on';
  try {
    const pub = fakePublisher();
    for (const d of Object.values(ds)) {
      await driverPresence.remove(d.id).catch(() => {});
      assert.equal((await postLocation(d.token, { publisher: pub, redisClient: fakeRedis() })).status, 200);
    }
    const [event] = onlines(pub, ds.back);
    assert.ok(event, 'back online');
    assert.equal(event.lat, HOME.lat);
    for (const key of ['notYes', 'paused', 'pending', 'onRide']) assert.equal(onlines(pub, ds[key]).length, 0, key);

    // Online (the event's consumer marks the row): the next heartbeat is a plain heartbeat, no second online.
    await setFlags(ds.back.id, { status: 'ONLINE' });
    const again = fakePublisher();
    await postLocation(ds.back.token, { publisher: again, redisClient: fakeRedis() });
    assert.equal(onlines(again, ds.back).length, 0);

    // AUTO_ONLINE off: nothing.
    process.env.AUTO_ONLINE = 'off';
    const d = await driver(yes);
    await driverPresence.remove(d.id).catch(() => {});
    const offPub = fakePublisher();
    await postLocation(d.token, { publisher: offPub, redisClient: fakeRedis() });
    assert.equal(onlines(offPub, d).length, 0);
  } finally {
    delete process.env.AUTO_ONLINE;
    for (const d of Object.values(ds)) await driverPresence.remove(d.id).catch(() => {});
  }
});

/* ── Heartbeat brings back a driver whose app still shows online (Timi, 2 Jan 2027: Akolade) ───── */

test('a heartbeat (HTTP or socket ping) brings back a driver the server dropped for silence; never after a tap or an admin', async () => {
  const { driverPresence } = require('@wheleers/db');
  const postLocation = (token, deps) => call(driverRoutes.handlePostDriverLocationRoute, 'POST', { token, body: { lat: HOME.lat, lng: HOME.lng }, deps });
  const onlines = (pub, d) => pub.events.filter((e) => e.eventType === 'DRIVER_ONLINE' && e.driverId === d.id);
  const lastShift = (d, endReason) => prisma.driverShift.create({
    data: { driverId: d.id, startedAt: new Date(Date.now() - 3_600_000), endedAt: new Date(Date.now() - 1_800_000), endReason },
  });
  const ds = {
    inactivity: await driver(),
    stale: await driver(),
    manual: await driver(),
    admin: await driver(),
    noShift: await driver(),
    tappedOff: await driver({ autoOnlineOffByDriverAt: new Date() }),
    paused: await driver({ autoOnlinePausedUntil: new Date(Date.now() + 3_600_000) }),
    pending: await driver({ kycStatus: 'PENDING' }),
    socket: await driver(),
  };
  for (const key of ['inactivity', 'stale', 'manual', 'admin', 'tappedOff', 'paused', 'pending', 'socket']) {
    await lastShift(ds[key], key === 'stale' || key === 'manual' || key === 'admin' ? key : 'inactivity');
  }
  delete process.env.AUTO_ONLINE;
  try {
    const pub = fakePublisher();
    for (const [key, d] of Object.entries(ds)) {
      if (key === 'socket') continue;
      await driverPresence.remove(d.id).catch(() => {});
      assert.equal((await postLocation(d.token, { publisher: pub, redisClient: fakeRedis() })).status, 200, key);
    }
    assert.equal(onlines(pub, ds.inactivity).length, 1, 'inactivity: back online');
    assert.equal(onlines(pub, ds.stale).length, 1, 'stale: back online');
    for (const key of ['manual', 'admin', 'noShift', 'tappedOff', 'paused', 'pending']) assert.equal(onlines(pub, ds[key]).length, 0, key);

    // The open app's idle socket ping does the same.
    await driverPresence.remove(ds.socket.id).catch(() => {});
    const sockPub = fakePublisher();
    const res = await handleDriverMessage('driver:gps', { lat: HOME.lat, lng: HOME.lng }, { userId: ds.socket.userId, driverId: ds.socket.id, role: 'DRIVER' }, sockPub, fakeRedis());
    assert.equal(res.type, 'driver:gps:accepted');
    assert.equal(onlines(sockPub, ds.socket).length, 1, 'socket ping: back online');

    // HEARTBEAT_REVIVE=off: nothing for drivers who did not say Yes.
    process.env.HEARTBEAT_REVIVE = 'off';
    const d = await driver();
    await lastShift(d, 'inactivity');
    await driverPresence.remove(d.id).catch(() => {});
    const offPub = fakePublisher();
    await postLocation(d.token, { publisher: offPub, redisClient: fakeRedis() });
    assert.equal(onlines(offPub, d).length, 0, 'switch off');
  } finally {
    delete process.env.HEARTBEAT_REVIVE;
    for (const d of Object.values(ds)) await driverPresence.remove(d.id).catch(() => {});
  }
});

test('a Yes driver\'s Go Offline tap never blocks Always online; an ordinary driver\'s still does', async () => {
  const yes = await driver({ autoOnlineAt: new Date() });
  const plain = await driver();
  assert.equal((await postOffline(yes.token, { reason: 'manual' }, { publisher: fakePublisher(), redisClient: fakeRedis() })).body.offByDriverAt, null);
  assert.equal((await rowOf(yes.id)).autoOnlineOffByDriverAt, null);
  assert.ok((await postOffline(plain.token, { reason: 'manual' }, { publisher: fakePublisher(), redisClient: fakeRedis() })).body.offByDriverAt);
});

test('Go Online is the Yes to Always online; a Yes driver\'s Go Offline pauses GO_OFFLINE_HOURS, then auto may bring him back', async () => {
  const deps = () => ({ publisher: fakePublisher(), redisClient: fakeRedis() });
  const d = await driver();
  assert.equal((await postOnline(d.token, { ...HOME, source: 'manual' }, deps())).status, 200);
  const yesAt = (await rowOf(d.id)).autoOnlineAt;
  assert.ok(yesAt, 'a Go Online tap records the Yes');
  assert.equal((await postOnline(d.token, { ...HOME, source: 'manual' }, deps())).status, 200);
  assert.equal((await rowOf(d.id)).autoOnlineAt.getTime(), yesAt.getTime(), 'the first Yes is kept');

  // An automatic online (reconnect, wake) never counts as the Yes.
  const woken = await driver();
  await postOnline(woken.token, { ...HOME, source: 'auto' }, deps());
  assert.equal((await rowOf(woken.id)).autoOnlineAt, null);

  // Go Offline: paused 3 h, never the tapped-off mark; the auto online is refused meanwhile.
  const off = await postOffline(d.token, { reason: 'manual' }, deps());
  assert.equal(off.body.offByDriverAt, null);
  assert.ok(Math.abs(Date.parse(off.body.pausedUntil) - (Date.now() + 3 * 3600_000)) < 60_000);
  assert.equal((await postOnline(d.token, { ...HOME, source: 'auto' }, deps())).status, 409);
  // After the pause an auto online goes through.
  await setFlags(d.id, { autoOnlinePausedUntil: new Date(Date.now() - 1000) });
  assert.equal((await postOnline(d.token, { ...HOME, source: 'auto' }, deps())).status, 200);

  // GO_OFFLINE_HOURS, and a longer pause already there (auto-pause) is kept.
  process.env.GO_OFFLINE_HOURS = '1';
  try {
    const one = await postOffline(d.token, { reason: 'manual' }, deps());
    assert.ok(Math.abs(Date.parse(one.body.pausedUntil) - (Date.now() + 3600_000)) < 60_000);
    const later = new Date(Date.now() + 5 * 3600_000);
    await setFlags(d.id, { autoOnlinePausedUntil: later });
    const kept = await postOffline(d.token, { reason: 'manual' }, deps());
    assert.equal(Date.parse(kept.body.pausedUntil), later.getTime());
  } finally {
    delete process.env.GO_OFFLINE_HOURS;
  }
  // His own Go Online ends the pause.
  await postOnline(d.token, { ...HOME, source: 'manual' }, deps());
  assert.equal((await rowOf(d.id)).autoOnlinePausedUntil, null);

  // Always online turned off in Settings: the tap leaves him off (no pause) until his next Go Online.
  await setFlags(d.id, { autoOnlineAt: null });
  const settingsOff = await postOffline(d.token, { reason: 'manual' }, deps());
  assert.equal(settingsOff.body.pausedUntil, null);
  assert.ok(settingsOff.body.offByDriverAt);

  // GO_ONLINE_IS_YES=off: a tap is not the Yes.
  process.env.GO_ONLINE_IS_YES = 'off';
  try {
    const no = await driver();
    await postOnline(no.token, { ...HOME, source: 'manual' }, deps());
    assert.equal((await rowOf(no.id)).autoOnlineAt, null);
  } finally {
    delete process.env.GO_ONLINE_IS_YES;
  }
});
