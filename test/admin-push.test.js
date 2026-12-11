// Push for the Wheelers Admin app (11 Dec 2026): the /admin/me routes, who notifyAdmins picks, how it sends
// (admin tokens alone in their request, channel admin-alerts, data.url a dashboard page), a dead token turned
// off, nothing thrown, and each hooked kind reaching it with a /admin/dashboard url. Local Postgres + Redis;
// Expo is played by the test.
//
//   npm -w @wheleers/db run build && npm -w @wheleers/api-gateway run build
//   node scripts/run-with-env.cjs node --test --test-force-exit test/admin-push.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { prisma } = require('../packages/db/dist/index.js');
const { RedisClient } = require('../apps/api-gateway/dist/redis/client.js');
const local = require('../apps/api-gateway/dist/auth/local.js');
const { handleAdminPushRoute } = require('../apps/api-gateway/dist/http/admin-push.route.js');
const push = require('../apps/api-gateway/dist/admin/push.js');
const { PaymentsClient } = require('../packages/payments/dist/index.js');
const { createHmac } = require('node:crypto');
const { handlePaystackWebhookRoute } = require('../apps/api-gateway/dist/http/paystack.route.js');
const { handleGetWalletWithdrawalRoute } = require('../apps/api-gateway/dist/http/wallet.route.js');
const { submitWithdrawal } = require('../apps/api-gateway/dist/payments/withdrawal.js');
const { resolve: resolveFaceCheck } = require('../apps/api-gateway/dist/face/face-check.js');
const { supportDeskAllows } = require('../apps/api-gateway/dist/admin/support-desk.js');

const SECRET = 'test-secret-that-is-at-least-32-characters-long';
const REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15';
const realFetch = globalThis.fetch;
const realConsole = { ...console };
const made = { admins: [], users: [], drivers: [], rides: [], tokens: [], faceChecks: [] };
let base, server, redis;
/** What Expo was sent, one entry per request. */
let requests = [];
let expoMode = 'ok';

const tok = () => { const t = `ExponentPushToken[${randomUUID().replace(/-/g, '')}]`; made.tokens.push(t); return t; };
async function admin(role, extra = {}) {
  const id = randomUUID();
  await prisma.adminUser.create({ data: { id, username: `p${id.slice(0, 8)}`, passwordHash: 'x', name: `Push ${role}`, role, ...extra } });
  made.admins.push(id);
  return { id, token: local.createLocalAccessToken(id, SECRET, 3600) };
}
async function setup(a, kinds, token = tok()) {
  for (const kind of kinds) await prisma.adminNotificationSetting.create({ data: { adminId: a.id, kind, on: true } });
  await prisma.adminPushDevice.create({ data: { adminId: a.id, expoPushToken: token, platform: 'android' } });
  return token;
}
async function call(method, p, token, body) {
  const res = await realFetch(base + p, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, body: body && method !== 'GET' ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const expoRequests = () => requests.filter((r) => r.url.endsWith('/push/send'));
const sentTo = () => expoRequests().flatMap((r) => r.body.map((m) => m.to));
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 25)); } return fn(); };
const quiet = () => { console.log = console.info = console.warn = console.error = () => {}; };
const noLater = { fetch: (...a) => globalThis.fetch(...a), later: () => {} };

test.before(async () => {
  quiet();
  redis = new RedisClient(REDIS_URL);
  await redis.connect();
  await redis.send('FLUSHDB');
  push.useAdminPushRedis((...a) => redis.send(...a));
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    if (url.includes('exp.host')) {
      const body = JSON.parse(init.body);
      requests.push({ url, body, headers: init.headers });
      if (expoMode === 'throw') throw new Error('network down');
      if (url.endsWith('/push/send')) {
        return new Response(JSON.stringify({ data: body.map((m) => (expoMode === 'dead' ? { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } } : { status: 'ok', id: randomUUID() })) }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    }
    return realFetch(input, init);
  };
  server = http.createServer((req, res) => {
    void (async () => {
      const handled = await handleAdminPushRoute(req, res, { jwtSecret: SECRET, redis, pushDeps: { fetch: (...a) => globalThis.fetch(...a), later: () => {} } }, new URL(req.url, 'http://x'));
      if (!handled) { res.statusCode = 404; res.end('{}'); }
    })();
  });
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.beforeEach(async () => {
  // Each test starts with nobody listening (earlier tests' admins keep their rows, but not their choices).
  await prisma.adminNotificationSetting.deleteMany({ where: { adminId: { in: made.admins } } });
  await prisma.adminPushDevice.deleteMany({ where: { adminId: { in: made.admins } } });
  listener = null;
  for (const kind of push.COOLDOWN_KINDS) await redis.send('DEL', `admin-push:cooldown:${kind}`);
  quiet(); requests = []; expoMode = 'ok'; process.env.ADMIN_PUSH = 'on'; process.env.ADMIN_EXPO_ACCESS_TOKEN = 'test-expo-access-token'; push.resetNoTokenWarning();
});
test.afterEach(() => { Object.assign(console, realConsole); delete process.env.ADMIN_PUSH; delete process.env.ADMIN_EXPO_ACCESS_TOKEN; });
test.after(async () => {
  globalThis.fetch = realFetch;
  server.close();
  await prisma.adminPushDevice.deleteMany({ where: { adminId: { in: made.admins } } });
  await prisma.adminNotificationSetting.deleteMany({ where: { adminId: { in: made.admins } } });
  await prisma.adminActivity.deleteMany({ where: { adminId: { in: made.admins } } });
  await prisma.adminUser.deleteMany({ where: { id: { in: made.admins } } });
  await prisma.faceCheck.deleteMany({ where: { id: { in: made.faceChecks } } }).catch(() => {});
  const wallets = (await prisma.wallet.findMany({ where: { userId: { in: made.users } }, select: { id: true } })).map((w) => w.id);
  await prisma.withdrawalRequest.deleteMany({ where: { walletId: { in: wallets } } }).catch(() => {});
  await prisma.walletReservation.deleteMany({ where: { walletId: { in: wallets } } }).catch(() => {});
  await prisma.transaction.deleteMany({ where: { walletId: { in: wallets } } }).catch(() => {});
  await prisma.wallet.deleteMany({ where: { id: { in: wallets } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch(() => {});
  await redis.send('FLUSHDB');
  await redis.disconnect();
  await prisma.$disconnect();
});

// ── routes ────────────────────────────────────────────────────────────────

test('routes need an admin session', async () => {
  for (const [m, p] of [['POST', '/admin/me/push-device'], ['DELETE', '/admin/me/push-device'], ['GET', '/admin/me/notifications'], ['PUT', '/admin/me/notifications'], ['POST', '/admin/me/notifications/test']]) {
    assert.equal((await call(m, p, null, { kind: 'sos', on: true })).status, 401, `${m} ${p}`);
  }
  const rider = local.createLocalAccessToken(randomUUID(), SECRET, 3600);
  assert.equal((await call('GET', '/admin/me/notifications', rider)).status, 401, 'a token that is not an admin');
  const o = await admin('OWNER');
  assert.equal((await call('GET', '/admin/me/push-device', o.token)).status, 405);
});

test('a bad token or platform is refused', async () => {
  const o = await admin('OWNER');
  for (const expoPushToken of ['', 'nope', 'ExponentPushToken[]', 'ExponentPushToken[a b c d e f g h]', 'fcm:abc', 5]) {
    const r = await call('POST', '/admin/me/push-device', o.token, { expoPushToken, platform: 'ios' });
    assert.equal(r.status, 400, String(expoPushToken));
  }
  assert.equal((await call('POST', '/admin/me/push-device', o.token, { expoPushToken: tok(), platform: 'windows' })).status, 400);
  assert.equal(await prisma.adminPushDevice.count({ where: { adminId: o.id } }), 0);
});

test('a phone registers, and the token moves to the admin who registered it last; delete only removes your own', async () => {
  const a = await admin('OWNER');
  const b = await admin('STAFF');
  const t = tok();
  assert.equal((await call('POST', '/admin/me/push-device', a.token, { expoPushToken: t, platform: 'ios', deviceName: 'Timi iPhone' })).status, 200);
  assert.equal((await prisma.adminPushDevice.findUnique({ where: { expoPushToken: t } })).adminId, a.id);
  // No silent takeover: A's phone was used a moment ago and is on.
  const refused = await call('POST', '/admin/me/push-device', b.token, { expoPushToken: t, platform: 'android' });
  assert.equal(refused.status, 409); assert.equal(refused.body.code, 'TOKEN_IN_USE');
  assert.equal((await prisma.adminPushDevice.findUnique({ where: { expoPushToken: t } })).adminId, a.id);
  // Idle for over 30 days, or turned off: it moves.
  await prisma.adminPushDevice.update({ where: { expoPushToken: t }, data: { lastSeenAt: new Date(Date.now() - 31 * 86_400_000) } });
  assert.equal((await call('POST', '/admin/me/push-device', b.token, { expoPushToken: t, platform: 'android' })).status, 200);
  const row = await prisma.adminPushDevice.findUnique({ where: { expoPushToken: t } });
  assert.equal(row.adminId, b.id, 'moved');
  assert.equal(await prisma.adminPushDevice.count({ where: { expoPushToken: t } }), 1);
  // A's delete of B's token does nothing.
  await call('DELETE', '/admin/me/push-device', a.token, { expoPushToken: t });
  assert.equal(await prisma.adminPushDevice.count({ where: { expoPushToken: t } }), 1);
  assert.equal((await call('DELETE', '/admin/me/push-device', b.token, { expoPushToken: t })).status, 200);
  assert.equal(await prisma.adminPushDevice.count({ where: { expoPushToken: t } }), 0);
});

test('register with a login from before a password reset, or while a password change is due, is refused (401 signed out, 403 password change); a login in the same second as the change is fine; delete is not blocked', async () => {
  const a = await admin('OWNER');
  const t = tok();
  await prisma.adminUser.update({ where: { id: a.id }, data: { passwordChangedAt: new Date(Date.now() + 5_000) } });
  const old = await call('POST', '/admin/me/push-device', a.token, { expoPushToken: t, platform: 'ios' });
  assert.equal(old.status, 401); assert.equal(old.body.code, 'SIGNED_OUT');
  assert.equal(await prisma.adminPushDevice.count({ where: { expoPushToken: t } }), 0, 'nothing registered');
  // A login made after the change (token issued later than passwordChangedAt) goes through.
  await prisma.adminUser.update({ where: { id: a.id }, data: { passwordChangedAt: new Date(Date.now() - 60_000) } });
  assert.equal((await call('POST', '/admin/me/push-device', a.token, { expoPushToken: t, platform: 'ios' })).status, 200);
  // iat equal to passwordChangedAt in the same second: the new login, allowed.
  const iat = JSON.parse(Buffer.from(a.token.split('.')[1], 'base64url').toString()).iat;
  await prisma.adminUser.update({ where: { id: a.id }, data: { passwordChangedAt: new Date(iat * 1000 + 400) } });
  assert.equal((await call('POST', '/admin/me/push-device', a.token, { expoPushToken: tok(), platform: 'ios' })).status, 200);
  await prisma.adminUser.update({ where: { id: a.id }, data: { mustChangePassword: true } });
  const t2 = tok();
  const must = await call('POST', '/admin/me/push-device', a.token, { expoPushToken: t2, platform: 'ios' });
  assert.equal(must.status, 403); assert.equal(must.body.code, 'PASSWORD_CHANGE_REQUIRED');
  assert.equal(await prisma.adminPushDevice.count({ where: { expoPushToken: t2 } }), 0);
});

test('a re-registered dead token comes back on', async () => {
  const a = await admin('OWNER');
  const t = tok();
  await prisma.adminPushDevice.create({ data: { adminId: a.id, expoPushToken: t, platform: 'ios', enabled: false } });
  await call('POST', '/admin/me/push-device', a.token, { expoPushToken: t, platform: 'ios' });
  assert.equal((await prisma.adminPushDevice.findUnique({ where: { expoPushToken: t } })).enabled, true);
});

test('the list holds only the kinds this admin may see, all off to start; a switch sticks', async () => {
  const owner = await admin('OWNER');
  const staff = await admin('STAFF');
  const support = await admin('SUPPORT');
  const noAlerts = await admin('STAFF', { access: { alerts: false, feed: false } });
  const kindsOf = async (a) => (await call('GET', '/admin/me/notifications', a.token)).body;
  const o = await kindsOf(owner);
  assert.deepEqual(o.kinds.map((k) => k.kind).sort(), Object.keys(push.ADMIN_PUSH_KINDS).sort());
  assert.ok(o.kinds.every((k) => k.on === false && typeof k.label === 'string'));
  assert.ok(Array.isArray(o.devices));
  const s = (await kindsOf(staff)).kinds.map((k) => k.kind);
  assert.ok(s.includes('sos') && !s.includes('geo-far') && !s.includes('access-request'));
  assert.deepEqual((await kindsOf(support)).kinds.map((k) => k.kind).sort(), ['new-device-signin', 'support-chat']);
  const n = (await kindsOf(noAlerts)).kinds.map((k) => k.kind);
  assert.ok(!n.includes('sos') && !n.includes('event-found') && n.includes('driver-papers'));

  assert.equal((await call('PUT', '/admin/me/notifications', staff.token, { kind: 'sos', on: true })).status, 200);
  assert.equal((await kindsOf(staff)).kinds.find((k) => k.kind === 'sos').on, true);
  assert.equal((await call('PUT', '/admin/me/notifications', staff.token, { kind: 'sos', on: false })).status, 200);
  assert.equal((await kindsOf(staff)).kinds.find((k) => k.kind === 'sos').on, false);
  assert.equal(await prisma.adminNotificationSetting.count({ where: { adminId: staff.id, kind: 'sos' } }), 1, 'one row per kind');
});

test('a kind that is not yours or not real is refused', async () => {
  const support = await admin('SUPPORT');
  const staff = await admin('STAFF');
  assert.equal((await call('PUT', '/admin/me/notifications', support.token, { kind: 'sos', on: true })).status, 403);
  assert.equal((await call('PUT', '/admin/me/notifications', staff.token, { kind: 'access-request', on: true })).status, 403);
  assert.equal((await call('PUT', '/admin/me/notifications', staff.token, { kind: 'nope', on: true })).status, 400);
  assert.equal((await call('PUT', '/admin/me/notifications', staff.token, { kind: 'sos', on: 'yes' })).status, 400);
  assert.equal(await prisma.adminNotificationSetting.count({ where: { adminId: { in: [support.id, staff.id] } } }), 0);
});

test('the test notification goes to this admin only, and says why when it cannot', async () => {
  const a = await admin('OWNER');
  const b = await admin('OWNER');
  assert.equal((await call('POST', '/admin/me/notifications/test', a.token, {})).status, 409, 'no phone yet');
  const ta = await setup(a, []);
  await setup(b, []);
  const r = await call('POST', '/admin/me/notifications/test', a.token, {});
  assert.equal(r.status, 200);
  assert.deepEqual(sentTo(), [ta]);
  requests = [];
  delete process.env.ADMIN_EXPO_ACCESS_TOKEN;
  const notReady = await call('POST', '/admin/me/notifications/test', a.token, {});
  assert.equal(notReady.status, 503); assert.equal(notReady.body.code, 'PUSH_NOT_READY');
  assert.deepEqual(await push.testPush(a.id, noLater), { sent: 0, devices: 0 }, 'testPush itself refuses without the token');
  assert.equal(expoRequests().length, 0);
  process.env.ADMIN_EXPO_ACCESS_TOKEN = 'test-expo-access-token';
  delete process.env.ADMIN_PUSH;
  assert.equal((await call('POST', '/admin/me/notifications/test', a.token, {})).status, 503, 'switch off');
});

test('support may use these routes at the support door', () => {
  assert.ok(supportDeskAllows('POST', '/admin/me/push-device'));
  assert.ok(supportDeskAllows('DELETE', '/admin/me/push-device'));
  assert.ok(supportDeskAllows('GET', '/admin/me/notifications'));
  assert.ok(supportDeskAllows('PUT', '/admin/me/notifications'));
  assert.ok(supportDeskAllows('POST', '/admin/me/notifications/test'));
  assert.ok(!supportDeskAllows('POST', '/admin/me/notifications'));
});

// ── notifyAdmins ──────────────────────────────────────────────────────────

const note = (over = {}) => ({ title: 'New SOS alert', body: 'Someone needs help.', url: '/admin/dashboard/alerts', ...over });

test('notifyAdmins picks admins who chose the kind and may see its area', async () => {
  const chose = await admin('OWNER');
  const choseNoArea = await admin('STAFF', { access: { alerts: false } });
  const didNotChoose = await admin('OWNER');
  const inactive = await admin('OWNER', { active: false });
  const support = await admin('SUPPORT');
  const t1 = await setup(chose, ['sos']);
  const t2 = await setup(choseNoArea, ['sos']);
  await setup(didNotChoose, ['support-chat']);
  const t4 = await setup(inactive, ['sos']);
  const t5 = await setup(support, ['sos']);
  const n = await push.notifyAdmins('sos', note(), noLater);
  assert.equal(n, 1);
  assert.deepEqual(sentTo(), [t1]);
  assert.ok(![t2, t4, t5].some((t) => sentTo().includes(t)));
});

test('an owner allowed an area for the hour: that admin is picked', async () => {
  const a = await admin('STAFF', { access: { alerts: false } });
  const t = await setup(a, ['sos']);
  await prisma.adminAccessRequest.create({ data: { adminId: a.id, adminName: 'x', area: 'alerts', reason: 'r', status: 'APPROVED', expiresAt: new Date(Date.now() + 3_600_000) } });
  await push.notifyAdmins('sos', note(), noLater);
  assert.deepEqual(sentTo(), [t]);
  await prisma.adminAccessRequest.deleteMany({ where: { adminId: a.id } });
});

test('what is sent: admin tokens alone in their own request, channel admin-alerts, data.url a dashboard page', async () => {
  const a = await admin('OWNER');
  const t = await setup(a, ['sos']);
  // A rider's token exists in the same database; it must never ride along.
  const riderUser = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'RIDER', name: 'R' } });
  made.users.push(riderUser.id);
  const riderToken = `ExponentPushToken[rider${randomUUID().replace(/-/g, '')}]`;
  await prisma.notificationDevice.create({ data: { userId: riderUser.id, expoPushToken: riderToken, platform: 'ios' } }).catch(() => {});
  await push.notifyAdmins('sos', note(), noLater);
  const reqs = expoRequests();
  assert.equal(reqs.length, 1);
  assert.deepEqual(reqs[0].body.map((m) => m.to), [t]);
  assert.ok(!sentTo().includes(riderToken));
  const m = reqs[0].body[0];
  assert.equal(m.channelId, 'admin-alerts');
  assert.deepEqual(m.data, { url: '/admin/dashboard/alerts' });
  await prisma.notificationDevice.deleteMany({ where: { userId: riderUser.id } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: riderUser.id } });
});

test('more than 100 phones go in separate requests, each of admin tokens only', async () => {
  const a = await admin('OWNER');
  await setup(a, ['sos']);
  const extra = Array.from({ length: 104 }, () => tok());
  await prisma.adminPushDevice.createMany({ data: extra.map((expoPushToken) => ({ adminId: a.id, expoPushToken, platform: 'ios' })) });
  await push.notifyAdmins('sos', note(), noLater);
  assert.ok(expoRequests().length >= 2);
  assert.ok(expoRequests().every((r) => r.body.length <= 100));
});

test('ADMIN_PUSH on with no ADMIN_EXPO_ACCESS_TOKEN: nothing is sent, one warning for the whole process', async () => {
  const chose = await admin('OWNER');
  await setup(chose, ['sos']);
  delete process.env.ADMIN_EXPO_ACCESS_TOKEN;
  const warns = [];
  console.warn = (...a) => warns.push(a.join(' '));
  assert.equal(await push.notifyAdmins('sos', note(), noLater), 0);
  assert.equal(await push.notifyAdmins('sos', note(), noLater), 0);
  assert.equal(expoRequests().length, 0);
  assert.equal(warns.filter((w) => w.includes('ADMIN_EXPO_ACCESS_TOKEN')).length, 1);
  process.env.ADMIN_EXPO_ACCESS_TOKEN = 'test-expo-access-token';
  assert.equal(await push.notifyAdmins('sos', note(), noLater), 1, 'with the token it sends');
});

test('with ADMIN_PUSH off, nothing is sent', async () => {
  const a = await admin('OWNER');
  await setup(a, ['sos']);
  delete process.env.ADMIN_PUSH;
  assert.equal(await push.notifyAdmins('sos', note(), noLater), 0);
  process.env.ADMIN_PUSH = 'off';
  assert.equal(await push.notifyAdmins('sos', note(), noLater), 0);
  assert.equal(requests.length, 0);
});

test('only dashboard urls are sent', async () => {
  const a = await admin('OWNER');
  await setup(a, ['sos']);
  for (const url of ['/admin', '/admin/login', 'https://evil.test/admin/dashboard', '//evil.test', '/admin/dashboard/../login', '/rides/1', '', undefined]) {
    assert.equal(await push.notifyAdmins('sos', note({ url }), noLater), 0, String(url));
  }
  assert.equal(requests.length, 0);
  assert.equal(await push.notifyAdmins('sos', note({ url: '/admin/dashboard/support?c=abc-123' }), noLater), 1);
});

test('the lock screen has no phones or amounts', async () => {
  const a = await admin('OWNER');
  await setup(a, ['sos']);
  await push.notifyAdmins('sos', note({ title: 'Help from +234 803 000 0001', body: 'Paid ₦12,500 by 08030000001' }), noLater);
  const m = expoRequests()[0].body[0];
  assert.ok(!/\d{6}|₦|12,500|803/.test(`${m.title} ${m.body}`), `${m.title} | ${m.body}`);
});

test('a dead token is turned off (at the send, and at the receipt) and only that one', async () => {
  const a = await admin('OWNER');
  const t1 = await setup(a, ['sos']);
  expoMode = 'dead';
  await push.notifyAdmins('sos', note(), noLater);
  assert.equal((await prisma.adminPushDevice.findUnique({ where: { expoPushToken: t1 } })).enabled, false);
  expoMode = 'ok'; requests = [];
  assert.equal(await push.notifyAdmins('sos', note(), noLater), 0, 'not sent to a turned-off phone');
  assert.equal(requests.length, 0, 'nothing went to Expo');

  const b = await admin('OWNER');
  const t2 = await setup(b, ['sos']);
  expoMode = 'ok';
  let later;
  await push.notifyAdmins('sos', note(), { fetch: (...x) => globalThis.fetch(...x), later: (fn) => { later = fn; } });
  assert.ok(later, 'receipts are read later');
  globalThis.fetch = ((orig) => async (input, init) => {
    if (String(input).endsWith('/getReceipts')) {
      const ids = JSON.parse(init.body).ids;
      return new Response(JSON.stringify({ data: Object.fromEntries(ids.map((id) => [id, { status: 'error', details: { error: 'DeviceNotRegistered' } }])) }), { status: 200 });
    }
    return orig(input, init);
  })(globalThis.fetch);
  await later();
  assert.equal((await prisma.adminPushDevice.findUnique({ where: { expoPushToken: t2 } })).enabled, false);
});

test('notifyAdmins never throws: Expo down, a bad kind, the database refusing', async () => {
  const a = await admin('OWNER');
  await setup(a, ['sos']);
  expoMode = 'throw';
  assert.equal(await push.notifyAdmins('sos', note(), { fetch: (...x) => globalThis.fetch(...x), later: () => {} }), 0);
  assert.equal(await push.notifyAdmins('nope', note(), noLater), 0);
  assert.equal(await push.notifyAdmins('sos', null, noLater), 0);
  push.notifyAdminsLater('sos', note({ adminId: 5 }));
});

test('adminId sends to that admin only', async () => {
  const a = await admin('OWNER');
  const b = await admin('OWNER');
  const ta = await setup(a, ['new-device-signin']);
  await setup(b, ['new-device-signin']);
  await push.notifyAdmins('new-device-signin', note({ title: 'New sign-in', url: '/admin/dashboard/account', adminId: a.id }), noLater);
  assert.deepEqual(sentTo(), [ta]);
});

// ── hooks: each kind reaches the sender with a /admin/dashboard url ───────

/** One owner who chose every kind; what reaches Expo is what a hook asked for. */
let listener;
async function listen() {
  if (!listener) {
    const o = await admin('OWNER');
    await setup(o, Object.keys(push.ADMIN_PUSH_KINDS));
    listener = o;
  }
  requests = [];
  return listener;
}
const pushed = async () => { await until(() => expoRequests().length > 0); const m = expoRequests().flatMap((r) => r.body); assert.ok(m.length >= 1, 'a push was sent'); return m[m.length - 1]; };
const isDashboard = (m, url) => { assert.ok(m.data.url.startsWith('/admin/dashboard'), m.data.url); assert.equal(m.channelId, 'admin-alerts'); if (url) assert.match(m.data.url, url); };
const src = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const hookedIn = (file, kind, url) => {
  const s = src(file);
  assert.match(s, new RegExp(`notifyAdmins(Later)?\\('${kind}',[^\\n]*url: [\`']${url}`), `${file} calls notifyAdmins('${kind}')`);
};

test('hook sos: a rider raising an SOS', async () => {
  await listen();
  const { raiseRiderSos } = require('../apps/api-gateway/dist/safety/rider-sos.js');
  const u = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'RIDER', name: 'S' } });
  made.users.push(u.id);
  await raiseRiderSos(u.id);
  isDashboard(await pushed(), /alerts$/);
  await prisma.safetyAlert.deleteMany({ where: { userId: u.id } });
  hookedIn('apps/api-gateway/src/http/safety.route.ts', 'sos', '/admin/dashboard/alerts');
});

test('hook support-chat: a new conversation, not a reply in an open one', async () => {
  await listen();
  const { handleSupportChatRoute } = require('../apps/api-gateway/dist/http/support-chat.route.js');
  const u = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'RIDER', name: 'C' } });
  made.users.push(u.id);
  const token = local.createLocalAccessToken(u.id, SECRET, 3600);
  const s = http.createServer((req, res) => { void handleSupportChatRoute(req, res, { jwtSecret: SECRET, adminApiKey: 'k', sendToUser: async () => {}, publisher: { publishNotificationEvent: async () => {} } }, new URL(req.url, 'http://x')); });
  await new Promise((r) => s.listen(0, r));
  const send = () => realFetch(`http://127.0.0.1:${s.address().port}/support/chat/messages`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ content: 'hello' }) });
  assert.equal((await send()).status, 201);
  isDashboard(await pushed(), /^\/admin\/dashboard\/support\?c=/);
  requests = [];
  assert.equal((await send()).status, 201);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(expoRequests().length, 0, 'the second message is no new chat');
  s.close();
  const convs = await prisma.supportConversation.findMany({ where: { userId: u.id }, select: { id: true } });
  await prisma.supportMessage.deleteMany({ where: { conversationId: { in: convs.map((c) => c.id) } } });
  await prisma.supportConversation.deleteMany({ where: { userId: u.id } });
});

const paystackBody = (e) => Buffer.from(JSON.stringify(e));
async function postPaystack(deps, event) {
  const raw = paystackBody(event);
  const req = { method: 'POST', headers: { 'x-paystack-signature': createHmac('sha512', PAYSTACK_SECRET).update(raw).digest('hex') }, async *[Symbol.asyncIterator]() { yield raw; } };
  const res = { statusCode: 0, setHeader() {}, end() {} };
  await handlePaystackWebhookRoute(req, res, deps);
  return res;
}
const PAYSTACK_SECRET = 'sk_test_unit_0000000000000000000000000000000000';
const paystack = (over = {}) => Object.assign(new PaymentsClient({ secretKey: PAYSTACK_SECRET }), { getPayout: async () => null, getBalanceNgn: async () => 1_000_000, createPayout: async (p) => ({ id: 'TRF_X', reference: p.reference, amountNgn: p.amountNgn, feeNgn: null, status: 'pending', failureReason: null }) }, over);
const noEvents = { publishPaymentEvent: async () => {}, publishRideEvent: async () => {} };
async function withdrawer() {
  const u = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'RIDER', name: 'W' } });
  made.users.push(u.id);
  const w = await prisma.wallet.create({ data: { userId: u.id, balanceNgn: 50_000 } });
  const request = async (payments) => (await submitWithdrawal({ paymentsClient: payments, publisher: noEvents }, { userId: u.id, walletId: w.id, amountNgn: 2_000, bankCode: '057', accountNumber: '0000000000', accountName: 'W User', pinPolicy: 'if_set' })).requestId;
  return { userId: u.id, request };
}
const settleOnce = (id) => prisma.withdrawalRequest.update({ where: { id }, data: { status: 'SETTLED', settledAt: new Date() } });
const pause = (ms = 250) => new Promise((r) => setTimeout(r, ms));

test('hook withdrawal-failed: the Paystack float alert', () => {
  hookedIn('apps/api-gateway/src/payments/withdrawal.ts', 'withdrawal-failed', '/admin/dashboard/fees');
});

test('hook withdrawal-failed: the Paystack webhook (failed, then a repeat), and a reversal of a settled one', async () => {
  await listen();
  const w = await withdrawer();
  const payments = paystack();
  const id = await w.request(payments);
  await pause(); requests = [];
  const deps = { publisher: noEvents, paymentsClient: payments };
  assert.equal((await postPaystack(deps, { event: 'transfer.failed', data: { reference: id } })).statusCode, 200);
  isDashboard(await pushed(), /fees$/);
  assert.equal(expoRequests().length, 1);
  requests = [];
  await postPaystack(deps, { event: 'transfer.failed', data: { reference: id } });
  await pause();
  assert.equal(expoRequests().length, 0, 'a repeated webhook changes nothing, so tells nothing');
  // Settled, then reversed by the bank: once.
  const id2 = await w.request(payments);
  await settleOnce(id2); requests = [];
  await postPaystack(deps, { event: 'transfer.reversed', data: { reference: id2 } });
  isDashboard(await pushed(), /fees$/);
  requests = [];
  await postPaystack(deps, { event: 'transfer.reversed', data: { reference: id2 } });
  await pause();
  assert.equal(expoRequests().length, 0, 'the same reversal again: nothing');
});

test('hook withdrawal-failed: the status check (syncPayoutStatus) pushes on failed once, never on settled', async () => {
  await listen();
  const w = await withdrawer();
  const token = local.createLocalAccessToken(w.userId, SECRET, 3600);
  const status = { value: 'failed' };
  const payments = paystack({ getPayout: async (reference) => ({ id: 'TRF_X', reference, amountNgn: 1_955, feeNgn: 10, status: status.value, failureReason: status.value === 'failed' ? 'Bank refused' : null }) });
  const check = (id) => handleGetWalletWithdrawalRoute({ method: 'GET', headers: { authorization: `Bearer ${token}` } }, { statusCode: 0, setHeader() {}, writeHead() {}, end(t) { if (process.env.DBG) realConsole.error(String(t)); } }, { jwtSecret: SECRET, publisher: noEvents, paymentsClient: payments }, id);
  const failing = await w.request(payments);
  await prisma.withdrawalRequest.update({ where: { id: failing }, data: { status: 'PAYOUT_CREATED' } });
  await pause(); requests = [];
  await Promise.all([check(failing), check(failing)]); // two status checks in the same second
  isDashboard(await pushed(), /fees$/);
  await pause();
  assert.equal(expoRequests().length, 1, 'one push for two checks');
  requests = [];
  await check(failing);
  await pause();
  assert.equal(expoRequests().length, 0);
  const fine = await w.request(payments);
  await prisma.withdrawalRequest.update({ where: { id: fine }, data: { status: 'PAYOUT_CREATED' } });
  status.value = 'success'; requests = [];
  await check(fine);
  await pause();
  assert.equal(expoRequests().length, 0, 'settled is no failure');
});

test('hook face-flag: FAILED, EXPIRED and ERROR push; PASSED and a lost claim do not', async () => {
  await listen();
  const mk = async () => {
    const row = await prisma.faceCheck.create({ data: { rideId: randomUUID(), driverId: randomUUID(), driverUserId: randomUUID(), challenge: 'left', mode: 'shadow', deadlineAt: new Date(Date.now() + 60_000) } });
    made.faceChecks.push(row.id);
    return row;
  };
  const alerts = [];
  const deps = { redis, publisher: { publishRideEvent: async () => {} }, kycStorage: null, frameStorage: null, alert: async (t) => { alerts.push(t); } };
  for (const status of ['FAILED', 'EXPIRED', 'ERROR']) {
    await redis.send('DEL', 'admin-push:cooldown:face-flag'); requests = [];
    assert.equal(await resolveFaceCheck(deps, await mk(), status, 'x'), true);
    isDashboard(await pushed(), /drivers$/);
  }
  assert.equal(alerts.length, 3, 'the Telegram alert is unchanged');
  await redis.send('DEL', 'admin-push:cooldown:face-flag'); requests = [];
  await resolveFaceCheck({ ...deps, notifyDriver: async () => {} }, await mk(), 'PASSED', 'x');
  const row = await mk();
  await resolveFaceCheck(deps, row, 'FAILED', 'x'); // wins the claim and pushes
  await pause(); requests = []; await redis.send('DEL', 'admin-push:cooldown:face-flag');
  assert.equal(await resolveFaceCheck(deps, row, 'FAILED', 'x'), false, 'the claim is lost');
  await pause();
  assert.equal(expoRequests().length, 0, 'PASSED and a lost claim push nothing');
});

test('cooldown: face-flag goes out once a minute; other kinds are not held; Redis down sends anyway', async () => {
  const o = await admin('OWNER');
  await setup(o, ['face-flag', 'support-chat', 'sos']);
  const n = () => push.notifyAdmins('face-flag', note({ title: 'Face', url: '/admin/dashboard/drivers' }), noLater);
  assert.equal(await n(), 1);
  assert.equal(await n(), 0, 'inside the minute');
  assert.equal(await push.notifyAdmins('support-chat', note({ url: '/admin/dashboard/support' }), noLater), 1, 'other kinds have no clock');
  assert.equal(await push.notifyAdmins('sos', note(), noLater), 1);
  assert.equal(await push.notifyAdmins('sos', note(), noLater), 1, 'sos is not held');
  push.useAdminPushRedis(() => Promise.reject(new Error('redis down')));
  try { assert.equal(await n(), 1, 'Redis down: sent anyway'); } finally { push.useAdminPushRedis((...a) => redis.send(...a)); }
});

test('Expo PUSH_TOO_MANY_EXPERIENCE_IDS: no experience id set, nothing is turned off and each project is sent on its own; with it set, only the others go off', async () => {
  const run = async ({ envId, newestInSmaller }) => {
    const o = await admin('OWNER');
    const big = [await setup(o, ['sos']), tok()];
    const small = tok();
    await prisma.adminPushDevice.create({ data: { adminId: o.id, expoPushToken: small, platform: 'android', enabled: true } });
    // The newest-seen device is in the smaller group (or in the bigger one).
    const old = new Date(Date.now() - 5 * 86_400_000);
    await prisma.adminPushDevice.update({ where: { expoPushToken: newestInSmaller ? big[0] : small }, data: { lastSeenAt: old } });
    const details = { '@b/other': [small], '@a/admin': big };
    const before = globalThis.fetch;
    let first = true;
    globalThis.fetch = async (input, init) => {
      const url = String(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
      if (url.endsWith('/push/send')) {
        const body = JSON.parse(init.body);
        requests.push({ url, body, headers: init.headers });
        if (first) { first = false; return new Response(JSON.stringify({ errors: [{ code: 'PUSH_TOO_MANY_EXPERIENCE_IDS', message: 'x', details }] }), { status: 400 }); }
        return new Response(JSON.stringify({ data: body.map(() => ({ status: 'ok', id: randomUUID() })) }), { status: 200 });
      }
      return before(input, init);
    };
    if (envId) process.env.ADMIN_EXPO_EXPERIENCE_ID = envId;
    try {
      const n = await push.sendToAdminTokens([...big, small], { title: 't', body: 'b', url: '/admin/dashboard' }, noLater);
      const enabled = async (t) => (await prisma.adminPushDevice.findUnique({ where: { expoPushToken: t } }))?.enabled;
      return { n, sends: expoRequests().slice(1).map((r) => r.body.map((m) => m.to)), smallOn: await enabled(small), big0On: await enabled(big[0]), big };
    } finally { globalThis.fetch = before; requests = []; delete process.env.ADMIN_EXPO_EXPERIENCE_ID; }
  };
  // Env unset, the newest device in the smaller foreign group: nothing off, both groups sent.
  const unset = await run({ envId: null, newestInSmaller: true });
  assert.equal(unset.smallOn, true); assert.equal(unset.big0On, true);
  assert.equal(unset.n, 3);
  assert.deepEqual(unset.sends.map((x) => x.length).sort(), [1, 2], 'one request per project');
  assert.ok(unset.sends.every((g) => g.every((t) => unset.big.includes(t)) || (g.length === 1 && !unset.big.includes(g[0]))), 'projects are never mixed');
  // Env unset and one group's resend fails (400, then a throw): the other group is still sent, nothing throws.
  for (const failWith of ['400', 'throw']) {
    const o = await admin('OWNER');
    const big = [await setup(o, ['sos']), tok()];
    const small = tok();
    await prisma.adminPushDevice.create({ data: { adminId: o.id, expoPushToken: small, platform: 'android', enabled: true } });
    const details = { '@b/other': [small], '@a/admin': big };
    const before = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async (input, init) => {
      const url = String(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
      if (!url.endsWith('/push/send')) return before(input, init);
      const body = JSON.parse(init.body);
      calls += 1;
      if (calls === 1) return new Response(JSON.stringify({ errors: [{ code: 'PUSH_TOO_MANY_EXPERIENCE_IDS', message: 'x', details }] }), { status: 400 });
      if (body.some((m) => m.to === small)) { if (failWith === 'throw') throw new Error('network'); return new Response('{}', { status: 400 }); }
      return new Response(JSON.stringify({ data: body.map(() => ({ status: 'ok', id: randomUUID() })) }), { status: 200 });
    };
    try {
      const n = await push.sendToAdminTokens([...big, small], { title: 't', body: 'b', url: '/admin/dashboard' }, noLater);
      assert.equal(n, 2, `${failWith}: the good group is counted`);
      assert.ok(calls >= 3, `${failWith}: first, then a request per group (a throw is retried)`);
    } finally { globalThis.fetch = before; }
  }
  // Env set to the big group, the newest device in the smaller (foreign) one: the foreign one goes off, the rest sent once.
  const named = await run({ envId: '@a/admin', newestInSmaller: true });
  assert.equal(named.smallOn, false); assert.equal(named.big0On, true);
  assert.deepEqual(named.sends.map((x) => x.length), [2]);
  assert.equal(named.n, 2);
  // Env set to the smaller group (the admin app), the newest device in the bigger foreign one: the big one goes off.
  const smallIsAdmin = await run({ envId: '@b/other', newestInSmaller: false });
  assert.equal(smallIsAdmin.smallOn, true); assert.equal(smallIsAdmin.big0On, false);
  assert.deepEqual(smallIsAdmin.sends.map((x) => x.length), [1]);
  // Env set but matching no group: nothing off.
  const nomatch = await run({ envId: '@c/none', newestInSmaller: true });
  assert.equal(nomatch.smallOn, true); assert.equal(nomatch.big0On, true);
  assert.deepEqual(push.oddTokens({ errors: [{ code: 'PUSH_TOO_MANY_EXPERIENCE_IDS', details: { x: ['ExponentPushToken[cccccccc]'], y: ['ExponentPushToken[dddddddd]'] } }] }), []);
});

test('a token held by an inactive admin moves to the new admin; an active holder still gets 409', async () => {
  const holder = await admin('OWNER');
  const b = await admin('STAFF');
  const t = await setup(holder, ['sos']);
  assert.equal((await call('POST', '/admin/me/push-device', b.token, { expoPushToken: t, platform: 'android' })).body.code, 'TOKEN_IN_USE');
  await prisma.adminUser.update({ where: { id: holder.id }, data: { active: false } });
  assert.equal((await call('POST', '/admin/me/push-device', b.token, { expoPushToken: t, platform: 'android' })).status, 200);
  assert.equal((await prisma.adminPushDevice.findUnique({ where: { expoPushToken: t } })).adminId, b.id);
});

test('every admin:reset mode turns the admin\'s push phones off', () => {
  const s = src('scripts/admin-reset.mjs');
  assert.match(s, /\n  await prisma\.adminPushDevice\.updateMany\(\{ where: \{ adminId: admin\.id \}, data: \{ enabled: false \} \}\);/);
});

test('a deactivated admin\'s phones are turned off', async () => {
  const { adminClient } = require('../packages/db/dist/index.js');
  const a = await admin('STAFF');
  const t = await setup(a, ['sos']);
  await adminClient.deactivate(a.id);
  assert.equal((await prisma.adminPushDevice.findUnique({ where: { expoPushToken: t } })).enabled, false);
  const b = await admin('STAFF');
  const t2 = await setup(b, ['sos']);
  await adminClient.updatePassword(b.id, 'x');
  assert.equal((await prisma.adminPushDevice.findUnique({ where: { expoPushToken: t2 } })).enabled, false);
});

test('hook driver-papers: submit and resubmit go to the drivers page; a paper sent again goes to the papers page', () => {
  hookedIn('apps/api-gateway/src/http/driver-kyc.route.ts', 'driver-papers', '/admin/dashboard/drivers');
  hookedIn('apps/api-gateway/src/http/driver-papers.route.ts', 'driver-papers', '/admin/dashboard/driver-papers');
});

test('the watchdog does not wait for a push', () => {
  const s = src('scripts/watchdog.mjs');
  assert.match(s, /void push\.notifyAdmins\([^\n]*\.catch\(/);
  assert.ok(!/await Promise\.race\(\[push\.notifyAdmins/.test(s));
});

test('geo checks are recorded for the admin pages only: far, fake and mismatch send no push, and geo-far is no kind', async () => {
  await listen();
  const { recordGeoCheck } = require('../apps/api-gateway/dist/rides/geo-check.js');
  const u = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'DRIVER', name: 'G' } });
  made.users.push(u.id);
  const d = await prisma.driver.create({ data: { userId: u.id, kycStatus: 'APPROVED', vehicleModel: 'C', vehiclePlate: 'GP1' } });
  made.drivers.push(d.id);
  const rideId = randomUUID();
  const ride = { id: rideId, pickupLat: 6.6, pickupLng: 3.35 };
  await recordGeoCheck('arrive', ride, d.id, { lat: 6.7, lng: 3.35, accuracyM: 5 });
  await recordGeoCheck('start', ride, d.id, { lat: 6.6003, lng: 3.35, accuracyM: 5, mocked: true });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(expoRequests().length, 0);
  assert.deepEqual((await prisma.geoCheck.findMany({ where: { rideId }, orderBy: { createdAt: 'asc' } })).map((x) => x.result), ['far', 'fake']);
  assert.equal(push.isAdminPushKind('geo-far'), false);
  // An old setting row for the removed kind is ignored by the list.
  const o = await admin('OWNER');
  await prisma.adminNotificationSetting.create({ data: { adminId: o.id, kind: 'geo-far', on: true } });
  assert.ok(!(await call('GET', '/admin/me/notifications', o.token)).body.kinds.some((k) => k.kind === 'geo-far'));
  await prisma.geoCheck.deleteMany({ where: { rideId } });
  await prisma.driver.deleteMany({ where: { id: d.id } });
  await prisma.user.deleteMany({ where: { id: u.id } });
});

test('hook server-down: a health line crossed', async () => {
  await listen();
  const { sendAlerts } = require('../apps/api-gateway/dist/health/monitor.js');
  const sent = [];
  await sendAlerts(redis, [{ key: 'api-slow', title: 'x', body: 'y' }, { key: 'kafka-lag', title: 'x', body: 'y' }], async (t) => { sent.push(t); });
  await redis.send('DEL', 'health:alert:api-slow', 'health:alert:kafka-lag');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(sent.length, 2, 'Telegram path unchanged');
  assert.equal(expoRequests().length, 0, 'slow API and Kafka lag are not an outage');
  await sendAlerts(redis, [{ key: 'api-errors', title: 'x', body: 'y' }], async (t) => { sent.push(t); });
  await redis.send('DEL', 'health:alert:api-errors');
  assert.equal(sent.length, 3);
  isDashboard(await pushed(), /health$/);
});

test('hook server-down and daily-summary: the watchdog', () => {
  const s = src('scripts/watchdog.mjs');
  assert.ok((s.match(/adminPush\('server-down'/g) ?? []).length >= 5);
  assert.match(s, /adminPush\('daily-summary'[^\n]*'\/admin\/dashboard\/health'/);
  assert.match(s, /ADMIN_PUSH/);
});

test('hook event-found: the events worker, after asking', async () => {
  await listen();
  const W = require('../apps/api-gateway/dist/events/worker.js');
  const RUN = `t${randomUUID().slice(0, 8)}`;
  const ev = { sourceId: 'e1', kind: 'party', name: `Party ${RUN}`, startsAt: new Date(Date.now() + 3 * 86_400_000), venue: 'Hall', area: 'Lekki', lat: 6.44, lng: 3.47, priceNgn: 5000, soldOut: false, imageUrl: 'https://img.test/p.jpg', ticketUrl: `https://tickets.test/${RUN}/e1`, source: `${RUN}-s` };
  const site = { name: `${RUN}-s`, label: 's', async read() { return { events: [ev], complete: true }; }, async stillThere() { return null; } };
  const tell = { ask: async (row) => row.source.startsWith(RUN), note: async () => {} };
  const first = await W.runEventsWorker({ now: new Date(), sources: [site], tell });
  assert.equal(first.asked, 1);
  isDashboard(await pushed(), /feed$/);
  await prisma.eventListing.deleteMany({ where: { source: `${RUN}-s` } });
});

test('hook access-request: a new ask, not a repeat', async () => {
  await listen();
  const team = require('../apps/api-gateway/dist/http/admin-team.route.js');
  const staff = await admin('STAFF', { access: { feed: false } });
  const s = http.createServer((req, res) => { void team.handleAdminTeamRoute(req, res, { adminApiKey: 'k', jwtSecret: SECRET }, new URL(req.url, 'http://x')); });
  await new Promise((r) => s.listen(0, r));
  const ask = () => realFetch(`http://127.0.0.1:${s.address().port}/admin/access-requests`, { method: 'POST', headers: { authorization: `Bearer ${staff.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ area: 'feed', reason: 'need it' }) });
  assert.equal((await ask()).status, 201);
  isDashboard(await pushed(), /team$/);
  requests = [];
  assert.equal((await ask()).status, 200);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(expoRequests().length, 0);
  s.close();
  await prisma.adminAccessRequest.deleteMany({ where: { adminId: staff.id } });
});

test('hook new-device-signin: a staff login on a new device tells that admin only', async () => {
  await listen();
  const { sendAdminLogin } = require('../apps/api-gateway/dist/http/admin-auth.route.js');
  const staff = await admin('STAFF');
  const mine = await setup(staff, ['new-device-signin']);
  const req = { headers: { 'user-agent': 'Mozilla/5.0 (iPhone) Safari' }, socket: { remoteAddress: '127.0.0.1' } };
  const res = { statusCode: 0, setHeader() {}, writeHead() {}, end() {} };
  const row = await prisma.adminUser.findUnique({ where: { id: staff.id } });
  await sendAdminLogin(req, res, row, SECRET, `device-${randomUUID().slice(0, 12)}`);
  await until(() => sentTo().includes(mine));
  const m = expoRequests().flatMap((r) => r.body).find((x) => x.to === mine);
  assert.ok(m, 'own phone told');
  isDashboard(m, /account$/);
  assert.ok(!sentTo().includes(listener && (await prisma.adminPushDevice.findFirst({ where: { adminId: listener.id } })).expoPushToken), 'not the owner');
});
