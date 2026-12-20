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
const grants = require('../apps/api-gateway/dist/admin/access-requests.js');
const insights = require('../apps/api-gateway/dist/http/admin-insights.route.js');
const analytics = require('../apps/api-gateway/dist/http/admin-analytics.route.js');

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
    if (await insights.handleAdminInsightsRoute(rq, rs, deps, url)) return;
    if (url.pathname === '/admin/analytics/activity') return analytics.handleAdminUserActivityRoute(rq, rs, deps, url);
    if (url.pathname === '/admin/analytics/activity-feed') return analytics.handleAdminActivityFeedRoute(rq, rs, deps, url);
    rs.statusCode = 404; rs.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server.close();
  await prisma.adminActivity.deleteMany({ where: { adminId: { in: made.admins } } }).catch(() => {});
  await prisma.adminAccessRequest.deleteMany({ where: { adminId: { in: made.admins } } }).catch(() => {});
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
  // Trip recordings: everyone sees the list; listening is for owners and support as before, staff still not.
  const staffList = await call(staff, 'GET', '/admin/trip-recordings');
  assert.equal(staffList.status, 200);
  assert.equal(staffList.body.mayListen, false);
  assert.equal(staffList.body.bucket, null);
  assert.equal(await refused(staff, 'GET', '/admin/rides/abc/recordings'), true);
  assert.equal((await call(staff, 'GET', '/admin/rides/abc/recordings')).status, 403);
  assert.equal((await call(support, 'GET', '/admin/trip-recordings')).body.mayListen, true);
  assert.equal((await call(owner, 'GET', '/admin/trip-recordings')).body.mayListen, true);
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

test('the recordings list is seen by all; listening only once an owner switches it on', async () => {
  const staff = await admin('STAFF', MARKETPLACE);
  assert.equal(await refused(staff, 'GET', '/admin/trip-recordings'), false, 'the list is open');
  assert.equal(await refused(staff, 'GET', '/admin/rides/abc/recordings'), true);
  assert.equal((await call(staff, 'GET', '/admin/trip-recordings')).body.mayListen, false);
  assert.equal((await call(staff, 'GET', '/admin/rides/abc/recordings')).status, 403);
  await adminClient.setAccess(staff.id, { ...MARKETPLACE, 'trip-recordings': true });
  auth.forgetAdmin(staff.id);
  assert.equal(await refused(staff, 'GET', '/admin/rides/abc/recordings'), false);
  assert.equal((await call(staff, 'GET', '/admin/trip-recordings')).body.mayListen, true);
  assert.notEqual((await call(staff, 'GET', '/admin/rides/abc/recordings')).status, 403);
  // A support login an owner switched it off for still sees the list, and cannot listen.
  const support = await admin('SUPPORT', { 'trip-recordings': false });
  assert.equal(await refused(support, 'GET', '/admin/trip-recordings'), false);
  assert.equal(await refused(support, 'GET', '/admin/rides/abc/recordings'), true);
  const list = await call(support, 'GET', '/admin/trip-recordings');
  assert.equal(list.status, 200);
  assert.equal(list.body.mayListen, false);
  // The door answers 403 first in the gateway; the route behind it refuses as well.
  assert.notEqual((await call(support, 'GET', '/admin/rides/abc/recordings')).status, 200);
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

// Asking for access (Timi, 10 Dec 2026: "they should see the stuff but ask for permission, they send a request to us").
const ask = (a, area, reason = 'a rider complaint needs it', userId) => call(a, 'POST', '/admin/access-requests', { area, reason, ...(userId ? { userId } : {}) });
const decide = (owner, id, yes) => call(owner, 'POST', `/admin/team/access-requests/${id}/${yes ? 'approve' : 'deny'}`);
async function expire(a) {
  await prisma.adminAccessRequest.updateMany({ where: { adminId: a.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
  grants.forgetGrants(a.id);
}

test('Juwon asks for user details; an owner allows; open for the hour, then locked again', async () => {
  const owner = await admin('OWNER');
  const juwon = await admin('STAFF', JUWON);
  const asked = await ask(juwon, 'user-details');
  assert.equal(asked.status, 201);
  // A second tap is the same ask.
  assert.equal((await ask(juwon, 'user-details')).body.id, asked.body.id);
  assert.deepEqual((await call(juwon, 'GET', '/admin/me')).body.pending.map((p) => p.area), ['user-details']);
  assert.equal(await refused(juwon, 'GET', '/admin/users/abc'), true, 'still locked while waiting');
  const flags = await call(owner, 'GET', '/admin/team/flags');
  assert.ok(flags.body.accessRequests >= 1);
  const list = await call(owner, 'GET', '/admin/team/access-requests');
  assert.equal(list.body.requests.find((r) => r.id === asked.body.id).status, 'PENDING');

  assert.equal((await decide(owner, asked.body.id, true)).status, 200);
  assert.equal((await decide(owner, asked.body.id, true)).status, 409, 'decided once');
  assert.equal(await refused(juwon, 'GET', '/admin/users/abc'), false);
  assert.equal(await refused(juwon, 'GET', '/admin/desk/people/abc'), false);
  const users = await call(juwon, 'GET', '/admin/users?limit=5');
  assert.ok(users.body.items.every((u) => typeof u.id === 'string'), 'IDs back for the hour');
  const me = await call(juwon, 'GET', '/admin/me');
  assert.equal(me.body.access['user-details'], true);
  assert.equal(me.body.grants[0].area, 'user-details');
  assert.equal((await ask(juwon, 'user-details')).status, 409, 'nothing to ask while allowed');
  // Freeze and sign-out are still not his.
  assert.equal(await refused(juwon, 'POST', '/admin/users/abc/sign-out'), true);

  await expire(juwon);
  auth.forgetAdmin(juwon.id);
  assert.equal(await refused(juwon, 'GET', '/admin/users/abc'), true);
  assert.ok((await call(juwon, 'GET', '/admin/users?limit=5')).body.items.every((u) => u.id === null));
  const row = await prisma.adminActivity.findFirst({ where: { adminId: owner.id, kind: 'access-decision' } });
  assert.equal(row.detail.what, 'allowed');
});

test('Marketplace asks to freeze one person: that person, one action, once', async () => {
  const owner = await admin('OWNER');
  const market = await admin('STAFF', MARKETPLACE);
  assert.equal((await ask(market, 'user-actions')).status, 400, 'which person');
  const asked = await ask(market, 'user-actions', 'stolen phone, rider called us', 'person-1');
  await decide(owner, asked.body.id, true);
  assert.equal(await refused(market, 'POST', '/admin/users/person-2/withdrawals/freeze'), true, 'not another person');
  assert.equal(await refused(market, 'PUT', '/admin/users/person-1/withdrawals/freeze'), true, 'not a PUT');
  assert.equal(await refused(market, 'POST', '/admin/users/%E0/sign-out'), true, 'a broken id is refused, not a crash');
  assert.equal(await refused(market, 'POST', '/admin/users/person-1/withdrawals/freeze'), false, 'once');
  assert.equal(await refused(market, 'POST', '/admin/users/person-1/withdrawals/freeze'), true, 'not twice');
  assert.equal(await refused(market, 'POST', '/admin/users/person-1/sign-out'), true);
  const shown = (await call(owner, 'GET', '/admin/team/access-requests')).body.requests.find((r) => r.id === asked.body.id);
  assert.equal(shown.status, 'USED');
});

test('two requests at once cannot both use a one-use grant', async () => {
  const owner = await admin('OWNER');
  const market = await admin('STAFF', MARKETPLACE);
  const asked = await ask(market, 'user-actions', 'stolen phone, rider called us', 'person-9');
  await decide(owner, asked.body.id, true);
  const results = await Promise.all([1, 2, 3].map(() => refused(market, 'POST', '/admin/users/person-9/sign-out')));
  assert.equal(results.filter((r) => r === false).length, 1);
});

test('refused stays locked; only owners decide; owners do not ask; bad asks are refused', async () => {
  const owner = await admin('OWNER');
  const staff = await admin('STAFF', MARKETPLACE);
  const other = await admin('STAFF');
  const asked = await ask(staff, 'feed');
  assert.equal((await decide(other, asked.body.id, true)).status, 404, 'staff cannot decide');
  assert.equal((await decide(owner, asked.body.id, false)).status, 200);
  assert.equal(await refused(staff, 'GET', '/admin/feed'), true);
  assert.equal((await ask(owner, 'feed')).status, 409);
  assert.equal((await ask(staff, 'bogus')).status, 400);
  assert.equal((await ask(staff, 'stellar', 'no')).status, 400, 'say why');
  assert.equal((await ask(staff, 'users')).status, 409, 'has it already');
});

test('a support login allowed trip recordings and a one-use action gets through the door and the route', async () => {
  const owner = await admin('OWNER');
  const support = await admin('SUPPORT', { 'trip-recordings': false });
  assert.equal((await ask(support, 'trip-recordings')).status, 201, 'support may ask');
  const asked = (await call(owner, 'GET', '/admin/team/access-requests')).body.requests.find((r) => r.askedBy === 'Test SUPPORT' && r.area === 'trip-recordings');
  assert.equal(await refused(support, 'GET', '/admin/rides/abc/recordings'), true, 'not before the yes');
  await decide(owner, asked.id, true);
  assert.equal(await refused(support, 'GET', '/admin/rides/abc/recordings'), false);
  assert.equal((await call(support, 'GET', '/admin/trip-recordings')).body.mayListen, true);
  assert.notEqual((await call(support, 'GET', '/admin/rides/abc/recordings')).status, 403);

  const act = await ask(support, 'user-actions', 'rider says phone stolen', 'person-5');
  await decide(owner, act.body.id, true);
  // The same request object through the door, then the route's check: the grant is spent once and the route still runs.
  const request = req(support, 'POST', '/admin/users/person-5/sign-out');
  assert.equal(await auth.supportDeskRefuses(request, SECRET), false);
  const seen = await auth.verifyAdminAuth(request, deps);
  assert.ok(seen && seen.role === 'SUPPORT');
  assert.equal(await auth.supportDeskRefuses(req(support, 'POST', '/admin/users/person-5/sign-out'), SECRET), true, 'spent');
});

test('Marketplace (10 Dec): no Usage, Health, Activity or Alerts; the Studio and the downloads, phone numbers still owners only', async () => {
  const staff = await admin('STAFF');
  const support = await admin('SUPPORT');
  const owner = await admin('OWNER');
  const market = await admin('STAFF', { ...MARKETPLACE, 'usage-health': false, activity: false, alerts: false, studio: true, downloads: true });
  const pages = [['GET', '/admin/health'], ['GET', '/admin/health/sql'], ['GET', '/admin/usage/services'], ['GET', '/admin/analytics/app-activity'], ['GET', '/admin/alerts'], ['GET', '/admin/alerts/count'], ['POST', '/admin/alerts/abc/acknowledge']];
  for (const [m, p] of pages) {
    assert.equal(await refused(staff, m, p), false, `untouched staff keeps ${m} ${p}`);
    assert.equal(await refused(owner, m, p), false, `owner ${m} ${p}`);
    assert.equal(await refused(market, m, p), true, `marketplace ${m} ${p}`);
  }
  // Support as before: Activity on its desk, the rest refused.
  assert.equal(await refused(support, 'GET', '/admin/analytics/app-activity'), false);
  for (const p of ['/admin/health', '/admin/usage/services', '/admin/alerts/count']) assert.equal(await refused(support, 'GET', p), true, `support ${p}`);
  // Effective switches: untouched staff unchanged, owners everything.
  const d = access.effectiveAccess('STAFF', null);
  assert.equal(d.studio, false); assert.equal(d.downloads, false); assert.equal(d['usage-health'], true); assert.equal(d.activity, true); assert.equal(d.alerts, true);
  assert.ok(Object.values(access.effectiveAccess('OWNER', null)).every(Boolean));

  const day = 'from=2020-01-01&to=2020-01-01';
  // Untouched staff: still no Studio and no download, and the blocked download still flagged.
  assert.equal((await call(staff, 'GET', `/admin/insights/studio-dataset?${day}`)).status, 403);
  assert.equal((await call(staff, 'GET', `/admin/insights/studio?${day}`)).status, 403);
  assert.equal((await call(staff, 'GET', `/admin/insights/export?scope=fees&${day}`)).status, 403);
  // Written in the background: wait for it.
  let flags = [];
  for (let i = 0; i < 40 && flags.length === 0; i++) {
    flags = await prisma.adminActivity.findMany({ where: { adminId: staff.id, kind: 'export-blocked' } });
    if (flags.length === 0) await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(flags.length, 1);
  // Marketplace: the Studio and the downloads; with phone numbers refused.
  assert.equal((await call(market, 'GET', `/admin/insights/studio-dataset?${day}`)).status, 200);
  const file = await fetch(`${base}/admin/insights/export?scope=fees&${day}`, { headers: { authorization: `Bearer ${market.token}` } });
  assert.equal(file.status, 200);
  assert.match(String(file.headers.get('content-type')), /spreadsheetml/);
  await file.arrayBuffer();
  assert.equal((await call(market, 'GET', `/admin/insights/export?scope=fees&contacts=1&${day}`)).status, 403);
  // An owner as before.
  assert.equal((await call(owner, 'GET', `/admin/insights/studio-dataset?${day}`)).status, 200);
  // The older Activity routes the dashboard does not use: the same tick (adversary audit, 10 Dec).
  for (const p of ['/admin/analytics/activity-feed?limit=5', `/admin/analytics/activity?userId=${made.users[0]}`]) {
    assert.equal((await call(market, 'GET', p)).status, 403, `marketplace ${p}`);
    assert.equal((await call(staff, 'GET', p)).status, 200, `untouched staff ${p}`);
    assert.equal((await call(owner, 'GET', p)).status, 200, `owner ${p}`);
  }
});

test('Users → Drivers: four tabs by documents (none, waiting, verified, sent back), each with its count; search still applies', async () => {
  const staff = await admin('STAFF');
  const tag = `Papers${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const states = { none: 'PENDING', waiting: 'SUBMITTED', verified: 'APPROVED', sent_back: 'REJECTED' };
  const drivers = [];
  for (const [i, [papers, kycStatus]] of Object.entries(states).entries()) {
    // Two verified, one of each other kind: the counts must not all be 1.
    for (let n = 0; n < (papers === 'verified' ? 2 : 1); n++) {
      const user = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'DRIVER', name: `${tag} ${papers} ${n}`, phone: `+23481${String(Date.now() + i * 10 + n).slice(-8)}` } });
      made.users.push(user.id);
      drivers.push((await prisma.driver.create({ data: { userId: user.id, kycStatus } })).id);
    }
  }
  try {
    const all = await call(staff, 'GET', `/admin/users?role=driver&q=${tag}`);
    assert.equal(all.status, 200);
    assert.equal(all.body.total, 5);
    assert.deepEqual(all.body.papers, { none: 1, waiting: 1, verified: 2, sent_back: 1 });
    for (const [papers, kycStatus] of Object.entries(states)) {
      const one = await call(staff, 'GET', `/admin/users?role=driver&q=${tag}&papers=${papers}`);
      assert.equal(one.status, 200);
      assert.equal(one.body.total, papers === 'verified' ? 2 : 1, papers);
      assert.ok(one.body.items.every((u) => u.driverKycStatus === kycStatus), papers);
      assert.deepEqual(one.body.papers, all.body.papers, 'a tab keeps every count');
    }
    // An unknown tab is ignored; riders and everyone carry no driver counts and ignore the tab.
    assert.equal((await call(staff, 'GET', `/admin/users?role=driver&q=${tag}&papers=bogus`)).body.total, 5);
    const everyone = await call(staff, 'GET', `/admin/users?q=${tag}&papers=verified`);
    assert.equal(everyone.body.total, 5);
    assert.equal(everyone.body.papers, undefined);
    assert.equal((await call(staff, 'GET', `/admin/users?role=rider&q=${tag}`)).body.papers, undefined);
  } finally {
    await prisma.driver.deleteMany({ where: { id: { in: drivers } } });
  }
});
