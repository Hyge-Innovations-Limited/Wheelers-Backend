// Always-online drivers, step 4: the wake job. Pure rules, then whole passes against a real Postgres
// (Redis presence not configured, so freshness falls back to the row, as in scripts).
//
//   npm -w @wheleers/kafka-schemas run build && npm -w @wheleers/db run build && npm -w @wheleers/api-gateway run build
//   node scripts/run-with-env.cjs node --test --test-force-exit test/driver-auto-online-job.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma } = require('@wheleers/db');
const job = require('../apps/api-gateway/dist/drivers/auto-online-job.js');

const made = { users: [], drivers: [] };
const realConsole = { ...console };
test.beforeEach(() => { console.log = console.info = console.warn = () => {}; });
test.afterEach(() => { Object.assign(console, realConsole); });
test.after(async () => {
  await prisma.driverWake.deleteMany({ where: { driverId: { in: made.drivers } } }).catch(() => {});
  await prisma.driverShift.deleteMany({ where: { driverId: { in: made.drivers } } }).catch(() => {});
  await prisma.notificationDevice.deleteMany({ where: { userId: { in: made.users } } }).catch(() => {});
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch(() => {});
  await prisma.$disconnect();
});

// 10:00 in Lagos.
const NOW = new Date('2027-01-01T09:00:00.000Z');
const at = (min) => new Date(NOW.getTime() + min * 60_000);
const READY = { platform: 'android', brand: 'Tecno', osVersion: '14', appVersion: '1.1.0', backgroundCapable: true };
const HOURS = { start: 6, end: 23 };

async function driver({ device = true, ...extra } = {}) {
  const userId = randomUUID();
  await prisma.user.create({ data: { id: userId, privyDid: `test:auto-online-job:${userId}`, role: 'DRIVER', name: 'Wake Test', phone: '08031234567' } });
  made.users.push(userId);
  const row = await prisma.driver.create({
    data: {
      userId, kycStatus: 'APPROVED', status: 'OFFLINE', autoOnlineAt: at(-24 * 60), autoOnlineReadiness: READY,
      lastSeenAt: at(-60), ...extra,
    },
  });
  made.drivers.push(row.id);
  if (device) await prisma.notificationDevice.create({ data: { userId, expoPushToken: `ExponentPushToken[${userId}]` } });
  return { id: row.id, userId };
}

function world() {
  const events = [];
  const texts = [];
  return {
    events,
    texts,
    deps: {
      publisher: { publishNotificationEvent: async (e) => { events.push(e); } },
      text: async (driverId, body) => { texts.push({ driverId, body }); return true; },
    },
  };
}
const mine = (events, d) => events.filter((e) => e.userId === d.userId);
const wakes = (d) => prisma.driverWake.findMany({ where: { driverId: d.id }, orderBy: { sentAt: 'asc' } });
const pass = (w, now, mode = 'on', maxWakes = 1000) => job.runAutoOnlinePass(w.deps, now, mode, { hours: HOURS, maxWakes });

// ---- pure rules -------------------------------------------------------------------------------------------

const base = () => ({
  id: 'd', userId: 'u', status: 'OFFLINE', kycStatus: 'APPROVED', lat: null, lng: null, lastSeenAt: at(-60),
  autoOnlineAt: at(-1000), autoOnlineOffByDriverAt: null, autoOnlinePausedUntil: null, autoOnlineReadiness: READY,
});
const fresh = { lastWakeAt: null, unanswered: 0, visibleToday: false, smsToday: false };
const decide = (over = {}, facts = {}) => job.wakeDecision({ ...base(), ...over }, { hasDevice: true, history: fresh, ...facts }, NOW);

test('wakeDecision: each rule on its own', () => {
  assert.equal(decide(), 'wake');
  assert.equal(decide({ kycStatus: 'PENDING' }), 'not_approved');
  assert.equal(decide({ autoOnlineAt: null }), 'not_consented');
  assert.equal(decide({ autoOnlineOffByDriverAt: at(-5) }), 'off_by_driver');
  assert.equal(decide({ autoOnlinePausedUntil: at(30) }), 'paused');
  assert.equal(decide({ autoOnlinePausedUntil: at(-1) }), 'wake', 'a pause that ended');
  assert.equal(decide({ status: 'ON_RIDE', lastSeenAt: at(-10) }), 'on_ride');
  assert.equal(decide({ status: 'ONLINE', lastSeenAt: new Date(NOW.getTime() - 60_000) }), 'fresh');
  assert.equal(decide({ status: 'ONLINE', lastSeenAt: new Date(NOW.getTime() - 100_000) }), 'wake', 'online on paper, silent for 100 s');
  assert.equal(decide({ lastSeenAt: null }), 'wake', 'never seen');
  // A phone that cannot be woken gets the tap push instead: 2 hours apart, 4 a Lagos day.
  const oldPhone = { autoOnlineReadiness: { ...READY, backgroundCapable: false } };
  assert.equal(decide(oldPhone), 'nudge');
  assert.equal(decide({ autoOnlineReadiness: null }), 'nudge', 'said Yes, no report yet');
  assert.equal(decide(oldPhone, { hasDevice: false }), 'no_device');
  assert.equal(decide(oldPhone, { history: { ...fresh, lastNudgeAt: at(-119), nudgesToday: 1 } }), 'spacing');
  assert.equal(decide(oldPhone, { history: { ...fresh, lastNudgeAt: at(-120), nudgesToday: 3 } }), 'nudge');
  assert.equal(decide(oldPhone, { history: { ...fresh, lastNudgeAt: at(-300), nudgesToday: 4 } }), 'nudged_today');
  assert.equal(decide({ ...oldPhone, autoOnlineOffByDriverAt: at(-5) }), 'off_by_driver', 'a Go Offline tap still wins');
  assert.equal(decide({ ...oldPhone, status: 'ONLINE', lastSeenAt: new Date(NOW.getTime() - 60_000) }), 'fresh', 'online: nothing');
  assert.equal(decide({}, { hasDevice: false }), 'no_device');
  assert.equal(decide({}, { history: { ...fresh, lastWakeAt: at(-14) } }), 'spacing');
  assert.equal(decide({}, { history: { ...fresh, lastWakeAt: at(-15) } }), 'wake');
  assert.equal(decide({}, { history: { ...fresh, lastWakeAt: at(-15), unanswered: 6 } }), 'wake', 'the fallback pass is not delayed');
  assert.equal(decide({}, { history: { ...fresh, lastWakeAt: at(-30), unanswered: 7, visibleToday: true } }), 'spacing', 'an hour after the fallback went');
  assert.equal(decide({}, { history: { ...fresh, lastWakeAt: at(-60), unanswered: 7, visibleToday: true } }), 'wake');
});

test('hours, Lagos day, settings', () => {
  assert.deepEqual(job.wakeHours({}), { start: 6, end: 23 });
  assert.deepEqual(job.wakeHours({ AUTO_ONLINE_HOURS: '7-22' }), { start: 7, end: 22 });
  assert.deepEqual(job.wakeHours({ AUTO_ONLINE_HOURS: 'junk' }), { start: 6, end: 23 });
  assert.equal(job.inWakeHours(new Date('2027-01-01T04:59:00Z'), HOURS), false, '05:59 Lagos');
  assert.equal(job.inWakeHours(new Date('2027-01-01T05:00:00Z'), HOURS), true, '06:00 Lagos');
  assert.equal(job.inWakeHours(new Date('2027-01-01T21:59:00Z'), HOURS), true, '22:59 Lagos');
  assert.equal(job.inWakeHours(new Date('2027-01-01T22:00:00Z'), HOURS), false, '23:00 Lagos');
  assert.equal(job.inWakeHours(new Date('2027-01-01T23:30:00Z'), { start: 22, end: 5 }), true, 'wraps midnight');
  assert.equal(job.lagosDayStart(new Date('2027-01-01T23:30:00Z')).toISOString(), '2027-01-01T23:00:00.000Z', '00:30 Lagos is the 2nd');
  assert.equal(job.lagosDayStart(new Date('2027-01-01T22:30:00Z')).toISOString(), '2026-12-31T23:00:00.000Z');
  assert.equal(job.maxWakes({}), 200);
  assert.equal(job.maxWakes({ AUTO_ONLINE_MAX_WAKES: '50' }), 50);
  assert.equal(job.maxWakes({ AUTO_ONLINE_MAX_WAKES: '-1' }), 200);
});

// ---- whole passes -----------------------------------------------------------------------------------------

test('off does nothing; shadow records and sends nothing; outside hours nothing', async () => {
  const d = await driver();
  const w = world();
  assert.deepEqual((await pass(w, NOW, 'off')).woken, 0);
  assert.equal((await wakes(d)).length, 0);

  await pass(w, NOW, 'shadow');
  assert.equal(mine(w.events, d).length, 0);
  assert.equal(w.texts.length, 0);
  assert.deepEqual((await wakes(d)).map((x) => x.kind), ['shadow']);

  const night = world();
  await pass(night, new Date('2027-01-01T23:30:00Z'));
  assert.equal(mine(night.events, d).length, 0);
  await prisma.driverWake.deleteMany({ where: { driverId: d.id } });
});

test('on: a silent wake for the eligible; every skip rule respected; accidental offline still woken', async () => {
  const ok = await driver();
  const accidental = await driver({ status: 'OFFLINE', lastSeenAt: at(-3) }); // app killed 3 min ago, no Go Offline tap
  const tappedOff = await driver({ autoOnlineOffByDriverAt: at(-10) });
  const paused = await driver({ autoOnlinePausedUntil: at(60) });
  const online = await driver({ status: 'ONLINE', lastSeenAt: new Date(NOW.getTime() - 30_000) });
  const onTrip = await driver({ status: 'ON_RIDE', lastSeenAt: at(-10) });
  const oldApp = await driver({ autoOnlineReadiness: { ...READY, backgroundCapable: false } });
  const noPhone = await driver({ device: false });
  const noYes = await driver({ autoOnlineAt: null });
  const pending = await driver({ kycStatus: 'PENDING' });

  const w = world();
  await pass(w, NOW);
  for (const d of [ok, accidental]) {
    const [event] = mine(w.events, d);
    assert.equal(event.silent, true);
    assert.equal(event.priority, 'high');
    assert.deepEqual(event.data, { type: 'auto_online' });
    const [row] = await wakes(d);
    assert.equal(row.kind, 'silent');
    assert.equal(row.brand, 'Tecno');
    assert.equal(row.platform, 'android');
  }
  // The phone that cannot be woken: the tap push, not a silent one.
  const [nudge] = mine(w.events, oldApp);
  assert.equal(nudge.silent, undefined);
  assert.equal(nudge.title, job.NUDGE_PUSH.title);
  assert.equal(nudge.body, job.NUDGE_PUSH.body);
  assert.deepEqual(nudge.data, { type: 'auto_online', open: 'driver_home' });
  assert.deepEqual((await wakes(oldApp)).map((x) => x.kind), ['nudge']);
  for (const d of [tappedOff, paused, online, onTrip, noPhone, noYes, pending]) {
    assert.equal(mine(w.events, d).length, 0);
    assert.equal((await wakes(d)).length, 0);
  }
});

test('spacing: not again within 15 minutes, again after', async () => {
  const d = await driver();
  const w = world();
  await pass(w, NOW);
  await pass(w, at(5));
  assert.equal(mine(w.events, d).length, 1);
  await pass(w, at(15));
  assert.equal(mine(w.events, d).length, 2);
});

test('6 unanswered: one visible push and one SMS a day, then an hour between wakes', async () => {
  const d = await driver({ lastSeenAt: at(-300) }); // last seen before all six, so none was answered
  for (let i = 6; i >= 1; i -= 1) await prisma.driverWake.create({ data: { driverId: d.id, userId: d.userId, kind: 'silent', sentAt: at(-15 * i) } });
  const w = world();
  await pass(w, NOW);
  const sent = mine(w.events, d);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].silent, true);
  assert.equal(sent[1].silent, undefined);
  assert.equal(sent[1].title, job.FALLBACK_PUSH.title);
  assert.deepEqual(sent[1].data, { type: 'auto_online', open: 'driver_home' });
  assert.deepEqual(w.texts, [{ driverId: d.id, body: job.FALLBACK_SMS }]);

  await pass(w, at(15));
  assert.equal(mine(w.events, d).length, 2, 'backoff: not 15 min later');
  await pass(w, at(60));
  const later = mine(w.events, d);
  assert.equal(later.length, 3, 'an hour later: silent only, the visible and SMS were today');
  assert.equal(later[2].silent, true);
  assert.equal(w.texts.length, 1);
});

test('phone that cannot be woken: tap push every 2 hours, 4 a day, none in shadow', async () => {
  const d = await driver({ autoOnlineReadiness: { ...READY, backgroundCapable: false } });
  const w = world();
  await pass(w, NOW); // 10:00 Lagos
  await pass(w, at(60));
  assert.equal(mine(w.events, d).length, 1, 'not again within 2 hours');
  for (const h of [2, 4, 6, 8, 10]) await pass(w, at(h * 60));
  const sent = mine(w.events, d);
  assert.equal(sent.length, 4, '4 a Lagos day');
  assert.ok(sent.every((e) => e.title === job.NUDGE_PUSH.title && e.silent === undefined));
  assert.equal(w.texts.filter((t) => t.driverId === d.id).length, 0, 'no SMS for these');
  await pass(w, new Date('2027-01-02T06:00:00Z')); // 07:00 Lagos the next day
  assert.equal(mine(w.events, d).length, 5, 'a new day');

  const s = await driver({ autoOnlineReadiness: { ...READY, backgroundCapable: false } });
  const shadow = world();
  const result = await pass(shadow, NOW, 'shadow');
  assert.equal(mine(shadow.events, s).length, 0);
  assert.ok(result.nudged >= 1);
  assert.deepEqual((await wakes(s)).map((x) => x.kind), ['shadow_nudge']);
});

test('SMS that fails is tried again next pass', async () => {
  const d = await driver();
  for (let i = 6; i >= 1; i -= 1) await prisma.driverWake.create({ data: { driverId: d.id, userId: d.userId, kind: 'silent', sentAt: at(-60 - 15 * i) } });
  const w = world();
  let tries = 0;
  w.deps.text = async () => { tries += 1; return tries > 1; };
  await pass(w, NOW);
  assert.equal((await wakes(d)).filter((x) => x.kind === 'sms').length, 0);
  await pass(w, at(60));
  assert.equal((await wakes(d)).filter((x) => x.kind === 'sms').length, 1);
});

test('answered: a shift within 2 minutes marks the wake and ends the unanswered run', async () => {
  const d = await driver();
  for (let i = 7; i >= 2; i -= 1) await prisma.driverWake.create({ data: { driverId: d.id, userId: d.userId, kind: 'silent', sentAt: at(-15 * i) } });
  const last = await prisma.driverWake.create({ data: { driverId: d.id, userId: d.userId, kind: 'silent', sentAt: at(-20) } });
  await prisma.driverShift.create({ data: { driverId: d.id, startedAt: at(-19), endedAt: at(-17) } });
  const w = world();
  const result = await pass(w, NOW);
  assert.ok(result.answered >= 1);
  assert.equal((await prisma.driverWake.findUnique({ where: { id: last.id } })).answeredAt.toISOString(), at(-19).toISOString());
  const sent = mine(w.events, d);
  assert.equal(sent.length, 1, 'answered, so no fallback');
  assert.equal(sent[0].silent, true);
});

test('cap: drivers who went online before are woken first', async () => {
  const newcomer = await driver({ lastSeenAt: null });
  const veteran = await driver({ lastSeenAt: null });
  await prisma.driverShift.create({ data: { driverId: veteran.id, startedAt: at(-3000), endedAt: at(-2900) } });
  // Drivers made by earlier tests were woken at or after NOW, so they are inside their spacing here.
  const w = world();
  await pass(w, NOW, 'on', 1);
  assert.equal(mine(w.events, veteran).length, 1);
  assert.equal(mine(w.events, newcomer).length, 0);
});

test('old wake rows are pruned after 30 days', async () => {
  const d = await driver({ autoOnlineAt: null });
  const old = await prisma.driverWake.create({ data: { driverId: d.id, userId: d.userId, kind: 'silent', sentAt: at(-31 * 24 * 60) } });
  const recent = await prisma.driverWake.create({ data: { driverId: d.id, userId: d.userId, kind: 'silent', sentAt: at(-29 * 24 * 60) } });
  await pass(world(), NOW, 'shadow');
  assert.equal(await prisma.driverWake.findUnique({ where: { id: old.id } }), null);
  assert.ok(await prisma.driverWake.findUnique({ where: { id: recent.id } }));
});

test('the timer: not the leader, or AUTO_ONLINE=off, runs nothing', async () => {
  const d = await driver();
  const before = process.env.AUTO_ONLINE;
  const w = world();
  process.env.AUTO_ONLINE = 'on';
  let asked = 0;
  const stop = job.startAutoOnlineJob(w.deps, async () => { asked += 1; return false; }, 20);
  await new Promise((r) => setTimeout(r, 90));
  stop();
  assert.ok(asked >= 1);
  process.env.AUTO_ONLINE = 'off';
  let askedOff = 0;
  const stop2 = job.startAutoOnlineJob(w.deps, async () => { askedOff += 1; return true; }, 20);
  await new Promise((r) => setTimeout(r, 90));
  stop2();
  if (before === undefined) delete process.env.AUTO_ONLINE; else process.env.AUTO_ONLINE = before;
  assert.equal(askedOff, 0);
  assert.equal(mine(w.events, d).length, 0);
  assert.equal((await wakes(d)).length, 0);
});
