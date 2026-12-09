/**
 * Per-admin switches (Timi, 9 Dec 2026): Juwon sees the Users list only (no
 * IDs, no person's page); Marketplace sees IDs and details but cannot freeze
 * or sign anyone out, and has no Feed, Blog or Stellar; trip recordings only
 * once an owner allows it. An admin no owner has touched keeps today's access.
 * Owners see each admin's last login and device; a new device is flagged.
 * Against the local Postgres.
 *
 *   npm run build
 *   node scripts/run-with-env.cjs node --test --test-force-exit test/admin-access.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { prisma, adminClient } = require('@wheleers/db');
const local = require('../apps/api-gateway/dist/auth/local.js');
const auth = require('../apps/api-gateway/dist/http/admin-auth.route.js');
const team = require('../apps/api-gateway/dist/http/admin-team.route.js');
const metrics = require('../apps/api-gateway/dist/http/admin-metrics.route.js');
const recordings = require('../apps/api-gateway/dist/http/trip-recording.route.js');
const access = require('../apps/api-gateway/dist/admin/access.js');

const SECRET = 'admin-access-test-secret-long-enough-for-jwt';
const deps = { jwtSecret: SECRET, adminApiKey: 'test-key' };
const recDeps = { ...deps, enabled: true, driverIds: [], storage: null };
const made = { admins: [], users: [] };
let server, base;

async function admin(role, accessSet, password) {
  const row = await adminClient.create({
    username: `t${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    passwordHash: password ? await local.hashPassword(password) : 'x',
    name: `Test ${role}`, role,
  });
  if (accessSet) await adminClient.setAccess(row.id, accessSet);
  made.admins.push(row.id);
  return { id: row.id, username: row.username, token: local.createLocalAccessToken(row.id, SECRET, 3600) };
}
const req = (a, method, path) => ({ method, url: path, headers: { authorization: `Bearer ${a.token}` } });
const refused = async (a, method, path) =>
  (await auth.supportDeskRefuses(req(a, method, path), SECRET)) || (await auth.adminAccessRefuses(req(a, method, path), SECRET));

async function call(a, method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(a ? { authorization: `Bearer ${a.token}` } : {}), 'content-type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* empty */ }
  return { status: res.status, body: json };
}

// Juwon: the Users list only. Marketplace: IDs and details, no actions, no Feed or Stellar.
const JUWON = { 'user-details': false, 'user-actions': false };
const MARKETPLACE = { 'user-actions': false, feed: false, stellar: false };

test.before(async () => {
  console.warn = () => {};
  const user = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'RIDER', name: 'Access Test Rider', phone: `+23480${Date.now().toString().slice(-8)}` } });
  made.users.push(user.id);
  server = http.createServer(async (rq, rs) => {
    const url = new URL(rq.url, 'http://x');
    if (url.pathname === '/admin/login') return auth.handleAdminLoginRoute(rq, rs, deps);
    if (url.pathname === '/admin/users') return metrics.handleAdminListUsersRoute(rq, rs, deps, url);
    if (await recordings.handleTripRecordingRoute(rq, rs, recDeps, url)) return;
    if (await team.handleAdminTeamRoute(rq, rs, deps, url)) return;
    rs.statusCode = 404; rs.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server.close();
  await prisma.adminActivity.deleteMany({ where: { adminId: { in: made.admins } } }).catch(() => {});
  await prisma.adminUser.deleteMany({ where: { id: { in: made.admins } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch(() => {});
  await prisma.$disconnect();
});

test('an admin no owner has touched keeps exactly today\'s access', async () => {
  const staff = await admin('STAFF');
  const support = await admin('SUPPORT');
  const owner = await admin('OWNER');
  for (const [m, p] of [['GET', '/admin/users'], ['GET', '/admin/users/abc'], ['POST', '/admin/users/abc/withdrawals/freeze'], ['POST', '/admin/users/abc/sign-out'], ['GET', '/admin/feed'], ['GET', '/admin/stellar'], ['GET', '/admin/fees/summary']]) {
    assert.equal(await refused(staff, m, p), false, `staff ${m} ${p}`);
    assert.equal(await refused(owner, m, p), false, `owner ${m} ${p}`);
  }
  for (const [m, p] of [['GET', '/admin/users'], ['GET', '/admin/users/abc'], ['GET', '/admin/feed'], ['GET', '/admin/stellar'], ['GET', '/admin/fees/summary']]) {
    assert.equal(await refused(support, m, p), true, `support ${m} ${p}`);
  }
  for (const [m, p] of [['GET', '/admin/trip-recordings'], ['GET', '/admin/desk/people'], ['GET', '/admin/support/conversations']]) {
    assert.equal(await refused(support, m, p), false, `support ${m} ${p}`);
  }
  // Trip recordings: owners and support as before; staff still not.
  assert.equal((await call(staff, 'GET', '/admin/trip-recordings')).status, 403);
  assert.equal((await call(support, 'GET', '/admin/trip-recordings')).status, 200);
  assert.equal((await call(owner, 'GET', '/admin/trip-recordings')).status, 200);
  // The users list keeps its IDs for staff.
  const list = await call(staff, 'GET', '/admin/users?limit=5');
  assert.equal(list.status, 200);
  assert.ok(list.body.items.length > 0 && list.body.items.every((u) => typeof u.id === 'string'));
});

test('Juwon: the Users list without IDs, no person\'s page, no actions', async () => {
  const juwon = await admin('STAFF', JUWON);
  assert.equal(await refused(juwon, 'GET', '/admin/users'), false);
  assert.equal(await refused(juwon, 'GET', '/admin/users/abc'), true);
  assert.equal(await refused(juwon, 'POST', '/admin/users/abc/withdrawals/freeze'), true);
  assert.equal(await refused(juwon, 'POST', '/admin/users/abc/withdrawals/unfreeze'), true);
  assert.equal(await refused(juwon, 'POST', '/admin/users/abc/sign-out'), true);
  assert.equal(await refused(juwon, 'GET', '/admin/feed'), false, 'Juwon keeps Feed');
  assert.equal(await refused(juwon, 'GET', '/admin/stellar'), false, 'Juwon keeps Stellar');
  // Nor a person's page by the support desk's look-up; the search list stays.
  assert.equal(await refused(juwon, 'GET', '/admin/desk/people/abc'), true);
  assert.equal(await refused(juwon, 'GET', '/admin/desk/people'), false);
  const list = await call(juwon, 'GET', '/admin/users?limit=5');
  assert.equal(list.status, 200);
  assert.ok(list.body.items.length > 0);
  for (const u of list.body.items) {
    assert.equal(u.id, null);
    assert.equal(u.driverId, null);
  }
  const me = await call(juwon, 'GET', '/admin/me');
  assert.equal(me.body.access.users, true);
  assert.equal(me.body.access['user-details'], false);
  assert.equal(me.body.access['user-actions'], false);
});

test('Marketplace: IDs and details, no freeze or sign-out, no Feed or Stellar', async () => {
  const market = await admin('STAFF', MARKETPLACE);
  assert.equal(await refused(market, 'GET', '/admin/users'), false);
  assert.equal(await refused(market, 'GET', '/admin/users/abc'), false);
  assert.equal(await refused(market, 'GET', '/admin/desk/people/abc'), false);
  assert.equal(await refused(market, 'POST', '/admin/users/abc/withdrawals/freeze'), true);
  assert.equal(await refused(market, 'POST', '/admin/users/abc/withdrawals/unfreeze'), true);
  assert.equal(await refused(market, 'POST', '/admin/users/abc/sign-out'), true);
  assert.equal(await refused(market, 'GET', '/admin/feed'), true);
  assert.equal(await refused(market, 'POST', '/admin/feed/approve'), true);
  assert.equal(await refused(market, 'GET', '/admin/stellar'), true);
  assert.equal(await refused(market, 'GET', '/admin/stellar/escrow'), true);
  const list = await call(market, 'GET', '/admin/users?limit=5');
  assert.ok(list.body.items.every((u) => typeof u.id === 'string'));
});

test('trip recordings only once an owner switches them on', async () => {
  const staff = await admin('STAFF', MARKETPLACE);
  assert.equal(await refused(staff, 'GET', '/admin/trip-recordings'), true);
  assert.equal(await refused(staff, 'GET', '/admin/rides/abc/recordings'), true);
  assert.equal((await call(staff, 'GET', '/admin/trip-recordings')).status, 403);
  await adminClient.setAccess(staff.id, { ...MARKETPLACE, 'trip-recordings': true });
  auth.forgetAdmin(staff.id);
  assert.equal(await refused(staff, 'GET', '/admin/trip-recordings'), false);
  assert.equal((await call(staff, 'GET', '/admin/trip-recordings')).status, 200);
  // A support login an owner switched it off for loses it too.
  const support = await admin('SUPPORT', { 'trip-recordings': false });
  assert.equal(await refused(support, 'GET', '/admin/trip-recordings'), true);
  // The door answers 403 first in the gateway; the route behind it refuses as well.
  assert.notEqual((await call(support, 'GET', '/admin/trip-recordings')).status, 200);
});

test('a support login given the Users list gets it, and nothing else new', async () => {
  const support = await admin('SUPPORT', { users: true });
  assert.equal(await refused(support, 'GET', '/admin/users'), false);
  assert.equal(await refused(support, 'GET', '/admin/users/abc'), true);
  assert.equal(await refused(support, 'GET', '/admin/fees/summary'), true);
  const list = await call(support, 'GET', '/admin/users?limit=5');
  assert.equal(list.status, 200);
  assert.ok(list.body.items.every((u) => u.id === null));
});

test('only owners set switches; owners cannot be switched; null puts a switch back', async () => {
  const owner = await admin('OWNER');
  const staff = await admin('STAFF');
  const other = await admin('OWNER');
  assert.equal((await call(staff, 'POST', `/admin/team/${staff.id}/access`, { access: { feed: true } })).status, 404);
  assert.equal((await call(owner, 'POST', `/admin/team/${staff.id}/access`, { access: { bogus: true } })).status, 400);
  assert.equal((await call(owner, 'POST', `/admin/team/${staff.id}/access`, { access: { feed: 'no' } })).status, 400);
  assert.equal((await call(owner, 'POST', `/admin/team/${other.id}/access`, { access: { feed: false } })).status, 409);
  const set = await call(owner, 'POST', `/admin/team/${staff.id}/access`, { access: JUWON });
  assert.equal(set.status, 200);
  assert.deepEqual(set.body.accessSet, JUWON);
  assert.equal(set.body.access['user-details'], false);
  // The change is seen at once by this process.
  assert.equal(await refused(staff, 'GET', '/admin/users/abc'), true);
  // PATCH is taken as well (a tool, not the browser).
  const back = await call(owner, 'PATCH', `/admin/team/${staff.id}/access`, { access: { 'user-details': null, 'user-actions': null } });
  assert.deepEqual(back.body.accessSet, {});
  assert.equal((await prisma.adminUser.findUnique({ where: { id: staff.id } })).access, null);
  assert.equal(await refused(staff, 'GET', '/admin/users/abc'), false);
  const row = await prisma.adminActivity.findFirst({ where: { adminId: owner.id, kind: 'access-change' } });
  assert.ok(row);
  const list = await call(owner, 'GET', '/admin/team');
  const shown = list.body.admins.find((a) => a.id === staff.id);
  assert.deepEqual(shown.accessSet, {});
  assert.equal(shown.access.feed, true);
});

test('logins record the device; a new device for a non-owner is flagged; owners see the last login', async () => {
  const owner = await admin('OWNER');
  const market = await admin('STAFF', MARKETPLACE, 'pw-market-123');
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const login = (deviceId, ua) => call(null, 'POST', '/admin/login', { username: market.username, password: 'pw-market-123', deviceId }, { 'user-agent': ua });
  const settle = () => new Promise((r) => setTimeout(r, 300));

  assert.equal((await login('dev-iphone-0001', iphone)).status, 200);
  await settle();
  assert.equal((await login('dev-iphone-0001', iphone)).status, 200);
  await settle();
  assert.equal((await login('dev-mac-000002', mac)).status, 200);
  await settle();
  // An old dashboard sends no device id: recorded, not flagged.
  assert.equal((await login(undefined, mac)).status, 200);
  await settle();

  const rows = await prisma.adminActivity.findMany({ where: { adminId: market.id, kind: 'login' }, orderBy: { createdAt: 'asc' } });
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => r.flagged), [true, false, true, false]);
  assert.equal(rows[0].detail.device, 'iPhone · Safari');
  assert.equal(rows[2].detail.device, 'Mac · Chrome');
  assert.equal(rows[0].detail.deviceId, 'dev-iphone-0001');
  assert.equal(rows[3].detail.deviceId, null);

  const list = await call(owner, 'GET', '/admin/team');
  const shown = list.body.admins.find((a) => a.id === market.id);
  assert.equal(shown.lastLogin.device, 'Mac · Chrome');
  assert.ok(shown.lastLogin.at);
});

test('device names', () => {
  assert.equal(access.deviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'), 'Windows · Edge');
  assert.equal(access.deviceLabel('Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36'), 'Android · Samsung Internet');
  assert.equal(access.deviceLabel(''), null);
  assert.equal(access.deviceLabel('curl/8.0'), 'Unknown device');
});
