/**
 * Coins arriving in a rider's crypto wallet → one WhatsApp line (Timi, 19 Dec 2026), through the wallet's
 * minute job with the real database. Run: node scripts/run-with-env.cjs node --test --test-force-exit test/smart-wallet-arrivals.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { prisma } = require('@wheleers/db');
const { Keypair, StrKey } = require('../apps/api-gateway/node_modules/@stellar/stellar-sdk');
const { smartWalletConfigFromEnv } = require('../apps/api-gateway/dist/smart-wallet/config.js');
const { createSmartWallet } = require('../apps/api-gateway/dist/smart-wallet/service.js');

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
const config = smartWalletConfigFromEnv({
  CRYPTO_WALLET: 'testers',
  CRYPTO_RELAYER_SECRET: Keypair.random().secret(),
  CRYPTO_WALLET_WASM_HASH: 'd462aa61dc000a758b97b283a8e3d0ef8b9c147c2987c9a0555ca1af2b81e09b',
  CRYPTO_VERIFIER_ID: 'CC6YUMRSAKYXRYXFPLEOCNE6XSYYUMHJWG6OX7DYZQGPM67FYMNJAWVF',
  CRYPTO_POLICY_ID: 'CCJY6HJ2TLSZDETWI2SCRXLMNF2SUHLDWM4FWZZX4DIKQIUOZCDWMDHF',
});

async function riderWithWallet() {
  const user = await prisma.user.create({ data: { privyDid: `did:test:${crypto.randomUUID()}`, role: 'RIDER', name: 'Arrival Rider' } });
  made.push(user.id);
  const address = StrKey.encodeContract(crypto.randomBytes(32));
  await prisma.smartWallet.create({ data: { userId: user.id, network: config.network, address, salt: crypto.randomBytes(32), status: 'READY', wasmHash: 'ab', ruleIds: [] } });
  return { user, address };
}

function wallet({ arrivals, rate = 1503.54, usdPerXlm = 0.2 }) {
  const told = [];
  const w = createSmartWallet({
    config, chain: {}, redis: memoryRedis(), origins: () => [], rpId: () => 'wheelersng.com',
    prices: { current: async () => (usdPerXlm ? { usdPerXlm } : null) },
    fx: { ngnPerUsd: async () => rate },
    arrivals,
    tellRider: async (userId, text) => { told.push([userId, text]); },
  });
  return { w, told };
}

test.after(async () => {
  await prisma.smartWallet.deleteMany({ where: { userId: { in: made } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made } } }).catch(() => {});
  await prisma.$disconnect();
});

test('coins arrive: one line in naira, once each, nothing for dust or for a wallet that is not ours', async () => {
  const { user, address } = await riderWithWallet();
  let asked = null;
  const a = (id, coin, units, to = address) => ({ eventId: id, coin, units, to, from: 'G…', txHash: 'tx', ledger: 1 });
  const batch = [
    a('e1', 'USDC', 57_100_000n), // 5.71 USDC
    a('e1', 'USDC', 57_100_000n), // the same event again
    a('e2', 'XLM', 100_000_000n), // 10 XLM at $0.20
    a('e3', 'USDC', 100_000n), // 0.01 USDC: dust
    a('e4', 'USDC', 57_100_000n, StrKey.encodeContract(crypto.randomBytes(32))), // not a wallet of ours
  ];
  const { w, told } = wallet({ arrivals: { scan: async (addresses) => { asked = addresses; return batch; } } });
  await w.runJobs();
  assert.ok(asked.includes(address), 'our READY wallets are watched');
  assert.deepEqual(told.filter(([u]) => u === user.id).map(([, t]) => t), [
    '₦8,585 in USDC arrived in your crypto wallet.',
    '₦3,007 in XLM arrived in your crypto wallet.',
  ]);
  const before = told.length;
  await w.runJobs();
  assert.equal(told.length, before, 'told once: the same arrivals again say nothing');
});

test('at most 10 a day per rider; with no rate, the coin amount', async () => {
  const { user, address } = await riderWithWallet();
  const many = Array.from({ length: 13 }, (_, i) => ({ eventId: `m${i}-${user.id}`, coin: 'USDC', units: 57_190_000n, to: address, from: 'G…', txHash: 'tx', ledger: 1 }));
  const capped = wallet({ arrivals: { scan: async () => many } });
  await capped.w.runJobs();
  assert.equal(capped.told.filter(([u]) => u === user.id).length, 10);

  const second = await riderWithWallet();
  const noRate = wallet({ rate: null, usdPerXlm: null, arrivals: { scan: async () => [{ eventId: `n-${second.user.id}`, coin: 'USDC', units: 57_190_000n, to: second.address, from: 'G…', txHash: 'tx', ledger: 1 }] } });
  await noRate.w.runJobs();
  assert.deepEqual(noRate.told.map(([, t]) => t), ['5.71 USDC arrived in your crypto wallet.']);
});
