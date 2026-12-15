// The Stellar wallet on the public network (Timi, 15 Dec 2026): each person's own account, funded by them (3 XLM
// opens it, Wheelers adds the USDC and NGNC trustlines from their XLM), swaps at the market price with no Wheelers
// fee and a 1% floor, sends, the $500 a day, and every move confirmed by its owner (passkey bound to that one move,
// or the wallet PIN for someone with no passkey). Against a fake Stellar that checks each transaction's signature
// and sequence and applies its operations, a fake Redis, and the real local Postgres. Nothing touches the network.
//
//   npm -w @wheleers/db run build && npm -w @wheleers/api-gateway run build && \
//   node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/stellar-mainnet.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const sdk = require('../apps/api-gateway/node_modules/@stellar/stellar-sdk');

const { mainnetConfigFromEnv, COINS, BUY_OPTIONS, NGNC_ISSUER } = require('../apps/api-gateway/dist/stellar-mainnet/config.js');
const { MainnetSubmitError } = require('../apps/api-gateway/dist/stellar-mainnet/network.js');
const { createMainnetPrices } = require('../apps/api-gateway/dist/stellar-mainnet/prices.js');
const { createApprovals } = require('../apps/api-gateway/dist/stellar-mainnet/approvals.js');
const {
  createMainnetWallet, parseAmount, parseMemo, startOfLagosDay, stateOf, spendableOf, WalletError,
} = require('../apps/api-gateway/dist/stellar-mainnet/service.js');
const { keypairAt } = require('../apps/api-gateway/dist/stellar/keys.js');
const { WalletSecurityError } = require('../apps/api-gateway/dist/wallet-security/wallet-pin.js');

const prisma = new PrismaClient();
const made = { users: [], drivers: [], rides: [], feeKeys: [] };
const SEED = randomBytes(32).toString('hex');
const PIN = '4826';

test.after(async () => {
  await prisma.stellarMove.deleteMany({ where: { OR: [{ rideId: { in: made.rides } }, { publicKey: { in: made.feeKeys } }] } });
  await prisma.driverBid.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.rideHold.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.stellarMove.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.mainnetAccount.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.passkey.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

/* ── a fake Stellar ─────────────────────────────────────────────────────── */

const codeOf = (asset) => (asset.isNative() ? 'XLM' : asset.getCode() === 'USDC' ? 'USDC' : asset.getCode() === 'NGNC' && asset.getIssuer() === NGNC_ISSUER ? 'NGNC' : 'OTHER');
/** Market: one of the first is worth this many of the second. */
const RATES = { 'XLM>USDC': 0.2, 'USDC>NGNC': 1450, 'XLM>NGNC': 290 };
const rate = (from, to) => RATES[`${from}>${to}`] ?? (RATES[`${to}>${from}`] ? 1 / RATES[`${to}>${from}`] : null);
const r7 = (n) => Math.floor(n * 1e7 + 1e-6) / 1e7;

function fakeStellar() {
  const accounts = new Map();
  const payments = [];
  const txs = new Map();
  let opId = 1000;
  const chain = {
    accounts, payments, txs,
    /** What the market gives on submit, against the quote (1 = as quoted). */
    marketFactor: 1,
    /** The next submit: the network never answers. */
    timeoutNext: false,
    open(publicKey, xlm, from = 'GEXCHANGE') {
      accounts.set(publicKey, { seq: 4096n * 1000n, bal: new Map([['XLM', xlm]]), trusts: new Set() });
      payments.push({ id: String(opId++), type: 'create_account', from, to: publicKey, coin: 'XLM', amount: String(xlm), txHash: `ext${opId}`, memo: null });
    },
    pay(from, to, coin, amount, memo = null) {
      const a = accounts.get(to);
      a.bal.set(coin, (a.bal.get(coin) ?? 0) + amount);
      payments.push({ id: String(opId++), type: 'payment', from, to, coin, amount: String(amount), txHash: `ext${opId}`, memo });
    },
  };
  const minBalance = (a) => (2 + a.trusts.size) * 0.5;
  const fail = (code, op = true) => { throw new MainnetSubmitError(`Stellar refused: ${code}`, op ? ['tx_failed', code] : [code], false); };

  const network = {
    async account(publicKey) {
      const a = accounts.get(publicKey);
      if (!a) return null;
      return {
        sequence: String(a.seq),
        subentries: a.trusts.size,
        balances: [...a.bal.entries()].filter(([c]) => c === 'XLM' || a.trusts.has(c)).map(([coin, amount]) => ({ coin, amount: r7(amount), sellingLiabilities: 0 })),
        trusts: ['XLM', ...a.trusts],
      };
    },
    async submit(tx) {
      if (chain.timeoutNext) {
        chain.timeoutNext = false;
        txs.set(tx.hash().toString('hex'), { pending: tx });
        throw new MainnetSubmitError('timeout', ['timeout'], true);
      }
      return apply(tx);
    },
    async transaction(hash) {
      const t = txs.get(hash);
      if (!t) return null;
      if (t.pending) { txs.delete(hash); apply(t.pending); return { ledger: 7, successful: true }; }
      return { ledger: 7, successful: true };
    },
    async delivered(hash) { return txs.get(hash)?.delivered ?? null; },
    async payments(publicKey, cursor, limit) {
      return payments
        .filter((p) => (p.to === publicKey || p.from === publicKey) && (!cursor || Number(p.id) > Number(cursor)))
        .slice(0, limit)
        .map((p) => ({ id: p.id, pagingToken: p.id, txHash: p.txHash, from: p.from, to: p.to, coin: p.coin, amount: p.amount, memo: p.memo, at: new Date().toISOString(), ledger: 7 }));
    },
    async strictSendPaths(from, amount, to) {
      const r = rate(codeOf(from), codeOf(to));
      return r ? [{ destinationAmount: String(r7(Number(amount) * r)), path: [] }] : [];
    },
  };

  function apply(tx) {
    const source = accounts.get(tx.source);
    if (!source) fail('tx_no_source_account', false);
    const signed = tx.signatures.some((s) => sdk.Keypair.fromPublicKey(tx.source).verify(tx.hash(), s.signature()));
    if (!signed) fail('tx_bad_auth', false);
    if (BigInt(tx.sequence) !== source.seq + 1n) fail('tx_bad_seq', false);
    // Work on copies: a transaction lands whole or not at all.
    const before = new Map([...accounts].map(([k, a]) => [k, { seq: a.seq, bal: new Map(a.bal), trusts: new Set(a.trusts) }]));
    const undo = () => { accounts.clear(); for (const [k, a] of before) accounts.set(k, a); };
    let delivered = null;
    const hash = tx.hash().toString('hex');
    try {
      source.seq += 1n;
      source.bal.set('XLM', source.bal.get('XLM') - 0.00001 * tx.operations.length);
      const take = (a, coin, amount) => {
        if ((a.bal.get(coin) ?? 0) < amount - 1e-9) fail('op_underfunded');
        a.bal.set(coin, (a.bal.get(coin) ?? 0) - amount);
      };
      for (const op of tx.operations) {
        if (op.type === 'changeTrust') source.trusts.add(codeOf(op.line));
        else if (op.type === 'createAccount') {
          if (accounts.has(op.destination)) fail('op_already_exists');
          take(source, 'XLM', Number(op.startingBalance));
          accounts.set(op.destination, { seq: 1n, bal: new Map([['XLM', Number(op.startingBalance)]]), trusts: new Set() });
          payments.push({ id: String(opId++), type: 'create_account', from: tx.source, to: op.destination, coin: 'XLM', amount: op.startingBalance, txHash: hash, memo: null });
        } else if (op.type === 'payment') {
          const dest = accounts.get(op.destination);
          const coin = codeOf(op.asset);
          if (!dest) fail('op_no_destination');
          if (coin !== 'XLM' && !dest.trusts.has(coin)) fail('op_no_trust');
          take(source, coin, Number(op.amount));
          dest.bal.set(coin, (dest.bal.get(coin) ?? 0) + Number(op.amount));
          payments.push({ id: String(opId++), type: 'payment', from: tx.source, to: op.destination, coin, amount: op.amount, txHash: hash, memo: tx.memo?.value ? String(tx.memo.value) : null });
        } else if (op.type === 'pathPaymentStrictSend') {
          const from = codeOf(op.sendAsset);
          const to = codeOf(op.destAsset);
          const got = r7(Number(op.sendAmount) * rate(from, to) * chain.marketFactor);
          if (got < Number(op.destMin)) fail('op_under_dest_min');
          take(source, from, Number(op.sendAmount));
          const dest = accounts.get(op.destination);
          if (to !== 'XLM' && !dest.trusts.has(to)) fail('op_no_trust');
          dest.bal.set(to, (dest.bal.get(to) ?? 0) + got);
          delivered = String(got);
        } else fail('op_not_supported');
      }
      for (const [, a] of accounts) if ((a.bal.get('XLM') ?? 0) < minBalance(a) - 1e-9) fail('op_low_reserve');
    } catch (error) {
      undo();
      throw error;
    }
    txs.set(hash, { delivered });
    return { hash, ledger: 7 };
  }

  return { chain, network };
}

function fakeRedis() {
  const m = new Map();
  return {
    m,
    async get(k) { return m.get(k) ?? null; },
    async set(k, v) { m.set(k, v); },
    async del(k) { m.delete(k); },
    async setIfNotExists(k, v) { if (m.has(k)) return false; m.set(k, v); return true; },
  };
}

let phoneN = 0;
async function makeUser() {
  const id = randomUUID();
  const phone = `+2348030011${String(100 + phoneN++).slice(-3)}`;
  await prisma.user.create({ data: { id, privyDid: `test:mainnet:${id}`, role: 'RIDER', name: 'Mainnet tester', phone } });
  made.users.push(id);
  return { id, phone };
}

/** `cold`: prices as a fresh process has them (one reading). Otherwise as a process that has run a few minutes. */
function setup(env = {}, { cold = false } = {}) {
  const { chain, network } = fakeStellar();
  const redis = fakeRedis();
  const config = mainnetConfigFromEnv({ STELLAR_MAINNET: 'testers', STELLAR_MAINNET_SEED: SEED, STELLAR_MAINNET_TESTERS: '', ...env });
  const passkeyAnswers = [];
  const approvals = createApprovals({
    redis,
    checkPin: async (userId, pin) => { if (pin !== PIN) throw new WalletSecurityError('Wrong PIN. 4 tries left.', 'PIN_WRONG'); },
    verifyPasskey: async ({ response, expectedChallenge }) => {
      passkeyAnswers.push(expectedChallenge);
      return response.signed === expectedChallenge ? { verified: true, authenticationInfo: { newCounter: 1 } } : { verified: false };
    },
  });
  const real = createMainnetPrices(network);
  const prices = cold ? real : { ...real, current: async () => { const p = await real.current(); return p && { ...p, readings: Math.max(p.readings, 5) }; } };
  const wallet = createMainnetWallet({ config, network, prices, approvals, redis });
  return { chain, network, redis, config, wallet, approvals };
}

/** A tester with an open wallet holding `coins` (beyond the 3 XLM that opened it). */
async function openWallet(s, coins = {}) {
  const user = await makeUser();
  s.config.testers.add(user.phone.replace(/\D/g, ''));
  const opened = await s.wallet.open(user);
  const pk = opened.account.publicKey;
  s.chain.open(pk, 3 + (coins.XLM ?? 0));
  let me = await s.wallet.summary(user, { force: true });
  assert.equal(me.account.state, 'open');
  for (const coin of ['USDC', 'NGNC']) if (coins[coin]) s.chain.pay('GEXCHANGE', pk, coin, coins[coin]);
  me = await s.wallet.summary(user, { force: true });
  return { user, pk, me };
}

const rejects = (promise, code) => assert.rejects(promise, (e) => { assert.equal(e.code, code, e.message); return true; });

/* ── settings ───────────────────────────────────────────────────────────── */

test('off unless STELLAR_MAINNET is testers or on; a wrong setting turns it off, never stops the gateway', () => {
  assert.equal(mainnetConfigFromEnv({}), null);
  assert.equal(mainnetConfigFromEnv({ STELLAR_MAINNET: 'off', STELLAR_MAINNET_SEED: SEED }), null);
  assert.equal(mainnetConfigFromEnv({ STELLAR_MAINNET: 'on' }), null, 'no seed');
  assert.equal(mainnetConfigFromEnv({ STELLAR_MAINNET: 'on', STELLAR_MAINNET_SEED: SEED, STELLAR_MASTER_SEED: SEED }), null, 'the testnet seed');
  assert.equal(mainnetConfigFromEnv({ STELLAR_MAINNET: 'on', STELLAR_MAINNET_SEED: SEED, STELLAR_MAINNET_HORIZON_URL: 'https://horizon-testnet.stellar.org' }), null);
  const c = mainnetConfigFromEnv({ STELLAR_MAINNET: 'testers', STELLAR_MAINNET_SEED: SEED, STELLAR_MAINNET_TESTERS: '08031234567, +2348037654321' });
  assert.equal(c.mode, 'testers');
  assert.equal(c.networkPassphrase, sdk.Networks.PUBLIC);
  assert.equal(c.dailyLimitUsd, 500);
  assert.deepEqual([...c.testers], ['2348031234567', '2348037654321']);
  assert.equal(COINS.NGNC.getIssuer(), 'GASBV6W7GGED66MXEVC7YZHTWWYMSVYEY35USF2HJZBLABLYIFQGXZY6');
  assert.ok(BUY_OPTIONS.every((o) => /^https:\/\//.test(o.url) && !/[?&](ref|code|aff)/i.test(o.url)), 'plain links');
});

test('amounts, memos, the Lagos day, and what an account can spend', () => {
  assert.equal(parseAmount('5'), '5');
  assert.equal(parseAmount('0.1234567'), '0.1234567');
  for (const bad of ['0', '-1', '1.12345678', 'abc', '', null]) assert.throws(() => parseAmount(bad), (e) => e.code === 'BAD_AMOUNT');
  assert.equal(parseMemo('88213').type, 'id');
  assert.equal(parseMemo('hello').type, 'text');
  assert.equal(parseMemo(''), null);
  assert.throws(() => parseMemo('x'.repeat(29)), (e) => e.code === 'BAD_MEMO');
  assert.equal(startOfLagosDay(new Date('2026-12-15T23:30:00Z')).toISOString(), '2026-12-15T23:00:00.000Z', '00:30 in Lagos is the next day');
  assert.equal(startOfLagosDay(new Date('2026-12-15T10:00:00Z')).toISOString(), '2026-12-14T23:00:00.000Z');
  assert.deepEqual(stateOf(null), { state: 'waiting', needXlm: 3 });
  const acct = (xlm, trusts = []) => ({ sequence: '1', subentries: trusts.length, balances: [{ coin: 'XLM', amount: xlm, sellingLiabilities: 0 }], trusts: ['XLM', ...trusts] });
  assert.deepEqual(stateOf(acct(1.5)), { state: 'short', needXlm: 0.51 });
  assert.equal(stateOf(acct(2.01)).state, 'opening');
  assert.equal(stateOf(acct(3, ['USDC', 'NGNC'])).state, 'open');
  assert.equal(spendableOf(acct(3, ['USDC', 'NGNC']), 'XLM'), 0, '3 XLM stays: 2 reserve, 1 for fees');
  assert.equal(spendableOf(acct(20, ['USDC', 'NGNC']), 'XLM'), 17);
});

/* ── opening ────────────────────────────────────────────────────────────── */

test('only testers see it; "Get my address" gives their own derived address, and it waits for XLM', async () => {
  const s = setup();
  const stranger = await makeUser();
  assert.deepEqual(await s.wallet.summary(stranger), { enabled: false });
  await rejects(s.wallet.open(stranger), 'NOT_AVAILABLE');

  const user = await makeUser();
  s.config.testers.add(user.phone.replace(/\D/g, ''));
  const me = await s.wallet.open(user);
  const row = await prisma.mainnetAccount.findUnique({ where: { userId: user.id } });
  assert.ok(row.derivationIndex >= 1, 'number 0 is the fee account');
  assert.equal(me.account.publicKey, keypairAt(Buffer.from(SEED, 'hex'), row.derivationIndex).publicKey());
  assert.equal(me.account.state, 'waiting');
  assert.equal(me.account.needXlm, 3);
  assert.equal((await s.wallet.open(user)).account.publicKey, me.account.publicKey, 'asking twice: the same address');
});

test('XLM lands: too little says how much more; enough, and the USDC and NGNC trustlines go in from their own XLM', async () => {
  const s = setup();
  const user = await makeUser();
  s.config.testers.add(user.phone.replace(/\D/g, ''));
  const pk = (await s.wallet.open(user)).account.publicKey;

  s.chain.open(pk, 1.5);
  let me = await s.wallet.summary(user, { force: true });
  assert.equal(me.account.state, 'short');
  assert.equal(me.account.needXlm, 0.51);

  s.chain.pay('GEXCHANGE', pk, 'XLM', 1.5, '12345');
  me = await s.wallet.summary(user, { force: true });
  assert.equal(me.account.state, 'open', 'the trustlines went in by themselves');
  assert.deepEqual(s.chain.accounts.get(pk).trusts, new Set(['USDC', 'NGNC']));
  const row = await prisma.mainnetAccount.findUnique({ where: { userId: user.id } });
  assert.ok(row.openedAt && row.trustedAt);
  const trust = await prisma.stellarMove.findMany({ where: { userId: user.id, kind: 'TRUST' } });
  assert.equal(trust.length, 1);
  assert.equal(trust[0].status, 'CONFIRMED');
  // The two XLM payments are deposits; the trustline transaction is not.
  assert.deepEqual(me.history.map((h) => [h.kind, h.asset, h.amount]), [['DEPOSIT', 'XLM', '1.5'], ['DEPOSIT', 'XLM', '1.5']]);
  assert.equal(me.history.find((h) => h.memo === '12345')?.amount, '1.5');
  assert.equal(me.account.balances.find((b) => b.coin === 'XLM').spendable, '0', '3 XLM stays');

  // Looked at again: nothing counted twice.
  s.chain.pay('GEXCHANGE', pk, 'USDC', 10);
  await s.wallet.summary(user, { force: true });
  me = await s.wallet.summary(user, { force: true });
  assert.equal(me.history.filter((h) => h.kind === 'DEPOSIT').length, 3);
  assert.equal(me.account.balances.find((b) => b.coin === 'USDC').amount, '10');
  assert.equal(me.account.worthNgn, Math.round(3 * 0.2 * 1450 + 10 * 1450));
});

/* ── swaps ──────────────────────────────────────────────────────────────── */

test('a swap at the market price: quoted with a 1% floor and no Wheelers fee, confirmed, done once however often it is sent', async () => {
  const s = setup();
  const { user, pk } = await openWallet(s, { USDC: 10 });
  const q = await s.wallet.quoteSwap(user, { from: 'USDC', to: 'NGNC', amount: '5' });
  assert.equal(q.destAmount, '7250');
  assert.equal(q.destMin, '7177.5');
  assert.equal(q.wheelersFee, 0);
  assert.equal(q.usd, 5);

  await rejects(s.wallet.swap(user, { quoteId: q.quoteId }), 'APPROVAL_NEEDED');
  await rejects(s.wallet.swap(user, { quoteId: q.quoteId, approval: { pin: '1111' } }), 'PIN_WRONG');
  const move = await s.wallet.swap(user, { quoteId: q.quoteId, approval: { pin: PIN } });
  assert.equal(move.status, 'CONFIRMED');
  assert.equal(move.toAmount, '7250');
  const a = s.chain.accounts.get(pk);
  assert.equal(a.bal.get('USDC'), 5);
  assert.equal(a.bal.get('NGNC'), 7250);

  const again = await s.wallet.swap(user, { quoteId: q.quoteId, approval: { pin: PIN } });
  assert.equal(again.id, move.id, 'a retry is the same swap');
  assert.equal(a.bal.get('USDC'), 5, 'not swapped twice');
  // Two of the same request at once, both past the first look: still one swap.
  const q2 = await s.wallet.quoteSwap(user, { from: 'USDC', to: 'NGNC', amount: '1' });
  const [x, y] = await Promise.allSettled([
    s.wallet.swap(user, { quoteId: q2.quoteId, approval: { pin: PIN } }),
    s.wallet.swap(user, { quoteId: q2.quoteId, approval: { pin: PIN } }),
  ]);
  const ok = [x, y].filter((r) => r.status === 'fulfilled');
  assert.ok(ok.length >= 1);
  assert.equal(a.bal.get('USDC'), 4, 'swapped once');
  assert.equal(await prisma.stellarMove.count({ where: { userId: user.id, kind: 'SWAP' } }), 2);
  assert.equal((await s.wallet.summary(user)).limit.usedUsd, 6);
});

test('the price moves more than 1%: Stellar refuses it, nothing is swapped; XLM keeps its 3', async () => {
  const s = setup();
  const { user, pk } = await openWallet(s, { USDC: 10 });
  const q = await s.wallet.quoteSwap(user, { from: 'USDC', to: 'NGNC', amount: '5' });
  s.chain.marketFactor = 0.98;
  await rejects(s.wallet.swap(user, { quoteId: q.quoteId, approval: { pin: PIN } }), 'PRICE_MOVED');
  assert.equal(s.chain.accounts.get(pk).bal.get('USDC'), 10);
  const failed = await prisma.stellarMove.findFirst({ where: { userId: user.id, kind: 'SWAP' } });
  assert.equal(failed.status, 'FAILED');
  assert.equal((await s.wallet.summary(user)).limit.usedUsd, 0, 'a failed swap does not count');
  await rejects(s.wallet.quoteSwap(user, { from: 'XLM', to: 'USDC', amount: '1' }), 'TOO_MUCH');
  await rejects(s.wallet.quoteSwap(user, { from: 'USDC', to: 'USDC', amount: '1' }), 'BAD_COINS');
  await rejects(s.wallet.swap(user, { quoteId: randomUUID(), approval: { pin: PIN } }), 'QUOTE_EXPIRED');
});

test('XLM bought on an exchange swaps to USDC, all but the 3 that stay', async () => {
  const s = setup();
  const { user, pk } = await openWallet(s, { XLM: 17 });
  const me = await s.wallet.summary(user);
  const max = me.account.balances.find((b) => b.coin === 'XLM').spendable;
  assert.equal(max, '16.99998', '20 less the 3 that stay, less the trustlines\' network fee');
  const q = await s.wallet.quoteSwap(user, { from: 'XLM', to: 'USDC', amount: max });
  assert.equal(q.destAmount, '3.399996');
  await s.wallet.swap(user, { quoteId: q.quoteId, approval: { pin: PIN } });
  const a = s.chain.accounts.get(pk);
  assert.equal(a.bal.get('USDC'), 3.399996);
  assert.ok(a.bal.get('XLM') > 2.99 && a.bal.get('XLM') < 3, 'the 3 XLM stayed, less a network fee');
});

/* ── sends and approvals ────────────────────────────────────────────────── */

test('someone with a passkey confirms with it, for exactly that send; the other Wheelers wallet sees it as a deposit', async () => {
  const s = setup();
  const { user, pk } = await openWallet(s, { USDC: 10 });
  const friend = await openWallet(s);
  await prisma.passkey.create({ data: { userId: user.id, credentialId: `cred-${user.id}`, publicKey: Buffer.from('k'), counter: 0n, createdAt: new Date(Date.now() - 2 * 86_400_000) } });
  const send = { asset: 'USDC', amount: '2', destination: friend.pk, memo: '', requestId: randomUUID() };

  await rejects(s.wallet.send(user, { ...send, approval: { pin: PIN } }), 'PASSKEY_NEEDED');
  const start = await s.wallet.startApproval(user, { kind: 'send', ...send });
  assert.ok(start.challengeId && start.options.challenge);
  const signed = start.options.challenge;
  // The same confirmation for a bigger amount: refused.
  await rejects(s.wallet.send(user, { ...send, amount: '3', approval: { challengeId: start.challengeId, response: { id: `cred-${user.id}`, signed } } }), 'APPROVAL_MISMATCH');
  // It was used up by that try.
  const start2 = await s.wallet.startApproval(user, { kind: 'send', ...send });
  await rejects(s.wallet.send(user, { ...send, approval: { challengeId: start2.challengeId, response: { id: 'someone-else', signed: start2.options.challenge } } }), 'APPROVAL_REFUSED');
  const start3 = await s.wallet.startApproval(user, { kind: 'send', ...send });
  const move = await s.wallet.send(user, { ...send, approval: { challengeId: start3.challengeId, response: { id: `cred-${user.id}`, signed: start3.options.challenge } } });
  assert.equal(move.status, 'CONFIRMED');
  assert.equal(s.chain.accounts.get(pk).bal.get('USDC'), 8);
  assert.equal(s.chain.accounts.get(friend.pk).bal.get('USDC'), 2);
  const again = await s.wallet.send(user, { ...send, approval: { pin: PIN } });
  assert.equal(again.id, move.id, 'the same request is the same send, not a second one');

  const theirs = await s.wallet.summary(friend.user, { force: true });
  assert.ok(theirs.history.some((h) => h.kind === 'DEPOSIT' && h.asset === 'USDC' && h.amount === '2' && h.counterparty === pk));
});

test('a send that cannot go is refused before anyone confirms it', async () => {
  const s = setup();
  const { user, pk } = await openWallet(s, { USDC: 10 });
  const base = { asset: 'USDC', amount: '1', requestId: randomUUID() };
  await rejects(s.wallet.checkSend(user, { ...base, destination: pk }), 'SAME_ADDRESS');
  await rejects(s.wallet.checkSend(user, { ...base, destination: 'GNOTANADDRESS' }), 'BAD_ADDRESS');
  const stranger = sdk.Keypair.random().publicKey();
  await rejects(s.wallet.checkSend(user, { ...base, destination: stranger }), 'CANNOT_RECEIVE');
  s.chain.open(stranger, 5);
  await rejects(s.wallet.checkSend(user, { ...base, destination: stranger }), 'CANNOT_RECEIVE', 'no USDC trustline');
  await rejects(s.wallet.checkSend(user, { ...base, amount: '11', destination: stranger }), 'TOO_MUCH');
  await rejects(s.wallet.checkSend(user, { ...base, requestId: 'x', destination: stranger }), 'BAD_REQUEST');
  // XLM to an address not on Stellar opens it, from 1 XLM.
  const fresh = sdk.Keypair.random().publicKey();
  s.chain.pay('GEXCHANGE', pk, 'XLM', 5);
  await rejects(s.wallet.checkSend(user, { asset: 'XLM', amount: '0.5', destination: fresh, requestId: randomUUID() }), 'CANNOT_RECEIVE');
  const ok = await s.wallet.checkSend(user, { asset: 'XLM', amount: '2', destination: fresh, requestId: randomUUID() });
  assert.equal(ok.createsAccount, true);
  const sent = await s.wallet.send(user, { asset: 'XLM', amount: '2', destination: fresh, memo: '88213', requestId: randomUUID(), approval: { pin: PIN } });
  assert.equal(sent.status, 'CONFIRMED');
  assert.equal(s.chain.accounts.get(fresh).bal.get('XLM'), 2);
});

test('the daily limit counts sends and swaps in dollars; sends pause after a PIN reset; one move at a time', async () => {
  const s = setup({ STELLAR_MAINNET_DAILY_USD: '10' });
  const { user, pk } = await openWallet(s, { USDC: 30 });
  const friend = await openWallet(s);
  const q = await s.wallet.quoteSwap(user, { from: 'USDC', to: 'NGNC', amount: '6' });
  await s.wallet.swap(user, { quoteId: q.quoteId, approval: { pin: PIN } });
  await rejects(s.wallet.checkSend(user, { asset: 'USDC', amount: '5', destination: friend.pk, requestId: randomUUID() }), 'DAILY_LIMIT');
  // $6 used of $10: 5,800 NGNC is $4, exactly what is left.
  const ok = await s.wallet.checkSend(user, { asset: 'NGNC', amount: '5800', destination: friend.pk, requestId: randomUUID() });
  assert.equal(ok.usd, 4);
  await rejects(s.wallet.checkSend(user, { asset: 'NGNC', amount: '5850', destination: friend.pk, requestId: randomUUID() }), 'DAILY_LIMIT');

  await prisma.user.update({ where: { id: user.id }, data: { withdrawalsFrozenUntil: new Date(Date.now() + 3600_000) } });
  await rejects(s.wallet.send(user, { asset: 'USDC', amount: '1', destination: friend.pk, requestId: randomUUID(), approval: { pin: PIN } }), 'SENDS_PAUSED');
  await prisma.user.update({ where: { id: user.id }, data: { withdrawalsFrozenUntil: null } });

  await s.redis.set(`stellar-mainnet:lock:${pk}`, 'someone');
  await rejects(s.wallet.send(user, { asset: 'USDC', amount: '1', destination: friend.pk, requestId: randomUUID(), approval: { pin: PIN } }), 'BUSY');
});

test('the network does not answer: the move stays sent, and the job finds it landed; it is never sent twice', async () => {
  const s = setup();
  const { user, pk } = await openWallet(s, { USDC: 10 });
  const friend = await openWallet(s);
  s.chain.timeoutNext = true;
  const req = { asset: 'USDC', amount: '4', destination: friend.pk, requestId: randomUUID() };
  const move = await s.wallet.send(user, { ...req, approval: { pin: PIN } });
  assert.equal(move.status, 'SUBMITTED');
  const again = await s.wallet.send(user, { ...req, approval: { pin: PIN } });
  assert.equal(again.id, move.id);
  await prisma.stellarMove.update({ where: { id: move.id }, data: { submittedAt: new Date(Date.now() - 60_000) } });
  assert.equal(await s.wallet.settleSent(), 1);
  const row = await prisma.stellarMove.findUnique({ where: { id: move.id } });
  assert.equal(row.status, 'CONFIRMED');
  assert.equal(s.chain.accounts.get(pk).bal.get('USDC'), 6);
  assert.equal(s.chain.accounts.get(friend.pk).bal.get('USDC'), 4);
});

test('a driver can take Stellar rides only once the wallet is open', async () => {
  const s = setup();
  const user = await makeUser();
  s.config.testers.add(user.phone.replace(/\D/g, ''));
  await s.wallet.open(user);
  await rejects(s.wallet.setTakeRides(user, true), 'NOT_OPEN');
  const { user: driver } = await openWallet(s);
  assert.deepEqual(await s.wallet.setTakeRides(driver, true), { takeRides: true });
  assert.equal((await s.wallet.summary(driver)).account.takeRides, true);
  assert.ok(WalletError);
});

/* ── rides paid on Stellar ──────────────────────────────────────────────── */

const { handleRideMessage } = require('../apps/api-gateway/dist/websocket/handlers/ride.handler.js');
const { setMainnetWallet } = require('../apps/api-gateway/dist/stellar-mainnet/registry.js');
const { driverBidClient } = require('@wheleers/db');

const rideEvents = [];
const ridePublisher = {
  publishRideEvent: async (event) => { rideEvents.push(event); },
  publishWalletEvent: async () => undefined,
  publishNotificationEvent: async () => undefined,
};

/** A rider and a driver, both testers with open wallets; the driver takes Stellar rides; Wheelers' fee account ready. */
async function rideSetup(riderCoins = { USDC: 20 }, opts = {}) {
  // Its own seed: its own fee account (the fake Stellar is new each time).
  const s = setup({ STELLAR_MAINNET_SEED: randomBytes(32).toString('hex') }, opts);
  setMainnetWallet(s.wallet);
  const feePk = s.wallet.feeAccountPublicKey();
  made.feeKeys.push(feePk);
  s.chain.open(feePk, 3);
  await s.wallet.watch();
  assert.deepEqual(s.chain.accounts.get(feePk).trusts, new Set(['USDC', 'NGNC']), 'the job added the fee account trustlines');
  const rider = await openWallet(s, riderCoins);
  const driverSide = await openWallet(s);
  await s.wallet.setTakeRides(driverSide.user, true);
  const driver = await prisma.driver.create({ data: { userId: driverSide.user.id, status: 'ONLINE', lastSeenAt: new Date(), vehicleModel: 'Corolla', vehiclePlate: 'LND123XY' } });
  made.drivers.push(driver.id);
  const ride = await prisma.ride.create({
    data: {
      riderId: rider.user.id, status: 'MATCHING', pricingVersion: 6,
      pickupLat: 6.6018, pickupLng: 3.3515, pickupAddress: '108 Opebi Rd, Ikeja',
      destLat: 6.4969, destLng: 3.3556, destAddress: 'Ijeshatedo, Surulere', fareEstimateNgn: 3300, riderOfferNgn: 3300,
    },
  });
  made.rides.push(ride.id);
  await driverBidClient.record({ rideId: ride.id, driverId: driver.id, driverUserId: driverSide.user.id, riderId: rider.user.id, etaSeconds: 300, amountNgn: 3300 });
  return { s, feePk, rider, driverSide, driver, ride };
}

const acceptWith = (t, extra) => handleRideMessage(
  'ride:accept_offer',
  { rideId: t.ride.id, driverId: t.driver.id, driverUserId: t.driverSide.user.id, agreedFareNgn: 3300, ...extra },
  { userId: t.rider.user.id, role: 'RIDER' },
  ridePublisher, {}, fakeRedis(),
);

const end = (t, fareNgn = 3300) => prisma.ride.update({ where: { id: t.ride.id }, data: { status: 'COMPLETED', driverId: t.driver.id, paymentMethod: 'XLM', fareFinalNgn: fareNgn, completedAt: new Date() } });

test('a ride paid in USDC: quoted at the market, confirmed, locked at accept; at the end the driver gets their share and Wheelers its fee, once', async () => {
  const t = await rideSetup({ USDC: 20 });
  const q = await t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'USDC' });
  assert.equal(q.amount, '2.2758621', '₦3,300 at ₦1,450 a dollar, rounded up');
  assert.equal(q.wheelersFee, 0);
  // No passkey: the confirm sheet asks for the wallet PIN.
  const challenge = await t.s.wallet.startApproval(t.rider.user, { kind: 'ride', quoteId: q.quoteId });
  assert.equal(challenge.challengeId, null);

  const noYes = await acceptWith(t, { paymentMethod: 'stellar', stellarQuoteId: q.quoteId });
  assert.deepEqual([noYes.type, noYes.payload.reason, noYes.payload.code], ['ride:accept_offer:rejected', 'stellar_refused', 'APPROVAL_NEEDED']);
  const ok = await acceptWith(t, { paymentMethod: 'stellar', stellarQuoteId: q.quoteId, stellarApproval: { pin: PIN } });
  assert.equal(ok.type, 'ride:accept_offer:accepted');
  const accepted = rideEvents.filter((e) => e.rideId === t.ride.id && e.eventType === 'RIDE_OFFER_ACCEPTED');
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].paymentMethod, 'XLM', 'not paid in naira: wallet-service skips it');
  assert.equal(await prisma.rideHold.count({ where: { rideId: t.ride.id } }), 0, 'no naira held');

  const lock = await prisma.stellarMove.findUnique({ where: { reference: `ride:${t.ride.id}` } });
  assert.deepEqual([lock.status, lock.asset, String(lock.amount), lock.driverUserId], ['HELD', 'USDC', '2.2758621', t.driverSide.user.id]);
  const me = await t.s.wallet.summary(t.rider.user);
  const usdc = me.account.balances.find((b) => b.coin === 'USDC');
  assert.deepEqual([usdc.amount, usdc.heldForRide, usdc.spendable], ['20', '2.2758621', '17.7241379']);
  await rejects(t.s.wallet.quoteSwap(t.rider.user, { from: 'USDC', to: 'NGNC', amount: '18' }), 'TOO_MUCH');
  assert.equal(t.s.chain.accounts.get(t.rider.pk).bal.get('USDC'), 20, 'nothing moved at accept');

  assert.equal(await t.s.wallet.payRide(t.ride.id), 'not-ended', 'paid only once the trip has ended');
  await end(t);
  assert.equal(await t.s.wallet.payRide(t.ride.id), 'paid');
  // Ride bonus rules: ₦3,300 → the driver's ₦3,120, at the rate locked at accept.
  const driverGot = t.s.chain.accounts.get(t.driverSide.pk).bal.get('USDC');
  const feeGot = t.s.chain.accounts.get(t.feePk).bal.get('USDC');
  assert.equal(r7(driverGot), 2.1517241);
  assert.equal(r7(feeGot), 0.124138);
  assert.equal(r7(t.s.chain.accounts.get(t.rider.pk).bal.get('USDC')), r7(20 - 2.2758621));
  assert.equal(await t.s.wallet.payRide(t.ride.id), 'CONFIRMED', 'never twice');
  assert.equal(await t.s.wallet.settleRides(), 0);

  const paid = await prisma.stellarMove.findUnique({ where: { reference: `ride:${t.ride.id}` } });
  assert.deepEqual([paid.status, String(paid.feeAmount)], ['CONFIRMED', '0.124138']);
  const driverMe = await t.s.wallet.summary(t.driverSide.user, { force: true });
  assert.deepEqual(driverMe.history.filter((h) => h.rideId === t.ride.id).map((h) => [h.kind, h.asset, h.amount]), [['RIDE_EARN', 'USDC', '2.1517241']]);
  assert.equal(driverMe.history.filter((h) => h.kind === 'DEPOSIT' && h.asset === 'USDC').length, 0, 'a ride payment is not a deposit');
  assert.deepEqual(await t.s.wallet.rideCoin(t.ride.id), { coin: 'USDC', amount: '2.2758621', status: 'CONFIRMED', driverAmount: '2.1517241' });
});

test('a fare that rose after accept is never taken beyond what the rider confirmed', async () => {
  const t = await rideSetup({ NGNC: 9000 });
  const q = await t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'NGNC' });
  await t.s.wallet.lockRide({ riderId: t.rider.user.id, rideId: t.ride.id, driverUserId: t.driverSide.user.id, fareNgn: 3300, quoteId: q.quoteId, approval: { pin: PIN } });
  await end(t, 4000);
  assert.equal(await t.s.wallet.payRide(t.ride.id), 'paid');
  assert.equal(t.s.chain.accounts.get(t.rider.pk).bal.get('NGNC'), 9000 - 3300, 'only the 3,300 confirmed');
  const paid = await prisma.stellarMove.findUnique({ where: { reference: `ride:${t.ride.id}` } });
  assert.equal(String(paid.amount), '3300');
});

test('NGNC pays 1:1; a cancel lets the lock go and nothing moves; a bail lets go only that driver\'s lock', async () => {
  const t = await rideSetup({ NGNC: 5000 });
  const q = await t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'NGNC' });
  assert.equal(q.amount, '3300');
  const ok = await acceptWith(t, { paymentMethod: 'stellar', stellarQuoteId: q.quoteId, stellarApproval: { pin: PIN } });
  assert.equal(ok.type, 'ride:accept_offer:accepted');
  const limitBefore = (await t.s.wallet.summary(t.rider.user)).limit.usedUsd;
  assert.ok(limitBefore > 2, 'a lock counts towards the day');

  assert.equal(await t.s.wallet.releaseRide(t.ride.id, 'the driver cancelled', 'another-driver'), false, 'another driver\'s bail');
  assert.equal(await t.s.wallet.releaseRide(t.ride.id, 'cancelled'), true);
  const lock = await prisma.stellarMove.findUnique({ where: { reference: `ride:${t.ride.id}` } });
  assert.equal(lock.status, 'RELEASED');
  const me = await t.s.wallet.summary(t.rider.user);
  assert.equal(me.limit.usedUsd, 0);
  assert.equal(me.account.balances.find((b) => b.coin === 'NGNC').spendable, '5000');
  assert.equal(t.s.chain.accounts.get(t.rider.pk).bal.get('NGNC'), 5000);
  assert.equal(await t.s.wallet.payRide(t.ride.id), 'RELEASED', 'a released lock is never paid');
  assert.equal(await t.s.wallet.rideCoin(t.ride.id), null);
});

test('refused before anything is held: a driver who does not take it, too little, the fee account not ready, a quote for someone else, a wrong PIN', async () => {
  const t = await rideSetup({ USDC: 1 });
  await rejects(t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'USDC' }), 'TOO_MUCH');
  await rejects(t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'XLM' }), 'BAD_COIN');
  t.s.chain.pay('GEXCHANGE', t.rider.pk, 'USDC', 10);
  await t.s.wallet.setTakeRides(t.driverSide.user, false);
  await rejects(t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'USDC' }), 'DRIVER_NO_STELLAR');
  await t.s.wallet.setTakeRides(t.driverSide.user, true);
  t.s.chain.accounts.get(t.feePk).trusts.delete('NGNC');
  await rejects(t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'NGNC' }), 'NOT_AVAILABLE');
  const stranger = await makeUser();
  await rejects(t.s.wallet.quoteRide(stranger, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'USDC' }), 'NOT_AVAILABLE');

  const q = await t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'USDC' });
  const wrong = await acceptWith(t, { paymentMethod: 'stellar', stellarQuoteId: q.quoteId, stellarApproval: { pin: '1111' } });
  assert.deepEqual([wrong.payload.reason, wrong.payload.code], ['stellar_refused', 'PIN_WRONG']);
  const changed = await acceptWith(t, { paymentMethod: 'stellar', stellarQuoteId: q.quoteId, stellarApproval: { pin: PIN }, agreedFareNgn: 3000 });
  assert.equal(changed.payload.reason, 'offer_changed', 'the bid row is the price, before any coin is looked at');
  const old = await acceptWith(t, { paymentMethod: 'stellar', stellarQuoteId: randomUUID(), stellarApproval: { pin: PIN } });
  assert.equal(old.payload.code, 'QUOTE_EXPIRED');
  assert.equal(await prisma.stellarMove.count({ where: { reference: `ride:${t.ride.id}` } }), 0, 'nothing held');
  assert.equal(rideEvents.filter((e) => e.rideId === t.ride.id).length, 0, 'nothing booked');
});

test('paid another way after a Stellar try: the lock goes; the payment not answered is found by the job; one that fails is tried again', async () => {
  const t = await rideSetup({ USDC: 20 });
  const q = await t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'USDC' });
  await t.s.wallet.lockRide({ riderId: t.rider.user.id, rideId: t.ride.id, driverUserId: t.driverSide.user.id, fareNgn: 3300, quoteId: q.quoteId, approval: { pin: PIN } });
  // The same accept again after its reply was lost: the same lock, not a refusal.
  const again = await t.s.wallet.lockRide({ riderId: t.rider.user.id, rideId: t.ride.id, driverUserId: t.driverSide.user.id, fareNgn: 3300, quoteId: q.quoteId, approval: { pin: PIN } });
  assert.equal(again.status, 'HELD');
  const cash = await acceptWith(t, { paymentMethod: 'wallet_balance' });
  assert.equal(cash.payload.reason, 'insufficient_funds', 'no naira here');
  assert.equal((await prisma.stellarMove.findUnique({ where: { reference: `ride:${t.ride.id}` } })).status, 'RELEASED');

  // Locked again, the trip ends, the driver's account cannot take USDC for a moment: held, tried again.
  const q2 = await t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'USDC' });
  await t.s.wallet.lockRide({ riderId: t.rider.user.id, rideId: t.ride.id, driverUserId: t.driverSide.user.id, fareNgn: 3300, quoteId: q2.quoteId, approval: { pin: PIN } });
  await end(t);
  t.s.chain.accounts.get(t.driverSide.pk).trusts.delete('USDC');
  assert.equal(await t.s.wallet.payRide(t.ride.id), 'driver-cannot-take');
  let lock = await prisma.stellarMove.findUnique({ where: { reference: `ride:${t.ride.id}` } });
  assert.equal(lock.status, 'HELD');
  assert.match(lock.error, /cannot take USDC/);
  t.s.chain.accounts.get(t.driverSide.pk).trusts.add('USDC');

  // Sent, and the network does not answer: SUBMITTED; the job finds it landed and records the driver's side.
  t.s.chain.timeoutNext = true;
  assert.equal(await t.s.wallet.payRide(t.ride.id), 'sent');
  lock = await prisma.stellarMove.findUnique({ where: { reference: `ride:${t.ride.id}` } });
  assert.equal(lock.status, 'SUBMITTED');
  assert.equal(await t.s.wallet.payRide(t.ride.id), 'SUBMITTED', 'not sent twice');
  await prisma.stellarMove.update({ where: { id: lock.id }, data: { submittedAt: new Date(Date.now() - 60_000) } });
  assert.equal(await t.s.wallet.settleSent(), 1);
  assert.equal((await prisma.stellarMove.findUnique({ where: { reference: `ride:${t.ride.id}` } })).status, 'CONFIRMED');
  assert.equal((await prisma.stellarMove.findUnique({ where: { reference: `ride-earn:${t.ride.id}` } })).status, 'CONFIRMED');
  assert.equal(r7(t.s.chain.accounts.get(t.driverSide.pk).bal.get('USDC')), 2.1517241);
});

test('the job: a lock on a ride the rider cancelled goes; on an ended trip it is paid', async () => {
  const t = await rideSetup({ USDC: 20 });
  const q = await t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'USDC' });
  await t.s.wallet.lockRide({ riderId: t.rider.user.id, rideId: t.ride.id, driverUserId: t.driverSide.user.id, fareNgn: 3300, quoteId: q.quoteId, approval: { pin: PIN } });
  await prisma.stellarMove.update({ where: { reference: `ride:${t.ride.id}` }, data: { createdAt: new Date(Date.now() - 60_000) } });
  await end(t);
  assert.equal(await t.s.wallet.settleRides(), 1);
  assert.equal((await prisma.stellarMove.findUnique({ where: { reference: `ride:${t.ride.id}` } })).status, 'CONFIRMED');

  const u = await rideSetup({ USDC: 20 });
  const q3 = await u.s.wallet.quoteRide(u.rider.user, { rideId: u.ride.id, driverId: u.driver.id, fareNgn: 3300, coin: 'USDC' });
  await u.s.wallet.lockRide({ riderId: u.rider.user.id, rideId: u.ride.id, driverUserId: u.driverSide.user.id, fareNgn: 3300, quoteId: q3.quoteId, approval: { pin: PIN } });
  await prisma.stellarMove.update({ where: { reference: `ride:${u.ride.id}` }, data: { createdAt: new Date(Date.now() - 60_000) } });
  await prisma.ride.update({ where: { id: u.ride.id }, data: { status: 'CANCELLED', cancelledBy: 'rider' } });
  assert.equal(await u.s.wallet.settleRides(), 1);
  assert.equal((await prisma.stellarMove.findUnique({ where: { reference: `ride:${u.ride.id}` } })).status, 'RELEASED');
  setMainnetWallet(null);
});

test('after a PIN reset: no Stellar ride for the week (quote or accept), no send for a day, then only to an address and memo sent to before', async () => {
  const t = await rideSetup({ USDC: 20 });
  const friend = await openWallet(t.s);
  const other = await openWallet(t.s);
  const sent = await t.s.wallet.send(t.rider.user, { asset: 'USDC', amount: '1', destination: friend.pk, requestId: randomUUID(), approval: { pin: PIN } });
  assert.equal(sent.status, 'CONFIRMED');
  const q = await t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'USDC' });

  await prisma.user.update({ where: { id: t.rider.user.id }, data: { withdrawalsFrozenUntil: new Date(Date.now() + 3600_000), withdrawalsFrozenReason: 'pin_reset', withdrawalsRestrictedUntil: new Date(Date.now() + 7 * 86_400_000) } });
  await rejects(t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'USDC' }), 'SENDS_PAUSED');
  const frozen = await acceptWith(t, { paymentMethod: 'stellar', stellarQuoteId: q.quoteId, stellarApproval: { pin: PIN } });
  assert.deepEqual([frozen.payload.reason, frozen.payload.code], ['stellar_refused', 'SENDS_PAUSED'], 'a quote made before the reset is not used after it');
  assert.equal(await prisma.stellarMove.count({ where: { reference: `ride:${t.ride.id}` } }), 0, 'nothing held');
  await rejects(t.s.wallet.send(t.rider.user, { asset: 'USDC', amount: '1', destination: friend.pk, requestId: randomUUID(), approval: { pin: PIN } }), 'SENDS_PAUSED');

  // The day is over, the week is not: a known address only.
  await prisma.user.update({ where: { id: t.rider.user.id }, data: { withdrawalsFrozenUntil: null } });
  await rejects(t.s.wallet.send(t.rider.user, { asset: 'USDC', amount: '1', destination: other.pk, requestId: randomUUID(), approval: { pin: PIN } }), 'DESTINATION_RESTRICTED');
  const again = await t.s.wallet.send(t.rider.user, { asset: 'USDC', amount: '1', destination: friend.pk, requestId: randomUUID(), approval: { pin: PIN } });
  assert.equal(again.status, 'CONFIRMED');
  await rejects(t.s.wallet.send(t.rider.user, { asset: 'USDC', amount: '1', destination: friend.pk, memo: 'someone-else', requestId: randomUUID(), approval: { pin: PIN } }), 'DESTINATION_RESTRICTED');
  await rejects(t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'USDC' }), 'SENDS_PAUSED');
  await prisma.user.update({ where: { id: t.rider.user.id }, data: { withdrawalsRestrictedUntil: null } });
  const q2 = await t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'USDC' });
  assert.ok(q2.quoteId, 'rides come back after the week');
  setMainnetWallet(null);
});

test('a passkey added less than a day ago confirms nothing; the wallet PIN does until then', async () => {
  const s = setup();
  const { user } = await openWallet(s, { USDC: 10 });
  const friend = await openWallet(s);
  await prisma.passkey.create({ data: { userId: user.id, credentialId: `cred-new-${user.id}`, publicKey: Buffer.from('k'), counter: 0n } });
  const send = { asset: 'USDC', amount: '1', destination: friend.pk, memo: '', requestId: randomUUID() };
  const start = await s.wallet.startApproval(user, { kind: 'send', ...send });
  assert.equal(start.challengeId, null, 'no challenge for the new passkey: the PIN sheet');
  // A challenge got some other way (an older passkey's) is still refused for the new one.
  await prisma.passkey.create({ data: { userId: user.id, credentialId: `cred-old-${user.id}`, publicKey: Buffer.from('k'), counter: 0n, createdAt: new Date(Date.now() - 2 * 86_400_000) } });
  const start2 = await s.wallet.startApproval(user, { kind: 'send', ...send });
  await rejects(s.wallet.send(user, { ...send, approval: { challengeId: start2.challengeId, response: { id: `cred-new-${user.id}`, signed: start2.options.challenge } } }), 'PASSKEY_TOO_NEW');
  await prisma.passkey.deleteMany({ where: { credentialId: `cred-old-${user.id}` } });
  const move = await s.wallet.send(user, { ...send, approval: { pin: PIN } });
  assert.equal(move.status, 'CONFIRMED');
});

test('never paid twice: booked as wallet in the end, booked with another driver, a payment thought lost that landed late', async () => {
  // Booked as wallet with the same driver (another door): the lock goes at the end, nothing moves.
  const t = await rideSetup({ USDC: 20 });
  const q = await t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'USDC' });
  await t.s.wallet.lockRide({ riderId: t.rider.user.id, rideId: t.ride.id, driverUserId: t.driverSide.user.id, fareNgn: 3300, quoteId: q.quoteId, approval: { pin: PIN } });
  await end(t);
  await prisma.ride.update({ where: { id: t.ride.id }, data: { paymentMethod: 'WALLET' } });
  assert.equal(await t.s.wallet.payRide(t.ride.id), 'paid-another-way');
  assert.equal((await prisma.stellarMove.findUnique({ where: { reference: `ride:${t.ride.id}` } })).status, 'RELEASED');
  assert.equal(t.s.chain.accounts.get(t.rider.pk).bal.get('USDC'), 20);

  // Booked with another driver: the lock confirmed for the first one is never paid to the second.
  const u = await rideSetup({ USDC: 20 });
  const q2 = await u.s.wallet.quoteRide(u.rider.user, { rideId: u.ride.id, driverId: u.driver.id, fareNgn: 3300, coin: 'USDC' });
  await u.s.wallet.lockRide({ riderId: u.rider.user.id, rideId: u.ride.id, driverUserId: u.driverSide.user.id, fareNgn: 3300, quoteId: q2.quoteId, approval: { pin: PIN } });
  const second = await openWallet(u.s);
  const secondDriver = await prisma.driver.create({ data: { userId: second.user.id, status: 'ONLINE', lastSeenAt: new Date(), vehicleModel: 'Camry', vehiclePlate: 'KJA456ZZ' } });
  made.drivers.push(secondDriver.id);
  await prisma.ride.update({ where: { id: u.ride.id }, data: { status: 'COMPLETED', driverId: secondDriver.id, paymentMethod: 'XLM', fareFinalNgn: 3300, completedAt: new Date() } });
  assert.equal(await u.s.wallet.payRide(u.ride.id), 'driver-changed');
  assert.equal((await prisma.stellarMove.findUnique({ where: { reference: `ride:${u.ride.id}` } })).status, 'RELEASED');
  assert.equal(u.s.chain.accounts.get(u.rider.pk).bal.get('USDC'), 20);

  // Sent, the network silent, given up on as lost, then it lands after all: found by its old hash, never sent again.
  const v = await rideSetup({ USDC: 20 });
  const q3 = await v.s.wallet.quoteRide(v.rider.user, { rideId: v.ride.id, driverId: v.driver.id, fareNgn: 3300, coin: 'USDC' });
  await v.s.wallet.lockRide({ riderId: v.rider.user.id, rideId: v.ride.id, driverUserId: v.driverSide.user.id, fareNgn: 3300, quoteId: q3.quoteId, approval: { pin: PIN } });
  await end(v);
  v.s.chain.timeoutNext = true;
  assert.equal(await v.s.wallet.payRide(v.ride.id), 'sent');
  let lock = await prisma.stellarMove.findUnique({ where: { reference: `ride:${v.ride.id}` } });
  const late = v.s.chain.txs.get(lock.txHash);
  v.s.chain.txs.delete(lock.txHash);
  await prisma.stellarMove.update({ where: { id: lock.id }, data: { submittedAt: new Date(Date.now() - 11 * 60_000) } });
  assert.equal(await v.s.wallet.settleSent(), 1);
  lock = await prisma.stellarMove.findUnique({ where: { reference: `ride:${v.ride.id}` } });
  assert.equal(lock.status, 'HELD', 'held again to be tried again');
  assert.equal(lock.priorHashes.length, 1);
  v.s.chain.txs.set(lock.priorHashes[0], late);
  assert.equal(await v.s.wallet.payRide(v.ride.id), 'paid');
  assert.equal(r7(v.s.chain.accounts.get(v.rider.pk).bal.get('USDC')), r7(20 - 2.2758621), 'paid once');
  assert.equal((await prisma.stellarMove.findUnique({ where: { reference: `ride:${v.ride.id}` } })).status, 'CONFIRMED');
  setMainnetWallet(null);
});

test('a Stellar ride keeps its route (it pays at most what was confirmed); a wallet ride is not stopped by this', async () => {
  const t = await rideSetup({ USDC: 20 });
  const q = await t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'USDC' });
  await t.s.wallet.lockRide({ riderId: t.rider.user.id, rideId: t.ride.id, driverUserId: t.driverSide.user.id, fareNgn: 3300, quoteId: q.quoteId, approval: { pin: PIN } });
  await prisma.ride.update({ where: { id: t.ride.id }, data: { status: 'IN_PROGRESS', driverId: t.driver.id, paymentMethod: 'XLM' } });
  const change = { rideId: t.ride.id, destination: { lat: 6.4281, lng: 3.4219, address: 'Victoria Island' }, stops: [] };
  const auth = { userId: t.rider.user.id, role: 'RIDER' };
  await assert.rejects(handleRideMessage('ride:route:quote', change, auth, ridePublisher, {}, fakeRedis()), (e) => e.code === 'ROUTE_CHANGE_REFUSED');
  await assert.rejects(handleRideMessage('ride:route:update', change, auth, ridePublisher, {}, fakeRedis()), (e) => e.code === 'ROUTE_CHANGE_REFUSED');
  // Released (paid another way): the refusal is not this one any more.
  await t.s.wallet.releaseRide(t.ride.id, 'paid another way');
  await prisma.ride.update({ where: { id: t.ride.id }, data: { paymentMethod: 'WALLET' } });
  const walletRide = await handleRideMessage('ride:route:update', change, auth, ridePublisher, {}, fakeRedis()).catch((e) => e);
  assert.ok(!(walletRide instanceof Error) || !/not available for this payment/.test(walletRide.message), 'not refused for its payment');
  setMainnetWallet(null);
});

test('prices: the middle of the last readings, so one odd minute does not set a ride\'s price', async () => {
  let ngn = 1450;
  let clock = Date.now();
  const asked = [];
  const net = {
    async strictSendPaths(from, amount, to) {
      asked.push(amount);
      const r = to.code === 'NGNC' ? ngn : 0.4;
      return [{ destinationAmount: String(Number(amount) * r), path: [] }];
    },
  };
  const prices = createMainnetPrices(net, () => clock);
  assert.equal((await prices.current()).ngnPerUsd, 1450);
  assert.ok(asked.every((a) => a === '100'), 'asked for 100, not 10');
  clock += 61_000; await prices.current();
  ngn = 3000; clock += 61_000;
  assert.equal((await prices.current()).ngnPerUsd, 1450, 'one jumped reading does not move it');

  // A process that has just started (one reading): no ride in USDC yet; NGNC needs no price.
  const t = await rideSetup({ USDC: 20, NGNC: 5000 }, { cold: true });
  await rejects(t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'USDC' }), 'NO_PRICE');
  assert.ok((await t.s.wallet.quoteRide(t.rider.user, { rideId: t.ride.id, driverId: t.driver.id, fareNgn: 3300, coin: 'NGNC' })).quoteId);
  setMainnetWallet(null);
});

test('a swap far below the market price is refused (a bad offer at the end of a thin route)', async () => {
  const s = setup();
  const { user } = await openWallet(s, { USDC: 50 });
  const honest = await s.wallet.quoteSwap(user, { from: 'USDC', to: 'NGNC', amount: '10' });
  assert.ok(honest.quoteId);
  const realPaths = s.network.strictSendPaths;
  s.network.strictSendPaths = async (from, amount, to) => (await realPaths(from, amount, to)).map((p) => ({ ...p, destinationAmount: String(Number(p.destinationAmount) * 0.5) }));
  await rejects(s.wallet.quoteSwap(user, { from: 'USDC', to: 'NGNC', amount: '10' }), 'FAR_FROM_MARKET');
  // The readings dragged down too (an offer left up for minutes): the best price now still says no.
  s.network.strictSendPaths = async (from, amount, to) => (await realPaths(from, amount, to)).map((p) => ({ ...p, destinationAmount: String(Number(p.destinationAmount) * (Number(amount) > 5 ? 0.5 : 1)) }));
  const s2 = setup();
  s2.network.strictSendPaths = s.network.strictSendPaths;
  const u2 = await openWallet(s2, { USDC: 50 });
  await rejects(s2.wallet.quoteSwap(u2.user, { from: 'USDC', to: 'NGNC', amount: '10' }), 'FAR_FROM_MARKET');
  s.network.strictSendPaths = realPaths;
});

/* ── over HTTP, signed in ───────────────────────────────────────────────── */

test('the routes: signed in only; others see enabled false; errors come back with their code; a send goes end to end', async () => {
  const http = require('node:http');
  const { handleMainnetRoute } = require('../apps/api-gateway/dist/stellar-mainnet/routes.js');
  const { createLocalAccessToken } = require('../apps/api-gateway/dist/auth/local.js');
  const secret = 'test-secret-for-the-mainnet-wallet-routes';
  const s = setup();
  const { user, pk } = await openWallet(s, { USDC: 10 });
  const friend = await openWallet(s);
  const stranger = await makeUser();
  const server = http.createServer(async (req, res) => {
    const handled = await handleMainnetRoute(req, res, { jwtSecret: secret, wallet: s.wallet }, new URL(req.url, 'http://x'));
    if (!handled) { res.statusCode = 404; res.end(); }
  });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (who, method, path, body) => {
    const r = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${createLocalAccessToken(who.id, secret)}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json() };
  };
  try {
    assert.equal((await call(null, 'GET', '/stellar-wallet/me')).status, 401);
    assert.deepEqual((await call(stranger, 'GET', '/stellar-wallet/me')).body, { enabled: false });
    assert.equal((await call(stranger, 'POST', '/stellar-wallet/open', {})).status, 403);

    const me = await call(user, 'GET', '/stellar-wallet/me');
    assert.equal(me.status, 200);
    assert.equal(me.body.account.publicKey, pk);
    assert.equal(me.body.network, 'mainnet');
    const buy = await call(user, 'GET', '/stellar-wallet/buy-options');
    assert.equal(buy.body.wheelersFee, 0);
    assert.ok(buy.body.options.some((o) => o.id === 'busha' && o.coins.includes('XLM')));

    const bad = await call(user, 'POST', '/stellar-wallet/swap/quote', { from: 'USDC', to: 'NGNC', amount: '0' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'BAD_AMOUNT');

    const send = { asset: 'USDC', amount: '1.5', destination: friend.pk, requestId: randomUUID() };
    const check = await call(user, 'POST', '/stellar-wallet/send/check', send);
    assert.equal(check.body.ok, true);
    assert.equal(check.body.wheelersFee, 0);
    const noApproval = await call(user, 'POST', '/stellar-wallet/send', send);
    assert.equal(noApproval.status, 401);
    assert.equal(noApproval.body.code, 'APPROVAL_NEEDED');
    const sent = await call(user, 'POST', '/stellar-wallet/send', { ...send, approval: { pin: PIN } });
    assert.equal(sent.status, 200);
    assert.equal(sent.body.move.status, 'CONFIRMED');
    assert.equal(s.chain.accounts.get(friend.pk).bal.get('USDC'), 1.5);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
