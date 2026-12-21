/**
 * Naira → crypto through Linq (21 Dec 2026): the Naira box on Receive. A stand-in Linq built from its docs
 * (plan memory/plans/2026-12-20-linq-crypto-kyc.md §10); the real one has no testnet.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID, createHmac } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');

const cfg = require('../apps/api-gateway/dist/linq/config.js');
const client = require('../apps/api-gateway/dist/linq/client.js');
const svc = require('../apps/api-gateway/dist/linq/service.js');
const { handleLinqRoute } = require('../apps/api-gateway/dist/linq/routes.js');
const local = require('../apps/api-gateway/dist/auth/local.js');

const prisma = new PrismaClient();
const JWT_SECRET = 'test-secret-that-is-at-least-32-characters-long';
const SECRET = 'whsec_linq_tests';
const CONFIG = { mode: 'on', testers: new Set(), apiKey: 'biz_test_key', webhookSecret: SECRET, baseUrl: 'https://linq.test', minUsdc: 1, timeoutMs: 5000 };
const STELLAR = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

/** Linq as its docs show it. */
function fakeLinq() {
  const calls = [];
  const orders = new Map();
  const state = { rate: 1546.15, trusts: true, ninOk: true, rateDown: false, orderDown: false };
  const json = (body, status = 200) => new Response(typeof body === 'number' ? String(body) : JSON.stringify(body), { status });
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path: u.pathname, query: Object.fromEntries(u.searchParams), method: init.method, headers: init.headers, body });
    if (u.pathname === '/onramprate') return state.rateDown ? json({ message: 'Rate fetch failed' }, 503) : json(state.rate);
    if (init.headers['x-api-key'] !== CONFIG.apiKey) return json({ message: 'Missing or invalid API key' }, 401);
    if (u.pathname === '/b2b/customers') return json({ customerRef: body.customerRef, verified: false, created: true });
    if (u.pathname === '/b2b/customers/kyc') return state.ninOk ? json({ customerRef: body.customerRef, verified: true, status: 'verified' }) : json({ message: 'NIN could not be verified' }, 400);
    if (u.pathname === '/b2b/stellar/trustline') return json({ address: u.searchParams.get('address'), valid: true, trustsUSDC: state.trusts });
    if (u.pathname === '/b2b/onramp') {
      if (state.orderDown) return json({ message: 'down' }, 500);
      const orderId = randomUUID();
      const amountNgn = Math.round((body.amountStableCoin * body.rate + 50) * 100) / 100;
      const o = { orderId, customerRef: body.customerRef, accountNumber: '9876543210', bankName: 'Wema Bank', amountNgn, amountStableCoin: body.amountStableCoin, fee: 50, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(), status: 'awaiting payment', accountName: 'Linq Onramp Payment' };
      orders.set(orderId, o);
      return json(o);
    }
    if (u.pathname === '/b2b/onramp/status') {
      const o = orders.get(u.searchParams.get('orderId'));
      if (!o || o.customerRef !== u.searchParams.get('customerRef')) return json({ message: 'Not found' }, 404);
      return json({ orderId: o.orderId, customerRef: o.customerRef, status: o.status, amount: o.amountStableCoin, amountNgn: o.amountNgn, bankName: o.bankName, accountNumber: o.accountNumber, accountName: o.accountName });
    }
    return json({ message: 'Not found' }, 404);
  };
  return { calls, orders, state, fetchImpl, set: (orderId, status) => { orders.get(orderId).status = status; } };
}

const made = [];
async function rider({ role = 'RIDER', email = 'ada@example.com', kyc = 'VERIFIED', ninDone = false, wallet = true, phone = '+2348031234567' } = {}) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:linq:${id}`, role, name: 'Ada Okafor', email: email ? `${id.slice(0, 8)}.${email}` : null, phone } });
  made.push(id);
  if (kyc) await prisma.cryptoKyc.create({ data: { userId: id, status: kyc, tier: kyc === 'VERIFIED' ? 1 : 0, legalName: 'Ada Chiamaka Okafor', linqVerifiedAt: ninDone ? new Date() : null } });
  const address = `${STELLAR.slice(0, 20)}${id.replace(/-/g, '').slice(0, 36).toUpperCase().replace(/[^A-Z2-7]/g, 'A')}`.slice(0, 56);
  if (wallet) await prisma.cryptoAddress.create({ data: { userId: id, chain: 'stellar', network: 'main', address } });
  return { id, role, phone, address };
}
const make = (fake, extra = {}) => svc.createLinq({ config: { ...CONFIG, ...extra }, walletNetwork: extra.walletNetwork ?? 'main', fetchImpl: fake.fetchImpl });

async function serve(linq) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (await handleLinqRoute(req, res, { jwtSecret: JWT_SECRET, linq, awaitWebhook: true }, url)) return;
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, path, { userId, body, headers = {}, raw } = {}) => fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(userId ? { authorization: `Bearer ${local.createLocalAccessToken(userId, JWT_SECRET)}` } : {}), ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  return { call, close: () => new Promise((r) => server.close(r)) };
}

test.before(() => { console.warn = () => {}; console.info = () => {}; console.error = () => {}; });
test.after(async () => {
  await prisma.linqOrder.deleteMany({ where: { userId: { in: made } } });
  await prisma.cryptoSend.deleteMany({ where: { userId: { in: made } } });
  await prisma.cryptoKyc.deleteMany({ where: { userId: { in: made } } });
  await prisma.cryptoAddress.deleteMany({ where: { userId: { in: made } } });
  await prisma.user.deleteMany({ where: { id: { in: made } } });
  await prisma.$disconnect();
});

test('config: off by default; testers fall back to the crypto check, then the wallet; drivers never', () => {
  assert.equal(cfg.linqConfigFromEnv({}), null);
  assert.equal(cfg.linqConfigFromEnv({ LINQ: 'testers' }), null, 'no key');
  const c = cfg.linqConfigFromEnv({ LINQ: 'testers', LINQ_API_KEY: 'k', CRYPTO_KYC_TESTERS: '+2349015208215', CRYPTO_OWN_KEYS_TESTERS: '08031234567' });
  assert.equal(c.baseUrl, cfg.LINQ_DEFAULT_BASE_URL);
  assert.equal(c.minUsdc, 1);
  assert.ok(c.testers.has('2349015208215') && !c.testers.has('2348031234567'), 'the crypto check testers first');
  assert.equal(cfg.linqAllowed(c, { phone: '09015208215', role: 'RIDER' }), true);
  assert.equal(cfg.linqAllowed(c, { phone: '09015208215', role: 'DRIVER' }), false);
  assert.equal(cfg.linqConfigFromEnv({ LINQ: 'on', LINQ_API_KEY: 'k', LINQ_BASE_URL: 'http://plain' }), null);
  assert.equal(cfg.linqConfigFromEnv({ LINQ: 'on', LINQ_API_KEY: 'k', LINQ_MIN_USDC: '0' }), null);
});

test('rules: NIN, phone as Linq writes it, where an order stands', () => {
  assert.equal(svc.cleanNin('123 4567-8901'), '12345678901');
  for (const bad of ['1234567890', 'abc', '', null, '1'.repeat(41)]) assert.equal(svc.cleanNin(bad), null, String(bad));
  assert.equal(svc.localPhone('+2349015208215'), '09015208215');
  assert.equal(svc.orderStep('awaiting payment'), 'pay');
  assert.equal(svc.orderStep('fiat received'), 'received');
  assert.equal(svc.orderStep('processing: sending crypto'), 'sending');
  assert.equal(svc.orderStep('processing: fiat refund in progress'), 'refunding');
  assert.equal(svc.orderStep('completed'), 'done');
  assert.equal(client.stageOf('completed'), 'DONE');
  assert.equal(client.stageOf('fiat refunded'), 'ENDED');
  assert.equal(client.stageOf('processing: in fiat refund queue'), 'OPEN');
});

test('steps: verify, email, NIN (sent to Linq, never kept), wallet, USDC on Stellar, then ready', async () => {
  const fake = fakeLinq();
  const linq = make(fake);
  assert.equal((await linq.status(await rider({ kyc: 'PENDING' }))).step, 'verify');
  assert.equal((await linq.status(await rider({ email: null }))).step, 'email');
  const u = await rider();
  assert.equal((await linq.status(u)).step, 'nin');
  await assert.rejects(linq.confirmNin(u, { nin: '123' }), { code: 'NIN' });
  const after = await linq.confirmNin(u, { nin: '12345678901' });
  assert.equal(after.step, 'ready');
  const sent = fake.calls.find((c) => c.path === '/b2b/customers');
  assert.equal(sent.body.customerRef, u.id);
  assert.equal(sent.body.firstName, 'Ada');
  assert.equal(sent.body.lastName, 'Okafor');
  assert.equal(sent.body.phone, '08031234567');
  assert.equal(fake.calls.find((c) => c.path === '/b2b/customers/kyc').body.nin, '12345678901');
  const row = await prisma.cryptoKyc.findUnique({ where: { userId: u.id } });
  assert.ok(row.linqVerifiedAt);
  assert.ok(!JSON.stringify(row).includes('12345678901'), 'the NIN is never kept');
  assert.equal((await linq.status(await rider({ ninDone: true, wallet: false }))).step, 'wallet');
  // USDC off no longer stops the screen (the app switches it on in the same tap); the status says so.
  fake.state.trusts = false;
  const off = await linq.status(await rider({ ninDone: true }));
  assert.equal(off.step, 'ready');
  assert.equal(off.stellar.usdcOn, false);
  fake.state.trusts = true;
  fake.state.ninOk = false;
  await assert.rejects(linq.confirmNin(await rider(), { nin: '12345678901' }), { code: 'NIN_FAILED' });
});

test('an order: Linq rate as it is, Linq bank account kept, one unpaid at a time, ₦75,000 a day', async () => {
  const fake = fakeLinq();
  const linq = make(fake);
  const u = await rider({ ninDone: true });
  await assert.rejects(linq.order(u, { amountUsdc: 0.5, walletAddress: u.address }), { code: 'AMOUNT_LOW' });
  await assert.rejects(linq.order(u, { amountUsdc: 60, walletAddress: u.address }), { code: 'OVER_LIMIT' }, '60 × ₦1,546 is over ₦75,000');
  const o = await linq.order(u, { amountUsdc: 10, walletAddress: u.address });
  assert.equal(o.accountNumber, '9876543210');
  assert.equal(o.bankName, 'Wema Bank');
  assert.equal(o.amountNgn, 15511.5);
  assert.equal(o.step, 'pay');
  const sent = fake.calls.find((c) => c.path === '/b2b/onramp').body;
  assert.equal(sent.rate, 1546.15, 'USDC: Linq rate passed as is');
  assert.deepEqual(sent.coin, { stellar: true });
  assert.equal(sent.customerRef, u.id);
  assert.match(sent.walletAddress, /^G/);
  await assert.rejects(linq.order(u, { amountUsdc: 5, walletAddress: u.address }), { code: 'ORDER_OPEN' });
  assert.equal((await linq.status(u)).order.id, o.id);
  // Paid and delivered: the next order is allowed, the day's total counts both.
  const row = await prisma.linqOrder.findUnique({ where: { id: o.id } });
  fake.set(row.orderId, 'completed');
  await prisma.linqOrder.update({ where: { id: o.id }, data: { lastCheckedAt: new Date(0) } });
  assert.equal((await linq.orderNow(u, o.id)).step, 'done');
  const s = await linq.status(u);
  assert.equal(s.order, null);
  assert.equal(s.leftTodayNgn, 75000 - 15511.5);
  await assert.rejects(linq.order(u, { amountUsdc: 40, walletAddress: u.address }), { code: 'OVER_LIMIT' });
  // Linq down: nothing made, the rider told in our words.
  fake.state.orderDown = true;
  await assert.rejects(linq.order(u, { amountUsdc: 2, walletAddress: u.address }), { code: 'UNAVAILABLE' });
  fake.state.rateDown = true;
  fake.state.orderDown = false;
  await assert.rejects(linq.order(u, { amountUsdc: 2, walletAddress: u.address }), { code: 'UNAVAILABLE' });
});

test('an unpaid order past its time no longer blocks a new one', async () => {
  const fake = fakeLinq();
  const linq = make(fake);
  const u = await rider({ ninDone: true });
  const o = await linq.order(u, { amountUsdc: 2, walletAddress: u.address });
  await prisma.linqOrder.update({ where: { id: o.id }, data: { expiresAt: new Date(Date.now() - 60_000), lastCheckedAt: new Date(0) } });
  const next = await linq.order(u, { amountUsdc: 3, walletAddress: u.address });
  assert.notEqual(next.id, o.id);
  assert.deepEqual((await linq.status(u)).recent, [], 'Activity: nothing until money arrives');
  fake.set((await prisma.linqOrder.findUnique({ where: { id: next.id } })).orderId, 'fiat received');
  await prisma.linqOrder.update({ where: { id: next.id }, data: { lastCheckedAt: new Date(0) } });
  await linq.orderNow(u, next.id);
  assert.deepEqual((await linq.status(u)).recent.map((r) => [r.id, r.step]), [[next.id, 'received']], 'the naira arrived: it shows');
});

test('the webhook: only a signed one, and even then Linq is asked; an order of another rider is never shown', async () => {
  const fake = fakeLinq();
  const linq = make(fake);
  const { call, close } = await serve(linq);
  try {
    const u = await rider({ ninDone: true });
    const o = await (await call('POST', '/wallet/own/naira/order', { userId: u.id, body: { amountUsdc: 4, walletAddress: u.address } })).json();
    const row = await prisma.linqOrder.findUnique({ where: { id: o.id } });
    const raw = JSON.stringify({ event: 'order.completed', orderId: row.orderId, customerRef: u.id, status: 'completed' });
    const sig = 'sha256=' + createHmac('sha256', SECRET).update(raw).digest('hex');
    assert.equal((await call('POST', '/linq/webhook', { raw, headers: { 'x-linq-signature': 'sha256=' + createHmac('sha256', 'wrong').update(raw).digest('hex') } })).status, 401);
    // Signed, but Linq still says unpaid: nothing moves.
    assert.equal((await call('POST', '/linq/webhook', { raw, headers: { 'x-linq-signature': sig } })).status, 200);
    assert.equal((await prisma.linqOrder.findUnique({ where: { id: o.id } })).stage, 'OPEN', 'the body is never believed');
    fake.set(row.orderId, 'completed');
    assert.equal((await call('POST', '/linq/webhook', { raw, headers: { 'x-linq-signature': sig } })).status, 200);
    assert.equal((await prisma.linqOrder.findUnique({ where: { id: o.id } })).stage, 'DONE');
    const other = await rider({ ninDone: true });
    assert.equal((await call('GET', `/wallet/own/naira/order/${o.id}`, { userId: other.id })).status, 404);
    assert.equal((await call('GET', `/wallet/own/naira/order/${o.id}`, { userId: u.id })).status, 200);
    assert.equal((await call('GET', '/wallet/own/naira')).status, 401);
    const bad = await call('POST', '/wallet/own/naira/nin', { userId: u.id, body: { nin: 'x' } });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).code, 'NIN');
  } finally {
    await close();
  }
});

test('off, a driver, or a wallet not on mainnet: no Naira box', async () => {
  const fake = fakeLinq();
  assert.deepEqual(await make(fake).status(await rider({ role: 'DRIVER' })), { enabled: false });
  assert.deepEqual(await make(fake, { walletNetwork: 'test' }).status(await rider()), { enabled: false });
  const { call, close } = await serve(null);
  try {
    const u = await rider();
    assert.deepEqual(await (await call('GET', '/wallet/own/naira', { userId: u.id })).json(), { enabled: false });
    assert.equal((await call('POST', '/wallet/own/naira/order', { userId: u.id, body: { amountUsdc: 2, walletAddress: u.address } })).status, 403);
    assert.equal((await call('POST', '/linq/webhook', { raw: '{}' })).status, 404);
  } finally {
    await close();
  }
});

test('audit: two orders at once never both pass (one open order, one day limit), the lock is per rider', async () => {
  const fake = fakeLinq();
  const linq = make(fake);
  const u = await rider({ ninDone: true });
  const v = await rider({ ninDone: true });
  const tries = await Promise.allSettled([1, 2, 3, 4, 5].map(() => linq.order(u, { amountUsdc: 10, walletAddress: u.address })));
  const made = tries.filter((t) => t.status === 'fulfilled');
  assert.equal(made.length, 1, 'only one of five taps at once makes an order');
  for (const t of tries.filter((t) => t.status === 'rejected')) assert.equal(t.reason.code, 'ORDER_OPEN');
  assert.equal(await prisma.linqOrder.count({ where: { userId: u.id } }), 1);
  assert.equal(fake.calls.filter((c) => c.path === '/b2b/onramp').length, 1, 'Linq was asked once');
  // Another rider at the same moment is not held up by the first one's lock.
  const [a, b] = await Promise.all([linq.order(v, { amountUsdc: 3, walletAddress: v.address }), linq.status(u)]);
  assert.ok(a.id);
  assert.equal(b.order.id, made[0].value.id);
});

test('audit: the deposit goes only to the wallet on the rider\'s own phone; a swapped or missing address is refused before Linq is asked', async () => {
  const fake = fakeLinq();
  const linq = make(fake);
  const u = await rider({ ninDone: true });
  await assert.rejects(linq.order(u, { amountUsdc: 5 }), { code: 'WALLET_MISMATCH' }, 'no address from the phone');
  await assert.rejects(linq.order(u, { amountUsdc: 5, walletAddress: STELLAR }), { code: 'WALLET_MISMATCH' }, 'a thief swapped the kept address');
  assert.equal(fake.calls.filter((c) => c.path === '/b2b/onramp').length, 0);
  const o = await linq.order(u, { amountUsdc: 5, walletAddress: ` ${u.address} ` });
  assert.equal(o.walletAddress, u.address, 'the app is told where it goes');
  assert.equal(fake.calls.find((c) => c.path === '/b2b/onramp').body.walletAddress, u.address);
});

test('audit: Linq naming another wallet for the order is refused; a long number in Linq\'s error never reaches the logs', async () => {
  const other = async () => new Response(JSON.stringify({ orderId: 'o1', accountNumber: '9876543210', bankName: 'Wema Bank', amountNgn: 7780, amountStableCoin: 5, fee: 50, expiresAt: new Date(Date.now() + 1800000).toISOString(), status: 'awaiting payment', walletAddress: STELLAR }), { status: 200 });
  const a = await client.createOnramp(CONFIG, { customerRef: 'c', amountUsdc: 5, walletAddress: 'GOTHER', rate: 1546 }, other);
  assert.equal(a.ok, false);
  const nin = async () => new Response(JSON.stringify({ message: 'NIN 12345678901 not found' }), { status: 400 });
  const b = await client.verifyCustomerNin(CONFIG, 'c', '12345678901', nin);
  assert.equal(b.ok, false);
  assert.doesNotMatch(b.detail, /12345678901/);
});


// Timi, 21 Dec 2026: pick USDC or XLM, type naira, see the account. Linq delivers on Stellar only.
const withChain = (fake, chain, xlm = 0.3) => svc.createLinq({
  config: CONFIG, walletNetwork: 'main', fetchImpl: fake.fetchImpl,
  stellarAccount: async () => chain, xlmUsd: async () => xlm,
});

test('naira in: USDC or XLM, the coins worked out on the server, rounded down', async () => {
  assert.equal(svc.coinsForNaira(15511.5, 1546.15, 50), 10);
  assert.equal(svc.coinsForNaira(10000, 463.85, 50), 21.45);
  assert.equal(svc.coinsForNaira(50, 1546.15, 50), 0);
  const fake = fakeLinq();
  const linq = withChain(fake, { started: true, usdcOn: true });
  const u = await rider({ ninDone: true });
  const s = await linq.status(u);
  assert.deepEqual(s.coins.map((c) => [c.coin, c.chain, c.rate]), [['USDC', 'stellar', 1546.15], ['XLM', 'stellar', 463.85]]);
  assert.deepEqual(s.stellar, { started: true, usdcOn: true });
  assert.equal(s.minNgn, Math.ceil(1546.15 + 50));
  await assert.rejects(linq.order(u, { coin: 'BTC', amountNgn: 5000, walletAddress: u.address }), { code: 'COIN' });
  await assert.rejects(linq.order(u, { coin: 'XLM', amountUsdc: 5, walletAddress: u.address }), { code: 'AMOUNT' }, 'XLM only by naira');
  await assert.rejects(linq.order(u, { coin: 'XLM', amountNgn: 500, walletAddress: u.address }), { code: 'AMOUNT_LOW' }, 'under $1');
  const o = await linq.order(u, { coin: 'XLM', amountNgn: 10000, walletAddress: u.address });
  const sent = fake.calls.filter((c) => c.path === '/b2b/onramp').pop().body;
  assert.deepEqual(sent.coin, { xlm: true });
  assert.equal(sent.rate, 463.85, 'XLM: Linq rate × XLM in dollars');
  assert.equal(sent.amountStableCoin, 21.45);
  assert.equal(o.coin, 'XLM');
  assert.equal(o.amountCoin, 21.45);
  assert.ok(o.amountNgn <= 10000, 'never more naira than typed');
  const row = await prisma.linqOrder.findUnique({ where: { id: o.id } });
  assert.equal(row.coin, 'XLM');
  assert.equal(row.rate, 463.85);
  // USDC by naira, another rider.
  const v = await rider({ ninDone: true });
  const p = await linq.order(v, { coin: 'USDC', amountNgn: 15511.5, walletAddress: v.address });
  assert.equal(p.amountCoin, 10);
  assert.equal(p.amountNgn, 15511.5);
  assert.deepEqual(fake.calls.filter((c) => c.path === '/b2b/onramp').pop().body.coin, { stellar: true });
});

test('the Stellar account must be able to take the coins: never started refuses both, USDC off refuses USDC only', async () => {
  const fake = fakeLinq();
  const u = await rider({ ninDone: true });
  await assert.rejects(withChain(fake, { started: false, usdcOn: false }).order(u, { coin: 'XLM', amountNgn: 5000, walletAddress: u.address }), { code: 'NEED_START' });
  await assert.rejects(withChain(fake, { started: false, usdcOn: false }).order(u, { coin: 'USDC', amountNgn: 5000, walletAddress: u.address }), { code: 'NEED_START' });
  const off = withChain(fake, { started: true, usdcOn: false });
  await assert.rejects(off.order(u, { coin: 'USDC', amountNgn: 5000, walletAddress: u.address }), { code: 'NEED_USDC' });
  assert.equal(fake.calls.filter((c) => c.path === '/b2b/onramp').length, 0, 'nothing asked of Linq');
  const o = await off.order(u, { coin: 'XLM', amountNgn: 5000, walletAddress: u.address });
  assert.equal(o.coin, 'XLM');
  // No XLM price: XLM is not offered and cannot be ordered.
  const v = await rider({ ninDone: true });
  const noPrice = withChain(fake, { started: true, usdcOn: true }, null);
  assert.equal((await noPrice.status(v)).coins[1].rate, null);
  await assert.rejects(noPrice.order(v, { coin: 'XLM', amountNgn: 5000, walletAddress: v.address }), { code: 'UNAVAILABLE' });
});

test('the NIN from the identity check goes to Linq once, before the check ends; a failure never throws', async () => {
  const fake = fakeLinq();
  const linq = make(fake);
  const u = await rider({ kyc: 'PENDING' });
  assert.equal(await linq.handOverNin(u, '12345678901'), true);
  const row = await prisma.cryptoKyc.findUnique({ where: { userId: u.id } });
  assert.ok(row.linqVerifiedAt);
  assert.ok(!JSON.stringify(row).includes('12345678901'));
  assert.equal(await linq.handOverNin(u, '12345678901'), true, 'again: nothing sent twice');
  assert.equal(fake.calls.filter((c) => c.path === '/b2b/customers/kyc').length, 1);
  fake.state.ninOk = false;
  assert.equal(await linq.handOverNin(await rider({ kyc: 'PENDING' }), '12345678901'), false);
  assert.equal(await make(fake, { mode: 'testers' }).handOverNin(await rider({ kyc: 'PENDING' }), '12345678901'), false, 'not allowed: nothing sent');
});

/* ------------------------------------------------------------- v2: one all-in price, finished by the phone */

const FEE = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
function v2(fake, chain, { xlm = 0.3, xlmPerUsdc = 3.4, fee = FEE } = {}) {
  const store = new Map();
  const alerts = [];
  const linq = svc.createLinq({
    config: { ...CONFIG, feeAddress: fee, marginPercent: 2, xlmBufferPercent: 3 },
    walletNetwork: 'main', fetchImpl: fake.fetchImpl,
    stellarAccount: async () => ({ started: chain.started, usdcOn: chain.usdcOn }),
    stellarBalances: async () => ({ ...chain }),
    xlmUsd: async () => xlm,
    xlmForUsdc: async (usdc) => usdc * xlmPerUsdc,
    quotes: { get: async (k) => store.get(k) ?? null, set: async (k, v) => { store.set(k, v); } },
    alert: (note) => alerts.push(note),
  });
  return { linq, store, alerts };
}
const move = (u, data) => prisma.cryptoSend.create({ data: { userId: u.id, chain: 'stellar', network: 'main', txHash: randomUUID(), status: 'SUCCESS', ...data } });
async function deliver(fake, linq, u, id) {
  const row = await prisma.linqOrder.findUnique({ where: { id } });
  fake.set(row.orderId, 'completed');
  await prisma.linqOrder.update({ where: { id }, data: { lastCheckedAt: new Date(0) } });
  return linq.orderNow(u, id);
}

test('v2 quote: one price with every fee in, held a minute; the rider gets exactly what was shown', async () => {
  const fake = fakeLinq();
  const chain = { started: true, usdcOn: true, spendableXlm: 5, usdc: 0 };
  const { linq, store } = v2(fake, chain);
  const u = await rider({ ninDone: true });
  const q = await linq.quote(u, { coin: 'USDC', amountNgn: 15461.5 });
  assert.equal(q.get, 10);
  assert.equal(q.payNgn, Math.round((10.2 * 1546.15 + 50) * 100) / 100, 'Linq fee + 2% margin, one figure');
  assert.ok(new Date(q.expiresAt).getTime() - Date.now() <= 60_000);
  assert.equal(q.needsUsdc, false);
  assert.deepEqual((await linq.status(u)).quote, { minNgn: 1547, newWallet: true });
  // Another rider cannot use it; an unknown one has run out.
  const v = await rider({ ninDone: true });
  await assert.rejects(linq.order(v, { quoteId: q.quoteId, walletAddress: v.address }), { code: 'QUOTE_EXPIRED' });
  await assert.rejects(linq.order(u, { quoteId: randomUUID(), walletAddress: u.address }), { code: 'QUOTE_EXPIRED' });
  await assert.rejects(linq.order(u, { quoteId: q.quoteId, walletAddress: v.address }), { code: 'WALLET_MISMATCH' });
  // Linq's price moved more than half a percent: the rider sees the new one first.
  fake.state.rate = 1546.15 * 1.01;
  await assert.rejects(linq.order(u, { quoteId: q.quoteId, walletAddress: u.address }), { code: 'RATE_CHANGED' });
  fake.state.rate = 1546.15;
  const o = await linq.order(u, { quoteId: q.quoteId, walletAddress: u.address });
  const sent = fake.calls.filter((c) => c.path === '/b2b/onramp').pop().body;
  assert.deepEqual(sent.coin, { stellar: true });
  assert.equal(sent.amountStableCoin, 10.2, 'Linq sends what is shown plus our margin');
  assert.equal(o.route, 'DIRECT');
  assert.equal(o.getAmount, 10);
  assert.equal(o.amountNgn, q.payNgn);
  assert.equal(store.get(`linq:quote:${q.quoteId}`), '', 'used once');
  // Delivered: the phone sends the margin on, then it is done.
  const d = await deliver(fake, linq, u, o.id);
  assert.equal(d.finishState, 'NEEDED');
  assert.deepEqual(d.finish, { step: 'pay', coin: 'USDC', units: '2000000', to: FEE });
  assert.equal((await linq.status(u)).finishing.id, o.id);
  const wrong = await move(u, { kind: 'send', coin: 'USDC', units: '2000000', toAddress: STELLAR });
  await assert.rejects(linq.finish(u, o.id, { step: 'pay', moveId: wrong.id }), { code: 'FINISH_STEP' }, 'not to our fee wallet');
  const small = await move(u, { kind: 'send', coin: 'USDC', units: '1000000', toAddress: FEE });
  await assert.rejects(linq.finish(u, o.id, { step: 'pay', moveId: small.id }), { code: 'FINISH_STEP' }, 'less than the margin');
  const waiting = await move(u, { kind: 'send', coin: 'USDC', units: '2000000', toAddress: FEE, status: 'SUBMITTED' });
  await assert.rejects(linq.finish(u, o.id, { step: 'pay', moveId: waiting.id }), { code: 'FINISH_PENDING' });
  await assert.rejects(linq.finish(v, o.id, { step: 'pay', moveId: waiting.id }), { code: 'NOT_FOUND' });
  await prisma.cryptoSend.update({ where: { id: waiting.id }, data: { status: 'SUCCESS' } });
  const done = await linq.finish(u, o.id, { step: 'pay', moveId: waiting.id });
  assert.equal(done.finishState, 'DONE');
  assert.equal(done.finish, null);
  assert.equal((await prisma.linqOrder.findUnique({ where: { id: o.id } })).marginPaid, 0.2);
  assert.equal((await linq.status(u)).finishing, null);
  assert.deepEqual((await linq.status(u)).recent.map((r) => [r.id, r.step, r.finishState]), [[o.id, 'done', 'DONE']], 'in Activity, done');
  await assert.rejects(linq.finish(u, o.id, { step: 'pay', moveId: waiting.id }), { code: 'NOTHING_TO_FINISH' });
});

test('v2 new wallet: Linq sends XLM (which opens it) with a buffer; the phone swaps to exactly what was shown and sends the rest on', async () => {
  const fake = fakeLinq();
  const chain = { started: false, usdcOn: false, spendableXlm: 0, usdc: 0 };
  const { linq, alerts } = v2(fake, chain);
  const u = await rider({ ninDone: true });
  const q = await linq.quote(u, { coin: 'USDC', amountNgn: 15461.5 });
  assert.equal(q.get, 10);
  const o = await linq.order(u, { quoteId: q.quoteId, walletAddress: u.address });
  const sent = fake.calls.filter((c) => c.path === '/b2b/onramp').pop().body;
  assert.deepEqual(sent.coin, { xlm: true });
  assert.equal(sent.amountStableCoin, 37.3, '34 XLM × (1 + 2% + 3%) + 1.6 to open it');
  assert.equal(o.route, 'OPEN');
  Object.assign(chain, { started: true, usdcOn: false, spendableXlm: 36.3 });
  let d = await deliver(fake, linq, u, o.id);
  assert.deepEqual(d.finish, { step: 'enableUsdc' });
  const on = await move(u, { kind: 'enable-usdc', coin: 'USDC', units: '0', toAddress: u.address });
  Object.assign(chain, { usdcOn: true, spendableXlm: 35.8 });
  d = await linq.finish(u, o.id, { step: 'enableUsdc', moveId: on.id });
  assert.deepEqual(d.finish, { step: 'swap', sellUnits: '357000000', leastUnits: '100000000' });
  const lowSwap = await move(u, { kind: 'swap', coin: 'XLM', units: '357000000', toAddress: u.address, toCoin: 'USDC', toUnits: '90000000' });
  await assert.rejects(linq.finish(u, o.id, { step: 'swap', moveId: lowSwap.id }), { code: 'FINISH_STEP' }, 'signed for less than shown');
  const swap = await move(u, { kind: 'swap', coin: 'XLM', units: '357000000', toAddress: u.address, toCoin: 'USDC', toUnits: '100000000' });
  Object.assign(chain, { spendableXlm: 0.1, usdc: 10.45 });
  d = await linq.finish(u, o.id, { step: 'swap', moveId: swap.id });
  assert.equal(d.finishState, 'SWAPPED');
  assert.deepEqual(d.finish, { step: 'pay', coin: 'USDC', units: '4500000', to: FEE });
  const pay = await move(u, { kind: 'send', coin: 'USDC', units: '4500000', toAddress: FEE });
  d = await linq.finish(u, o.id, { step: 'pay', moveId: pay.id });
  assert.equal(d.finishState, 'DONE');
  assert.equal(alerts.length, 0);
});

test('v2 XLM fell past the buffer: one try at the exchange price, the gap noted and an admin told to cover it', async () => {
  const fake = fakeLinq();
  const chain = { started: false, usdcOn: false, spendableXlm: 0, usdc: 0 };
  const { linq, alerts } = v2(fake, chain);
  const u = await rider({ ninDone: true });
  const o = await linq.order(u, { quoteId: (await linq.quote(u, { coin: 'USDC', amountNgn: 15461.5 })).quoteId, walletAddress: u.address });
  Object.assign(chain, { started: true, usdcOn: true, spendableXlm: 35.8 });
  await deliver(fake, linq, u, o.id);
  const failed = await move(u, { kind: 'swap', coin: 'XLM', units: '357000000', toAddress: u.address, toCoin: 'USDC', toUnits: '100000000', status: 'FAILED' });
  let d = await linq.finish(u, o.id, { step: 'swap', moveId: failed.id });
  assert.equal(d.finishState, 'SHORT_SWAP');
  assert.deepEqual(d.finish, { step: 'swap', sellUnits: '357000000', leastUnits: null });
  const short = await move(u, { kind: 'swap', coin: 'XLM', units: '357000000', toAddress: u.address, toCoin: 'USDC', toUnits: '95000000' });
  Object.assign(chain, { spendableXlm: 0.1, usdc: 9.6 });
  d = await linq.finish(u, o.id, { step: 'swap', moveId: short.id });
  assert.equal(d.finishState, 'SHORT');
  assert.equal((await prisma.linqOrder.findUnique({ where: { id: o.id } })).shortAmount, 0.4);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].body, /0\.4 USDC/);
});

test('v2 refusals: no fee wallet means no new-wallet route; XLM adds what opens the wallet; old orders still work', async () => {
  const fake = fakeLinq();
  const u = await rider({ ninDone: true });
  await assert.rejects(v2(fake, { started: false, usdcOn: false, spendableXlm: 0, usdc: 0 }, { fee: null }).linq.quote(u, { coin: 'USDC', amountNgn: 15461.5 }), { code: 'NEED_START' });
  const { linq } = v2(fake, { started: false, usdcOn: false, spendableXlm: 0, usdc: 0 });
  const q = await linq.quote(u, { coin: 'XLM', amountNgn: 10000 });
  assert.equal(q.get, 21.55, '₦10,000 at 463.85 a coin, rounded down');
  const o = await linq.order(u, { quoteId: q.quoteId, walletAddress: u.address });
  assert.equal(fake.calls.filter((c) => c.path === '/b2b/onramp').pop().body.amountStableCoin, Math.ceil((21.55 + 0.44 + 1.1) * 100 - 1e-9) / 100);
  assert.equal(o.route, 'DIRECT');
  await assert.rejects(linq.quote(u, { coin: 'BTC', amountNgn: 5000 }), { code: 'COIN' });
  await assert.rejects(linq.quote(u, { coin: 'USDC', amountNgn: 500 }), { code: 'AMOUNT_LOW' });
  // A plain (older build) order never asks the phone for anything.
  const v = await rider({ ninDone: true });
  const plain = await withChain(fake, { started: true, usdcOn: true }).order(v, { coin: 'USDC', amountNgn: 15511.5, walletAddress: v.address });
  const d = await deliver(fake, linq, v, plain.id);
  assert.equal(d.finishState, 'NONE');
  assert.equal(d.finish, null);
});

test('"I\'ve sent it" with nothing sent: the next visit starts fresh; the old one still lands if it was paid; two taps at once still make one', async () => {
  const fake = fakeLinq();
  const chain = { started: true, usdcOn: true, spendableXlm: 5, usdc: 0 };
  const { linq } = v2(fake, chain);
  const u = await rider({ ninDone: true });
  const first = await linq.order(u, { quoteId: (await linq.quote(u, { coin: 'USDC', amountNgn: 15461.5 })).quoteId, walletAddress: u.address });
  assert.equal((await linq.status(u)).order.id, first.id, 'not tapped yet: the transfer screen comes back');
  await assert.rejects(linq.order(u, { quoteId: (await linq.quote(u, { coin: 'USDC', amountNgn: 3100 })).quoteId, walletAddress: u.address }), { code: 'ORDER_OPEN' });
  // Another rider's tap does nothing to this order.
  const v = await rider({ ninDone: true });
  await assert.rejects(linq.sent(v, first.id), { code: 'NOT_FOUND' });
  assert.equal((await linq.status(u)).order.id, first.id);
  // Tapped: the Add money screen opens fresh, and a new deposit may start.
  assert.deepEqual(await linq.sent(u, first.id), { ok: true });
  assert.equal((await linq.status(u)).order, null);
  const tries = await Promise.allSettled([1, 2, 3].map(async () => linq.order(u, { quoteId: (await linq.quote(u, { coin: 'USDC', amountNgn: 3100 })).quoteId, walletAddress: u.address })));
  assert.equal(tries.filter((t) => t.status === 'fulfilled').length, 1, 'three taps at once: one new deposit');
  const second = tries.find((t) => t.status === 'fulfilled').value;
  assert.equal((await linq.status(u)).order.id, second.id);
  // The first one was paid after all: still followed, it lands and shows in Activity.
  await linq.runJobs();
  assert.equal((await deliver(fake, linq, u, first.id)).step, 'done');
  assert.ok((await linq.status(u)).recent.some((r) => r.id === first.id));
  // Naira on its way stops a new deposit, tapped or not.
  const row = await prisma.linqOrder.findUnique({ where: { id: second.id } });
  fake.set(row.orderId, 'processing');
  await prisma.linqOrder.update({ where: { id: second.id }, data: { lastCheckedAt: new Date(0) } });
  await linq.sent(u, second.id);
  await assert.rejects(linq.order(u, { quoteId: (await linq.quote(u, { coin: 'USDC', amountNgn: 3100 })).quoteId, walletAddress: u.address }), { code: 'ORDER_OPEN' });
});

test('v2 over HTTP: quote and finish routes answer the rider only', async () => {
  const fake = fakeLinq();
  const { linq } = v2(fake, { started: true, usdcOn: true, spendableXlm: 5, usdc: 0 });
  const { call, close } = await serve(linq);
  try {
    const u = await rider({ ninDone: true });
    assert.equal((await call('POST', '/wallet/own/naira/quote', { body: { coin: 'USDC', amountNgn: 15461.5 } })).status, 401);
    const r = await call('POST', '/wallet/own/naira/quote', { userId: u.id, body: { coin: 'USDC', amountNgn: 15461.5 } });
    assert.equal(r.status, 200);
    const q = await r.json();
    const o = await (await call('POST', '/wallet/own/naira/order', { userId: u.id, body: { quoteId: q.quoteId, walletAddress: u.address } })).json();
    assert.equal(o.route, 'DIRECT');
    const f = await call('POST', `/wallet/own/naira/order/${o.id}/finish`, { userId: u.id, body: { step: 'pay', moveId: randomUUID() } });
    assert.equal(f.status, 409);
    assert.equal((await f.json()).code, 'NOTHING_TO_FINISH');
    // "I've sent it": signed in, the rider's own order only.
    assert.equal((await call('POST', `/wallet/own/naira/order/${o.id}/sent`, {})).status, 401);
    const v = await rider({ ninDone: true });
    assert.equal((await call('POST', `/wallet/own/naira/order/${o.id}/sent`, { userId: v.id })).status, 404);
    assert.equal((await call('POST', `/wallet/own/naira/order/${o.id}/sent`, { userId: u.id })).status, 200);
    assert.equal((await (await call('GET', '/wallet/own/naira', { userId: u.id })).json()).order, null);
  } finally {
    await close();
  }
});
