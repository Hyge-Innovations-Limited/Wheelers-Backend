// The crypto identity check (21 Dec 2026, plan memory/plans/2026-12-20-linq-crypto-kyc.md): Prembly runs it; our
// server starts the session with the BVN set by us, and only Prembly's own answer (looked up with our secret key)
// moves a rider. Through the real routes and a real Postgres; Prembly is a stand-in that answers as its docs show.
//
//   node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/crypto-kyc.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID, createHmac } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');

const cfg = require('../apps/api-gateway/dist/crypto-kyc/config.js');
const pk = require('../apps/api-gateway/dist/crypto-kyc/prembly-kyc.js');
const svc = require('../apps/api-gateway/dist/crypto-kyc/service.js');
const { handleCryptoKycRoute } = require('../apps/api-gateway/dist/crypto-kyc/routes.js');
const { handleOwnWalletRoute } = require('../apps/api-gateway/dist/own-wallet/routes.js');
const { ninHash } = require('../apps/api-gateway/dist/verification/rider-nin.js');
const access = require('../apps/api-gateway/dist/admin/access.js');
const local = require('../apps/api-gateway/dist/auth/local.js');

const prisma = new PrismaClient();
const JWT_SECRET = 'test-secret-that-is-at-least-32-characters-long';
const ADMIN_KEY = 'admin-key-for-crypto-kyc-tests';
const ENV = { JWT_SECRET };
const TOKEN = 'abcdefghijklmnopqrstuvwxyz0123456789ABCD';
const PUBLIC_KEY = 'test_pk_crypto_kyc_tests';

const CONFIG = {
  mode: 'on', testers: new Set(), apiKey: 'test_sk_secret', orgId: 'org-1', workflowId: 'wf-1', publicKeys: [PUBLIC_KEY],
  webhookToken: TOKEN, baseUrl: 'https://prembly.test', reviewEmails: ['timi@example.com'], reviewBelow: null,
  doneUrl: 'https://app.test/crypto-kyc/done', timeoutMs: 5000,
};

/** Prembly as its docs show it: start gives a session link and id; the look-up says what each session's state is. */
function fakePrembly() {
  const sessions = new Map(); // id → { verification_status, confidence_score }
  const calls = [];
  let startStatus = 200;
  let nextId = null;
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    if (u.pathname === '/api/v1/compliance-workflow/sdk/sessions/initiate/') {
      if (startStatus !== 200) return new Response(JSON.stringify({ status: false, detail: 'nope' }), { status: startStatus });
      const id = nextId ?? randomUUID();
      nextId = null;
      sessions.set(id, { verification_status: 'PENDING', confidence_score: null });
      return new Response(JSON.stringify({ status: true, data: { session_id: id, session_url: `https://verify.prembly.test/s/${id}` } }), { status: 200 });
    }
    const m = /^\/api\/v1\/checker-widget\/sdk\/sessions\/([^/]+)\/$/.exec(u.pathname);
    if (m) {
      const s = sessions.get(decodeURIComponent(m[1]));
      if (!s) return new Response(JSON.stringify({ status: false, detail: 'Session not found' }), { status: 404 });
      return new Response(JSON.stringify({ status: true, detail: 'Session fetched successfully', response: { session_id: m[1], verification_status: s.verification_status, confidence_score: s.confidence_score, metadata: {} } }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  return {
    calls, sessions, fetchImpl,
    set: (id, verification_status, confidence_score = 0.97) => sessions.set(id, { verification_status, confidence_score }),
    failStarts: (status) => { startStatus = status; },
    useId: (id) => { nextId = id; },
  };
}

function recorder() {
  const told = [];
  return { told, notify: { rider: async (userId, outcome, reason) => { told.push({ to: 'rider', userId, outcome, reason }); }, reviewers: async (userId, why, second) => { told.push({ to: 'reviewers', userId, why, second }); } } };
}

const made = [];
async function rider({ email = 'ada@example.com', role = 'RIDER', name = 'Ada Chiamaka Okafor', phone } = {}) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:ckyc:${id}`, role, name, email: email ? `${id.slice(0, 8)}.${email}` : null, phone: phone ?? null } });
  made.push(id);
  return { id, role, phone: phone ?? null, name };
}
const DETAILS = { legalName: 'Ada Chiamaka Okafor', dob: '12/04/1996', address: '14 Adeola Odeku Street, Victoria Island', state: 'Lagos', bvn: '22214564417', consent: true };
const bvnFor = () => `2${String(Math.floor(Math.random() * 1e10)).padStart(10, '0')}`;
const sign = (raw, key = PUBLIC_KEY) => createHmac('sha256', key).update(raw).digest('base64');
const webhookBody = (sessionId, claim = 'VERIFIED') => JSON.stringify({ status: 'success', response_code: '00', data: { widget_info: { session_id: sessionId } }, completed_at: new Date().toISOString(), verification: { status: claim }, widget_info: { session_id: sessionId } });

function make(fake, extra = {}) {
  const r = recorder();
  const kyc = svc.createCryptoKyc({ config: { ...CONFIG, ...extra }, fetchImpl: fake.fetchImpl, notify: r.notify, env: ENV, ...(extra.now ? { now: extra.now } : {}) });
  return { kyc, told: r.told };
}

async function serve(kyc, wallet = null) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/wallet/own')) {
      if (await handleOwnWalletRoute(req, res, { jwtSecret: JWT_SECRET, wallet, kyc }, url)) return;
    } else if (await handleCryptoKycRoute(req, res, { jwtSecret: JWT_SECRET, adminApiKey: ADMIN_KEY, kyc, awaitWebhook: true }, url)) return;
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, path, { token, body, headers = {}, raw } = {}) => fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  return { server, call, close: () => new Promise((r) => server.close(r)) };
}

test.before(() => { console.warn = () => {}; console.info = () => {}; console.error = () => {}; });
test.after(async () => {
  await prisma.cryptoKycAttempt.deleteMany({ where: { userId: { in: made } } });
  await prisma.cryptoKyc.deleteMany({ where: { userId: { in: made } } });
  await prisma.cryptoAddress.deleteMany({ where: { userId: { in: made } } });
  await prisma.adminActivity.deleteMany({ where: { kind: { startsWith: 'crypto-kyc-' }, adminName: 'api-key' } }).catch(() => undefined);
  await prisma.user.deleteMany({ where: { id: { in: made } } });
  await prisma.$disconnect();
});

test('the rules: name, date of birth (18+), state, BVN', () => {
  assert.deepEqual(svc.cleanLegalName('  Ada   Chiamaka Okafor '), { full: 'Ada Chiamaka Okafor', first: 'Ada', last: 'Okafor' });
  assert.equal(svc.cleanLegalName("Ngozi O'Neil-Eze").last, "O'Neil-Eze");
  for (const bad of ['Ada', '', 'Ada 123', '<b>Ada</b> Obi', null, 42]) assert.equal(svc.cleanLegalName(bad), null, String(bad));
  const now = new Date('2026-12-21T12:00:00Z');
  assert.deepEqual(svc.cleanDob('12/04/1996', now), { dob: '1996-04-12', age: 30 });
  assert.deepEqual(svc.cleanDob('1996-04-12', now), { dob: '1996-04-12', age: 30 });
  assert.equal(svc.cleanDob('2008-12-22', now).age, 17, 'a day short of 18');
  assert.equal(svc.cleanDob('2008-12-21', now).age, 18);
  for (const bad of ['31/02/1996', '1996-13-01', 'yesterday', '', '01/01/2030']) assert.equal(svc.cleanDob(bad, now), null, bad);
  assert.equal(svc.cleanState('lagos state'), 'Lagos');
  assert.equal(svc.cleanState('Abuja'), 'FCT');
  assert.equal(svc.cleanState('Accra'), null);
  assert.equal(svc.cleanBvn('222 1456-4417'), '22214564417');
  assert.equal(svc.cleanBvn('2221456441'), null);
  assert.notEqual(svc.bvnHash('22214564417', ENV), svc.bvnHash('22214564418', ENV));
  assert.equal(svc.bvnHash('22214564417', {}), null, 'no secret: nothing kept');
});

test('config: off by default; every missing or wrong setting turns it off; a secret key is never taken as the signing key', () => {
  assert.equal(cfg.cryptoKycConfigFromEnv({}), null);
  const full = { CRYPTO_KYC: 'testers', PREMBLY_API_KEY: 'live_sk_x', PREMBLY_ORG_ID: 'o', PREMBLY_KYC_WORKFLOW_ID: 'w', PREMBLY_PUBLIC_KEYS: 'test_pk_a, live_pk_b', PREMBLY_WEBHOOK_TOKEN: TOKEN, CRYPTO_OWN_KEYS_TESTERS: '08031234567' };
  const on = cfg.cryptoKycConfigFromEnv(full);
  assert.equal(on.mode, 'testers');
  assert.deepEqual(on.publicKeys, ['test_pk_a', 'live_pk_b']);
  assert.ok(on.testers.has('2348031234567'), 'the wallet testers by default');
  for (const k of ['PREMBLY_API_KEY', 'PREMBLY_KYC_WORKFLOW_ID', 'PREMBLY_PUBLIC_KEYS', 'PREMBLY_WEBHOOK_TOKEN']) assert.equal(cfg.cryptoKycConfigFromEnv({ ...full, [k]: '' }), null, k);
  assert.equal(cfg.cryptoKycConfigFromEnv({ ...full, PREMBLY_PUBLIC_KEYS: 'live_sk_x' }), null, 'the secret key as the signing key');
  const noOrg = cfg.cryptoKycConfigFromEnv({ ...full, PREMBLY_ORG_ID: '' });
  assert.ok(noOrg, 'the organisation ID is optional (Prembly does not show it)');
  assert.equal(noOrg.orgId, '');
  assert.equal(cfg.cryptoKycConfigFromEnv({ ...full, PREMBLY_WEBHOOK_TOKEN: 'short' }), null);
  assert.equal(cfg.cryptoKycConfigFromEnv({ ...full, CRYPTO_KYC: 'maybe' }), null);
  assert.equal(cfg.kycAllowed(on, { phone: '+2348031234567', role: 'RIDER' }), true);
  assert.equal(cfg.kycAllowed(on, { phone: '+2348039999999', role: 'RIDER' }), false, 'not a tester');
  assert.equal(cfg.kycAllowed({ ...on, mode: 'on' }, { phone: null, role: 'DRIVER' }), false, 'drivers see no crypto');
  assert.equal(cfg.kycAllowed({ ...on, mode: 'on' }, { phone: null, role: 'BOTH' }), true, 'a rider who also drives');
});

test("Prembly's words: only a plain verified passes; reviews, fails and unknowns are read safely; the signature uses the public key", () => {
  assert.equal(pk.readSessionStatus({ verification_status: 'VERIFIED' }).kind, 'verified');
  assert.equal(pk.readSessionStatus({ verification_status: 'NOT-VERIFIED' }).kind, 'failed');
  assert.equal(pk.readSessionStatus({ verification_status: 'VERIFIED', status: 'manual_review' }).kind, 'review', 'review wins');
  assert.equal(pk.readSessionStatus({ status: 'completed' }).kind, 'pending', 'completed alone is not verified');
  assert.equal(pk.readSessionStatus({ verification_status: 'SUCCESS' }).kind, 'pending', 'an unknown word waits');
  assert.equal(pk.readSessionStatus({ status: 'expired' }).kind, 'expired');
  assert.equal(pk.confidencePercent(0.98), 98);
  assert.equal(pk.confidencePercent(87), 87);
  assert.equal(pk.confidencePercent('x'), null);
  const raw = Buffer.from('{"a":1}');
  assert.equal(pk.premblySignatureOk(raw, sign(raw), [PUBLIC_KEY]), true);
  assert.equal(pk.premblySignatureOk(raw, sign(raw, 'test_pk_other'), [PUBLIC_KEY]), false);
  assert.equal(pk.premblySignatureOk(raw, undefined, [PUBLIC_KEY]), false);
  assert.equal(pk.premblySignatureOk(Buffer.from('{"a":2}'), sign(raw), [PUBLIC_KEY]), false, 'a changed body');
  assert.equal(pk.webhookSessionId({ data: { widget_info: { session_id: 'abc123def' } } }), 'abc123def');
  assert.equal(pk.webhookSessionId({ widget_info: { session_id: '../../x' } }), null, 'nothing that steps out of a path');
});

test('start: details checked, the BVN set by our server, the email from the account; only the last 4 and a keyed hash kept', async () => {
  const fake = fakePrembly();
  const { kyc } = make(fake);
  const u = await rider();
  const bvn = bvnFor();
  for (const [field, value, code] of [['legalName', 'Ada', 'NAME'], ['dob', '2015-01-01', 'AGE'], ['state', 'Accra', 'STATE'], ['bvn', '123', 'BVN'], ['consent', false, 'CONSENT'], ['address', '1', 'ADDRESS']]) {
    await assert.rejects(kyc.start(u, { ...DETAILS, bvn, [field]: value }), (e) => e.code === code, field);
  }
  assert.equal(fake.calls.length, 0, 'nothing sent to Prembly for a bad form');
  const out = await kyc.start(u, { ...DETAILS, bvn }, { ip: '1.2.3.4', device: 'okhttp' });
  assert.match(out.sessionUrl, /^https:\/\/verify\.prembly\.test\/s\//);
  const sent = fake.calls[0];
  assert.equal(sent.headers['X-API-Key'], 'test_sk_secret');
  assert.deepEqual(sent.body.prefill, { bvn }, 'the BVN set by us');
  assert.equal(sent.body.workflow_id, 'wf-1');
  assert.deepEqual(Object.keys(sent.body).sort(), ['email', 'first_name', 'last_name', 'prefill', 'redirect_url', 'workflow_id'], 'only the documented fields');
  assert.equal(sent.body.first_name, 'Ada');
  assert.equal(sent.body.last_name, 'Okafor');
  assert.match(sent.body.email, /ada@example\.com$/, "the account's own email");
  const row = await prisma.cryptoKyc.findUnique({ where: { userId: u.id } });
  assert.equal(row.status, 'PENDING');
  assert.equal(row.dob, '1996-04-12');
  assert.equal(row.bvnLast4, bvn.slice(-4));
  assert.equal(row.bvnHash, null, 'the hash is kept on the rider only once verified');
  const attempts = await prisma.cryptoKycAttempt.findMany({ where: { userId: u.id } });
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].bvnHash, svc.bvnHash(bvn, ENV));
  assert.ok(!JSON.stringify({ row, attempts }).includes(bvn), 'the full BVN is stored nowhere');
  assert.equal((await kyc.status(u)).attemptsLeft, 2);
});

test('no email on the account: asked to add one, Prembly not called', async () => {
  const fake = fakePrembly();
  const { kyc } = make(fake);
  const u = await rider({ email: null });
  assert.equal((await kyc.status(u)).needsEmail, true);
  await assert.rejects(kyc.start(u, { ...DETAILS, bvn: bvnFor() }), (e) => e.code === 'NEED_EMAIL');
  assert.equal(fake.calls.length, 0);
});

test('3 tries a day; a try Prembly could not start does not count', async () => {
  const fake = fakePrembly();
  const { kyc } = make(fake);
  const u = await rider();
  fake.failStarts(503);
  await assert.rejects(kyc.start(u, { ...DETAILS, bvn: bvnFor() }), (e) => e.code === 'UNAVAILABLE');
  fake.failStarts(400);
  await assert.rejects(kyc.start(u, { ...DETAILS, bvn: bvnFor() }), (e) => e.code === 'REFUSED');
  fake.failStarts(200);
  // The refused one reached Prembly but was not started: it is an ERROR, not counted.
  for (let i = 0; i < 3; i += 1) await kyc.start(u, { ...DETAILS, bvn: bvnFor() });
  await assert.rejects(kyc.start(u, { ...DETAILS, bvn: bvnFor() }), (e) => e.code === 'TOO_MANY');
  assert.equal((await kyc.status(u)).attemptsLeft, 0);
});

test('two taps at the same moment never get past the limit', async () => {
  const fake = fakePrembly();
  const { kyc } = make(fake);
  const u = await rider();
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => kyc.start(u, { ...DETAILS, bvn: bvnFor() })));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3);
  assert.equal(results.filter((r) => r.status === 'rejected' && r.reason.code === 'TOO_MANY').length, 3);
});

test('the webhook: wrong address 404, bad signature 401; a good one makes us look the session up ourselves', async () => {
  const fake = fakePrembly();
  const { kyc, told } = make(fake);
  const u = await rider();
  const { server, call, close } = await serve(kyc);
  try {
    await kyc.start(u, { ...DETAILS, bvn: bvnFor() });
    const sessionId = (await prisma.cryptoKyc.findUnique({ where: { userId: u.id } })).sessionId;
    const raw = webhookBody(sessionId);
    assert.equal((await call('POST', '/kyc/prembly/wrongtokenwrongtokenwrongtoken12345678', { raw, headers: { 'x-prembly-signature': sign(raw) } })).status, 404);
    assert.equal((await call('POST', `/kyc/prembly/${TOKEN}`, { raw, headers: { 'x-prembly-signature': sign(raw, 'test_pk_forger') } })).status, 401);
    assert.equal((await call('GET', `/kyc/prembly/${TOKEN}`)).status, 404);
    // The body says VERIFIED, but Prembly (looked up with our secret key) still says pending: nothing moves.
    const before = fake.calls.length;
    const r1 = await call('POST', `/kyc/prembly/${TOKEN}`, { raw, headers: { 'x-prembly-signature': sign(raw) } });
    assert.equal(r1.status, 200);
    const lookup = fake.calls.slice(before).find((c) => c.method === 'GET');
    assert.equal(lookup.headers['x-api-key'], 'test_sk_secret');
    assert.equal(lookup.headers['x-organisation-id'], 'org-1');
    assert.equal((await prisma.cryptoKyc.findUnique({ where: { userId: u.id } })).status, 'PENDING', 'the body is never believed');
    // Prembly now says verified.
    fake.set(sessionId, 'VERIFIED', 0.96);
    assert.equal((await call('POST', `/kyc/prembly/${TOKEN}`, { raw, headers: { 'x-prembly-signature': sign(raw) } })).status, 200);
    const row = await prisma.cryptoKyc.findUnique({ where: { userId: u.id } });
    assert.equal(row.status, 'VERIFIED');
    assert.equal(row.tier, 1);
    assert.equal(row.confidence, 96);
    assert.ok(row.bvnHash);
    // The same webhook again (Prembly retries): nothing twice.
    await call('POST', `/kyc/prembly/${TOKEN}`, { raw, headers: { 'x-prembly-signature': sign(raw) } });
    assert.equal(told.filter((t) => t.outcome === 'VERIFIED').length, 1);
    const status = await (await call('GET', '/crypto-kyc', { token: local.createLocalAccessToken(u.id, JWT_SECRET) })).json();
    assert.equal(status.status, 'VERIFIED');
    assert.equal(status.dailyLimitNgn, 75000);
  } finally {
    await close();
  }
});

test('a webhook for a session we did not start changes nothing and asks Prembly nothing', async () => {
  const fake = fakePrembly();
  const { kyc } = make(fake);
  const { call, close } = await serve(kyc);
  try {
    const raw = webhookBody(randomUUID());
    assert.equal((await call('POST', `/kyc/prembly/${TOKEN}`, { raw, headers: { 'x-prembly-signature': sign(raw) } })).status, 200);
    assert.equal(fake.calls.length, 0);
  } finally {
    await close();
  }
});

test('failed: the rider can try again with the reason; review: Timi and Ike told, approve or reject in admin', async () => {
  const fake = fakePrembly();
  const { kyc, told } = make(fake);
  const a = await rider();
  await kyc.start(a, { ...DETAILS, bvn: bvnFor() });
  const sa = (await prisma.cryptoKyc.findUnique({ where: { userId: a.id } })).sessionId;
  fake.set(sa, 'NOT-VERIFIED', 0.2);
  assert.equal(await kyc.settle(sa), 'FAILED');
  const st = await kyc.status(a);
  assert.equal(st.status, 'FAILED');
  assert.equal(st.reason, "Your selfie didn't match the photo on your BVN.");
  assert.ok(told.some((t) => t.userId === a.id && t.outcome === 'FAILED'));

  const b = await rider();
  await kyc.start(b, { ...DETAILS, bvn: bvnFor() });
  const sb = (await prisma.cryptoKyc.findUnique({ where: { userId: b.id } })).sessionId;
  fake.set(sb, 'MANUAL_REVIEW');
  assert.equal(await kyc.settle(sb), 'REVIEW');
  assert.equal((await kyc.status(b)).status, 'REVIEW');
  assert.ok(told.some((t) => t.to === 'reviewers' && t.userId === b.id));
  await assert.rejects(kyc.start(b, { ...DETAILS, bvn: bvnFor() }), (e) => e.code === 'IN_REVIEW');
  // A review is never approved by a clock: the job looks it up again, still review, still waiting.
  assert.equal(await kyc.settle(sb), 'REVIEW');

  const { call, close } = await serve(kyc);
  try {
    const list = await (await call('GET', '/admin/crypto-kyc?status=REVIEW', { headers: { 'x-admin-key': ADMIN_KEY } })).json();
    const mine = list.people.find((p) => p.userId === b.id);
    assert.ok(mine, 'in the queue');
    assert.equal(typeof mine.waitingMinutes, 'number');
    assert.match(mine.why, /MANUAL_REVIEW/, 'the queue says why it waits');
    assert.equal((await call('GET', '/admin/crypto-kyc')).status, 401, 'admin only');
    const noReason = await call('POST', `/admin/crypto-kyc/${b.id}/reject`, { headers: { 'x-admin-key': ADMIN_KEY }, body: {} });
    assert.equal(noReason.status, 400);
    const ok = await call('POST', `/admin/crypto-kyc/${b.id}/approve`, { headers: { 'x-admin-key': ADMIN_KEY }, body: {} });
    assert.equal(ok.status, 200);
    const row = await prisma.cryptoKyc.findUnique({ where: { userId: b.id } });
    assert.equal(row.status, 'VERIFIED');
    assert.equal(row.reviewedBy, 'api-key');
    assert.ok(told.some((t) => t.userId === b.id && t.outcome === 'VERIFIED'));
    assert.equal((await call('POST', `/admin/crypto-kyc/${b.id}/approve`, { headers: { 'x-admin-key': ADMIN_KEY }, body: {} })).status, 409, 'not waiting any more');

    const c = await rider();
    await kyc.start(c, { ...DETAILS, bvn: bvnFor() });
    const sc = (await prisma.cryptoKyc.findUnique({ where: { userId: c.id } })).sessionId;
    fake.set(sc, 'MANUAL_REVIEW');
    await kyc.settle(sc);
    const rej = await call('POST', `/admin/crypto-kyc/${c.id}/reject`, { headers: { 'x-admin-key': ADMIN_KEY }, body: { reason: 'Possible sanctions match confirmed' } });
    assert.equal(rej.status, 200);
    const st2 = await kyc.status(c);
    assert.equal(st2.status, 'REJECTED');
    assert.equal(st2.reason, 'Possible sanctions match confirmed');
  } finally {
    await close();
  }
});

test('one BVN, one account: refused before paying; and two accounts verifying it at once never both get it', async () => {
  const fake = fakePrembly();
  const { kyc } = make(fake);
  const bvn = bvnFor();
  const [a, b] = [await rider(), await rider()];
  await kyc.start(a, { ...DETAILS, bvn });
  await kyc.start(b, { ...DETAILS, bvn });
  const [sa, sb] = await Promise.all([a, b].map(async (u) => (await prisma.cryptoKyc.findUnique({ where: { userId: u.id } })).sessionId));
  fake.set(sa, 'VERIFIED');
  fake.set(sb, 'VERIFIED');
  const outcomes = await Promise.all([kyc.settle(sa), kyc.settle(sb)]);
  assert.deepEqual(outcomes.sort(), ['FAILED', 'VERIFIED']);
  const rows = await prisma.cryptoKyc.findMany({ where: { userId: { in: [a.id, b.id] } } });
  assert.equal(rows.filter((r) => r.status === 'VERIFIED').length, 1);
  const loser = rows.find((r) => r.status !== 'VERIFIED');
  assert.equal(loser.rejectReason, 'IN_USE');
  const loserUser = loser.userId === a.id ? a : b;
  assert.equal((await kyc.status(loserUser)).reasonCode, 'IN_USE', 'the app gets a code to put in its own words');
  // A third account trying the same BVN is refused before Prembly is asked (and paid).
  const c = await rider();
  const before = fake.calls.length;
  await assert.rejects(kyc.start(c, { ...DETAILS, bvn }), (e) => e.code === 'IN_USE');
  assert.equal(fake.calls.length, before);
  // Each refusal uses a try, so nobody can test BVNs one after another to see which are on Wheelers.
  assert.equal((await kyc.status(c)).attemptsLeft, 2);
  await assert.rejects(kyc.start(c, { ...DETAILS, bvn }), (e) => e.code === 'IN_USE');
  await assert.rejects(kyc.start(c, { ...DETAILS, bvn }), (e) => e.code === 'IN_USE');
  await assert.rejects(kyc.start(c, { ...DETAILS, bvn: bvnFor() }), (e) => e.code === 'TOO_MANY', 'out of tries, whatever the BVN');
  assert.equal(fake.calls.length, before);
});

test("an old session never moves the rider; a verified rider is never moved back; an unfinished one runs out after a day", async () => {
  const fake = fakePrembly();
  let clock = Date.now();
  const { kyc } = make(fake, { now: () => new Date(clock) });
  const u = await rider();
  await kyc.start(u, { ...DETAILS, bvn: bvnFor() });
  const first = (await prisma.cryptoKyc.findUnique({ where: { userId: u.id } })).sessionId;
  await kyc.start(u, { ...DETAILS, bvn: bvnFor() });
  const second = (await prisma.cryptoKyc.findUnique({ where: { userId: u.id } })).sessionId;
  fake.set(first, 'NOT-VERIFIED');
  await kyc.settle(first);
  assert.equal((await kyc.status(u)).status, 'PENDING', 'the old session failing does not touch the new one');
  fake.set(second, 'VERIFIED');
  await kyc.settle(second);
  assert.equal((await kyc.status(u)).status, 'VERIFIED');

  const v = await rider();
  await kyc.start(v, { ...DETAILS, bvn: bvnFor() });
  const sv = (await prisma.cryptoKyc.findUnique({ where: { userId: v.id } })).sessionId;
  assert.equal(await kyc.settle(sv), 'PENDING');
  clock += 25 * 60 * 60 * 1000;
  assert.equal(await kyc.settle(sv), 'EXPIRED');
  assert.equal((await kyc.status(v)).status, 'NONE');
});

test('a face score under CRYPTO_KYC_REVIEW_BELOW goes to a person, even when Prembly passed it', async () => {
  const fake = fakePrembly();
  const { kyc, told } = make(fake, { reviewBelow: 80 });
  const u = await rider();
  await kyc.start(u, { ...DETAILS, bvn: bvnFor() });
  const s = (await prisma.cryptoKyc.findUnique({ where: { userId: u.id } })).sessionId;
  fake.set(s, 'VERIFIED', 0.62);
  assert.equal(await kyc.settle(s), 'REVIEW');
  assert.match(told.find((t) => t.to === 'reviewers').why, /face score is 62 \(under 80\)/);
  const queued = (await kyc.adminList({ status: 'REVIEW' })).people.find((p) => p.userId === u.id);
  assert.match(queued.why, /face score is 62 \(under 80\)/, 'the queue says the same as the email');
});

test('the job settles sessions no webhook reached, and emails a review waiting over 5 minutes once', async () => {
  const fake = fakePrembly();
  let clock = Date.now();
  const { kyc, told } = make(fake, { now: () => new Date(clock) });
  const u = await rider();
  await kyc.start(u, { ...DETAILS, bvn: bvnFor() });
  const s = (await prisma.cryptoKyc.findUnique({ where: { userId: u.id } })).sessionId;
  await prisma.cryptoKycAttempt.update({ where: { sessionId: s }, data: { createdAt: new Date(clock - 3 * 60 * 1000) } });
  fake.set(s, 'MANUAL_REVIEW');
  await kyc.runJobs();
  assert.equal((await kyc.status(u)).status, 'REVIEW');
  clock += 6 * 60 * 1000;
  await kyc.runJobs();
  await kyc.runJobs();
  assert.equal(told.filter((t) => t.to === 'reviewers' && t.userId === u.id && t.second).length, 1);
});

test('the wallet: no new crypto wallet until verified; a wallet already made is kept', async () => {
  const fake = fakePrembly();
  const { kyc } = make(fake);
  const wallet = { allowed: () => true, challenge: async () => ({ code: 'c' }), keepAddresses: async () => ({ ok: true }), receiveAddresses: async () => null, summary: async () => ({ enabled: true, network: 'test', wallet: null }) };
  const { call, close } = await serve(kyc, wallet);
  try {
    const u = await rider();
    const token = local.createLocalAccessToken(u.id, JWT_SECRET);
    assert.equal((await (await call('GET', '/wallet/own', { token })).json()).verifyFirst, true, 'the WhatsApp page is told to send them to the app');
    const r = await call('POST', '/wallet/own/challenge', { token, body: {} });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).code, 'VERIFY_FIRST');
    assert.equal((await call('POST', '/wallet/own/addresses', { token, body: {} })).status, 403, 'bringing one from another app too');
    await kyc.start(u, { ...DETAILS, bvn: bvnFor() });
    const s = (await prisma.cryptoKyc.findUnique({ where: { userId: u.id } })).sessionId;
    fake.set(s, 'VERIFIED');
    await kyc.settle(s);
    assert.equal((await call('POST', '/wallet/own/challenge', { token, body: {} })).status, 200);
    assert.equal((await (await call('GET', '/wallet/own', { token })).json()).verifyFirst, undefined, 'verified: no flag');

    const old = await rider();
    await prisma.cryptoAddress.create({ data: { userId: old.id, chain: 'stellar', network: 'test', address: `G${old.id.replace(/-/g, '').toUpperCase().padEnd(55, 'A')}` } });
    assert.equal((await call('POST', '/wallet/own/challenge', { token: local.createLocalAccessToken(old.id, JWT_SECRET), body: {} })).status, 200, 'kept');
  } finally {
    await close();
  }
});

test('the check off: the wallet works as before, and the app is told it is off', async () => {
  const wallet = { allowed: () => true, challenge: async () => ({ code: 'c' }) };
  const off = svc.createCryptoKyc({ config: null, env: ENV });
  const { call, close } = await serve(null, wallet);
  try {
    const u = await rider();
    const token = local.createLocalAccessToken(u.id, JWT_SECRET);
    assert.equal(await off.walletAllowed(u), true);
    assert.deepEqual(await (await call('GET', '/crypto-kyc', { token })).json(), { enabled: false });
    assert.equal((await call('POST', '/crypto-kyc/start', { token, body: DETAILS })).status, 403);
    assert.equal((await call('POST', '/wallet/own/challenge', { token, body: {} })).status, 200);
  } finally {
    await close();
  }
});

test('the rider routes: status, start, check now, the done page; drivers and strangers get nothing', async () => {
  const fake = fakePrembly();
  const { kyc } = make(fake);
  const { call, close } = await serve(kyc);
  try {
    const u = await rider();
    const token = local.createLocalAccessToken(u.id, JWT_SECRET);
    assert.equal((await call('GET', '/crypto-kyc')).status, 401);
    const st = await (await call('GET', '/crypto-kyc', { token })).json();
    assert.equal(st.status, 'NONE');
    assert.equal(st.prefill.legalName, 'Ada Chiamaka Okafor', 'the name from the profile');
    const bad = await call('POST', '/crypto-kyc/start', { token, body: { ...DETAILS, bvn: '12' } });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'Your BVN is 11 digits.');
    const started = await (await call('POST', '/crypto-kyc/start', { token, body: { ...DETAILS, bvn: bvnFor() } })).json();
    assert.ok(started.sessionUrl);
    const s = (await prisma.cryptoKyc.findUnique({ where: { userId: u.id } })).sessionId;
    fake.set(s, 'VERIFIED');
    const now = await (await call('POST', '/crypto-kyc/refresh', { token })).json();
    assert.equal(now.status, 'VERIFIED', 'back from Prembly: looked up at once');
    const done = await call('GET', '/crypto-kyc/done');
    assert.equal(done.status, 200);
    assert.match(await done.text(), /Go back to the Wheelers app/);

    const d = await rider({ role: 'DRIVER' });
    const dt = local.createLocalAccessToken(d.id, JWT_SECRET);
    assert.deepEqual(await (await call('GET', '/crypto-kyc', { token: dt })).json(), { enabled: false });
    assert.equal((await call('POST', '/crypto-kyc/start', { token: dt, body: { ...DETAILS, bvn: bvnFor() } })).status, 403);
  } finally {
    await close();
  }
});

test('admin: the Crypto checks tick is owners-only by default', () => {
  assert.equal(access.switchFor('GET', '/admin/crypto-kyc'), 'crypto-kyc');
  assert.equal(access.switchFor('POST', '/admin/crypto-kyc/x/approve'), 'crypto-kyc');
  assert.equal(access.effectiveAccess('STAFF', null)['crypto-kyc'], false);
  assert.equal(access.effectiveAccess('SUPPORT', null)['crypto-kyc'], false);
  assert.equal(access.effectiveAccess('OWNER', null)['crypto-kyc'], true);
  assert.equal(access.effectiveAccess('STAFF', { 'crypto-kyc': true })['crypto-kyc'], true, 'an owner ticks Ike');
});

test('session lookup: the organisation ID header goes only when it is set', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push(init.headers);
    return new Response(JSON.stringify({ status: true, response: { session_id: 'sess_abc123', verification_status: 'PENDING' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  await pk.lookupKycSession({ ...CONFIG, orgId: '' }, 'sess_abc123', fetchImpl);
  await pk.lookupKycSession(CONFIG, 'sess_abc123', fetchImpl);
  assert.equal(seen.length, 2);
  assert.ok(!('x-organisation-id' in seen[0]), 'no empty header');
  assert.equal(seen[0]['x-api-key'], 'test_sk_secret');
  assert.equal(seen[1]['x-organisation-id'], 'org-1');
});

// Prembly's real answer for a workflow run (21 Dec 2026, Timi's check, personal fields taken out): no
// verification_status at all, only "completed" words, the steps and the face match.
const REAL_RUN = () => ({
  consent: { face_step: 'email' },
  manual_review_reason: '',
  status: 'completed',
  process_status: 'completed',
  effective_status: 'completed',
  effective_current_step: null,
  current_step: '',
  completed_steps: [
    { status: 'completed', completed_at: '2026-12-21T01:33:12.553586+00:00', result: { verification_key: 'bvn' } },
    { status: 'completed', completed_at: '2026-12-21T01:33:21.660951+00:00', result: { status: 'completed' } },
  ],
  overall_result: '',
  verification_results: {
    'identity-liveness-verification': {
      liveness: { confidence: 100 },
      face_match: { status: 'success', confidence: 0.9957732391357422 },
      verification_type: 'kyc',
    },
  },
  completed_at: '2026-12-21 01:41:24',
});

test('a real completed workflow run is verified, with the lower of face match and liveness as the score', async () => {
  assert.deepEqual(pk.readWorkflowRun(REAL_RUN()), { kind: 'verified', result: 'COMPLETED' });
  assert.equal(pk.workflowConfidence(REAL_RUN()), 99.6);
  const fetchImpl = async () => new Response(JSON.stringify({ status: true, data: REAL_RUN() }), { status: 200, headers: { 'content-type': 'application/json' } });
  const answer = await pk.lookupKycSession(CONFIG, 'sess_abc123', fetchImpl);
  assert.equal(answer.kind, 'verified');
  assert.equal(answer.confidence, 99.6);
});

test('a workflow run is never verified on "completed" alone: a failed face, a failed step, a review, a screening hit or a missing face match', () => {
  const run = (change) => { const r = REAL_RUN(); change(r); return pk.readWorkflowRun(r).kind; };
  assert.equal(run((r) => { r.verification_results['identity-liveness-verification'].face_match.status = 'failed'; }), 'failed');
  assert.equal(run((r) => { r.completed_steps[0].status = 'failed'; }), 'failed');
  assert.equal(run((r) => { r.completed_steps[1].result.status = 'flagged'; }), 'review', 'a word we do not know goes to a person');
  assert.equal(run((r) => { r.manual_review_reason = 'Name mismatch'; }), 'review');
  assert.equal(run((r) => { r.overall_result = 'manual_review'; }), 'review');
  assert.equal(run((r) => { r.overall_result = 'rejected'; }), 'failed');
  assert.equal(run((r) => { delete r.verification_results['identity-liveness-verification'].face_match; }), 'review', 'no face match, no pass');
  assert.equal(run((r) => { r.completed_steps = []; }), 'review');
  assert.equal(run((r) => { r.verification_results['aml-screening'] = { status: 'completed', hits: [{ list: 'OFAC' }] }; }), 'review', 'a sanctions hit');
  assert.equal(run((r) => { r.verification_results['aml-screening'] = { status: 'completed', result: { pep: true } }; }), 'review', 'a PEP');
  assert.equal(run((r) => { r.verification_results['aml-screening'] = { status: 'completed', total_matches: 2 }; }), 'review');
  assert.equal(run((r) => { r.verification_results['aml-screening'] = { status: 'completed', hits: [], total_matches: 0 }; }), 'verified', 'screening that found nothing');
  assert.equal(run((r) => { r.risk_score = 40; }), 'review');
  assert.equal(run((r) => { r.completed_steps[1].step_type = 'aml_screening'; r.completed_steps[1].result.matches = [{ list: 'UN' }]; }), 'review', 'a hit in the step list');
  assert.equal(run((r) => { r.completed_steps[1].step_type = 'aml_screening'; r.completed_steps[1].result.matches = []; }), 'verified');
});

test('a workflow run still going waits; one held for approval is a review (it reaches our admin); an expired one expires', () => {
  const run = (change) => { const r = REAL_RUN(); change(r); return pk.readWorkflowRun(r).kind; };
  assert.equal(run((r) => { r.status = r.process_status = r.effective_status = 'in_progress'; r.completed_steps = r.completed_steps.slice(0, 1); }), 'pending');
  assert.equal(run((r) => { r.status = r.process_status = r.effective_status = 'in_progress'; r.effective_current_step = 'manual-approval-review'; }), 'review');
  assert.equal(run((r) => { r.effective_status = 'awaiting_approval'; }), 'review');
  assert.equal(run((r) => { r.effective_status = 'expired'; }), 'expired');
  // The documented shape is read as before.
  assert.equal(pk.readSessionStatus({ status: 'completed' }).kind, 'pending');
});

// Timi, 21 Dec 2026: the NIN is taken once, in the identity check, checked with Prembly, then handed to Linq.
test('NIN in the check: looked up against the name before the BVN session; wrong ones refused at no try; then handed over', async () => {
  const fake = fakePrembly();
  const looked = [];
  const handed = [];
  let answer = { ok: true, status: 'VERIFIED' };
  const kyc = svc.createCryptoKyc({
    config: CONFIG, fetchImpl: fake.fetchImpl, env: ENV,
    ninCheck: async (userId, nin, fullName) => { looked.push({ userId, nin, fullName }); return answer; },
    handOverNin: async (user, nin) => { handed.push({ id: user.id, nin }); return true; },
  });
  const u = await rider();
  await assert.rejects(kyc.start(u, { ...DETAILS, bvn: bvnFor(), nin: '123' }), (e) => e.code === 'NIN');
  for (const [code, status] of [['NIN_NOT_FOUND', 422], ['NIN_OTHER_NAME', 422], ['NIN_IN_USE', 422], ['NIN_TOO_MANY', 429], ['NIN_UNCHECKED', 503], ['NIN_SUSPENDED', 422]]) {
    answer = { ok: false, code, error: 'x' };
    await assert.rejects(kyc.start(u, { ...DETAILS, bvn: bvnFor(), nin: '12345678901' }), (e) => e.code === code && e.status === status && e.message === svc.KYC_ERRORS[code], code);
  }
  assert.equal(fake.calls.length, 0, 'no BVN session for a wrong NIN');
  assert.equal(await prisma.cryptoKycAttempt.count({ where: { userId: u.id } }), 0, 'no try used');
  answer = { ok: true, status: 'VERIFIED' };
  await kyc.start(u, { ...DETAILS, bvn: bvnFor(), nin: '123 4567 8901' });
  assert.deepEqual(looked.at(-1), { userId: u.id, nin: '12345678901', fullName: 'Ada Chiamaka Okafor' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(handed, [{ id: u.id, nin: '12345678901' }]);
  const row = await prisma.cryptoKyc.findUnique({ where: { userId: u.id } });
  assert.ok(!JSON.stringify(row).includes('12345678901'), 'the NIN is not kept on the check');
  // An app from before 21 Dec sends no NIN: the check still starts, nothing looked up or handed over.
  const old = await rider();
  const before = looked.length;
  await kyc.start(old, { ...DETAILS, bvn: bvnFor() });
  assert.equal(looked.length, before);
  assert.equal(handed.length, 1);
});

test('NIN already verified at sign-up: not looked up again, but it must be that same NIN', async () => {
  const fake = fakePrembly();
  let looked = 0;
  const kyc = svc.createCryptoKyc({ config: CONFIG, fetchImpl: fake.fetchImpl, env: ENV, ninCheck: async () => { looked += 1; return { ok: true, status: 'VERIFIED' }; }, handOverNin: async () => true });
  const u = await rider();
  await prisma.user.update({ where: { id: u.id }, data: { ninStatus: 'VERIFIED', ninHash: ninHash('11111111111', ENV) } });
  await assert.rejects(kyc.start(u, { ...DETAILS, bvn: bvnFor(), nin: '22222222222' }), (e) => e.code === 'NIN_NOT_YOURS');
  await kyc.start(u, { ...DETAILS, bvn: bvnFor(), nin: '11111111111' });
  assert.equal(looked, 0);
});
