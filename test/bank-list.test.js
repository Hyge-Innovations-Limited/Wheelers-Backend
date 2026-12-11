// Withdraw: every Nigerian bank is listed (Paystack, page by page), the popular ones first and then
// every bank A–Z under its letter, each with its logo or its initials.
//
//   node --test test/bank-list.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PaymentsClient } = require('../packages/payments/dist/index.js');

test('Paystack: every page of banks, each bank once', async () => {
  const pages = {
    '': { status: true, data: [{ name: 'Access Bank', code: '044' }, { name: 'Zenith Bank', code: '057' }], meta: { next: 'cursor2' } },
    cursor2: { status: true, data: [{ name: 'Moniepoint MFB', code: '50515' }, { name: 'Zenith Bank', code: '057' }, { name: 'Closed MFB', code: '999', active: false }], meta: { next: null } },
  };
  const asked = [];
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    const u = new URL(url);
    asked.push(u.searchParams.toString());
    const body = pages[u.searchParams.get('next') ?? ''];
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  try {
    const client = new PaymentsClient({ secretKey: 'sk_test_x', maxRetries: 0 });
    const banks = await client.listBanks();
    assert.deepEqual(banks.map((b) => b.code), ['044', '057', '50515']);
    assert.equal(asked.length, 2);
    assert.match(asked[0], /use_cursor=true/);
    assert.match(asked[1], /next=cursor2/);
  } finally {
    global.fetch = realFetch;
  }
});

// The wallet screen names the bank of the last payout account on every open: it must not wait on Paystack for a
// list that rarely changes (Health page, 6 Dec 2026: 291 ms on Paystack per wallet open).
test('the bank list: a kept list answers at once; an old one is fetched again behind the answer; only no list at all waits', async () => {
  const { getBanks, BANKS_CACHE_KEY } = require('../apps/api-gateway/dist/payments/banks.js');
  const store = new Map();
  const kept = [];
  const redis = { get: async (key) => store.get(key) ?? null, set: async (key, value, ttl) => { store.set(key, value); kept.push(ttl); } };
  let calls = 0;
  let release;
  let list = [{ name: 'Access Bank', code: '044', uuid: 'a' }];
  const paystack = { listBanks: async () => { calls += 1; if (release === undefined) return list; await new Promise((r) => { release = r; }); return list; } };
  const settle = () => new Promise((r) => setImmediate(r));

  // Nothing kept: this one waits, and two asking together make one fetch.
  const [a, b] = await Promise.all([getBanks(paystack, redis), getBanks(paystack, redis)]);
  assert.deepEqual([a.length, b.length, calls], [1, 1, 1]);
  assert.ok(kept[0] >= 7 * 24 * 60 * 60, 'kept for days, not hours');

  // Kept and fresh: answered from the copy, Paystack not asked.
  assert.equal((await getBanks(paystack, redis))[0].code, '044');
  assert.equal(calls, 1);

  // Kept but seven hours old: answered at once from the copy while Paystack is still thinking; the new list is there next time.
  store.set(BANKS_CACHE_KEY, JSON.stringify({ banks: list, at: Date.now() - 7 * 60 * 60 * 1000 }));
  list = [{ name: 'Access Bank', code: '044', uuid: 'a' }, { name: 'New MFB', code: '777', uuid: 'n' }];
  release = null;
  assert.equal((await getBanks(paystack, redis)).length, 1, 'the old list, without waiting');
  assert.equal((await getBanks(paystack, redis)).length, 1, 'a second ask while it fetches starts no second fetch');
  await settle();
  assert.equal(calls, 2);
  release();
  await settle(); await settle();
  assert.equal((await getBanks(paystack, redis)).length, 2);
  assert.equal(calls, 2);

  // A copy kept by the server before this change (no time on it) counts as old; Paystack failing leaves it in place.
  store.set(BANKS_CACHE_KEY, JSON.stringify({ banks: list }));
  const failing = { listBanks: async () => { calls += 1; throw new Error('Paystack is down'); } };
  assert.equal((await getBanks(failing, redis)).length, 2);
  await settle();
  assert.equal(calls, 3);
  assert.equal(JSON.parse(store.get(BANKS_CACHE_KEY)).banks.length, 2);

  // No Redis: straight from Paystack, as before.
  release = undefined;
  assert.equal((await getBanks(paystack, null)).length, 2);
});

const widget = path.join(__dirname, '..', 'apps', 'api-gateway', 'widget');
function loadBanks() {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(widget, 'shared', 'banks.js'), 'utf8'), { window });
  // Plain copies of what the page's code returns (its arrays belong to another context).
  const plain = (fn) => (...args) => JSON.parse(JSON.stringify(fn(...args)));
  const B = window.WheelersBanks;
  return { ...B, sections: plain(B.sections), search: plain(B.search) };
}
const list = [
  { code: '058', name: 'Guaranty Trust Bank' }, { code: '044', name: 'Access Bank' }, { code: '999992', name: 'OPay Digital Services Limited (OPay)' },
  { code: '50515', name: 'Moniepoint MFB' }, { code: '090', name: '9 Payment Service Bank' }, { code: '232', name: 'Sterling Bank' },
  { code: '12345', name: 'access microfinance' },
];

test('withdraw bank list: popular first, then A–Z under letters, digits under #', () => {
  const B = loadBanks();
  const sections = B.sections(list);
  assert.deepEqual(sections.map((s) => s.title), ['Popular', '#', 'A', 'G', 'M', 'O', 'S']);
  assert.deepEqual(sections[0].banks.map((b) => b.code), ['999992', '50515', '058', '044']);
  assert.deepEqual(sections[2].banks.map((b) => b.name), ['Access Bank', 'access microfinance']);
  // Every bank is in the A–Z part, popular ones included.
  assert.equal(sections.slice(1).reduce((n, s) => n + s.banks.length, 0), list.length);
});

test('search: every match, names starting with it first', () => {
  const B = loadBanks();
  assert.deepEqual(B.search(list, 'acc').map((b) => b.code), ['044', '12345']);
  assert.deepEqual(B.search(list, 'bank').map((b) => b.code), ['090', '044', '058', '232']);
  assert.deepEqual(B.search(list, 'zzz'), []);
});

test('logos: a file for every code it names; initials for the rest', () => {
  const B = loadBanks();
  assert.equal(B.logoUrl('058'), '../shared/banks/058.png');
  assert.ok(fs.existsSync(path.join(widget, 'shared', 'banks', '058.png')));
  assert.equal(B.logoUrl('999992'), null);
  assert.equal(B.initials('OPay Digital Services Limited (OPay)'), 'OD');
  assert.equal(B.initials('Guaranty Trust Bank'), 'GT');
  assert.equal(B.initials('Kuda Bank'), 'KU');
  const files = fs.readdirSync(path.join(widget, 'shared', 'banks')).filter((f) => f.endsWith('.png'));
  for (const f of files) assert.ok(B.logoUrl(f.replace(/\.png$/, '')), `${f} is listed`);
});

// Timi, 11 Dec 2026: drivers saw few banks on Withdraw. The driver screen asks with no limit, and no limit was 20.
test('the app API: no limit is every bank (the driver screen asks with none); 40 and 1000 as asked', async () => {
  const { PrismaClient } = require('@prisma/client');
  const { randomUUID } = require('node:crypto');
  const local = require('../apps/api-gateway/dist/auth/local.js');
  const { handleListWithdrawalBankNetworksRoute } = require('../apps/api-gateway/dist/http/wallet.route.js');
  const { BANKS_CACHE_KEY } = require('../apps/api-gateway/dist/payments/banks.js');
  const prisma = new PrismaClient();
  const SECRET = 'bank-list-test-secret-at-least-32-characters';
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `whatsapp:+234${Math.floor(1e9 + Math.random() * 9e9)}`, role: 'DRIVER', name: 'Bank Test Driver', phone: '+2348030000001' } });
  const banks = Array.from({ length: 275 }, (_, i) => ({ uuid: String(10000 + i), code: String(10000 + i), name: `Test Bank ${String(i).padStart(3, '0')}`, country: 'NG', currency: 'NGN', provider: 'paystack' }));
  const redisClient = { get: async (k) => (k === BANKS_CACHE_KEY ? JSON.stringify({ banks, at: Date.now() }) : null), set: async () => {} };
  const deps = { jwtSecret: SECRET, redisClient, paymentsClient: { listBanks: async () => { throw new Error('not asked'); } } };
  const token = local.createLocalAccessToken(id, SECRET);
  const realLog = console.log;
  console.log = () => {};
  const ask = async (query) => {
    const req = { method: 'GET', headers: { authorization: `Bearer ${token}` } };
    const res = { statusCode: 0, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, writeHead(s) { this.statusCode = s; }, end(t) { this.body = JSON.parse(t); } };
    await handleListWithdrawalBankNetworksRoute(req, res, deps, new URL(`http://x/wallet/withdrawals/bank-networks${query}`));
    return res.body.items.length;
  };
  try {
    assert.equal(await ask(''), 275, 'no limit: every bank');
    assert.equal(await ask('?limit=40'), 40, 'older apps: 40');
    assert.equal(await ask('?limit=1000&country=NG'), 275, 'the rider screen');
    assert.equal(await ask('?limit=0'), 275, 'nonsense: every bank');
  } finally {
    console.log = realLog;
    await prisma.user.delete({ where: { id } }).catch(() => {});
    await prisma.$disconnect();
  }
});

test('the app API: verifying an account number: one typed with spaces still resolves; a long text is refused without being scanned', async () => {
  const { PrismaClient } = require('@prisma/client');
  const { randomUUID } = require('node:crypto');
  const local = require('../apps/api-gateway/dist/auth/local.js');
  const { handleVerifyWithdrawalBankAccountRoute } = require('../apps/api-gateway/dist/http/wallet.route.js');
  const prisma = new PrismaClient();
  const SECRET = 'bank-list-test-secret-at-least-32-characters';
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `whatsapp:+234${Math.floor(1e9 + Math.random() * 9e9)}`, role: 'DRIVER', name: 'Bank Test Driver', phone: '+2348030000002' } });
  const asked = [];
  const deps = { jwtSecret: SECRET, redisClient: { get: async () => null, set: async () => {} }, paymentsClient: { validateBankAccount: async (a) => { asked.push(a); return { account_number: a.accountNumber, account_name: 'ADA OBI', bank_code: a.bankCode }; }, listBanks: async () => [] } };
  const token = local.createLocalAccessToken(id, SECRET);
  const ask = async (accountNumber) => {
    const raw = [Buffer.from(JSON.stringify({ accountNumber, bankUuid: '057' }))];
    const req = { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { for (const c of raw) yield c; } };
    const res = { statusCode: 0, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, writeHead(s) { this.statusCode = s; }, end(t) { this.body = JSON.parse(t); } };
    await handleVerifyWithdrawalBankAccountRoute(req, res, deps);
    return res;
  };
  const realLog = console.log; console.log = () => {};
  try {
    assert.equal((await ask('0123 456 789')).statusCode, 200);
    assert.equal(asked.at(-1).accountNumber, '0123456789');
    const t0 = process.hrtime.bigint();
    const long = await ask(' '.repeat(10_000_000) + '0123456789');
    assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 1000, 'a huge text was scanned');
    assert.equal(long.statusCode, 400);
    assert.equal(asked.length, 1, 'a long text asked the bank nothing');
  } finally {
    console.log = realLog;
    await prisma.user.delete({ where: { id } }).catch(() => {});
    await prisma.$disconnect();
  }
});
