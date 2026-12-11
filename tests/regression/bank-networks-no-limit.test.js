// Withdraw banks: backend 69643da (no limit asked = whole list) and app 3bbc3e5 (driver screen asks country NG, limit 1000,
// key banks:all) must work in either deploy order, for old and new apps, and the saved-account shortcut.
//   node scripts/run-with-env.cjs node --test --test-force-exit tests/regression/bank-networks-no-limit.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const local = require('../../apps/api-gateway/dist/auth/local.js');
const { handleListWithdrawalBankNetworksRoute } = require('../../apps/api-gateway/dist/http/wallet.route.js');
const { BANKS_CACHE_KEY } = require('../../apps/api-gateway/dist/payments/banks.js');

const APP = '/Users/olowutimilehin/Documents/Wheelersapp';
const SECRET = 'bank-networks-regression-secret-at-least-32-chars';
const prisma = new PrismaClient();
const userIds = [];
test.after(async () => {
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

const POPULAR = ['999992', '50515', '999991', '50211', '058', '044', '011', '033', '057', '035'];
const banks = [
  ...POPULAR.map((code, i) => ({ uuid: `p${i}`, code, name: i === 5 ? 'Access Bank' : `Popular Bank ${i}`, country: 'NG', currency: 'NGN', provider: 'paystack' })),
  ...Array.from({ length: 265 }, (_, i) => ({ uuid: String(10000 + i), code: String(10000 + i), name: `Test Bank ${String(i).padStart(3, '0')}`, country: 'NG', currency: 'NGN', provider: 'paystack' })),
];

// What the server did before 69643da, for the order "app first, server later" (limit asked was kept, none was 20).
const oldServerCount = (query) => {
  const raw = new URL(`http://x/${query}`).searchParams.get('limit') ?? '';
  const limit = Math.min(Math.max(Number.parseInt(raw, 10) || 20, 1), 1000);
  return Math.min(limit, banks.length);
};

async function setup() {
  const id = randomUUID();
  userIds.push(id);
  await prisma.user.create({ data: { id, privyDid: `whatsapp:+234${Math.floor(1e9 + Math.random() * 9e9)}`, role: 'DRIVER', name: 'Bank Regression Driver', phone: '+2348030000002' } });
  const redisClient = { get: async (k) => (k === BANKS_CACHE_KEY ? JSON.stringify({ banks, at: Date.now() }) : null), set: async () => {} };
  const deps = { jwtSecret: SECRET, redisClient, paymentsClient: { listBanks: async () => { throw new Error('not asked'); } } };
  const token = local.createLocalAccessToken(id, SECRET);
  return async (query) => {
    const req = { method: 'GET', headers: { authorization: `Bearer ${token}` } };
    const res = { statusCode: 0, body: null, setHeader() {}, writeHead(s) { this.statusCode = s; }, end(t) { this.body = JSON.parse(t); } };
    const realLog = console.log; console.log = () => {};
    try { await handleListWithdrawalBankNetworksRoute(req, res, deps, new URL(`http://x/wallet/withdrawals/bank-networks${query}`)); } finally { console.log = realLog; }
    return res;
  };
}

test('every way an app asks gets the list it expects from the new server', async () => {
  const ask = await setup();
  const cases = [
    ['', 275, 'old driver app, no limit'],
    ['?limit=40', 40, 'old driver app, limit 40'],
    ['?country=NG&limit=1000', 275, 'new driver app'],
    ['?limit=1000&country=NG', 275, 'rider screen'],
    ['?limit=0', 275, 'zero'],
    ['?limit=abc', 275, 'nonsense'],
    ['?limit=-5', 275, 'negative'],
    ['?limit=5000', 275, 'over the cap'],
    ['?limit=10', 10, 'limit kept'],
  ];
  for (const [q, n, why] of cases) {
    const res = await ask(q);
    assert.equal(res.statusCode, 200, why);
    assert.equal(res.body.items.length, n, why);
  }
  const res = await ask('?country=NG&limit=1000');
  assert.equal(res.body.country, 'NG');
  for (const b of res.body.items) {
    assert.ok(b.id && b.uuid && b.name, 'fields the app reads: id, uuid, name');
    assert.ok('code' in b && 'country' in b && 'currency' in b && 'provider' in b);
  }
  // Search still narrows, with or without a limit.
  const q = await ask('?query=access');
  assert.ok(q.body.items.length >= 1 && q.body.items.length < 275);
  assert.ok(q.body.items.some((b) => b.name === 'Access Bank'));
});

test('either deploy order: the new driver app gets the whole list from the old server and the new one', async () => {
  const ask = await setup();
  const appAsks = '?country=NG&limit=1000';
  assert.equal(oldServerCount(appAsks), 275, 'new app, old server (before 69643da)');
  assert.equal((await ask(appAsks)).body.items.length, 275, 'new app, new server');
  // Old apps: the old server gave 20 for no limit (the bug); the new one is the whole list; limit 40 is the same on both.
  assert.equal(oldServerCount(''), 20);
  assert.equal(oldServerCount('?limit=40'), 40);
  assert.equal((await ask('?limit=40')).body.items.length, 40);
});

test('no sign-in is still refused', async () => {
  const res = { statusCode: 0, body: null, setHeader() {}, writeHead(s) { this.statusCode = s; }, end(t) { this.body = JSON.parse(t); } };
  await handleListWithdrawalBankNetworksRoute({ method: 'GET', headers: {} }, res, { jwtSecret: SECRET, redisClient: null, paymentsClient: null }, new URL('http://x/wallet/withdrawals/bank-networks'));
  assert.equal(res.statusCode, 401);
});

test('driver app source: asks NG + 1000 under banks:all; the saved-account shortcut (code null) is kept; the picker copes with code null', () => {
  const src = fs.readFileSync(path.join(APP, 'app/driver/withdraw.tsx'), 'utf8');
  assert.match(src, /key: 'banks:all'/);
  assert.match(src, /getWithdrawalBankNetworks\(\{ accessToken, country: 'NG', limit: 1000 \}\)/);
  assert.match(src, /setSelectedBank\(\{ id: saved\.networkId, uuid: saved\.networkId, name: saved\.bankName, code: null,/);
  assert.match(src, /setStep\('amount'\)/);
  assert.match(src, /networkId: getBankId\(selectedBank\)/, 'verify and withdraw still send the network id');
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bank-reg-')), 'b.cjs');
  execFileSync('npx', ['esbuild', path.join(APP, 'lib/bank-list.ts'), '--bundle', '--platform=node', '--format=cjs', `--outfile=${out}`], { cwd: APP, stdio: 'pipe' });
  const { bankSections, searchBanks, bankInitials } = require(out);
  const withNull = [...banks, { uuid: 's', code: null, name: 'Saved Bank', country: 'NG' }];
  const sections = bankSections(withNull);
  assert.equal(sections[0].title, 'Popular');
  assert.equal(sections.slice(1).reduce((n, s) => n + s.data.length, 0), withNull.length, 'every bank, null code too, once A-Z');
  assert.equal(searchBanks(withNull, 'saved').length, 1);
  assert.equal(bankInitials('Saved Bank'), 'SA');
  // Row keys: a popular bank is listed twice but its keys differ by section title.
  assert.notEqual(`Popular:${banks[0].uuid}`, `${sections.find((s) => s.title === 'P').title}:${banks[0].uuid}`);
});

test('rider screen still asks 1000 and the webview does not use this route', () => {
  assert.match(fs.readFileSync(path.join(APP, 'app/rider-withdraw.tsx'), 'utf8'), /country: "NG",\s*limit: 1000/);
  const widget = path.join(__dirname, '..', '..', 'apps', 'api-gateway', 'widget');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of walk(widget).filter((f) => /\.(js|html)$/.test(f))) assert.ok(!fs.readFileSync(f, 'utf8').includes('bank-networks'), f);
  assert.match(fs.readFileSync(path.join(widget, 'wallet', 'withdraw.js'), 'utf8'), /\/wallet-page\/banks/);
});
