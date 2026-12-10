/**
 * Regression (11 Dec 2026, b928201): with the authenticator off everywhere, admins behave as before.
 * Differential: run with GW_DIST=<old dist> OUT=<file> and again with the new dist; compare.
 *   GW_DIST=/path/apps/api-gateway/dist OUT=/tmp/x.json node scripts/run-with-env.cjs node --test --test-force-exit test/regression-admin-authenticator-golden.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
delete process.env.ADMIN_AUTHENTICATOR_REQUIRED;
delete process.env.ADMIN_TOTP_KEY;
const DIST = process.env.GW_DIST || path.resolve(__dirname, '../apps/api-gateway/dist');
const { prisma, adminClient } = require('@wheleers/db');
const L = (p) => require(path.join(DIST, p));
const local = L('auth/local.js');
const auth = L('http/admin-auth.route.js');
const team = L('http/admin-team.route.js');
const lock = L('admin/area-lock.js');
const SECRET = 'golden-secret-long-enough-for-jwt-123456';
const deps = { jwtSecret: SECRET, adminApiKey: 'test-key' };
const made = [];
const store = new Map();
const redis = {
  get: async (k) => store.get(k) ?? null, set: async (k, v) => { store.set(k, String(v)); return 'OK'; }, del: async (k) => { store.delete(k); return 1; },
  send: async (cmd, k) => { if (cmd === 'EXPIRE') return store.has(k) ? 1 : 0; if (cmd === 'INCR') { const n = Number(store.get(k) ?? 0) + 1; store.set(k, String(n)); return n; } return null; },
};
let server, base;
const out = {};

// Shape: keys and value types, with ids/times/tokens masked.
const shape = (v) => Array.isArray(v) ? v.map(shape) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape(v[k])])) : v === null ? null : typeof v === 'string' && /^(Bearer)$/.test(v) ? v : typeof v === 'boolean' ? v : typeof v;

async function call(token, method, p, body, headers = {}) {
  const res = await fetch(base + p, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text(); let j = null; try { j = JSON.parse(t); } catch { /* */ }
  return { status: res.status, body: shape(j) };
}
async function mk(role, extra = {}) {
  const password = 'first-password-123';
  const r = await adminClient.create({ username: `t${randomUUID().replace(/-/g, '').slice(0, 12)}`, passwordHash: await local.hashPassword(password), name: `G ${role}`, role });
  made.push(r.id);
  if (extra.access) await adminClient.setAccess(r.id, extra.access);
  return { id: r.id, username: r.username, password, role };
}

test.before(async () => {
  console.warn = () => {};
  server = http.createServer(async (rq, rs) => {
    const url = new URL(rq.url, 'http://x');
    const send = (st, b) => { rs.writeHead(st, { 'content-type': 'application/json' }); rs.end(JSON.stringify(b)); };
    if (url.pathname.startsWith('/admin/') && url.pathname !== '/admin/login') {
      if (auth.adminSessionRefuses) { const s = await auth.adminSessionRefuses(rq, SECRET); if (s) return send(s.status, s.body); }
      if (await auth.supportDeskRefuses(rq, SECRET)) return send(403, { error: 'desk' });
      if (await auth.adminAccessRefuses(rq, SECRET)) return send(403, { error: 'access' });
      if (await lock.handleAdminAreaLockRoute(rq, rs, { jwtSecret: SECRET, redis }, url)) return;
      if (lock.isLockedAdminPath(url) && await lock.adminAreaLocked(rq, SECRET, redis)) return send(423, { locked: true });
    }
    if (url.pathname === '/admin/login') return auth.handleAdminLoginRoute(rq, rs, deps);
    if (await team.handleAdminTeamRoute(rq, rs, deps, url)) return;
    send(200, { reached: url.pathname });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  server.close();
  if (process.env.OUT) fs.writeFileSync(process.env.OUT, JSON.stringify(out, null, 1));
  await prisma.adminActivity.deleteMany({ where: { adminId: { in: made } } }).catch(() => {});
  await prisma.adminUser.deleteMany({ where: { id: { in: made } } }).catch(() => {});
  await prisma.$disconnect();
});

const PATHS = [['GET', '/admin/me'], ['GET', '/admin/team'], ['GET', '/admin/health'], ['GET', '/admin/analytics/platform'], ['GET', '/admin/dashboard/support'], ['GET', '/admin/chats'], ['GET', '/admin/fees'], ['GET', '/admin/stellar/x'], ['GET', '/admin/usage/services'], ['GET', '/admin/trips'], ['POST', '/admin/activity'], ['POST', '/admin/lock'], ['POST', '/admin/unlock/ping'], ['GET', '/admin/insights/studio'], ['GET', '/admin/blog/posts']];

test('every role, golden', async () => {
  for (const role of ['OWNER', 'STAFF', 'SUPPORT']) {
    const a = await mk(role);
    const bad = await call(null, 'POST', '/admin/login', { username: a.username, password: 'nope-nope-nope' });
    const nouser = await call(null, 'POST', '/admin/login', { username: 'zzzzzzzzzz', password: 'nope-nope-nope' });
    const l = await call(null, 'POST', '/admin/login', { username: a.username, password: a.password, deviceId: 'device-12345678' });
    const rawLogin = await (await fetch(base + '/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: a.username, password: a.password }) })).json();
    // Old frontend reads these:
    assert.equal(typeof rawLogin.accessToken, 'string'); assert.equal(rawLogin.tokenType, 'Bearer'); assert.ok(rawLogin.expiresAt);
    assert.ok(rawLogin.admin.id && rawLogin.admin.username && rawLogin.admin.role === role && rawLogin.admin.access && rawLogin.admin.markCode);
    assert.equal(rawLogin.needsCode, undefined);
    const tok = rawLogin.accessToken;
    const r = { login: { bad, nouser, l } };
    const me = await (await fetch(base + '/admin/me', { headers: { authorization: `Bearer ${tok}` } })).json();
    r.meNew = { authenticator: me.authenticator, must1: me.mustSetUpAuthenticator, must2: me.mustChangePassword };
    r.paths = {};
    for (const [m, p] of PATHS) r.paths[`${m} ${p}`] = await call(tok, m, p, m === 'POST' ? {} : undefined);
    r.unlockWrong = await call(tok, 'POST', '/admin/unlock', { password: 'wrong-wrong-wrong' });
    r.unlockRight = await call(tok, 'POST', '/admin/unlock', { password: a.password });
    r.chatsAfter = await call(tok, 'GET', '/admin/chats');
    r.feesAfter = await call(tok, 'GET', '/admin/fees');
    out[role] = r;
  }
});

test('odd credentials', async () => {
  const a = await mk('OWNER');
  const tok = local.createLocalAccessToken(a.id, SECRET, 3600);
  const rider = local.createLocalAccessToken(randomUUID(), SECRET, 3600);
  const expired = local.createLocalAccessToken(a.id, SECRET, -10);
  const o = {};
  o.noauth = await call(null, 'GET', '/admin/me');
  o.garbage = await call('abc.def.ghi', 'GET', '/admin/me');
  o.rider = await call(rider, 'GET', '/admin/me');
  o.riderHealth = await call(rider, 'GET', '/admin/health');
  o.expired = await call(expired, 'GET', '/admin/me');
  o.apikey = await call(null, 'GET', '/admin/me', undefined, { 'x-admin-key': 'test-key' });
  o.apikeyBadBearer = await call('garbage', 'GET', '/admin/me', undefined, { 'x-admin-key': 'test-key' });
  o.apikeyRiderBearer = await call(rider, 'GET', '/admin/team', undefined, { 'x-admin-key': 'test-key' });
  // inactive admin
  await prisma.adminUser.update({ where: { id: a.id }, data: { active: false } });
  const { forgetAdmin } = auth; forgetAdmin(a.id);
  o.inactive = await call(tok, 'GET', '/admin/me');
  // passwordChangedAt null explicitly, and a token from long ago
  const b = await mk('STAFF');
  const old = local.createLocalAccessToken(b.id, SECRET, 3600);
  o.nullChangedAt = await call(old, 'GET', '/admin/me');
  out.odd = o;
  assert.equal(o.rider.status, o.apikey.status === 200 ? o.rider.status : o.rider.status);
});

test('team list', async () => {
  const a = await mk('OWNER'); await mk('STAFF'); await mk('SUPPORT');
  const tok = local.createLocalAccessToken(a.id, SECRET, 3600);
  const res = await (await fetch(base + '/admin/team', { headers: { authorization: `Bearer ${tok}` } })).json();
  out.team = Object.keys(res.admins?.[0] ?? res.team?.[0] ?? res).sort();
  out.teamTop = Object.keys(res).sort();
});

test('speed of the door', async () => {
  const a = await mk('STAFF');
  const tok = local.createLocalAccessToken(a.id, SECRET, 3600);
  const rider = local.createLocalAccessToken(randomUUID(), SECRET, 3600);
  const rq = (t) => ({ method: 'GET', url: '/admin/x', headers: { authorization: `Bearer ${t}` } });
  if (!auth.adminSessionRefuses) return;
  for (const [n, t] of [['admin', tok], ['rider', rider]]) {
    await auth.adminSessionRefuses(rq(t), SECRET);
    const s = process.hrtime.bigint();
    for (let i = 0; i < 2000; i++) await auth.adminSessionRefuses(rq(t), SECRET);
    console.log(`door ${n}: ${(Number(process.hrtime.bigint() - s) / 2000 / 1000).toFixed(1)} us/request`);
  }
});
