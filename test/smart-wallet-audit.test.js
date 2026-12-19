/**
 * Step 6 audit findings on the passkey wallet (19 Dec 2026), each pinned against the real database.
 * Run: node scripts/run-with-env.cjs node --test --test-force-exit test/smart-wallet-audit.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { prisma } = require('@wheleers/db');
const { Keypair, StrKey } = require('../apps/api-gateway/node_modules/@stellar/stellar-sdk');
const { smartWalletConfigFromEnv } = require('../apps/api-gateway/dist/smart-wallet/config.js');
const { createSmartWallet } = require('../apps/api-gateway/dist/smart-wallet/service.js');
const { arrivalTeller } = require('../apps/api-gateway/dist/smart-wallet/arrivals.js');

const made = [];
function memoryRedis() {
  const store = new Map();
  return {
    get: async (k) => store.get(k) ?? null,
    set: async (k, v) => { store.set(k, String(v)); },
    del: async (k) => { store.delete(k); },
    setIfNotExists: async (k, v) => { if (store.has(k)) return false; store.set(k, String(v)); return true; },
    send: async (cmd, k) => { if (cmd === 'INCR') { const n = Number(store.get(k) ?? 0) + 1; store.set(k, String(n)); return n; } return 1; },
  };
}
const config = { ...smartWalletConfigFromEnv({
  CRYPTO_WALLET: 'testers',
  CRYPTO_RELAYER_SECRET: Keypair.random().secret(),
  CRYPTO_WALLET_WASM_HASH: 'd462aa61dc000a758b97b283a8e3d0ef8b9c147c2987c9a0555ca1af2b81e09b',
  CRYPTO_VERIFIER_ID: 'CC6YUMRSAKYXRYXFPLEOCNE6XSYYUMHJWG6OX7DYZQGPM67FYMNJAWVF',
  CRYPTO_POLICY_ID: 'CCJY6HJ2TLSZDETWI2SCRXLMNF2SUHLDWM4FWZZX4DIKQIUOZCDWMDHF',
}), mode: 'on' };

/** A rider with a phone passkey (P-256, COSE as the server stores it). */
async function rider() {
  const user = await prisma.user.create({ data: { privyDid: `did:test:${crypto.randomUUID()}`, role: 'RIDER', name: 'Audit Rider' } });
  made.push(user.id);
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const cose = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), Buffer.from(jwk.x, 'base64url'), Buffer.from([0x22, 0x58, 0x20]), Buffer.from(jwk.y, 'base64url')]);
  const credentialId = crypto.randomBytes(16).toString('base64url');
  await prisma.passkey.create({ data: { userId: user.id, credentialId, publicKey: cose, transports: [], deviceName: 'iPhone' } });
  return { user, credentialId };
}

function service(chain) {
  return createSmartWallet({
    config, chain, redis: memoryRedis(), origins: () => [], rpId: () => 'wheelersng.com',
    prices: { current: async () => null }, fx: { ngnPerUsd: async () => null },
  });
}

test.after(async () => {
  const wallets = await prisma.smartWallet.findMany({ where: { userId: { in: made } }, select: { id: true } });
  await prisma.walletMove.deleteMany({ where: { walletId: { in: wallets.map((w) => w.id) } } }).catch(() => {});
  await prisma.walletSigner.deleteMany({ where: { walletId: { in: wallets.map((w) => w.id) } } }).catch(() => {});
  await prisma.smartWallet.deleteMany({ where: { userId: { in: made } } }).catch(() => {});
  await prisma.userActivityEvent.deleteMany({ where: { userId: { in: made } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made } } }).catch(() => {});
  await prisma.$disconnect();
});

test('two taps on Create at once (app and page): the wallet is deployed once, with one phone', async () => {
  const { user, credentialId } = await rider();
  let deploys = 0;
  const chain = {
    walletAddress: () => StrKey.encodeContract(crypto.randomBytes(32)),
    deployWallet: async () => { deploys += 1; await new Promise((r) => setTimeout(r, 50)); return { hash: `h${deploys}` }; },
    read: async () => { throw new Error('not there'); },
    status: async () => ({ status: 'NOT_FOUND', feeStroops: null }),
  };
  const w = service(chain);
  await Promise.all([w.create(user, { credentialId }), w.create(user, { credentialId })]);
  assert.equal(deploys, 1);
  const wallet = await prisma.smartWallet.findFirst({ where: { userId: user.id } });
  assert.equal(await prisma.walletSigner.count({ where: { walletId: wallet.id } }), 1);
});

test('a failed create never undoes a wallet that is made; a FAILED one already on the network is made, not deployed again', async () => {
  const { user, credentialId } = await rider();
  const address = StrKey.encodeContract(crypto.randomBytes(32));
  const wallet = await prisma.smartWallet.create({ data: { userId: user.id, network: config.network, address, salt: crypto.randomBytes(32), status: 'READY', wasmHash: 'ab', ruleIds: [1, 2, 3] } });
  await prisma.walletMove.create({ data: { walletId: wallet.id, userId: user.id, kind: 'create', status: 'SUBMITTED', txHash: 'loser' } });
  const failing = service({ status: async () => ({ status: 'FAILED', feeStroops: 100 }), read: async () => [1, 2, 3] });
  await failing.runJobs();
  assert.equal((await prisma.smartWallet.findUnique({ where: { id: wallet.id } })).status, 'READY');

  await prisma.smartWallet.update({ where: { id: wallet.id }, data: { status: 'FAILED', ruleIds: [] } });
  let deploys = 0;
  const there = service({ read: async (_c, fn) => (fn === 'rule_ids' ? [4, 5, 6] : 0), deployWallet: async () => { deploys += 1; return { hash: 'x' }; }, walletAddress: () => address });
  await there.create(user, { credentialId });
  const after = await prisma.smartWallet.findUnique({ where: { id: wallet.id } });
  assert.equal(deploys, 0);
  assert.equal(after.status, 'READY');
  assert.deepEqual(after.ruleIds, [4, 5, 6]);
});

test('moves that failed on the network count toward the 40 a day (the relayer paid for them)', async () => {
  const { user } = await rider();
  const wallet = await prisma.smartWallet.create({ data: { userId: user.id, network: config.network, address: StrKey.encodeContract(crypto.randomBytes(32)), salt: crypto.randomBytes(32), status: 'READY', wasmHash: 'ab', ruleIds: [1, 2, 3] } });
  await prisma.walletMove.createMany({ data: Array.from({ length: 40 }, (_, i) => ({ walletId: wallet.id, userId: user.id, kind: 'send', status: 'FAILED', txHash: `f${i}-${wallet.id}` })) });
  const w = service({ read: async () => 0n });
  await assert.rejects(w.prepare(user, { kind: 'send', coin: 'USDC', amount: '1', to: Keypair.random().publicKey() }), (e) => e.code === 'TOO_MANY_TODAY');
});

test('an arrival is never told while the rider is on the ride page, and only to a chat user', async () => {
  const sent = [];
  const tell = arrivalTeller({ onRidePage: async (u) => u === 'on-page', chatPhone: async (u) => (u === 'app-only' ? null : '+2348000000000'), send: async (p, t) => { sent.push([p, t]); } });
  await tell('on-page', 'x');
  await tell('app-only', 'x');
  await tell('chat', '₦8,150 in USDC arrived in your crypto wallet.');
  assert.deepEqual(sent, [['+2348000000000', '₦8,150 in USDC arrived in your crypto wallet.']]);
});

test('the page gets its wallet address as a QR picture (as the app shows); the app login and an unmade wallet do not', async () => {
  const { handleSmartWalletRoute } = require('../apps/api-gateway/dist/smart-wallet/routes.js');
  const { createWalletPageToken, createLocalAccessToken } = require('../apps/api-gateway/dist/auth/local.js');
  const secret = 'test-secret-that-is-at-least-32-characters-long';
  const { user } = await rider();
  const address = StrKey.encodeContract(crypto.randomBytes(32));
  const w = service({});
  const ask = async (token) => {
    let body = '';
    const res = { statusCode: 0, setHeader() {}, writeHead(s) { this.statusCode = s; return this; }, end(t) { body = String(t ?? ''); } };
    await handleSmartWalletRoute({ method: 'GET', headers: { authorization: `Bearer ${token}` } }, res, { jwtSecret: secret, wallet: w, redis: memoryRedis() }, new URL('http://x/wallet/crypto/page/qr'));
    return { status: res.statusCode, body: body ? JSON.parse(body) : null };
  };
  const link = createWalletPageToken(user.id, 'crypto', secret, 1800);
  assert.equal((await ask(link)).status, 409, 'no wallet yet: nothing to show');
  await prisma.smartWallet.create({ data: { userId: user.id, network: config.network, address, salt: crypto.randomBytes(32), status: 'READY', wasmHash: 'ab', ruleIds: [1, 2, 3] } });
  const got = await ask(link);
  assert.equal(got.status, 200);
  assert.match(got.body.qr, /^data:image\/png;base64,/);
  assert.equal((await ask(createLocalAccessToken(user.id, secret))).status, 404, 'page only');
});
