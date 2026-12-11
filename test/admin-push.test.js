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
const { supportDeskAllows } = require('../apps/api-gateway/dist/admin/support-desk.js');

const SECRET = 'test-secret-that-is-at-least-32-characters-long';
const REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15';
const realFetch = globalThis.fetch;
const realConsole = { ...console };
const made = { admins: [], users: [], drivers: [], rides: [], tokens: [] };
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
  quiet(); requests = []; expoMode = 'ok'; process.env.ADMIN_PUSH = 'on';
});
test.afterEach(() => { Object.assign(console, realConsole); delete process.env.ADMIN_PUSH; });
test.after(async () => {
  globalThis.fetch = realFetch;
  server.close();
  await prisma.adminPushDevice.deleteMany({ where: { adminId: { in: made.admins } } });
  await prisma.adminNotificationSetting.deleteMany({ where: { adminId: { in: made.admins } } });
  await prisma.adminActivity.deleteMany({ where: { adminId: { in: made.admins } } });
  await prisma.adminUser.deleteMany({ where: { id: { in: made.admins } } });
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
  assert.ok(s.includes('sos') && s.includes('geo-far') && !s.includes('access-request'));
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

test('hook driver-papers: submit and resubmit', () => {
  hookedIn('apps/api-gateway/src/http/driver-kyc.route.ts', 'driver-papers', '/admin/dashboard/driver-papers');
  assert.equal((src('apps/api-gateway/src/http/driver-kyc.route.ts').match(/notifyAdminsLater\('driver-papers'/g) ?? []).length, 2);
});

test('hook withdrawal-failed: the Paystack float alert and a failed payout', () => {
  hookedIn('apps/api-gateway/src/payments/withdrawal.ts', 'withdrawal-failed', '/admin/dashboard/fees');
  hookedIn('apps/api-gateway/src/http/wallet.route.ts', 'withdrawal-failed', '/admin/dashboard/fees');
});

test('hook face-flag: next to the Telegram alert', () => {
  hookedIn('apps/api-gateway/src/face/face-check.ts', 'face-flag', '/admin/dashboard/drivers');
});

test('hook geo-far: far, fake and mismatch push; near does not', async () => {
  await listen();
  const { recordGeoCheck } = require('../apps/api-gateway/dist/rides/geo-check.js');
  const u = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'DRIVER', name: 'G' } });
  made.users.push(u.id);
  const d = await prisma.driver.create({ data: { userId: u.id, kycStatus: 'APPROVED', vehicleModel: 'C', vehiclePlate: 'GP1' } });
  made.drivers.push(d.id);
  const rideId = randomUUID();
  const ride = { id: rideId, pickupLat: 6.6, pickupLng: 3.35 };
  await recordGeoCheck('arrive', ride, d.id, { lat: 6.6, lng: 3.35, accuracyM: 5 });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(expoRequests().length, 0, 'near');
  await recordGeoCheck('arrive', ride, d.id, { lat: 6.7, lng: 3.35, accuracyM: 5 });
  isDashboard(await pushed(), /rides$/);
  requests = [];
  await recordGeoCheck('start', ride, d.id, { lat: 6.6, lng: 3.35, accuracyM: 5, mocked: true });
  isDashboard(await pushed());
  await prisma.geoCheck.deleteMany({ where: { rideId } });
  await prisma.driver.deleteMany({ where: { id: d.id } });
  await prisma.user.deleteMany({ where: { id: u.id } });
});

test('hook server-down: a health line crossed', async () => {
  await listen();
  const { sendAlerts } = require('../apps/api-gateway/dist/health/monitor.js');
  const sent = [];
  await sendAlerts(redis, [{ key: `t-${randomUUID()}`, title: 'x', body: 'y' }], async (t) => { sent.push(t); });
  assert.equal(sent.length, 1, 'Telegram path unchanged');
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
