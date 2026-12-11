/**
 * The authenticator app for admin sign-in, the locked pages, and passwords (Timi, 11 Dec 2026).
 * Against the local Postgres.
 *
 *   npm run build
 *   node scripts/run-with-env.cjs node --test --test-force-exit test/admin-authenticator.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');

process.env.ADMIN_TOTP_KEY = randomBytes(32).toString('hex');
delete process.env.ADMIN_AUTHENTICATOR_REQUIRED;

const { prisma, adminClient } = require('@wheleers/db');
const local = require('../apps/api-gateway/dist/auth/local.js');
const auth = require('../apps/api-gateway/dist/http/admin-auth.route.js');
const authr = require('../apps/api-gateway/dist/http/admin-authenticator.route.js');
const team = require('../apps/api-gateway/dist/http/admin-team.route.js');
const lock = require('../apps/api-gateway/dist/admin/area-lock.js');
const totp = require('../apps/api-gateway/dist/admin/authenticator.js');

const SECRET = 'admin-authenticator-test-secret-long-enough-for-jwt';
const deps = { jwtSecret: SECRET, adminApiKey: 'test-key' };
const made = [];
let server, base;

// Area lock's Redis, in memory.
const store = new Map();
const redis = {
  get: async (k) => store.get(k) ?? null,
  set: async (k, v) => { store.set(k, String(v)); return 'OK'; },
  del: async (k) => { store.delete(k); return 1; },
  send: async (cmd, k, ...rest) => {
    // takeTry's script: INCR with a 15-minute end (the end is not kept here).
    if (cmd === 'EVAL') { const key = rest[1]; const n = Number(store.get(key) ?? 0) + 1; store.set(key, String(n)); return n; }
    if (cmd === 'SET') { if (rest.includes('NX') && store.has(k)) return null; store.set(k, String(rest[0])); return 'OK'; }
    if (cmd === 'EXPIRE') return store.has(k) ? 1 : 0;
    if (cmd === 'INCR') { const n = Number(store.get(k) ?? 0) + 1; store.set(k, String(n)); return n; }
    return null;
  },
};

async function admin(role = 'STAFF', password = 'first-password-123') {
  const row = await adminClient.create({
    username: `t${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    passwordHash: await local.hashPassword(password),
    name: `Auth ${role}`, role,
  });
  made.push(row.id);
  return { id: row.id, username: row.username, password };
}

async function call(token, method, p, body) {
  const res = await fetch(base + p, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* empty */ }
  return { status: res.status, body: json };
}

const login = (a, password = a.password) => call(null, 'POST', '/admin/login', { username: a.username, password });
const codeFor = (secretText, offset = 0) => totp.totpCode(totp.base32Decode(secretText), totp.currentStep() + offset);
// A code is taken once per 30-second step: let the next check use this step again.
const freeStep = (id) => prisma.adminUser.update({ where: { id }, data: { totpLastStep: totp.currentStep() - 5 } });

async function setUp(a) {
  const token = (await login(a)).body.accessToken;
  const start = await call(token, 'POST', '/admin/me/authenticator/start', { current: a.password });
  assert.equal(start.status, 200);
  const done = await call(token, 'POST', '/admin/me/authenticator/confirm', { code: codeFor(start.body.secret) });
  assert.equal(done.status, 200);
  await freeStep(a.id);
  return { secret: start.body.secret, backupCodes: done.body.backupCodes, token: done.body.accessToken };
}

test.before(async () => {
  console.warn = () => {};
  server = http.createServer(async (rq, rs) => {
    const url = new URL(rq.url, 'http://x');
    // The doors in index.ts's order: the session door first.
    if (url.pathname.startsWith('/admin/') && url.pathname !== '/admin/login') {
      const refused = await auth.adminSessionRefuses(rq, SECRET);
      if (refused) { rs.writeHead(refused.status, { 'content-type': 'application/json' }); return rs.end(JSON.stringify(refused.body)); }
    }
    if (await lock.handleAdminAreaLockRoute(rq, rs, { jwtSecret: SECRET, redis }, url)) return;
    if (await authr.handleAdminAuthenticatorRoute(rq, rs, { jwtSecret: SECRET, redis }, url)) return;
    if (url.pathname === '/admin/login') return auth.handleAdminLoginRoute(rq, rs, deps);
    if (await team.handleAdminTeamRoute(rq, rs, deps, url)) return;
    rs.statusCode = 404; rs.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

// Each test its own Redis counts (the per-address limits would add up across tests).
test.beforeEach(() => store.clear());

test.after(async () => {
  server.close();
  delete process.env.ADMIN_AUTHENTICATOR_REQUIRED;
  await prisma.adminActivity.deleteMany({ where: { adminId: { in: made } } }).catch(() => {});
  await prisma.adminPushDevice.deleteMany({ where: { adminId: { in: made } } }).catch(() => {});
  await prisma.adminUser.deleteMany({ where: { id: { in: made } } }).catch(() => {});
  await prisma.$disconnect();
});

test('codes match the RFC 6238 test values, so any authenticator app agrees', () => {
  const secret = Buffer.from('12345678901234567890');
  for (const [t, code] of [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']]) {
    assert.equal(totp.totpCode(secret, Math.floor(t / 30), 8), code, `T=${t}`);
  }
  assert.deepEqual(totp.base32Decode(totp.base32Encode(secret)), secret);
  assert.equal(totp.base32Encode(Buffer.from('12345678901234567890')), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  // Now, one step before and one after; two away no.
  const s = randomBytes(20);
  const now = Date.now();
  const step = totp.currentStep(now);
  for (const off of [-1, 0, 1]) assert.equal(totp.matchStep(s, totp.totpCode(s, step + off), now), step + off);
  assert.equal(totp.matchStep(s, totp.totpCode(s, step + 2), now), null);
  assert.equal(totp.matchStep(s, '12345', now), null);
  // The secret at rest: encrypted, unreadable with another key, refused without one.
  const stored = totp.encryptSecret(s);
  assert.ok(!stored.includes(totp.base32Encode(s)));
  assert.deepEqual(totp.decryptSecret(stored), s);
  const key = process.env.ADMIN_TOTP_KEY;
  process.env.ADMIN_TOTP_KEY = randomBytes(32).toString('hex');
  assert.equal(totp.decryptSecret(stored), null);
  delete process.env.ADMIN_TOTP_KEY;
  assert.equal(totp.authenticatorReady(), false);
  process.env.ADMIN_TOTP_KEY = key;
  assert.match(totp.otpauthUrl('ada', s), /^otpauth:\/\/totp\/Wheelers%3Aada\?secret=[A-Z2-7]+&issuer=Wheelers&algorithm=SHA1&digits=6&period=30$/);
});

test('without the app, sign-in is exactly as before; with the switch off nothing is asked', async () => {
  const a = await admin();
  const r = await login(a);
  assert.equal(r.status, 200);
  assert.ok(r.body.accessToken);
  assert.equal(r.body.needsCode, undefined);
  assert.equal(r.body.admin.authenticator, false);
  assert.equal(r.body.admin.mustSetUpAuthenticator, false);
  assert.equal(r.body.admin.mustChangePassword, false);
  const me = await call(r.body.accessToken, 'GET', '/admin/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.authenticator, false);
  assert.equal((await login(a, 'wrong-password')).status, 401);
});

test('setup: QR and secret, a wrong code refused, the right one turns it on with ten backup codes', async () => {
  const a = await admin();
  const token = (await login(a)).body.accessToken;
  // The password again first: a login taken from a browser alone cannot put its own app on.
  assert.equal((await call(token, 'POST', '/admin/me/authenticator/start')).status, 403, 'no password');
  assert.equal((await call(token, 'POST', '/admin/me/authenticator/start', { current: 'not-the-password-1' })).status, 403, 'wrong password');
  assert.equal((await prisma.adminUser.findUnique({ where: { id: a.id } })).totpPending, null, 'nothing made without it');
  const start = await call(token, 'POST', '/admin/me/authenticator/start', { current: a.password });
  assert.equal(start.status, 200);
  assert.match(start.body.qrSvg, /^<svg/);
  assert.match(start.body.secret, /^[A-Z2-7 ]+$/);
  const row = await prisma.adminUser.findUnique({ where: { id: a.id } });
  assert.ok(row.totpPending && !row.totpPending.includes(start.body.secret.replace(/ /g, '')), 'kept encrypted');
  assert.equal(row.totpEnabledAt, null, 'not on until a code');
  assert.equal((await call(token, 'POST', '/admin/me/authenticator/confirm', { code: '000000' === codeFor(start.body.secret) ? '111111' : '000000' })).status, 403);
  // Logins made before it are older than it by at least a second.
  await new Promise((r) => setTimeout(r, 1100));
  const done = await call(token, 'POST', '/admin/me/authenticator/confirm', { code: codeFor(start.body.secret) });
  assert.equal(done.status, 200);
  assert.ok(done.body.accessToken, 'a new login for this browser');
  assert.equal((await call(token, 'GET', '/admin/me')).status, 401, 'every login from before the app is signed out');
  assert.equal(done.body.backupCodes.length, 10);
  assert.ok(done.body.backupCodes.every((c) => /^[a-z2-9]{4}-[a-z2-9]{4}$/.test(c)));
  const on = await prisma.adminUser.findUnique({ where: { id: a.id } });
  assert.ok(on.totpEnabledAt);
  assert.equal(on.totpPending, null);
  assert.ok(on.totpBackupCodes.every((h) => /^[0-9a-f]{64}$/.test(h)), 'backup codes hashed');
  assert.equal((await call(done.body.accessToken, 'POST', '/admin/me/authenticator/start', { current: a.password })).status, 409, 'once on, no new secret');
  assert.equal((await call(done.body.accessToken, 'GET', '/admin/me')).body.authenticator, true);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await prisma.adminActivity.findMany({ where: { adminId: a.id, kind: 'authenticator-on', flagged: true } })).length, 1, 'flagged on Activity');
  // Without the key nobody can set up.
  const b = await admin();
  const key = process.env.ADMIN_TOTP_KEY;
  delete process.env.ADMIN_TOTP_KEY;
  assert.equal((await call((await login(b)).body.accessToken, 'POST', '/admin/me/authenticator/start', { current: b.password })).status, 503);
  process.env.ADMIN_TOTP_KEY = key;
});

test('sign-in: password, then the code; a code once; backup codes once; five wrong and a wait', async () => {
  const a = await admin();
  const { secret, backupCodes } = await setUp(a);
  const first = await login(a);
  assert.equal(first.status, 200);
  assert.equal(first.body.needsCode, true);
  assert.equal(first.body.accessToken, undefined, 'no login from the password alone');
  const ticket = first.body.ticket;

  const code = codeFor(secret);
  const wrong = await call(null, 'POST', '/admin/login/code', { ticket, code: code === '000000' ? '111111' : '000000' });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.triesLeft, 4);
  const ok = await call(null, 'POST', '/admin/login/code', { ticket, code });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.accessToken);
  assert.equal(ok.body.admin.authenticator, true);
  const again = await call(null, 'POST', '/admin/login/code', { ticket, code });
  assert.equal(again.status, 403);
  assert.equal(again.body.code, 'CODE_USED');

  // A bad or tampered ticket.
  assert.equal((await call(null, 'POST', '/admin/login/code', { ticket: ticket.slice(0, -2) + 'xx', code })).status, 401);
  assert.equal((await call(null, 'POST', '/admin/login/code', { ticket: totp.signTicket(a.id, SECRET, Date.now() - 6 * 60_000), code })).status, 401, 'over 5 minutes');
  assert.equal((await call(null, 'POST', '/admin/login/code', { ticket: totp.signTicket(a.id, 'another-secret-another-secret-123456'), code })).status, 401);

  // A backup code: once, and flagged.
  const backup = await call(null, 'POST', '/admin/login/code', { ticket, code: backupCodes[0].toUpperCase() });
  assert.equal(backup.status, 200);
  assert.equal((await call(null, 'POST', '/admin/login/code', { ticket, code: backupCodes[0] })).body.code, 'WRONG_CODE');
  await new Promise((r) => setTimeout(r, 200));
  assert.ok((await prisma.adminActivity.findMany({ where: { adminId: a.id, kind: 'login', flagged: true } })).length >= 1);

  // Five wrong in a row: even the right code waits.
  await freeStep(a.id);
  let last;
  for (let i = 0; i < 4; i++) last = await call(null, 'POST', '/admin/login/code', { ticket, code: '999999' === codeFor(secret) ? '888888' : '999999' });
  assert.equal(last.status, 429, 'with the one wrong above, five');
  const blocked = await call(null, 'POST', '/admin/login/code', { ticket, code: codeFor(secret) });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.code, 'TOO_MANY_TRIES');
});

test('locked pages: the code, not the password, once the app is on; the password as before without it', async () => {
  const a = await admin();
  const plain = (await login(a)).body.accessToken;
  assert.equal((await call(plain, 'POST', '/admin/unlock', { password: a.password })).status, 200, 'no app: the password');
  const { secret } = await setUp(a);
  const t = await login(a);
  const token = (await call(null, 'POST', '/admin/login/code', { ticket: t.body.ticket, code: codeFor(secret) })).body.accessToken;
  await freeStep(a.id);
  const withPassword = await call(token, 'POST', '/admin/unlock', { password: a.password });
  assert.equal(withPassword.status, 400);
  assert.equal(withPassword.body.needsCode, true);
  assert.equal((await call(token, 'POST', '/admin/unlock', { code: '123456' === codeFor(secret) ? '654321' : '123456' })).status, 403);
  const open = await call(token, 'POST', '/admin/unlock', { code: codeFor(secret) });
  assert.equal(open.status, 200);
  assert.equal(open.body.unlockedForSeconds, 300);
});

test('change password: current and code; every other login signed out, this browser kept', async () => {
  const a = await admin();
  const { secret } = await setUp(a);
  const t = await login(a);
  const token = (await call(null, 'POST', '/admin/login/code', { ticket: t.body.ticket, code: codeFor(secret) })).body.accessToken;
  await freeStep(a.id);
  const phone = `ExponentPushToken[${randomUUID().replace(/-/g, '')}]`;
  await prisma.adminPushDevice.create({ data: { adminId: a.id, expoPushToken: phone, platform: 'ios' } });
  assert.equal((await call(token, 'POST', '/admin/me/password', { current: 'nope-nope-nope', next: 'a-brand-new-password', code: codeFor(secret) })).status, 403);
  assert.equal((await call(token, 'POST', '/admin/me/password', { current: a.password, next: 'short', code: codeFor(secret) })).status, 400);
  assert.equal((await call(token, 'POST', '/admin/me/password', { current: a.password, next: 'a-brand-new-password' })).status, 400, 'the code too');
  // Logins made before the change are older than it by at least a second.
  await new Promise((r) => setTimeout(r, 1100));
  const changed = await call(token, 'POST', '/admin/me/password', { current: a.password, next: 'a-brand-new-password', code: codeFor(secret) });
  assert.equal(changed.status, 200);
  assert.equal((await prisma.adminPushDevice.findUnique({ where: { expoPushToken: phone } })).enabled, false, 'a password change turns the push phones off');
  const old = await call(token, 'GET', '/admin/me');
  assert.equal(old.status, 401);
  assert.equal(old.body.code, 'SIGNED_OUT');
  assert.equal((await call(changed.body.accessToken, 'GET', '/admin/me')).status, 200);
  assert.equal((await login(a)).status, 401, 'old password gone');
  assert.equal((await login(a, 'a-brand-new-password')).body.needsCode, true);

  // The current password: five wrong, then even the right one waits.
  const b = await admin();
  const bt = (await login(b)).body.accessToken;
  for (let i = 0; i < 5; i++) assert.equal((await call(bt, 'POST', '/admin/me/password', { current: `wrong-guess-${i}-xx`, next: 'b-brand-new-password' })).status, 403);
  const waits = await call(bt, 'POST', '/admin/me/password', { current: b.password, next: 'b-brand-new-password' });
  assert.equal(waits.status, 429);
  assert.equal((await call(bt, 'POST', '/admin/me/authenticator/start', { current: b.password })).status, 429, 'setup shares the count');
});

test('forgot password: the app code is the proof; unknown names and no app get one answer', async () => {
  const a = await admin();
  const { secret } = await setUp(a);
  const none = await admin();
  const wrongName = await call(null, 'POST', '/admin/password/forgot', { username: 'nobody-here-xyz', code: '123456', next: 'another-long-password' });
  const noApp = await call(null, 'POST', '/admin/password/forgot', { username: none.username, code: '123456', next: 'another-long-password' });
  const badCode = await call(null, 'POST', '/admin/password/forgot', { username: a.username, code: '123456' === codeFor(secret) ? '654321' : '123456', next: 'another-long-password' });
  assert.equal(wrongName.status, 403);
  assert.deepEqual(noApp.body, wrongName.body);
  assert.deepEqual(badCode.body, wrongName.body, 'a wrong code: the same answer, no tries left shown');
  assert.equal((await prisma.adminUser.findUnique({ where: { id: a.id } })).totpFails, 0, 'never the sign-in count');
  // A weak password is refused before any name is looked up: same answer for every name.
  assert.deepEqual((await call(null, 'POST', '/admin/password/forgot', { username: 'nobody-here-xyz', code: '123456', next: 'short' })).body,
    (await call(null, 'POST', '/admin/password/forgot', { username: a.username, code: '123456', next: 'short' })).body);
  assert.equal((await call(null, 'POST', '/admin/password/forgot', { username: a.username, code: codeFor(secret), next: a.username + '-pw-long' })).status, 400, 'no username in it');
  const reset = await call(null, 'POST', '/admin/password/forgot', { username: a.username, code: codeFor(secret), next: 'forgot-it-new-password' });
  assert.equal(reset.status, 200);
  assert.equal((await login(a)).status, 401);
  assert.equal((await login(a, 'forgot-it-new-password')).body.needsCode, true);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await prisma.adminActivity.findMany({ where: { adminId: a.id, kind: 'password-reset', flagged: true } })).length, 1);

  // Five tries a name in 15 minutes (then even the right code waits); sign-in is untouched.
  store.clear();
  await freeStep(a.id);
  for (let i = 0; i < 5; i++) await call(null, 'POST', '/admin/password/forgot', { username: a.username, code: '000000' === codeFor(secret) ? '111111' : '000000', next: 'forgot-it-again-password' });
  const capped = await call(null, 'POST', '/admin/password/forgot', { username: a.username, code: codeFor(secret), next: 'forgot-it-again-password' });
  assert.equal(capped.status, 429);
  const stillIn = await login(a, 'forgot-it-new-password');
  assert.equal((await call(null, 'POST', '/admin/login/code', { ticket: stillIn.body.ticket, code: codeFor(secret) })).status, 200, 'sign-in not locked by forgot guesses');
  // Ten tries an address, whatever the names.
  store.clear();
  for (let i = 0; i < 10; i++) await call(null, 'POST', '/admin/password/forgot', { username: `nobody-${i}-xyz`, code: '123456', next: 'another-long-password' });
  assert.equal((await call(null, 'POST', '/admin/password/forgot', { username: 'nobody-new-xyz', code: '123456', next: 'another-long-password' })).status, 429);
  // Redis down: refused, never let through.
  const send = redis.send;
  redis.send = async () => { throw new Error('down'); };
  try {
    assert.equal((await call(null, 'POST', '/admin/password/forgot', { username: a.username, code: '123456', next: 'another-long-password' })).status, 503);
  } finally { redis.send = send; }
});

test('required (ADMIN_AUTHENTICATOR_REQUIRED=all): without the app, only Account until it is set up', async () => {
  const a = await admin('OWNER');
  process.env.ADMIN_AUTHENTICATOR_REQUIRED = 'all';
  try {
    const r = await login(a);
    assert.equal(r.status, 200);
    assert.equal(r.body.admin.mustSetUpAuthenticator, true);
    const token = r.body.accessToken;
    const team = await call(token, 'GET', '/admin/team');
    assert.equal(team.status, 403);
    assert.equal(team.body.code, 'AUTHENTICATOR_REQUIRED');
    assert.equal((await call(token, 'GET', '/admin/me')).body.mustSetUpAuthenticator, true);
    const start = await call(token, 'POST', '/admin/me/authenticator/start', { current: a.password });
    assert.equal(start.status, 200);
    const done = await call(token, 'POST', '/admin/me/authenticator/confirm', { code: codeFor(start.body.secret) });
    assert.equal(done.status, 200);
    auth.forgetAdmin(a.id);
    assert.equal((await call(done.body.accessToken, 'GET', '/admin/team')).status, 200, 'set up: the dashboard opens');
    // owners: staff not asked.
    process.env.ADMIN_AUTHENTICATOR_REQUIRED = 'owners';
    const s = await admin('STAFF');
    assert.equal((await login(s)).body.admin.mustSetUpAuthenticator, false);
  } finally {
    delete process.env.ADMIN_AUTHENTICATOR_REQUIRED;
  }
});

test('npm run admin:reset: lost phone and password, both sign out everywhere; a new password at sign-in', async () => {
  const a = await admin();
  const { secret } = await setUp(a);
  const t = await login(a);
  const token = (await call(null, 'POST', '/admin/login/code', { ticket: t.body.ticket, code: codeFor(secret) })).body.accessToken;
  await prisma.adminPushDevice.create({ data: { adminId: a.id, expoPushToken: `ExponentPushToken[${randomUUID().replace(/-/g, '')}]`, platform: 'ios' } });
  await new Promise((r) => setTimeout(r, 1100));
  const script = path.join(__dirname, '..', 'scripts', 'admin-reset.mjs');
  assert.throws(() => execFileSync('node', [script, a.username, 'everything'], { stdio: 'pipe' }));
  const out = execFileSync('node', [script, a.username, 'both'], { encoding: 'utf8' });
  const temp = out.match(/one-time password\s+(\S+)/)[1];
  assert.equal(await prisma.adminPushDevice.count({ where: { adminId: a.id, enabled: true } }), 0, 'a reset turns the push phones off');
  auth.forgetAdmin(a.id);
  assert.equal((await call(token, 'GET', '/admin/me')).status, 401, 'signed out');
  const row = await prisma.adminUser.findUnique({ where: { id: a.id } });
  assert.equal(row.totpEnabledAt, null);
  assert.equal(row.totpSecret, null);
  assert.equal(row.mustChangePassword, true);
  const r = await login(a, temp);
  assert.equal(r.status, 200, 'the app cleared: password only');
  assert.equal(r.body.admin.mustChangePassword, true);
  const blocked = await call(r.body.accessToken, 'GET', '/admin/team');
  assert.equal(blocked.body.code, 'PASSWORD_CHANGE_REQUIRED');
  const changed = await call(r.body.accessToken, 'POST', '/admin/me/password', { current: temp, next: 'chosen-after-reset-pw' });
  assert.equal(changed.status, 200);
  assert.equal((await call(changed.body.accessToken, 'GET', '/admin/me')).body.mustChangePassword, false);
  assert.equal((await prisma.adminActivity.findMany({ where: { adminId: a.id, kind: 'reset', flagged: true } })).length, 1);
});

test('a burst of guesses at once: still five, then a wait (adversary audit)', async () => {
  const a = await admin();
  const { secret } = await setUp(a);
  const ticket = (await login(a)).body.ticket;
  const right = codeFor(secret);
  // 40 different wrong codes sent together: before the fix every one was checked.
  const guesses = Array.from({ length: 40 }, (_, i) => String(100000 + i * 7919).slice(0, 6)).filter((c) => c !== right && c !== codeFor(secret, -1) && c !== codeFor(secret, 1));
  const answers = await Promise.all(guesses.map((code) => call(null, 'POST', '/admin/login/code', { ticket, code })));
  const checked = answers.filter((r) => r.status === 403).length;
  assert.ok(checked <= 5, `at most five checked, got ${checked}`);
  assert.equal(answers.filter((r) => r.status === 200).length, 0);
  store.clear();
  assert.equal((await call(null, 'POST', '/admin/login/code', { ticket, code: right })).status, 429, 'blocked, even the right code');
  store.clear(); // the per-address count, so only the admin's own count speaks
  // Mid-burst: five tries taken and the wait not yet written. No code is read, not even the right one.
  await prisma.adminUser.update({ where: { id: a.id }, data: { totpFails: 5, totpBlockedUntil: null } });
  await freeStep(a.id);
  assert.equal((await call(null, 'POST', '/admin/login/code', { ticket, code: codeFor(secret) })).status, 429, 'the sixth is never checked');
});

test('setup confirm: five codes per QR, then the QR is thrown away and the password is asked again (adversary re-audit)', async () => {
  const a = await admin();
  const token = (await login(a)).body.accessToken;
  const start = await call(token, 'POST', '/admin/me/authenticator/start', { current: a.password });
  assert.equal(start.status, 200);
  const right = codeFor(start.body.secret);
  const bad = ['000000', '111111', '222222', '333333', '444444', '555555'].filter((c) => c !== right && c !== codeFor(start.body.secret, -1) && c !== codeFor(start.body.secret, 1));
  for (let i = 0; i < 4; i++) assert.equal((await call(token, 'POST', '/admin/me/authenticator/confirm', { code: bad[i] })).status, 403);
  const fifth = await call(token, 'POST', '/admin/me/authenticator/confirm', { code: bad[4] });
  assert.equal(fifth.status, 429, 'the fifth wrong one ends it');
  assert.equal((await prisma.adminUser.findUnique({ where: { id: a.id } })).totpPending, null, 'the QR thrown away at the fifth, not waiting for a sixth');
  store.clear(); // the 15 minutes over: the QR is still gone
  auth.forgetAdmin(a.id);
  const sixth = await call(token, 'POST', '/admin/me/authenticator/confirm', { code: right });
  assert.equal(sixth.body.code, 'NO_PENDING', 'waiting the window out gives no new tries');
  // A new QR (the password again): five new codes.
  const again = await call(token, 'POST', '/admin/me/authenticator/start', { current: a.password });
  assert.equal(again.status, 200);
  assert.equal((await call(token, 'POST', '/admin/me/authenticator/confirm', { code: codeFor(again.body.secret) })).status, 200);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await prisma.adminActivity.findMany({ where: { adminId: a.id, kind: 'authenticator-failed' } })).length, 5, 'each wrong code on Activity');
});

test('a code that cannot be checked (no key) is not a guess: the try is given back (adversary re-audit)', async () => {
  const a = await admin();
  const { secret } = await setUp(a);
  const ticket = (await login(a)).body.ticket;
  const key = process.env.ADMIN_TOTP_KEY;
  delete process.env.ADMIN_TOTP_KEY;
  try {
    for (let i = 0; i < 6; i++) assert.equal((await call(null, 'POST', '/admin/login/code', { ticket, code: codeFor(secret) })).status, 503);
  } finally { process.env.ADMIN_TOTP_KEY = key; }
  const row = await prisma.adminUser.findUnique({ where: { id: a.id } });
  assert.equal(row.totpFails, 0);
  assert.equal(row.totpBlockedUntil, null);
  assert.equal((await call(null, 'POST', '/admin/login/code', { ticket, code: codeFor(secret) })).status, 200, 'the key back: signs in, never stuck');
});

test('a confirm refused for too many tries throws away only the QR it read, never a newer one (adversary re-check)', async () => {
  const a = await admin();
  const token = (await login(a)).body.accessToken;
  const first = await call(token, 'POST', '/admin/me/authenticator/start', { current: a.password });
  assert.equal(first.status, 200);
  // Over the limit (as from a burst), and a new QR started in between: the old QR's refusal must not wipe it.
  store.set(`admin:confirm-tries:${a.id}`, '99');
  auth.forgetAdmin(a.id);
  // The route has read the old QR; a new one lands just before its write.
  const newer = 'v1.newer.qr.value';
  const orig = prisma.adminUser.updateMany.bind(prisma.adminUser);
  prisma.adminUser.updateMany = async (args) => { prisma.adminUser.updateMany = orig; await prisma.adminUser.update({ where: { id: a.id }, data: { totpPending: newer } }); return orig(args); };
  try {
    assert.equal((await call(token, 'POST', '/admin/me/authenticator/confirm', { code: '123456' })).status, 429);
  } finally { prisma.adminUser.updateMany = orig; }
  assert.equal((await prisma.adminUser.findUnique({ where: { id: a.id } })).totpPending, newer, 'the newer QR kept');
});
