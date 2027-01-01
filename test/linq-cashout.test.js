/**
 * Crypto → naira (Timi, 1 Jan 2027): Swap into the Wheelers wallet, Withdraw to a bank, through Linq's offramp.
 * A stand-in Linq built from its docs (llms-full.txt); the real one has no testnet.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID, createHmac } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');

const cfg = require('../apps/api-gateway/dist/linq/config.js');
const client = require('../apps/api-gateway/dist/linq/client.js');
const cash = require('../apps/api-gateway/dist/linq/cashout.js');
const banks = require('../apps/api-gateway/dist/linq/banks.js');
const svc = require('../apps/api-gateway/dist/linq/service.js');
const { handleLinqRoute } = require('../apps/api-gateway/dist/linq/routes.js');
const local = require('../apps/api-gateway/dist/auth/local.js');

const prisma = new PrismaClient();
const JWT_SECRET = 'test-secret-that-is-at-least-32-characters-long';
const SECRET = 'whsec_linq_cash_tests';
const CONFIG = { mode: 'on', testers: new Set(), apiKey: 'biz_test_key', webhookSecret: SECRET, baseUrl: 'https://linq.test', minUsdc: 1, timeoutMs: 5000, cashout: 'on' };
const USDC_TYPE = `USDC:${client.STELLAR_USDC_ISSUER}`;
const DEPOSIT = 'GBDEPOSITAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'.slice(0, 56);

function fakeLinq() {
  const calls = [];
  const orders = new Map();
  const state = { rate: 1465.42, chain: 'stellar', coinType: null, nameless: false, down: false };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path: u.pathname, query: Object.fromEntries(u.searchParams), method: init.method, body });
    if (init.headers['x-api-key'] !== CONFIG.apiKey) return json({ message: 'Missing or invalid API key' }, 401);
    if (state.down) return json({ message: 'down' }, 503);
    if (u.pathname === '/b2b/rate') return json({ rate: state.rate, currency: 'NGN', coin: 'USD', appliesTo: ['USDC', 'USDT'] });
    if (u.pathname === '/b2b/verifybank') {
      if (state.nameless || body.accountNumber === '0000000000') return json({ message: 'Could not resolve account' }, 400);
      return json({ accountName: 'ADA CHIAMAKA OKAFOR', bankName: 'Whatever Bank', accountNumber: body.accountNumber, bankCode: body.bankCode });
    }
    if (u.pathname === '/b2b/offramp') {
      if (body.amountStableCoin && body.amountNGN) return json({ message: 'Send only one amount' }, 400);
      const id = randomUUID();
      const o = {
        id,
        walletAddress: DEPOSIT,
        chain: state.chain,
        coinType: state.coinType ?? (body.coin === 'xlm' ? '' : USDC_TYPE),
        coin: body.coin,
        amountStableCoin: body.amountStableCoin,
        amountNGN: Math.round(body.amountStableCoin * state.rate * 100) / 100,
        rate: state.rate,
        currency: 'NGN',
        status: 'initiated',
        depositDigest: null,
      };
      orders.set(id, o);
      return json(o);
    }
    if (u.pathname === '/b2b/status') {
      const o = orders.get(u.searchParams.get('id'));
      if (!o) return json({ message: 'Not found' }, 404);
      return json({ id: o.id, status: o.status, amountStableCoin: o.amountStableCoin, amountNGN: o.amountNGN, currency: 'NGN' });
    }
    return json({ message: 'Not found' }, 404);
  };
  return { calls, orders, state, fetchImpl, set: (id, status) => { orders.get(id).status = status; } };
}

const made = [];
async function rider({ role = 'RIDER', kyc = 'VERIFIED', wallet = true, account = 'Titan Paystack', phone = '+2348031234567' } = {}) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:cash:${id}`, role, name: 'Ada Okafor', phone } });
  made.push(id);
  if (kyc) await prisma.cryptoKyc.create({ data: { userId: id, status: kyc, tier: kyc === 'VERIFIED' ? 1 : 0, legalName: 'Ada Chiamaka Okafor' } });
  const address = `GA${id.replace(/-/g, '').toUpperCase().replace(/[^A-Z2-7]/g, 'A')}`.padEnd(56, 'Q').slice(0, 56);
  if (wallet) await prisma.cryptoAddress.create({ data: { userId: id, chain: 'stellar', network: 'main', address } });
  if (account) {
    await prisma.virtualAccount.create({
      data: { userId: id, providerCustomerId: `CUS_${id.slice(0, 8)}`, providerAccountId: `acc_${id}`, bankName: account, accountNumber: '9912345678', accountName: 'WHEELERS/ADA OKAFOR' },
    });
  }
  return { id, role, phone, address };
}
const make = (fake, extra = {}) => svc.createLinq({ config: { ...CONFIG, ...extra }, walletNetwork: extra.walletNetwork ?? 'main', fetchImpl: fake.fetchImpl, xlmUsd: async () => 0.25 });

/** The rider's own wallet send, as own-wallet keeps it. */
async function move(u, { to = DEPOSIT, coin = 'USDC', units = '100000000', kind = 'send', status = 'SUCCESS' } = {}) {
  return prisma.cryptoSend.create({ data: { userId: u.id, chain: 'stellar', network: 'main', kind, coin, units, toAddress: to, txHash: randomUUID(), status } });
}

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
  await prisma.linqPayout.deleteMany({ where: { userId: { in: made } } });
  await prisma.cryptoSend.deleteMany({ where: { userId: { in: made } } });
  await prisma.virtualAccount.deleteMany({ where: { userId: { in: made } } });
  await prisma.cryptoKyc.deleteMany({ where: { userId: { in: made } } });
  await prisma.cryptoAddress.deleteMany({ where: { userId: { in: made } } });
  await prisma.user.deleteMany({ where: { id: { in: made } } });
  await prisma.$disconnect();
});

test('switch: off by default, testers only while testers, never drivers', () => {
  const base = { LINQ: 'on', LINQ_API_KEY: 'k', LINQ_TESTERS: '+2349015208215' };
  assert.equal(cfg.linqConfigFromEnv(base).cashout, 'off');
  assert.equal(cfg.cashoutAllowed(cfg.linqConfigFromEnv(base), { phone: '09015208215', role: 'RIDER' }), false);
  const t = cfg.linqConfigFromEnv({ ...base, LINQ_CASHOUT: 'testers' });
  assert.equal(cfg.cashoutAllowed(t, { phone: '09015208215', role: 'RIDER' }), true);
  assert.equal(cfg.cashoutAllowed(t, { phone: '08031234567', role: 'RIDER' }), false, 'not a tester');
  assert.equal(cfg.cashoutAllowed(t, { phone: '09015208215', role: 'DRIVER' }), false);
  assert.equal(cfg.linqConfigFromEnv({ ...base, LINQ_CASHOUT: 'yes' }).cashout, 'off', 'a wrong word is off');
  assert.equal(cfg.cashoutAllowed(cfg.linqConfigFromEnv({ ...base, LINQ_CASHOUT: 'on' }), { phone: '08031234567', role: 'RIDER' }), true);
});

test('rules: stages, steps, banks and the wallet bank', () => {
  assert.equal(client.payoutStage('initiated'), 'OPEN');
  assert.equal(client.payoutStage('processing: in bank queue'), 'OPEN');
  assert.equal(client.payoutStage('disbursed'), 'OPEN', 'not final');
  assert.equal(client.payoutStage('Settled in treasury'), 'DONE');
  assert.equal(client.payoutStage('timeout: no deposit received'), 'ENDED');
  assert.equal(client.payoutStage('failed'), 'ENDED');
  assert.equal(cash.payoutStep('initiated', false), 'send');
  assert.equal(cash.payoutStep('initiated', true), 'sending');
  assert.equal(cash.payoutStep('processing: wallet worker on it..', true), 'sending');
  assert.equal(cash.payoutStep('disbursed', true), 'paid');
  assert.equal(cash.payoutStep('Settled in treasury', true), 'done');
  assert.equal(banks.LINQ_BANKS.length, 32);
  assert.equal(banks.walletBankCode('Titan Paystack'), '100039');
  assert.equal(banks.walletBankCode('Wema Bank'), '035');
  assert.equal(banks.walletBankCode('Providus'), null);
});

test('status: off for drivers, non-testers and testnet; steps verify → wallet → ready; Linq sell rate', async () => {
  const fake = fakeLinq();
  assert.deepEqual(await make(fake, { cashout: 'off' }).cashout.status(await rider()), { enabled: false });
  assert.deepEqual(await make(fake, { walletNetwork: 'test' }).cashout.status(await rider()), { enabled: false });
  assert.deepEqual(await make(fake).cashout.status(await rider({ role: 'DRIVER' })), { enabled: false });
  assert.deepEqual(await make(fake, { cashout: 'testers', testers: new Set(['2349015208215']) }).cashout.status(await rider()), { enabled: false });
  const linq = make(fake);
  assert.equal((await linq.cashout.status(await rider({ kyc: 'PENDING' }))).step, 'verify');
  assert.equal((await linq.cashout.status(await rider({ wallet: false }))).step, 'wallet');
  const s = await linq.cashout.status(await rider());
  assert.equal(s.step, 'ready');
  assert.deepEqual(s.rates, [{ coin: 'USDC', rate: 1465.42 }, { coin: 'XLM', rate: 366.36 }]);
  assert.deepEqual(s.wallet, { bankName: 'Paystack-Titan', account: '••••5678' });
  assert.equal(s.banks.length, 32);
  assert.equal(s.open, null);
  assert.equal((await linq.cashout.status(await rider({ account: 'Providus Bank' }))).wallet, null, 'a bank Linq does not pay');
});

test('Swap: the wallet account, Linq names it, the order, the send, then settled', async () => {
  const fake = fakeLinq();
  const linq = make(fake);
  const u = await rider();
  const o = await linq.cashout.order(u, { to: 'wallet', coin: 'USDC', amountCoin: 10, walletAddress: u.address });
  const sent = fake.calls.find((c) => c.path === '/b2b/offramp').body;
  assert.equal(sent.chain, 'stellar');
  assert.equal(sent.coin, 'usdc');
  assert.equal(sent.amountStableCoin, 10);
  assert.equal(sent.amountNGN, undefined, 'one amount only');
  assert.equal(sent.bankCode, '100039');
  assert.equal(sent.bankAccount, '9912345678');
  assert.equal(sent.accountName, 'ADA CHIAMAKA OKAFOR');
  assert.equal(sent.refundAddress, u.address, 'a failure sends the coin back to the rider');
  assert.equal(sent.manualDeposit, true);
  assert.equal(sent.customerRef, u.id);
  assert.ok(sent.idempotencyKey);
  assert.equal(o.to, 'WALLET');
  assert.equal(o.depositAddress, DEPOSIT);
  assert.equal(o.units, '100000000');
  assert.equal(o.amountNgn, 14654.2);
  assert.equal(o.account, '••••5678');
  assert.equal(o.step, 'send');
  assert.equal(o.sent, false);

  const m = await move(u);
  const after = await linq.cashout.sent(u, o.id, { moveId: m.id });
  assert.equal(after.sent, true);
  assert.equal(after.step, 'sending');
  assert.equal((await linq.cashout.sent(u, o.id, { moveId: m.id })).sent, true, 'the same report twice is fine');
  assert.equal((await linq.cashout.status(u)).open.id, o.id);

  const row = await prisma.linqPayout.findUnique({ where: { id: o.id } });
  fake.set(row.orderId, 'disbursed');
  await prisma.linqPayout.update({ where: { id: o.id }, data: { lastCheckedAt: new Date(0) } });
  assert.equal((await linq.cashout.one(u, o.id)).step, 'paid');
  fake.set(row.orderId, 'Settled in treasury');
  await prisma.linqPayout.update({ where: { id: o.id }, data: { lastCheckedAt: new Date(0) } });
  const done = await linq.cashout.one(u, o.id);
  assert.equal(done.step, 'done');
  const s = await linq.cashout.status(u);
  assert.equal(s.open, null);
  assert.equal(s.recent[0].id, o.id);
});

test('Withdraw: any Linq bank, 10 digits, a name Linq finds; XLM sends xlm with no coin type', async () => {
  const fake = fakeLinq();
  const linq = make(fake);
  const u = await rider({ account: null });
  await assert.rejects(linq.cashout.order(u, { to: 'wallet', coin: 'USDC', amountCoin: 1, walletAddress: u.address }), { code: 'NO_WALLET_ACCOUNT' });
  await assert.rejects(linq.cashout.checkAccount(u, { bankCode: '999', accountNumber: '0123456789' }), { code: 'BANK' });
  await assert.rejects(linq.cashout.checkAccount(u, { bankCode: '058', accountNumber: '12345' }), { code: 'ACCOUNT' });
  await assert.rejects(linq.cashout.checkAccount(u, { bankCode: '058', accountNumber: '0000000000' }), { code: 'ACCOUNT_NOT_FOUND' });
  assert.deepEqual(await linq.cashout.checkAccount(u, { bankCode: '058', accountNumber: '0123 456 789' }), { bankCode: '058', bankName: 'GTBank', accountName: 'ADA CHIAMAKA OKAFOR' });
  const o = await linq.cashout.order(u, { to: 'bank', coin: 'XLM', amountCoin: 0.5, walletAddress: u.address, bankCode: '058', accountNumber: '0123456789' });
  const sent = fake.calls.filter((c) => c.path === '/b2b/offramp').pop().body;
  assert.equal(sent.coin, 'xlm');
  assert.equal(sent.bankCode, '058');
  assert.equal(sent.bankName, 'GTBank');
  assert.equal(o.to, 'BANK');
  assert.equal(o.coin, 'XLM');
  assert.equal(o.units, '5000000');
  assert.equal(o.account, '••••6789');
});

test('no minimum: a tiny amount goes to Linq as it is', async () => {
  const fake = fakeLinq();
  const linq = make(fake);
  const u = await rider();
  const o = await linq.cashout.order(u, { to: 'wallet', coin: 'USDC', amountCoin: 0.01, walletAddress: u.address });
  assert.equal(o.amountCoin, 0.01);
  for (const bad of [0, -1, 'x', null]) await assert.rejects(linq.cashout.order(u, { to: 'wallet', coin: 'USDC', amountCoin: bad, walletAddress: u.address }), { code: 'AMOUNT' });
  await assert.rejects(linq.cashout.order(u, { to: 'wallet', coin: 'SOL', amountCoin: 1, walletAddress: u.address }), { code: 'COIN' });
  await assert.rejects(linq.cashout.order(u, { to: 'moon', coin: 'USDC', amountCoin: 1, walletAddress: u.address }), { code: 'TO' });
});

test('safety: the phone wallet must be the account one; a wrong chain or coin from Linq never shows', async () => {
  const fake = fakeLinq();
  const linq = make(fake);
  const u = await rider();
  await assert.rejects(linq.cashout.order(u, { to: 'wallet', coin: 'USDC', amountCoin: 1, walletAddress: 'GOTHER' }), { code: 'WALLET_MISMATCH' });
  await assert.rejects(linq.cashout.order(await rider({ kyc: 'PENDING' }), { to: 'wallet', coin: 'USDC', amountCoin: 1, walletAddress: u.address }), { code: 'VERIFY_FIRST' });
  fake.state.chain = 'sui';
  await assert.rejects(linq.cashout.order(u, { to: 'wallet', coin: 'USDC', amountCoin: 1, walletAddress: u.address }), { code: 'UNAVAILABLE' });
  fake.state.chain = 'stellar';
  fake.state.coinType = 'USDC:GFAKEISSUER';
  await assert.rejects(linq.cashout.order(u, { to: 'wallet', coin: 'USDC', amountCoin: 1, walletAddress: u.address }), { code: 'UNAVAILABLE' });
  fake.state.coinType = null;
  assert.equal(await prisma.linqPayout.count({ where: { userId: u.id } }), 0, 'nothing kept');
});

test('the send report: only the rider\'s own plain send of that coin to that address, once', async () => {
  const fake = fakeLinq();
  const linq = make(fake);
  const u = await rider();
  const o = await linq.cashout.order(u, { to: 'wallet', coin: 'USDC', amountCoin: 10, walletAddress: u.address });
  const v = await rider();
  await assert.rejects(linq.cashout.sent(v, o.id, { moveId: (await move(v)).id }), { code: 'NOT_FOUND' });
  await assert.rejects(linq.cashout.sent(u, o.id, { moveId: (await move(v)).id }), { code: 'MOVE' }, 'someone else\'s send');
  await assert.rejects(linq.cashout.sent(u, o.id, { moveId: (await move(u, { to: u.address })).id }), { code: 'MOVE' }, 'another address');
  await assert.rejects(linq.cashout.sent(u, o.id, { moveId: (await move(u, { coin: 'XLM' })).id }), { code: 'MOVE' }, 'another coin');
  await assert.rejects(linq.cashout.sent(u, o.id, { moveId: (await move(u, { kind: 'swap' })).id }), { code: 'MOVE' }, 'not a send');
  await assert.rejects(linq.cashout.sent(u, o.id, { moveId: (await move(u, { status: 'FAILED' })).id }), { code: 'MOVE' }, 'failed');
  await assert.rejects(linq.cashout.sent(u, o.id, { moveId: 'nope' }), { code: 'MOVE' });
  const good = await move(u);
  await linq.cashout.sent(u, o.id, { moveId: good.id });
  await assert.rejects(linq.cashout.sent(u, o.id, { moveId: (await move(u)).id }), { code: 'MOVE' }, 'a second send for the same order');
  // One send cannot pay two cash outs.
  fake.set((await prisma.linqPayout.findUnique({ where: { id: o.id } })).orderId, 'Settled in treasury');
  await prisma.linqPayout.update({ where: { id: o.id }, data: { lastCheckedAt: new Date(0) } });
  await linq.cashout.one(u, o.id);
  const o2 = await linq.cashout.order(u, { to: 'wallet', coin: 'USDC', amountCoin: 10, walletAddress: u.address });
  await assert.rejects(linq.cashout.sent(u, o2.id, { moveId: good.id }), (e) => ['MOVE', 'MOVE_USED'].includes(e.code));
});

test('one at a time: a cash out on its way stops a new one; one never sent does not', async () => {
  const fake = fakeLinq();
  const linq = make(fake);
  const u = await rider();
  const a = await linq.cashout.order(u, { to: 'wallet', coin: 'USDC', amountCoin: 1, walletAddress: u.address });
  const b = await linq.cashout.order(u, { to: 'wallet', coin: 'USDC', amountCoin: 2, walletAddress: u.address });
  assert.notEqual(a.id, b.id, 'the unsent one stops nothing');
  await linq.cashout.sent(u, b.id, { moveId: (await move(u, { units: '20000000' })).id });
  await assert.rejects(linq.cashout.order(u, { to: 'wallet', coin: 'USDC', amountCoin: 3, walletAddress: u.address }), { code: 'OPEN' });
  // Two taps at once: only one order each time the lock lets one through; both succeed here because nothing is on its way.
  const w = await rider();
  const both = await Promise.all([1, 2].map((n) => linq.cashout.order(w, { to: 'wallet', coin: 'USDC', amountCoin: n, walletAddress: w.address })));
  assert.equal(new Set(both.map((x) => x.id)).size, 2);
  // Failed: refunded by Linq, it no longer stops a new one.
  fake.set((await prisma.linqPayout.findUnique({ where: { id: b.id } })).orderId, 'failed');
  const c = await linq.cashout.order(u, { to: 'wallet', coin: 'USDC', amountCoin: 3, walletAddress: u.address });
  assert.ok(c.id);
  assert.equal((await linq.cashout.one(u, b.id)).step, 'failed');
});

test('webhook and job: a signed offramp event makes us ask Linq; the job follows open ones', async () => {
  const fake = fakeLinq();
  const linq = make(fake);
  const u = await rider();
  const o = await linq.cashout.order(u, { to: 'wallet', coin: 'USDC', amountCoin: 5, walletAddress: u.address });
  await linq.cashout.sent(u, o.id, { moveId: (await move(u)).id });
  const row = await prisma.linqPayout.findUnique({ where: { id: o.id } });
  fake.set(row.orderId, 'processing: in bank queue');
  const raw = Buffer.from(JSON.stringify({ event: 'order.processing', orderId: row.orderId, status: 'Settled in treasury' }));
  const sig = `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}`;
  assert.equal(linq.webhook(raw, 'sha256=bad').status, 401);
  const w = linq.webhook(raw, sig);
  assert.equal(w.status, 200);
  await w.done;
  const after = await prisma.linqPayout.findUnique({ where: { id: o.id } });
  assert.equal(after.status, 'processing: in bank queue', "Linq's own answer, not the webhook body");
  fake.set(row.orderId, 'Settled in treasury');
  await prisma.linqPayout.update({ where: { id: o.id }, data: { lastCheckedAt: new Date(0) } });
  await linq.runJobs();
  assert.equal((await prisma.linqPayout.findUnique({ where: { id: o.id } })).stage, 'DONE');
});

test('before the first $3: only an open, unsent cash out\'s own address, inside its time, lets a send go', async () => {
  const fake = fakeLinq();
  const linq = make(fake);
  const u = await rider();
  const v = await rider();
  assert.equal(await linq.cashout.isOpenDeposit(u.id, DEPOSIT), false, 'no order yet');
  const o = await linq.cashout.order(u, { to: 'wallet', coin: 'USDC', amountCoin: 1.48, walletAddress: u.address });
  assert.equal(await linq.cashout.isOpenDeposit(u.id, DEPOSIT), true);
  assert.equal(await linq.cashout.isOpenDeposit(v.id, DEPOSIT), false, 'another rider');
  assert.equal(await linq.cashout.isOpenDeposit(u.id, u.address), false, 'another address');
  await prisma.linqPayout.update({ where: { id: o.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal(await linq.cashout.isOpenDeposit(u.id, DEPOSIT), false, 'out of time');
  await prisma.linqPayout.update({ where: { id: o.id }, data: { expiresAt: new Date(Date.now() + 60_000) } });
  await linq.cashout.sent(u, o.id, { moveId: (await move(u)).id });
  assert.equal(await linq.cashout.isOpenDeposit(u.id, DEPOSIT), false, 'already sent: one send only');
});

test('HTTP: signed in only, own orders only, off says enabled false', async () => {
  const fake = fakeLinq();
  const { call, close } = await serve(make(fake));
  const off = await serve(null);
  try {
    const u = await rider();
    assert.equal((await call('GET', '/wallet/own/cashout')).status, 401);
    const s = await (await call('GET', '/wallet/own/cashout', { userId: u.id })).json();
    assert.equal(s.enabled, true);
    assert.deepEqual(await (await off.call('GET', '/wallet/own/cashout', { userId: u.id })).json(), { enabled: false });
    assert.equal((await off.call('POST', '/wallet/own/cashout/order', { userId: u.id, body: {} })).status, 403);
    const acc = await call('POST', '/wallet/own/cashout/account', { userId: u.id, body: { bankCode: '058', accountNumber: '0123456789' } });
    assert.equal((await acc.json()).accountName, 'ADA CHIAMAKA OKAFOR');
    const o = await (await call('POST', '/wallet/own/cashout/order', { userId: u.id, body: { to: 'wallet', coin: 'USDC', amountCoin: 1, walletAddress: u.address } })).json();
    assert.equal(o.step, 'send');
    const v = await rider();
    assert.equal((await call('GET', `/wallet/own/cashout/order/${o.id}`, { userId: v.id })).status, 404);
    assert.equal((await call('GET', `/wallet/own/cashout/order/${o.id}`, { userId: u.id })).status, 200);
    const bad = await call('POST', `/wallet/own/cashout/order/${o.id}/sent`, { userId: u.id, body: { moveId: randomUUID() } });
    assert.equal(bad.status, 409);
    assert.equal((await bad.json()).code, 'MOVE');
    const m = await move(u);
    assert.equal((await call('POST', `/wallet/own/cashout/order/${o.id}/sent`, { userId: u.id, body: { moveId: m.id } })).status, 200);
    // The Naira box routes still answer as before.
    assert.equal((await call('GET', '/wallet/own/naira', { userId: u.id })).status, 200);
  } finally {
    await close();
    await off.close();
  }
});
