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
const made = { users: [] };
const SEED = randomBytes(32).toString('hex');
const PIN = '4826';

test.after(async () => {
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

function setup(env = {}) {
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
  const wallet = createMainnetWallet({ config, network, prices: createMainnetPrices(network), approvals, redis });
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
  await prisma.passkey.create({ data: { userId: user.id, credentialId: `cred-${user.id}`, publicKey: Buffer.from('k'), counter: 0n } });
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
