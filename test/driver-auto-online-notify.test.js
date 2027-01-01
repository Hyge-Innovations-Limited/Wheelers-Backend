// Always-online drivers, step 6: the notifications. The Yes message (once ever), the invite at approval, and the
// 08:00 Lagos invites (3 days, then weekly; drivers who went online before first, with "tap Yes once").
// Real Postgres; the route through its production handler.
//
//   npm -w @wheleers/kafka-schemas run build && npm -w @wheleers/db run build && npm -w @wheleers/api-gateway run build
//   node scripts/run-with-env.cjs node --test --test-force-exit test/driver-auto-online-notify.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma } = require('@wheleers/db');
const { createLocalAccessToken } = require('../apps/api-gateway/dist/auth/local.js');
const driverRoutes = require('../apps/api-gateway/dist/http/driver.route.js');
const notify = require('../apps/api-gateway/dist/drivers/auto-online-notify.js');
const { notifyKycDecision } = require('../apps/api-gateway/dist/drivers/kyc-notify.js');

const SECRET = 'test-secret-auto-online-notify-0123456789';
const made = { users: [], drivers: [] };
const before = process.env.AUTO_ONLINE;
const realConsole = { ...console };
test.beforeEach(() => { console.log = console.info = console.warn = () => {}; process.env.AUTO_ONLINE = 'on'; });
test.afterEach(() => { Object.assign(console, realConsole); if (before === undefined) delete process.env.AUTO_ONLINE; else process.env.AUTO_ONLINE = before; });
test.after(async () => {
  await prisma.lifecycleMessage.deleteMany({ where: { userId: { in: made.users } } }).catch(() => {});
  await prisma.driverShift.deleteMany({ where: { driverId: { in: made.drivers } } }).catch(() => {});
  await prisma.notificationDevice.deleteMany({ where: { userId: { in: made.users } } }).catch(() => {});
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch(() => {});
  await prisma.$disconnect();
});

const READY = { platform: 'android', brand: 'Tecno', osVersion: '14', appVersion: '1.1.0', backgroundCapable: false };
// 08:10 Lagos on the 5th.
const EIGHT = new Date('2027-01-05T07:10:00.000Z');
const day = (n, base = EIGHT) => new Date(base.getTime() + n * 24 * 60 * 60_000);

async function driver({ device = true, ...extra } = {}) {
  const userId = randomUUID();
  await prisma.user.create({ data: { id: userId, privyDid: `test:auto-online-notify:${userId}`, role: 'DRIVER', name: 'Notify Test' } });
  made.users.push(userId);
  const row = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status: 'OFFLINE', autoOnlineReadiness: READY, ...extra } });
  made.drivers.push(row.id);
  if (device) await prisma.notificationDevice.create({ data: { userId, expoPushToken: `ExponentPushToken[${userId}]` } });
  return { id: row.id, userId, token: createLocalAccessToken(userId, SECRET) };
}
function world() {
  const events = [];
  return { events, deps: { publisher: { publishNotificationEvent: async (e) => { events.push(e); } } } };
}
const mine = (events, d) => events.filter((e) => e.userId === d.userId);

async function putAutoOnline(d, enabled, notifier) {
  const body = Buffer.from(JSON.stringify({ enabled }));
  const req = { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${d.token}` }, async *[Symbol.asyncIterator]() { yield body; } };
  const res = { statusCode: 0, setHeader() {}, writeHead(c) { res.statusCode = c; }, end(t) { res.body = t ? JSON.parse(t) : null; } };
  await driverRoutes.handleDriverAutoOnlineRoute(req, res, { jwtSecret: SECRET, notifier });
  return res;
}

test('Yes: push + in-app once ever; off then on again says nothing; AUTO_ONLINE not on says nothing', async () => {
  const d = await driver();
  const w = world();
  assert.equal((await putAutoOnline(d, true, w.deps.publisher)).statusCode, 200);
  const first = mine(w.events, d);
  assert.deepEqual(first.map((e) => e.eventType), ['PUSH_SEND', 'IN_APP_SEND']);
  assert.equal(first[0].body, notify.ON_MESSAGE.body);
  assert.deepEqual(first[0].data, { type: 'auto_online', open: 'always_online' });

  await putAutoOnline(d, true, w.deps.publisher); // already on: not a new Yes
  await putAutoOnline(d, false, w.deps.publisher);
  await putAutoOnline(d, true, w.deps.publisher); // a new timestamp, but told once ever
  assert.equal(mine(w.events, d).length, 2);

  process.env.AUTO_ONLINE = 'shadow';
  const e = await driver();
  await putAutoOnline(e, true, w.deps.publisher);
  assert.equal(mine(w.events, e).length, 0);
});

test('approval: invited once when not consented, app has the screen and a phone; not otherwise', async () => {
  const w = world();
  const fresh = await driver();
  const yes = await driver({ autoOnlineAt: new Date() });
  const oldApp = await driver({ autoOnlineReadiness: undefined });
  const noPhone = await driver({ device: false });
  for (const d of [fresh, yes, oldApp, noPhone]) await notifyKycDecision(w.deps, d.id, { outcome: 'APPROVED' });
  const invites = (d) => mine(w.events, d).filter((e) => e.data?.type === 'auto_online');
  assert.equal(invites(fresh).length, 1);
  assert.equal(invites(fresh)[0].body, notify.INVITE_MESSAGE.body);
  for (const d of [yes, oldApp, noPhone]) assert.equal(invites(d).length, 0);
  // The approval push itself still goes.
  assert.ok(mine(w.events, yes).some((e) => e.data?.type === 'kyc_approved'));

  process.env.AUTO_ONLINE = 'off';
  const off = await driver();
  await notifyKycDecision(w.deps, off.id, { outcome: 'APPROVED' });
  assert.equal(invites(off).length, 0);
});

test('inviteDue: first at once, 3 different days, then weekly', () => {
  assert.equal(notify.inviteDue({ count: 0, last: null }, EIGHT), true);
  assert.equal(notify.inviteDue({ count: 1, last: new Date(EIGHT.getTime() - 60_000) }, EIGHT), false, 'already today');
  assert.equal(notify.inviteDue({ count: 2, last: day(-1) }, EIGHT), true);
  assert.equal(notify.inviteDue({ count: 3, last: day(-1) }, EIGHT), false);
  assert.equal(notify.inviteDue({ count: 3, last: day(-6) }, EIGHT), false);
  assert.equal(notify.inviteDue({ count: 3, last: day(-7) }, EIGHT), true);
});

test('08:00 pass: only in that hour, drivers who went online before first with "tap Yes once", cap, once a day', async () => {
  const veteran = await driver({ lastSeenAt: day(-30) });
  const newcomer = await driver();
  const w = world();
  assert.deepEqual(await notify.runInvitePass(w.deps, new Date('2027-01-05T08:10:00.000Z'), 'on', 1000), { sent: 0, due: 0 }, '09:10 Lagos');

  // Cap 1 in a DB that may hold other test drivers: the veteran must still be the one picked before the newcomer.
  const all = [];
  for (let i = 0; i < 2; i += 1) { const r = await notify.runInvitePass(w.deps, EIGHT, 'on', 1); all.push(r); }
  const v = mine(w.events, veteran);
  const n = mine(w.events, newcomer);
  assert.ok(v.length === 1, 'veteran invited');
  assert.equal(v[0].body, notify.INVITE_BEFORE_MESSAGE.body);
  if (n.length) assert.equal(n[0].body, notify.INVITE_MESSAGE.body);
  const order = w.events.filter((e) => e.userId === veteran.userId || e.userId === newcomer.userId).map((e) => e.userId);
  assert.equal(order[0], veteran.userId);

  // Rest of the hour, and the day: nothing more for the veteran.
  await notify.runInvitePass(w.deps, new Date(EIGHT.getTime() + 30 * 60_000), 'on', 1000);
  assert.equal(mine(w.events, veteran).length, 1);
  // Next two days one each, then a week's gap.
  await notify.runInvitePass(w.deps, day(1), 'on', 1000);
  await notify.runInvitePass(w.deps, day(2), 'on', 1000);
  await notify.runInvitePass(w.deps, day(3), 'on', 1000);
  assert.equal(mine(w.events, veteran).length, 3);
  await notify.runInvitePass(w.deps, day(9), 'on', 1000);
  assert.equal(mine(w.events, veteran).length, 4);

  // Shadow: counted, nothing sent.
  const s = world();
  const quiet = await driver();
  const r = await notify.runInvitePass(s.deps, EIGHT, 'shadow', 1000);
  assert.ok(r.due >= 1);
  assert.equal(mine(s.events, quiet).length, 0);
});
