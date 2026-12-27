// A driver's way in starts with their number (Timi, 28 Dec 2026): a code to it before any account. A driver who
// already proved that number is signed straight in; anyone else gets a proof, and once signed in (Google, Apple or
// email) the proof puts the number on their driver account as verified.
// Against the local Postgres; Redis and the SMS providers are stood in for.
//
//   node scripts/run-with-env.cjs node --test --test-force-exit test/driver-phone-first.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { prisma } = require('@wheleers/db');
const local = require('../apps/api-gateway/dist/auth/local.js');
const { handleDriverPhoneRoute, nigerianMobile, START_SENDS_PER_IP } = require('../apps/api-gateway/dist/http/driver-phone.route.js');

const SECRET = 'test-secret-for-driver-phone-first';
const TWILIO = { twilioAccountSid: 'ACtest', twilioAuthToken: 'tok', twilioFromNumber: '+18315550199' };

let now = 1_800_000_000_000;
const realNow = Date.now;
const store = new Map();
const live = (k) => { const e = store.get(k); if (e && e.until !== null && e.until <= now) store.delete(k); return store.get(k); };
const redis = {
  get: async (k) => live(k)?.value ?? null,
  set: async (k, v, ttl) => { store.set(k, { value: String(v), until: ttl ? now + ttl * 1000 : null }); },
  del: async (k) => { store.delete(k); },
  send: async (cmd, k, arg) => {
    const e = live(k);
    if (cmd === 'INCR' || cmd === 'DECR') { const v = Number(e?.value ?? 0) + (cmd === 'INCR' ? 1 : -1); store.set(k, { value: String(v), until: e?.until ?? null }); return v; }
    if (cmd === 'EXPIRE') { if (e) e.until = now + Number(arg) * 1000; return 1; }
    if (cmd === 'TTL') return !e ? -2 : e.until === null ? -1 : Math.ceil((e.until - now) / 1000);
    throw new Error(`fake redis: ${cmd}`);
  },
};
const forward = (seconds) => { now += seconds * 1000; };

const sms = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
  if (url.includes('twilio.com')) { const p = new URLSearchParams(init.body); sms.push({ to: p.get('To'), body: p.get('Body') }); }
  return { ok: true, status: 200, text: async () => '{"sid":"1"}', json: async () => ({}) };
};
const lastCode = () => /code is (\d{6})/.exec(sms.at(-1).body)[1];

const made = { users: [] };
let server; let base;
let ipHeader = '10.0.0.1';
let serial = 0;
const freshNumber = () => `0805${String(1_000_000 + (realNow() % 800_000) + serial++).slice(-7)}`;

async function driver(verifiedPhone = null) {
  const user = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'DRIVER', name: 'First Driver', email: `first-${randomUUID()}@test.local` } });
  made.users.push(user.id);
  const row = await prisma.driver.create({ data: { userId: user.id, ...(verifiedPhone ? { verifiedPhone, phoneVerifiedAt: new Date() } : {}) } });
  return { id: row.id, userId: user.id, token: local.createLocalAccessToken(user.id, SECRET, 3600) };
}
const call = async (d, path, body) => {
  const res = await realFetch(base + path, {
    method: 'POST',
    headers: { 'x-forwarded-for': ipHeader, 'content-type': 'application/json', ...(d ? { authorization: `Bearer ${d.token}` } : {}) },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: await res.json() };
};
const start = (phone) => call(null, '/drivers/phone/start/send-code', { phone });
const check = (phone, code) => call(null, '/drivers/phone/start/verify-code', { phone, code });
const claim = (d, proof) => call(d, '/drivers/phone/claim', { proof });

test.before(async () => {
  server = http.createServer((req, res) => {
    void handleDriverPhoneRoute(req, res, { jwtSecret: SECRET, redisClient: redis, otp: { ...TWILIO } }, new URL(req.url, 'http://x')).then((handled) => {
      if (!handled) { res.statusCode = 404; res.end('{}'); }
    });
  });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.beforeEach(() => { sms.length = 0; ipHeader = `10.0.${serial % 250}.${(serial * 7) % 250}`; serial += 1; });

test('a new number: code with no account, a proof for the right code, and signed in the proof puts the number on the driver', async () => {
  const number = freshNumber();
  assert.equal((await start('12345')).body.code, 'BAD_PHONE');
  const sent = await start(number);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sms.at(-1).to, nigerianMobile(number));

  const again = await start(number);
  assert.deepEqual([again.status, again.body.code], [429, 'WAIT_TO_RESEND']);

  const wrong = await check(number, lastCode() === '000000' ? '111111' : '000000');
  assert.deepEqual([wrong.status, wrong.body.code], [400, 'WRONG_CODE']);
  const right = await check(number, lastCode());
  assert.equal(right.status, 200);
  assert.equal(right.body.signedIn, false);
  assert.match(right.body.proof, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(right.body.accessToken, undefined, 'no session for a number nobody has proved');
  const used = await check(number, lastCode());
  assert.equal(used.body.code, 'CODE_EXPIRED', 'a code works once');

  const d = await driver();
  assert.equal((await call(null, '/drivers/phone/claim', { proof: right.body.proof })).status, 401);
  const claimed = await claim(d, right.body.proof);
  assert.deepEqual(claimed.body, { verified: true, phone: nigerianMobile(number) });
  const row = await prisma.driver.findUnique({ where: { id: d.id }, include: { user: true } });
  assert.equal(row.verifiedPhone, nigerianMobile(number));
  assert.ok(row.phoneVerifiedAt);
  assert.equal(row.user.phone, nigerianMobile(number));
  assert.equal((await claim(d, right.body.proof)).body.code, 'PROOF_EXPIRED', 'a proof works once');
});

test('a driver who already proved the number is signed straight in to that account', async () => {
  const number = freshNumber();
  const d = await driver(nigerianMobile(number));
  await start(number);
  const right = await check(number, lastCode());
  assert.equal(right.status, 200);
  assert.equal(right.body.signedIn, true);
  assert.equal(right.body.proof, undefined);
  assert.equal(local.verifyLocalAccessToken(right.body.accessToken, SECRET).sub, d.userId);
  assert.equal(right.body.user.id, d.userId);
  assert.equal(right.body.user.role, 'DRIVER');
});

test('two drivers on one number (old data): nobody is signed in, they pick their account', async () => {
  const number = freshNumber();
  await driver(nigerianMobile(number));
  await driver(nigerianMobile(number));
  await start(number);
  const right = await check(number, lastCode());
  assert.equal(right.body.signedIn, false);
  assert.ok(right.body.proof);
});

test('a deleted account is never signed in to by its old number, and does not keep the number from a new account', async () => {
  const number = freshNumber();
  const gone = await driver(nigerianMobile(number));
  await prisma.user.update({ where: { id: gone.userId }, data: { privyDid: `deleted:${gone.userId}:1`, name: 'Deleted User', phone: null } });
  await start(number);
  const right = await check(number, lastCode());
  assert.equal(right.body.signedIn, false, 'not into the deleted account');
  const fresh = await driver();
  assert.deepEqual((await claim(fresh, right.body.proof)).body, { verified: true, phone: nigerianMobile(number) });
});

test('a number proved on another driver cannot be claimed; a proof expires after 30 minutes; junk proofs are refused', async () => {
  const number = freshNumber();
  await start(number);
  const right = await check(number, lastCode());
  await driver(nigerianMobile(number)); // someone else proves it meanwhile
  const d = await driver();
  const taken = await claim(d, right.body.proof);
  assert.deepEqual([taken.status, taken.body.code], [409, 'PHONE_TAKEN']);
  assert.equal((await prisma.driver.findUnique({ where: { id: d.id } })).verifiedPhone, null);

  const other = freshNumber();
  await start(other);
  const late = await check(other, lastCode());
  forward(30 * 60 + 1);
  assert.equal((await claim(d, late.body.proof)).body.code, 'PROOF_EXPIRED');
  for (const junk of ['', 'x', '../../etc', 'a'.repeat(500), null]) assert.equal((await claim(d, junk)).body.code, 'PROOF_EXPIRED');
});

test('one address cannot run up the SMS bill: after the hourly allowance, codes stop', async () => {
  ipHeader = '10.9.9.9';
  for (let i = 0; i < START_SENDS_PER_IP; i += 1) assert.equal((await start(freshNumber())).status, 200, `send ${i + 1}`);
  const over = await start(freshNumber());
  assert.deepEqual([over.status, over.body.code], [429, 'TOO_MANY_CODES']);
  ipHeader = '10.9.9.10';
  assert.equal((await start(freshNumber())).status, 200, 'another address is not stopped');
});

test('one number: five codes, then a 30-minute stop; five wrong tries kill a code', async () => {
  const number = freshNumber();
  for (let i = 0; i < 5; i += 1) { assert.equal((await start(number)).status, 200); forward(61); }
  const sixth = await start(number);
  assert.deepEqual([sixth.status, sixth.body.code], [429, 'TOO_MANY_CODES']);
  forward(30 * 60 + 1);
  const other = freshNumber();
  await start(other);
  const good = lastCode();
  for (let i = 0; i < 4; i += 1) assert.equal((await check(other, good === '000000' ? '111111' : '000000')).body.code, 'WRONG_CODE');
  assert.equal((await check(other, good === '000000' ? '111111' : '000000')).body.code, 'CODE_DEAD');
  assert.equal((await check(other, good)).body.code, 'CODE_EXPIRED');
});

test.after(async () => {
  globalThis.fetch = realFetch;
  await new Promise((resolve) => server.close(resolve));
  await prisma.userActivityEvent.deleteMany({ where: { userId: { in: made.users } } }).catch(() => {});
  await prisma.driver.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});
