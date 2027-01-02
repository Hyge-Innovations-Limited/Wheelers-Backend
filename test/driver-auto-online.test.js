// Always-online drivers, step 1: consent, readiness, off-by-driver, previously-online history.
// Against a real Postgres, through the production route handlers.
//
//   npm -w @wheleers/db run build && npm -w @wheleers/api-gateway run build
//   node scripts/run-with-env.cjs node --test --test-force-exit test/driver-auto-online.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma } = require('@wheleers/db');

const { createLocalAccessToken } = require('../apps/api-gateway/dist/auth/local.js');
const driverRoutes = require('../apps/api-gateway/dist/http/driver.route.js');
const {
  previouslyOnline,
  previouslyOnlineMany,
  previouslyOnlineForDrivers,
} = require('../apps/api-gateway/dist/drivers/driver-online-history.js');
const { lifecycleDue } = require('../apps/api-gateway/dist/lifecycle/job.js');

const SECRET = 'test-secret-auto-online-0123456789abcdef';
const made = { users: [], drivers: [], rides: [] };

const realConsole = { ...console };
test.beforeEach(() => { console.log = console.info = console.warn = console.error = () => {}; });
test.afterEach(() => { Object.assign(console, realConsole); });
test.after(async () => {
  await prisma.driverWake.deleteMany({ where: { driverId: { in: made.drivers } } }).catch(() => {});
  await prisma.notificationDevice.deleteMany({ where: { userId: { in: made.users } } }).catch(() => {});
  await prisma.driverLocationPoint.deleteMany({ where: { driverId: { in: made.drivers } } }).catch(() => {});
  await prisma.driverShift.deleteMany({ where: { driverId: { in: made.drivers } } }).catch(() => {});
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } }).catch(() => {});
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch(() => {});
  await prisma.$disconnect();
});

async function user(role = 'DRIVER') {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:auto-online:${id}`, role, name: 'Auto Online Test' } });
  made.users.push(id);
  return id;
}

async function driver({ kycStatus = 'APPROVED', status = 'OFFLINE', ...extra } = {}) {
  const userId = await user('DRIVER');
  const row = await prisma.driver.create({ data: { userId, kycStatus, status, ...extra } });
  made.drivers.push(row.id);
  return { id: row.id, userId, token: createLocalAccessToken(userId, SECRET) };
}

async function rider() {
  return user('RIDER');
}

async function ride(driverId, riderId, status = 'COMPLETED') {
  const row = await prisma.ride.create({
    data: {
      riderId,
      driverId,
      status,
      pickupLat: 6.5244, pickupLng: 3.3792, pickupAddress: 'Pickup',
      destLat: 6.5344, destLng: 3.3792, destAddress: 'Destination',
    },
  });
  made.rides.push(row.id);
  return row;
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
    statusCode: 0, body: null, headers: {}, raw: '',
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

const getAuto = (token, deps) => call(driverRoutes.handleDriverAutoOnlineRoute, 'GET', { token, deps });
const putAuto = (token, body, deps) => call(driverRoutes.handleDriverAutoOnlineRoute, 'PUT', { token, body, deps });
const postOffline = (token, body, deps) => call(driverRoutes.handlePostDriverOfflineRoute, 'POST', { token, body, deps });
const postReadiness = (token, body, deps) => call(driverRoutes.handlePostDriverReadinessRoute, 'POST', { token, body, deps });

const readinessBody = (over = {}) => ({
  platform: 'android',
  osVersion: '14',
  brand: 'Tecno',
  appVersion: '1.0.9',
  locationAlways: true,
  locationPrecise: true,
  notifications: true,
  batteryUnrestricted: null,
  backgroundCapable: false,
  reportedAt: '2027-01-01T10:00:00.000Z',
  ...over,
});

function fakeRedis() {
  const counts = new Map();
  return {
    async send(cmd, key) {
      if (cmd === 'INCR') { const n = (counts.get(key) ?? 0) + 1; counts.set(key, n); return n; }
      if (cmd === 'EXPIRE') return 1;
      return null;
    },
  };
}

/* ── consent ──────────────────────────────────────────────────────────── */

test('GET before consent: disabled, timestamps null, server mode off by default, readiness null', async () => {
  const d = await driver();
  const was = process.env.AUTO_ONLINE;
  delete process.env.AUTO_ONLINE;
  try {
    const { status, body } = await getAuto(d.token);
    assert.equal(status, 200);
    assert.deepEqual(body, {
      enabled: false,
      consentedAt: null,
      offByDriverAt: null,
      pausedUntil: null,
      mode: 'off',
      previouslyOnline: false,
      goOfflineHours: 3,
      goOnlineIsYes: true,
      readiness: null,
      wakeNow: false,
    });
  } finally {
    if (was === undefined) delete process.env.AUTO_ONLINE; else process.env.AUTO_ONLINE = was;
  }
});

test('GET wakeNow: only while AUTO_ONLINE=on and inside AUTO_ONLINE_HOURS', async () => {
  const d = await driver();
  const was = { mode: process.env.AUTO_ONLINE, hours: process.env.AUTO_ONLINE_HOURS };
  try {
    process.env.AUTO_ONLINE = 'on';
    process.env.AUTO_ONLINE_HOURS = '0-24';
    assert.equal((await getAuto(d.token)).body.wakeNow, true);
    process.env.AUTO_ONLINE = 'shadow';
    assert.equal((await getAuto(d.token)).body.wakeNow, false);
    process.env.AUTO_ONLINE = 'on';
    const h = (new Date().getUTCHours() + 1) % 24; // Lagos hour now
    process.env.AUTO_ONLINE_HOURS = `${(h + 1) % 24}-${(h + 2) % 24}`; // an hour that is not now
    assert.equal((await getAuto(d.token)).body.wakeNow, false);
  } finally {
    if (was.mode === undefined) delete process.env.AUTO_ONLINE; else process.env.AUTO_ONLINE = was.mode;
    if (was.hours === undefined) delete process.env.AUTO_ONLINE_HOURS; else process.env.AUTO_ONLINE_HOURS = was.hours;
  }
});

test('PUT enabled true records consent once; enabling again keeps the original timestamp', async () => {
  const d = await driver();
  const first = await putAuto(d.token, { enabled: true });
  assert.equal(first.status, 200);
  assert.equal(first.body.enabled, true);
  assert.ok(first.body.consentedAt);
  const consentedAt = first.body.consentedAt;
  const stored = await prisma.driver.findUnique({ where: { id: d.id } });
  assert.equal(stored.autoOnlineAt.toISOString(), consentedAt);

  await new Promise((resolve) => setTimeout(resolve, 20));
  const again = await putAuto(d.token, { enabled: true });
  assert.equal(again.status, 200);
  assert.equal(again.body.enabled, true);
  assert.equal(again.body.consentedAt, consentedAt, 'the first Yes is the consent moment');

  const both = await Promise.all([putAuto(d.token, { enabled: true }), putAuto(d.token, { enabled: true })]);
  assert.equal(both[0].body.consentedAt, consentedAt);
  assert.equal(both[1].body.consentedAt, consentedAt);

  const get = await getAuto(d.token);
  assert.equal(get.body.enabled, true);
  assert.equal(get.body.consentedAt, consentedAt);
});

test('turning it off clears consent, off-by-driver and pause; turning it on clears off-by-driver and pause', async () => {
  const d = await driver();
  const on = await putAuto(d.token, { enabled: true });
  const consentedAt = on.body.consentedAt;
  await prisma.driver.update({
    where: { id: d.id },
    data: { autoOnlineOffByDriverAt: new Date(), autoOnlinePausedUntil: new Date(Date.now() + 120_000) },
  });

  const cleared = await putAuto(d.token, { enabled: true });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.consentedAt, consentedAt, 'existing consent time is kept');
  let row = await prisma.driver.findUnique({ where: { id: d.id } });
  assert.equal(row.autoOnlineOffByDriverAt, null);
  assert.equal(row.autoOnlinePausedUntil, null);

  await prisma.driver.update({
    where: { id: d.id },
    data: { autoOnlineOffByDriverAt: new Date(), autoOnlinePausedUntil: new Date(Date.now() + 120_000) },
  });
  const off = await putAuto(d.token, { enabled: false });
  assert.equal(off.status, 200);
  assert.deepEqual(off.body, { enabled: false, consentedAt: null });
  row = await prisma.driver.findUnique({ where: { id: d.id } });
  assert.equal(row.autoOnlineAt, null);
  assert.equal(row.autoOnlineOffByDriverAt, null);
  assert.equal(row.autoOnlinePausedUntil, null);
  const get = await getAuto(d.token);
  assert.equal(get.body.enabled, false);
  assert.equal(get.body.consentedAt, null);
  assert.equal(get.body.offByDriverAt, null);
  assert.equal(get.body.pausedUntil, null);
});

test('PUT rejects a non-boolean enabled', async () => {
  const d = await driver();
  for (const body of [{}, { enabled: 'true' }, { enabled: 1 }, { enabled: null }, [], null]) {
    const res = await putAuto(d.token, body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal((await prisma.driver.findUnique({ where: { id: d.id } })).autoOnlineAt, null);
});

/* ── offline by driver ────────────────────────────────────────────────── */

test('manual offline sets offByDriverAt once; accidental reasons are accepted and never set it', async () => {
  const involuntary = await driver();
  for (const reason of ['app_closed', 'inactivity', 'admin']) {
    const res = await postOffline(involuntary.token, { reason });
    assert.equal(res.status, 200, reason);
    assert.deepEqual(res.body, { offline: true, offByDriverAt: null, pausedUntil: null });
  }
  assert.equal((await prisma.driver.findUnique({ where: { id: involuntary.id } })).autoOnlineOffByDriverAt, null);

  const manual = await driver();
  const res = await postOffline(manual.token, { reason: 'manual' });
  assert.equal(res.status, 200);
  assert.equal(res.body.offline, true);
  assert.ok(res.body.offByDriverAt);
  assert.ok(Math.abs(Date.parse(res.body.offByDriverAt) - Date.now()) < 60_000);
  const row = await prisma.driver.findUnique({ where: { id: manual.id } });
  assert.equal(row.autoOnlineOffByDriverAt.toISOString(), res.body.offByDriverAt);
  const get = await getAuto(manual.token);
  assert.equal(get.body.offByDriverAt, res.body.offByDriverAt);

  // Another tap keeps the first timestamp: it is the same offline spell.
  const repeat = await postOffline(manual.token, { reason: 'manual' });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.offByDriverAt, res.body.offByDriverAt);

  // Enable or disable clears it.
  const on = await putAuto(manual.token, { enabled: true });
  assert.equal(on.status, 200);
  assert.equal((await getAuto(manual.token)).body.offByDriverAt, null);
  // Said Yes: a Go Offline tap never sets it; it pauses for GO_OFFLINE_HOURS (3) instead (Timi, 2 Jan 2027).
  const yesOff = await postOffline(manual.token, { reason: 'manual' });
  assert.equal(yesOff.body.offByDriverAt, null);
  assert.ok(Math.abs(Date.parse(yesOff.body.pausedUntil) - (Date.now() + 3 * 3600_000)) < 60_000);
  assert.equal((await getAuto(manual.token)).body.offByDriverAt, null);
  assert.equal((await getAuto(manual.token)).body.pausedUntil, yesOff.body.pausedUntil);
  await putAuto(manual.token, { enabled: false });
  assert.equal((await getAuto(manual.token)).body.offByDriverAt, null);
  await postOffline(manual.token, { reason: 'manual' });
  assert.ok((await getAuto(manual.token)).body.offByDriverAt, 'Always online off: the tap counts again');
});

test('POST offline rejects an unknown or missing reason', async () => {
  const d = await driver();
  for (const body of [{}, { reason: 'lunch' }, { reason: 'MANUAL' }, { reason: 1 }, null]) {
    const res = await postOffline(d.token, body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal((await prisma.driver.findUnique({ where: { id: d.id } })).autoOnlineOffByDriverAt, null);
});

/* ── readiness ────────────────────────────────────────────────────────── */

test('POST readiness stores the sanitized report and GET returns it', async () => {
  const d = await driver();
  const before = Date.now();
  const res = await postReadiness(d.token, readinessBody({
    brand: 'Te\u0000cno',
    appVersion: 'v'.repeat(100),
  }));
  assert.equal(res.status, 204);
  assert.equal(res.raw, '');

  const row = await prisma.driver.findUnique({ where: { id: d.id } });
  const stored = row.autoOnlineReadiness;
  assert.equal(stored.platform, 'android');
  assert.equal(stored.osVersion, '14');
  assert.equal(stored.brand, 'Tecno');
  assert.ok(stored.appVersion.length <= 20, 'app version is capped');
  assert.equal(stored.locationAlways, true);
  assert.equal(stored.locationPrecise, true);
  assert.equal(stored.notifications, true);
  assert.equal(stored.batteryUnrestricted, null);
  assert.equal(stored.backgroundCapable, false);
  assert.ok(Math.abs(Date.parse(stored.reportedAt) - before) < 60_000, 'server time, not the client stamp');

  const get = await getAuto(d.token);
  assert.deepEqual(get.body.readiness, stored);
});

test('POST readiness accepts true/false battery and background capable true', async () => {
  const d = await driver();
  const res = await postReadiness(d.token, readinessBody({ batteryUnrestricted: true, backgroundCapable: true }));
  assert.equal(res.status, 204);
  const stored = (await prisma.driver.findUnique({ where: { id: d.id } })).autoOnlineReadiness;
  assert.equal(stored.batteryUnrestricted, true);
  assert.equal(stored.backgroundCapable, true);
});

test('POST readiness rejects junk', async () => {
  const d = await driver();
  const bad = [
    null,
    [],
    {},
    readinessBody({ platform: '' }),
    readinessBody({ platform: 3 }),
    readinessBody({ brand: null }),
    readinessBody({ locationAlways: 'yes' }),
    readinessBody({ locationPrecise: 1 }),
    readinessBody({ notifications: null }),
    readinessBody({ batteryUnrestricted: 'no' }),
    readinessBody({ backgroundCapable: 'true' }),
    (() => { const b = readinessBody(); delete b.notifications; return b; })(),
  ];
  for (const body of bad) {
    const res = await postReadiness(d.token, body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const raw = await call(driverRoutes.handlePostDriverReadinessRoute, 'POST', { token: d.token, body: '{not json' });
  assert.equal(raw.status, 400);
  assert.equal((await prisma.driver.findUnique({ where: { id: d.id } })).autoOnlineReadiness, null);
});

test('POST readiness is rate-limited per driver', async () => {
  const d = await driver();
  const redis = fakeRedis();
  const first = await postReadiness(d.token, readinessBody(), { redisClient: redis });
  assert.equal(first.status, 204);
  let limited = null;
  for (let i = 0; i < 100 && !limited; i += 1) {
    const res = await postReadiness(d.token, readinessBody(), { redisClient: redis });
    if (res.status === 429) limited = res;
  }
  assert.ok(limited, 'a driver cannot post readiness without limit');
  assert.equal(limited.body.code, 'RATE_LIMITED');

  const other = await driver();
  const ok = await postReadiness(other.token, readinessBody(), { redisClient: redis });
  assert.equal(ok.status, 204, 'the limit is per driver');
});

/* ── previously online (day-one cohort) ───────────────────────────────── */

test('previouslyOnline is true for each signal, false for none and for standby-only', async () => {
  const none = await driver();
  const shift = await driver();
  await prisma.driverShift.create({ data: { driverId: shift.id } });
  const lastSeen = await driver();
  await prisma.driver.update({ where: { id: lastSeen.id }, data: { lastSeenAt: new Date() } });
  const trip = await driver();
  await ride(trip.id, await rider());
  const onlinePoint = await driver();
  await prisma.driverLocationPoint.create({ data: { driverId: onlinePoint.id, lat: 6.5, lng: 3.3, source: 'online' } });
  const onlineNow = await driver({ status: 'ONLINE' });
  const onRideNow = await driver({ status: 'ON_RIDE' });
  const standbyOnly = await driver();
  await prisma.driverLocationPoint.create({ data: { driverId: standbyOnly.id, lat: 6.5, lng: 3.3, source: 'standby' } });
  const pendingWithShift = await driver({ kycStatus: 'PENDING' });
  await prisma.driverShift.create({ data: { driverId: pendingWithShift.id } });

  for (const [name, d, expected] of [
    ['none', none, false],
    ['shift', shift, true],
    ['lastSeenAt', lastSeen, true],
    ['ride', trip, true],
    ['online point', onlinePoint, true],
    ['online now', onlineNow, true],
    ['on ride now', onRideNow, true],
    ['standby-only', standbyOnly, false],
    ['not approved', pendingWithShift, false],
  ]) {
    assert.equal(await previouslyOnline(d.id), expected, name);
  }

  const all = await previouslyOnlineMany([
    none.id, shift.id, lastSeen.id, trip.id, onlinePoint.id, onlineNow.id, standbyOnly.id,
  ]);
  assert.equal(all.get(none.id), false);
  assert.equal(all.get(shift.id), true);
  assert.equal(all.get(lastSeen.id), true);
  assert.equal(all.get(trip.id), true);
  assert.equal(all.get(onlinePoint.id), true);
  assert.equal(all.get(onlineNow.id), true);
  assert.equal(all.get(standbyOnly.id), false);
  assert.deepEqual([...(await previouslyOnlineMany([]))], []);
  assert.equal(await previouslyOnline(randomUUID()), false);

  const get = await getAuto(shift.token);
  assert.equal(get.body.previouslyOnline, true);
  const getNone = await getAuto(none.token);
  assert.equal(getNone.body.previouslyOnline, false);
});

test('previouslyOnlineForDrivers works on loaded rows (lifecycle/API shape), including a cancelled ride', async () => {
  const onlinePoint = await driver();
  await prisma.driverLocationPoint.create({ data: { driverId: onlinePoint.id, lat: 6.5, lng: 3.3, source: 'online' } });
  const rideOnly = await driver();
  await ride(rideOnly.id, await rider(), 'CANCELLED');
  const standbyOnly = await driver();
  await prisma.driverLocationPoint.create({ data: { driverId: standbyOnly.id, lat: 6.5, lng: 3.3, source: 'standby' } });
  const lastSeen = await driver();
  await prisma.driver.update({ where: { id: lastSeen.id }, data: { lastSeenAt: new Date() } });
  const pending = await driver({ kycStatus: 'PENDING' });
  await prisma.driverShift.create({ data: { driverId: pending.id } });

  const loaded = await prisma.driver.findMany({
    where: { id: { in: [onlinePoint.id, rideOnly.id, standbyOnly.id, lastSeen.id, pending.id] } },
    select: { id: true, kycStatus: true, status: true, lastSeenAt: true },
  });
  const map = await previouslyOnlineForDrivers(loaded);
  assert.equal(map.get(onlinePoint.id), true);
  assert.equal(map.get(rideOnly.id), true, 'any Ride row counts, even a cancelled one');
  assert.equal(map.get(standbyOnly.id), false);
  assert.equal(map.get(lastSeen.id), true);
  assert.equal(map.get(pending.id), false, 'only approved drivers');
  assert.deepEqual([...(await previouslyOnlineForDrivers([]))], []);
});

test('lifecycle uses the shared rule: an online point or ride counts, standby-only is never online', async () => {
  const pointOnly = await driver();
  await prisma.driverLocationPoint.create({ data: { driverId: pointOnly.id, lat: 6.5, lng: 3.3, source: 'online' } });
  const rideOnly = await driver();
  await ride(rideOnly.id, await rider(), 'CANCELLED');
  const standbyOnly = await driver();
  await prisma.driverLocationPoint.create({ data: { driverId: standbyOnly.id, lat: 6.5, lng: 3.3, source: 'standby' } });
  for (const d of [pointOnly, rideOnly, standbyOnly]) {
    await prisma.notificationDevice.create({
      data: {
        userId: d.userId,
        expoPushToken: `ExponentPushToken[${randomUUID()}]`,
        enabled: true,
        createdAt: new Date('2027-01-14T00:00:00.000Z'),
      },
    });
  }
  const now = new Date('2027-01-15T12:00:00.000Z'); // 13:00 Lagos, daytime
  const due = await lifecycleDue(now);
  const keyFor = (userId) => due.find((item) => item.userId === userId)?.key ?? null;
  assert.equal(keyFor(pointOnly.userId), 'd_away_30d', 'online point means not never-online');
  assert.equal(keyFor(rideOnly.userId), 'd_away_30d', 'ride means not never-online');
  assert.equal(keyFor(standbyOnly.userId), 'd_never_online_24h', 'standby-only never came online');
});

/* ── mode env, auth, no driver ────────────────────────────────────────── */

test('GET mode follows AUTO_ONLINE: off, shadow, on; unknown reads as off', async () => {
  const d = await driver();
  const was = process.env.AUTO_ONLINE;
  try {
    const cases = [[undefined, 'off'], ['off', 'off'], ['shadow', 'shadow'], ['on', 'on'], [' ON ', 'on'], ['weird', 'off']];
    for (const [value, expected] of cases) {
      if (value === undefined) delete process.env.AUTO_ONLINE; else process.env.AUTO_ONLINE = value;
      const { status, body } = await getAuto(d.token);
      assert.equal(status, 200);
      assert.equal(body.mode, expected, String(value));
    }
  } finally {
    if (was === undefined) delete process.env.AUTO_ONLINE; else process.env.AUTO_ONLINE = was;
  }
});

test('every new route requires a bearer token and a driver profile', async () => {
  const d = await driver();
  const routes = [
    [driverRoutes.handleDriverAutoOnlineRoute, 'GET'],
    [driverRoutes.handleDriverAutoOnlineRoute, 'PUT'],
    [driverRoutes.handlePostDriverOfflineRoute, 'POST'],
    [driverRoutes.handlePostDriverReadinessRoute, 'POST'],
  ];
  for (const [handler, method] of routes) {
    const unauth = await call(handler, method, { body: method === 'GET' ? undefined : readinessBody() });
    assert.equal(unauth.status, 401, `${method} without token`);
  }

  const noDriverUser = await user('DRIVER');
  const noDriverToken = createLocalAccessToken(noDriverUser, SECRET);
  for (const [handler, method] of routes) {
    const body = method === 'GET' ? undefined : method === 'PUT' ? { enabled: true } : readinessBody();
    const missing = await call(handler, method, { token: noDriverToken, body });
    assert.equal(missing.status, 404, `${method} without a Driver row`);
  }
  assert.equal((await getAuto(d.token)).status, 200);
});

test('a driverId in the payload is ignored: only the bearer driver is changed', async () => {
  const me = await driver();
  const other = await driver();
  const forged = { driverId: other.id, userId: other.userId };

  const on = await putAuto(me.token, { ...forged, enabled: true });
  assert.equal(on.status, 200);
  assert.equal((await prisma.driver.findUnique({ where: { id: other.id } })).autoOnlineAt, null);
  assert.ok((await prisma.driver.findUnique({ where: { id: me.id } })).autoOnlineAt);

  await putAuto(me.token, { enabled: false }); // a Yes driver's tap never sets the flag (option C)
  const off = await postOffline(me.token, { ...forged, reason: 'manual' });
  assert.equal(off.status, 200);
  assert.equal((await prisma.driver.findUnique({ where: { id: other.id } })).autoOnlineOffByDriverAt, null);
  assert.ok((await prisma.driver.findUnique({ where: { id: me.id } })).autoOnlineOffByDriverAt);

  const readiness = await postReadiness(me.token, { ...forged, ...readinessBody() });
  assert.equal(readiness.status, 204);
  assert.equal((await prisma.driver.findUnique({ where: { id: other.id } })).autoOnlineReadiness, null);
  assert.ok((await prisma.driver.findUnique({ where: { id: me.id } })).autoOnlineReadiness);
});

/* ── wake log table ───────────────────────────────────────────────────── */

test('DriverWake stores one wake attempt per row', async () => {
  const d = await driver();
  const wake = await prisma.driverWake.create({
    data: {
      driverId: d.id,
      userId: d.userId,
      kind: 'silent',
      platform: 'android',
      brand: 'Tecno',
      osVersion: '14',
      appVersion: '1.0.9',
    },
  });
  const row = await prisma.driverWake.findUnique({ where: { id: wake.id } });
  assert.equal(row.kind, 'silent');
  assert.equal(row.brand, 'Tecno');
  assert.equal(row.answeredAt, null);
  assert.ok(row.sentAt instanceof Date);
});
