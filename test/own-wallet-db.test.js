/**
 * Own-key crypto wallet against the real database (19 Dec 2026): the address
 * book, the $3 first deposit, sends, and what a WhatsApp page link can do.
 * The networks are stand-ins; keys and signatures are real.
 * Run: node scripts/run-with-env.cjs node --test --test-force-exit test/own-wallet-db.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { prisma } = require('@wheleers/db');
const { Keypair } = require('../apps/api-gateway/node_modules/@stellar/stellar-sdk');
const { ed25519 } = require('@noble/curves/ed25519');
const { Wallet } = require('ethers');
const { ownWalletConfigFromEnv } = require('../apps/api-gateway/dist/own-wallet/config.js');
const { createOwnWallet } = require('../apps/api-gateway/dist/own-wallet/service.js');
const { OwnWalletError } = require('../apps/api-gateway/dist/own-wallet/chains.js');
const { proofMessage, stellarMessageHash, base58Encode } = require('../apps/api-gateway/dist/own-wallet/proof.js');
const { handleOwnWalletRoute } = require('../apps/api-gateway/dist/own-wallet/routes.js');
const { createWalletPageToken, createLocalAccessToken } = require('../apps/api-gateway/dist/auth/local.js');

const made = [];
function memoryRedis() {
  const store = new Map();
  return {
    store,
    get: async (k) => store.get(k) ?? null,
    set: async (k, v) => { store.set(k, String(v)); },
    del: async (k) => { store.delete(k); },
    setIfNotExists: async (k, v) => { if (store.has(k)) return false; store.set(k, String(v)); return true; },
    send: async (cmd, k) => { if (cmd === 'INCR') { const n = Number(store.get(k) ?? 0) + 1; store.set(k, String(n)); return n; } return 1; },
  };
}
const config = { ...ownWalletConfigFromEnv({ CRYPTO_OWN_KEYS: 'testers' }), mode: 'on' };

/** One set of keys for the three chains, as the phone would hold. */
function phoneKeys() {
  const stellar = Keypair.random();
  const solanaSecret = ed25519.utils.randomPrivateKey();
  const base = Wallet.createRandom();
  return {
    addresses: { stellar: stellar.publicKey(), solana: base58Encode(ed25519.getPublicKey(solanaSecret)), base: base.address },
    async sign(code, network = 'test') {
      const a = this.addresses;
      return [
        { chain: 'stellar', address: a.stellar, signature: stellar.sign(stellarMessageHash(proofMessage('stellar', network, a.stellar, code))).toString('base64') },
        { chain: 'solana', address: a.solana, signature: Buffer.from(ed25519.sign(Buffer.from(proofMessage('solana', network, a.solana, code)), solanaSecret)).toString('base64') },
        { chain: 'base', address: a.base, signature: await base.signMessage(proofMessage('base', network, a.base, code)) },
      ];
    },
  };
}

/** Stand-in networks: balances set per test; every send is a plain USDC send unless told otherwise. */
function fakeChains() {
  const state = { coins: { stellar: { USDC: 0n, XLM: 0n }, solana: { USDC: 0n, SOL: 0n }, base: { USDC: 0n, ETH: 0n } }, submitted: [], next: null, down: false };
  const chain = (name) => ({
    async balance() {
      if (state.down) throw new Error('down');
      return { exists: true, coins: state.coins[name], usdcReady: true, spendableNative: 0n };
    },
    async sendInfo(address) { return { address }; },
    async inspect(address, signed) {
      const hash = crypto.createHash('sha256').update(`${name}:${signed}`).digest('hex');
      if (signed.startsWith('trust')) return { kind: 'enable-usdc', hash, coin: 'USDC', units: 0n, to: address };
      if (signed.startsWith('bad')) throw new OwnWalletError('NOT_A_SEND', 'That is not a send from your wallet.');
      return { kind: 'send', hash, coin: 'USDC', units: 1_000_000n, to: 'someone' };
    },
    async submit(signed) {
      state.submitted.push(signed);
      if (state.next === 'throw' || state.throwOn === signed) throw new Error('socket hang up');
      return state.next ?? { hash: crypto.createHash('sha256').update(`${name}:${signed}`).digest('hex'), status: 'SUBMITTED' };
    },
    async status() { return 'SUCCESS'; },
  });
  return { state, chains: { stellar: chain('stellar'), solana: chain('solana'), base: chain('base') } };
}

/** Stand-in swaps: "swap:<from>" a plain swap, "approve+swap" Base's two steps. */
function fakeSwaps() {
  const swap = (name) => ({
    async quote(address, from, units) { return { chain: name, from, to: from === 'USDC' ? { stellar: 'XLM', solana: 'SOL', base: 'ETH' }[name] : 'USDC', inUnits: String(units), outUnits: '5', minOutUnits: '4', feeUnits: '1', build: {} }; },
    async inspect(address, signed) {
      const last = signed[signed.length - 1];
      if (!last.startsWith('swap')) throw new OwnWalletError('NOT_A_SWAP', 'That is not a swap in your wallet.');
      const hash = crypto.createHash('sha256').update(`${name}:${last}`).digest('hex');
      return { hash, from: 'USDC', inUnits: 2_000_000n, to: 'ETH', minOutUnits: 400_000_000_000_000n, ...(signed.length === 2 ? { before: signed[0] } : {}) };
    },
  });
  return { stellar: swap('stellar'), solana: swap('solana'), base: swap('base') };
}

function setup(extra = {}) {
  const redis = memoryRedis();
  const { state, chains } = fakeChains();
  // Each reading of the clock moves it 11 s on, so balances are never served from the 10 s cache between steps.
  let clock = Date.now();
  const wallet = createOwnWallet({
    config,
    chains,
    now: () => new Date((clock += 11_000)),
    fx: { ngnPerUsd: async () => 1500 },
    prices: { usd: async () => ({ XLM: 0.4, SOL: 150, ETH: 3000 }) },
    redis,
    swaps: fakeSwaps(),
    ...extra,
  });
  return { redis, state, wallet };
}

async function rider(role = 'RIDER') {
  const user = await prisma.user.create({ data: { privyDid: `did:test:${crypto.randomUUID()}`, role, name: 'Own Key Rider', phone: `+234${Math.floor(7e9 + Math.random() * 1e9)}` } });
  made.push(user.id);
  return user;
}

async function withWallet(wallet, user, keys = phoneKeys()) {
  const { code } = await wallet.challenge(user);
  await wallet.keepAddresses(user, { code, addresses: await keys.sign(code) });
  return keys;
}

test.after(async () => {
  await prisma.cryptoSend.deleteMany({ where: { userId: { in: made } } });
  await prisma.cryptoAddress.deleteMany({ where: { userId: { in: made } } });
  await prisma.cryptoOwnWallet.deleteMany({ where: { userId: { in: made } } });
  await prisma.user.deleteMany({ where: { id: { in: made } } });
  await prisma.$disconnect();
});

test('address book: three proven addresses kept; the code works once and only for this rider', async () => {
  const { wallet } = setup();
  const user = await rider();
  assert.equal((await wallet.summary(user)).wallet, null);
  const keys = phoneKeys();
  const { code } = await wallet.challenge(user);
  const signed = await keys.sign(code);

  // Another rider cannot use this rider's code.
  const other = await rider();
  await assert.rejects(wallet.keepAddresses(other, { code, addresses: signed }), (e) => e.code === 'CODE_EXPIRED');
  // Two of three: refused (one set of words makes all three).
  await assert.rejects(wallet.keepAddresses(user, { code, addresses: signed.slice(0, 2) }), (e) => e.code === 'BAD_ADDRESSES');
  // A wrong signature is refused, and the code is spent.
  const { code: c2 } = await wallet.challenge(user);
  const bad = await keys.sign(c2);
  bad[2] = { ...bad[2], address: Wallet.createRandom().address };
  await assert.rejects(wallet.keepAddresses(user, { code: c2, addresses: bad }), (e) => e.code === 'NOT_YOURS');
  await assert.rejects(wallet.keepAddresses(user, { code: c2, addresses: await keys.sign(c2) }), (e) => e.code === 'CODE_EXPIRED', 'used once');
  // Signed for main, kept on test: refused.
  const { code: c3 } = await wallet.challenge(user);
  await assert.rejects(wallet.keepAddresses(user, { code: c3, addresses: await keys.sign(c3, 'main') }), (e) => e.code === 'NOT_YOURS');

  await withWallet(wallet, user, keys);
  const rows = await prisma.cryptoAddress.findMany({ where: { userId: user.id }, orderBy: { chain: 'asc' } });
  assert.deepEqual(rows.map((r) => [r.chain, r.network, r.address]), [['base', 'test', keys.addresses.base], ['solana', 'test', keys.addresses.solana], ['stellar', 'test', keys.addresses.stellar]]);

  // The same wallet on another account: refused.
  await assert.rejects(withWallet(wallet, other, keys), (e) => e.code === 'ADDRESS_TAKEN');
});

test('the $3 first deposit: "add $X more" until $3 has arrived, then sending opens and stays open', async () => {
  const { wallet, state } = setup();
  const user = await rider();
  await withWallet(wallet, user);
  let s = await wallet.summary(user);
  assert.equal(s.wallet.started, false);
  assert.equal(s.wallet.addMoreUsd, 3);
  assert.equal(s.wallet.totalNgn, 0);
  assert.equal(s.minFirstDepositUsd, 3);
  await assert.rejects(wallet.send(user, { chain: 'base', signed: 'usdc-1' }), (e) => e.code === 'NOT_STARTED');

  state.coins.stellar = { USDC: 0n, XLM: 25_000_000n }; // 2.5 XLM at $0.40 = $1
  s = await wallet.summary(user);
  assert.equal(s.wallet.addMoreUsd, 2);
  assert.equal(s.wallet.chains.find((c) => c.chain === 'stellar').coins.find((c) => c.coin === 'XLM').ngn, 1500);
  // Stellar's "switch on USDC" is allowed before the start (USDC could not arrive otherwise).
  const trust = await wallet.send(user, { chain: 'stellar', signed: 'trust-1' });
  assert.equal(trust.kind, 'enable-usdc');

  state.coins.base = { USDC: 2_000_000n, ETH: 0n }; // + $2 = $3
  s = await wallet.summary(user);
  assert.equal(s.wallet.started, true);
  assert.equal(s.wallet.addMoreUsd, 0);
  assert.equal(s.wallet.totalNgn, 4500);

  // Spent down later: still started (the rule is the first deposit).
  state.coins.base = { USDC: 0n, ETH: 0n };
  assert.equal((await wallet.summary(user)).wallet.started, true);
  const sent = await wallet.send(user, { chain: 'base', signed: 'usdc-2', requestId: 'req-000001' });
  assert.equal(sent.status, 'SUBMITTED');
  assert.match(sent.link, /^https:\/\/sepolia\.basescan\.org\/tx\//);
});

test('a network that does not answer shows "not read", never zero, and the $3 figure waits', async () => {
  const { wallet, state } = setup();
  const user = await rider();
  await withWallet(wallet, user);
  state.down = true;
  const s = await wallet.summary(user);
  assert.equal(s.wallet.chains[0].read, false);
  assert.equal(s.wallet.chains[0].coins[0].units, null);
  assert.equal(s.wallet.totalNgn, null);
  assert.equal(s.wallet.addMoreUsd, null);
  assert.equal(s.wallet.started, false);
});

test('sends: one row per send, a retry is the same send, refusals say why, 40 a day', async () => {
  const { wallet, state } = setup();
  const user = await rider();
  await withWallet(wallet, user);
  await prisma.cryptoOwnWallet.update({ where: { userId_network: { userId: user.id, network: 'test' } }, data: { startedAt: new Date() } });

  const a = await wallet.send(user, { chain: 'solana', signed: 'usdc-a', requestId: 'req-aaaaaa' });
  const again = await wallet.send(user, { chain: 'solana', signed: 'usdc-a', requestId: 'req-aaaaaa' });
  assert.equal(again.id, a.id);
  assert.equal(state.submitted.length, 1, 'the same request is not sent twice');
  const same = await wallet.send(user, { chain: 'solana', signed: 'usdc-a' });
  assert.equal(same.id, a.id, 'the same signed send without a request id: one row');

  await assert.rejects(wallet.send(user, { chain: 'solana', signed: 'bad-1' }), (e) => e.code === 'NOT_A_SEND');
  await assert.rejects(wallet.send(user, { chain: 'tron', signed: 'usdc-x' }), (e) => e.code === 'BAD_CHAIN');
  state.next = { hash: 'f'.repeat(64), status: 'FAILED', error: 'tx_failed,op_underfunded' };
  await assert.rejects(wallet.send(user, { chain: 'stellar', signed: 'usdc-b' }), (e) => e.code === 'NETWORK_REFUSED' && /Keep a little XLM/.test(e.message));
  assert.equal(await prisma.cryptoSend.count({ where: { userId: user.id, chain: 'stellar' } }), 0, 'a refused send leaves no row');
  // The network does not answer: kept as on its way, the minute job settles it.
  state.next = 'throw';
  const unsure = await wallet.send(user, { chain: 'base', signed: 'usdc-e' });
  assert.equal(unsure.status, 'SUBMITTED');
  state.next = null;
  await wallet.runJobs();
  assert.equal((await prisma.cryptoSend.findUnique({ where: { id: unsure.id } })).status, 'SUCCESS');
  // Solana with no SOL left for the fee (what devnet answers, 19 Dec 2026).
  state.next = { hash: 'e'.repeat(64), status: 'FAILED', error: 'Transaction simulation failed: This account may not be used to pay transaction fees' };
  await assert.rejects(wallet.send(user, { chain: 'solana', signed: 'usdc-d' }), (e) => e.code === 'NETWORK_REFUSED' && /Keep a little SOL/.test(e.message));
  state.next = null;

  assert.equal((await wallet.move(user, a.id)).status, 'SUCCESS', 'settled when asked');
  const other = await rider();
  await assert.rejects(wallet.move(other, a.id), (e) => e.code === 'NOT_FOUND');

  await prisma.cryptoSend.createMany({
    data: Array.from({ length: 40 }, (_, i) => ({ userId: user.id, chain: 'base', network: 'test', coin: 'USDC', units: '1', toAddress: 'x', txHash: `flood-${user.id}-${i}`, status: 'FAILED' })),
  });
  await assert.rejects(wallet.send(user, { chain: 'base', signed: 'usdc-c' }), (e) => e.code === 'TOO_MANY_TODAY');
});

test('new words replace the old addresses and count the first deposit afresh', async () => {
  const { wallet, state } = setup();
  const user = await rider();
  await withWallet(wallet, user);
  state.coins.base = { USDC: 5_000_000n, ETH: 0n };
  assert.equal((await wallet.summary(user)).wallet.started, true);
  state.coins.base = { USDC: 0n, ETH: 0n };
  const fresh = await withWallet(wallet, user);
  const s = await wallet.summary(user);
  assert.equal(s.wallet.started, false);
  assert.equal(s.wallet.chains.find((c) => c.chain === 'base').address, fresh.addresses.base);
});

test('drivers get nothing; the rate shows once the wallet is made', async () => {
  const { wallet } = setup();
  const driver = await rider('DRIVER');
  assert.deepEqual(await wallet.summary(driver), { enabled: false });
  await assert.rejects(wallet.challenge(driver), (e) => e.code === 'NOT_AVAILABLE');
  const user = await rider();
  assert.equal((await wallet.usdcRate(user)).show, false);
  await withWallet(wallet, user);
  const r = await wallet.usdcRate(user);
  assert.equal(r.show, true);
  assert.equal(r.ngnPerUsd, 1500);
  assert.equal(r.feePercent, 1);
});

function res() {
  const r = { status: 0, body: null, headers: {} };
  r.writeHead = (s, h) => { r.status = s; Object.assign(r.headers, h || {}); return r; };
  r.setHeader = (k, v) => { r.headers[k] = v; };
  r.end = (b) => { r.body = b ? JSON.parse(b) : null; };
  return r;
}

test('a WhatsApp crypto link only reads: balance and the QR of the rider\'s own address; never codes, addresses or sends', async () => {
  const { wallet, redis } = setup();
  const user = await rider();
  const keys = await withWallet(wallet, user);
  const secret = 'own-wallet-test-secret-at-least-32-chars';
  const link = createWalletPageToken(user.id, 'crypto', secret, 1800);
  const call = async (method, path, token = link) => {
    const r = res();
    const handled = await handleOwnWalletRoute({ method, headers: { authorization: `Bearer ${token}` }, on() {}, [Symbol.asyncIterator]: async function* () {} }, r, { jwtSecret: secret, wallet, redis }, new URL(`http://x${path}`));
    assert.equal(handled, true);
    return r;
  };
  const read = await call('GET', '/wallet/own');
  assert.equal(read.statusCode, 200);
  assert.equal(read.body.wallet.chains.length, 3);
  const qr = await call('GET', '/wallet/own/page/qr?chain=solana');
  assert.equal(qr.statusCode, 200);
  assert.equal(qr.body.address, keys.addresses.solana);
  assert.match(qr.body.qr, /^data:image\/png;base64,/);
  for (const [method, path] of [['POST', '/wallet/own/challenge'], ['POST', '/wallet/own/addresses'], ['POST', '/wallet/own/send'], ['GET', '/wallet/own/send-info?chain=base'], ['GET', '/wallet/own/swap-quote?chain=base&from=USDC&units=1'], ['POST', '/wallet/own/swap']]) {
    assert.equal((await call(method, path)).statusCode, 404, `${method} ${path} refused to a link`);
  }
  // A deposit link opens nothing here.
  assert.equal((await call('GET', '/wallet/own', createWalletPageToken(user.id, 'deposit', secret, 1800))).statusCode, 401);
  // The app's login can't ask for the page QR (the app draws its own).
  assert.equal((await call('GET', '/wallet/own/page/qr?chain=base', createLocalAccessToken(user.id, secret))).statusCode, 404);
  // Not our path.
  assert.equal(await handleOwnWalletRoute({ method: 'GET', headers: {} }, res(), { jwtSecret: secret, wallet, redis }, new URL('http://x/wallet/owners')), false);
});

test('swaps: after the first deposit only; kept as a swap back into the wallet; Base approves first; a refused approval sends nothing', async () => {
  const { state, wallet } = setup();
  const user = await rider();
  const keys = await withWallet(wallet, user);
  await assert.rejects(wallet.swapQuote(user, { chain: 'base', from: 'USDC', units: '2000000' }), (e) => e.code === 'NOT_STARTED');
  state.coins.base.USDC = 5_000_000n;
  await wallet.summary(user); // $5: started
  const q = await wallet.swapQuote(user, { chain: 'base', from: 'USDC', units: '2000000' });
  assert.equal(q.to, 'ETH');
  await assert.rejects(wallet.swapQuote(user, { chain: 'base', from: 'SOL', units: '1' }), (e) => e.code === 'BAD_COIN', 'SOL is not on Base');
  await assert.rejects(wallet.swapQuote(user, { chain: 'base', from: 'USDC', units: '0' }), (e) => e.code === 'BAD_AMOUNT');
  await assert.rejects(wallet.swapQuote(user, { chain: 'base', from: 'USDC', units: '-5' }), (e) => e.code === 'BAD_AMOUNT');

  state.submitted.length = 0;
  const move = await wallet.swap(user, { chain: 'base', signed: ['approve-1', 'swap-1'], requestId: 'swap-request-1' });
  assert.deepEqual(state.submitted, ['approve-1', 'swap-1'], 'the approval goes first');
  assert.equal(move.kind, 'swap');
  assert.equal(move.coin, 'USDC');
  assert.equal(move.amount, '2');
  assert.equal(move.toCoin, 'ETH');
  assert.equal(move.toAmount, '0.0004');
  assert.equal(move.to, keys.addresses.base, 'back into the rider\'s own wallet');
  const again = await wallet.swap(user, { chain: 'base', signed: ['approve-1', 'swap-1'], requestId: 'swap-request-1' });
  assert.equal(again.id, move.id, 'tapped twice: once');
  assert.equal(state.submitted.length, 2);

  // The approval refused: the swap never goes, and nothing is left in the history.
  state.submitted.length = 0;
  state.next = { hash: 'x', status: 'FAILED', error: 'insufficient funds for gas' };
  await assert.rejects(wallet.swap(user, { chain: 'base', signed: ['approve-2', 'swap-2'], requestId: 'swap-request-2' }), (e) => e.code === 'NETWORK_REFUSED' && /network fee/.test(e.message));
  assert.deepEqual(state.submitted, ['approve-2']);
  state.next = { hash: 'x', status: 'FAILED', error: 'tx_failed,op_under_dest_min' };
  await assert.rejects(wallet.swap(user, { chain: 'stellar', signed: 'swap-3', requestId: 'swap-request-3' }), (e) => e.message === 'The price moved. Get a new price and try again.');
  state.next = null;
  assert.equal(await prisma.cryptoSend.count({ where: { userId: user.id, kind: 'swap' } }), 1);

  // Not a swap, three at once, junk: refused before anything goes.
  await assert.rejects(wallet.swap(user, { chain: 'base', signed: 'send-1' }), (e) => e.code === 'NOT_A_SWAP');
  await assert.rejects(wallet.swap(user, { chain: 'base', signed: ['a', 'b', 'swap'] }), (e) => e.code === 'NOT_A_SWAP');
  await assert.rejects(wallet.swap(user, { chain: 'base', signed: [5, 'swap'] }), (e) => e.code === 'NOT_A_SWAP');
  const summary = await wallet.summary(user);
  assert.equal(summary.wallet.history[0].kind, 'swap');
});


test('arrivals: the first read only sets the start; a deposit is told once in naira; dust, a swap in, an unread network, drivers and the 11th of a day are not', async () => {
  const redis = memoryRedis();
  const { chains } = fakeChains();
  const bal = new Map(); // address → balances; missing: not read
  const read = (chain) => async (addresses) => new Map(addresses.map((a) => [a, bal.has(`${chain}:${a}`) ? { ...bal.get(`${chain}:${a}`) } : null]));
  const told = [];
  let clock = Date.now();
  const wallet = createOwnWallet({
    config,
    chains,
    now: () => new Date((clock += 11_000)),
    fx: { ngnPerUsd: async () => 1500 },
    prices: { usd: async () => ({ XLM: 0.4, SOL: 150, ETH: 3000 }) },
    redis,
    reader: { stellar: read('stellar'), solana: read('solana'), base: read('base') },
    tellRider: async (userId, text) => { told.push({ userId, text }); },
  });
  const tick = async () => {
    redis.store.delete(`own-wallet:arrivals:lock:${config.network}`); // the next minute
    await wallet.runJobs();
  };
  const user = await rider();
  const keys = await withWallet(wallet, user);
  const { stellar, solana, base } = keys.addresses;
  bal.set(`base:${base}`, { USDC: 0n, ETH: 0n });
  bal.set(`stellar:${stellar}`, { USDC: 0n, XLM: 20_000_000n });
  bal.set(`solana:${solana}`, { USDC: 0n, SOL: 0n });
  const mine = () => told.filter((t) => t.userId === user.id).map((t) => t.text);

  await tick();
  assert.deepEqual(mine(), [], 'the first read is where it starts (2 XLM already there is not news)');

  bal.set(`base:${base}`, { USDC: 3_250_000n, ETH: 0n });
  bal.set(`stellar:${stellar}`, { USDC: 0n, XLM: 120_000_000n });
  await tick();
  assert.deepEqual(mine().sort(), ['₦4,875 in USDC arrived in your crypto wallet.', '₦6,000 in XLM arrived in your crypto wallet.']);
  await tick();
  assert.equal(mine().length, 2, 'told once');

  // A second gateway in the same minute does nothing.
  bal.set(`base:${base}`, { USDC: 4_250_000n, ETH: 0n });
  await wallet.runJobs();
  assert.equal(mine().length, 2, 'the lock');
  await tick();
  assert.equal(mine().at(-1), '₦1,500 in USDC arrived in your crypto wallet.');

  // Dust: 0.05 USDC is ₦75.
  bal.set(`base:${base}`, { USDC: 4_300_000n, ETH: 0n });
  await tick();
  assert.equal(mine().length, 3);

  // Sending out is never an arrival.
  bal.set(`base:${base}`, { USDC: 1_000_000n, ETH: 0n });
  await tick();
  assert.equal(mine().length, 3);

  // The rider's own swap into ETH raises ETH: not told. USDC arriving in the same minute is.
  await prisma.cryptoSend.create({ data: { userId: user.id, chain: 'base', network: config.network, kind: 'swap', coin: 'USDC', units: '1000000', toAddress: base, toCoin: 'ETH', toUnits: '300000000000000', txHash: `0x${crypto.randomBytes(32).toString('hex')}`, status: 'SUBMITTED' } });
  bal.set(`base:${base}`, { USDC: 3_000_000n, ETH: 300_000_000_000_000n });
  await tick();
  assert.deepEqual(mine().slice(3), ['₦3,000 in USDC arrived in your crypto wallet.']);

  // A network that does not answer: nothing, and its start is kept, so the coins are told once it answers.
  bal.delete(`solana:${solana}`);
  await tick();
  assert.equal(mine().length, 4);
  bal.set(`solana:${solana}`, { USDC: 0n, SOL: 20_000_000n });
  await tick();
  assert.equal(mine().at(-1), '₦4,500 in SOL arrived in your crypto wallet.');
  bal.delete(`solana:${solana}`);
  await tick();
  bal.set(`solana:${solana}`, { USDC: 2_000_000n, SOL: 20_000_000n });
  await tick();
  assert.equal(mine().at(-1), '₦3,000 in USDC arrived in your crypto wallet.');

  // Ten a day at most.
  for (let i = 1; i <= 8; i++) {
    bal.set(`solana:${solana}`, { USDC: 2_000_000n + BigInt(i) * 1_000_000n, SOL: 20_000_000n });
    await tick();
  }
  assert.equal(mine().length, 10, 'the 11th line of the day is not sent');

  // A driver's addresses (never made through the app, but if there): nothing.
  const driver = await rider('DRIVER');
  const dAddress = `0x${crypto.randomBytes(20).toString('hex')}`;
  await prisma.cryptoAddress.create({ data: { userId: driver.id, chain: 'base', network: config.network, address: dAddress } });
  bal.set(`base:${dAddress}`, { USDC: 0n, ETH: 0n });
  await tick();
  bal.set(`base:${dAddress}`, { USDC: 9_000_000n, ETH: 0n });
  await tick();
  assert.equal(told.filter((t) => t.userId === driver.id).length, 0);
});

test('a Base swap whose approval gets no answer: the swap is never sent, nothing shows as on its way, and a new try works', async () => {
  const { state, wallet } = setup();
  const user = await rider();
  await withWallet(wallet, user);
  state.coins.base.USDC = 5_000_000n;
  await wallet.summary(user);
  state.submitted.length = 0;
  state.throwOn = 'approve-lost';
  await assert.rejects(wallet.swap(user, { chain: 'base', signed: ['approve-lost', 'swap-lost'], requestId: 'swap-lost-1' }), (e) => e.code === 'NETWORK_DOWN');
  assert.deepEqual(state.submitted, ['approve-lost'], 'the swap after it never went');
  assert.equal(await prisma.cryptoSend.count({ where: { userId: user.id } }), 0, 'no row left "on its way"');
  state.throwOn = null;
  const move = await wallet.swap(user, { chain: 'base', signed: ['approve-2', 'swap-2'], requestId: 'swap-lost-2' });
  assert.equal(move.kind, 'swap');
  assert.deepEqual(state.submitted.slice(1), ['approve-2', 'swap-2']);
});

test('a naira deposit still finishing may swap and pay the fee wallet before the first deposit counts; nothing else opens', async () => {
  let finishing = true;
  const { wallet, state } = setup({ nairaFinish: { feeAddress: 'someone', finishing: async () => finishing } });
  const user = await rider();
  await withWallet(wallet, user);
  state.coins.stellar = { USDC: 0n, XLM: 25_000_000n };
  // Stellar: the swap and the send to the fee wallet ("someone" in the stand-in chain) go.
  assert.equal((await wallet.swapQuote(user, { chain: 'stellar', from: 'XLM', units: '1000' })).to, 'USDC');
  assert.equal((await wallet.send(user, { chain: 'stellar', signed: 'usdc-fee' })).status, 'SUBMITTED');
  // Another chain is not part of it.
  await assert.rejects(wallet.swapQuote(user, { chain: 'base', from: 'USDC', units: '2000000' }), (e) => e.code === 'NOT_STARTED');
  // Finished: back to the $3 rule.
  finishing = false;
  await assert.rejects(wallet.swapQuote(user, { chain: 'stellar', from: 'XLM', units: '1000' }), (e) => e.code === 'NOT_STARTED');
  await assert.rejects(wallet.send(user, { chain: 'stellar', signed: 'usdc-fee-2' }), (e) => e.code === 'NOT_STARTED');
  // Finishing, but the send goes anywhere but the fee wallet: refused.
  const other = setup({ nairaFinish: { feeAddress: 'GFEE', finishing: async () => true } });
  const u2 = await rider();
  await withWallet(other.wallet, u2);
  await assert.rejects(other.wallet.send(u2, { chain: 'stellar', signed: 'usdc-elsewhere' }), (e) => e.code === 'NOT_STARTED');
});

test('a cash out may send to its own Linq address before the first deposit counts; nowhere else', async () => {
  const asked = [];
  const { wallet, state } = setup({ cashoutTo: async (userId, to) => { asked.push(to); return to === 'someone'; } });
  const user = await rider();
  await withWallet(wallet, user);
  state.coins.stellar = { USDC: 15_000_000n, XLM: 25_000_000n };
  assert.equal((await wallet.send(user, { chain: 'stellar', signed: 'cash-1' })).status, 'SUBMITTED');
  assert.deepEqual(asked, ['someone']);
  // Not the open cash out's address: the $3 rule as before.
  const other = setup({ cashoutTo: async () => false });
  const u2 = await rider();
  await withWallet(other.wallet, u2);
  await assert.rejects(other.wallet.send(u2, { chain: 'stellar', signed: 'cash-2' }), (e) => e.code === 'NOT_STARTED');
  // Swaps are not part of it.
  await assert.rejects(wallet.swapQuote(user, { chain: 'stellar', from: 'XLM', units: '1000' }), (e) => e.code === 'NOT_STARTED');
});

test('what the wallet is worth: at Linq\'s rate when it answers, else the market rate as before', async () => {
  let linq = 1546.15;
  const { wallet, state } = setup({ walletRate: async () => linq });
  const user = await rider();
  await withWallet(wallet, user);
  state.coins.stellar = { USDC: 10_000_000n, XLM: 0n }; // 1 USDC
  const usdcNgn = (s) => s.wallet.chains.find((c) => c.chain === 'stellar').coins.find((c) => c.coin === 'USDC').ngn;
  assert.equal(usdcNgn(await wallet.summary(user)), 1546);
  linq = null;
  assert.equal(usdcNgn(await wallet.summary(user)), 1500, 'Linq not answering: the market rate');
});
