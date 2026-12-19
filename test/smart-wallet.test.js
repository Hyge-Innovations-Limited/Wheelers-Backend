// Passkey crypto wallet (19 Dec 2026), the parts that need no database or network:
// settings, amounts, passkey formats, who may see it, and the routes when off.
//
//   npm -w @wheleers/api-gateway run build && node --test --test-force-exit test/smart-wallet.test.js
//
// The network side was proven on Testnet through the same code (deploy, a passkey-signed
// send, a stranger's and a wrong-challenge signature refused, a phone change waiting 24 h).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Keypair } = require('../apps/api-gateway/node_modules/@stellar/stellar-sdk');
const { smartWalletConfigFromEnv, TOKENS } = require('../apps/api-gateway/dist/smart-wallet/config.js');
const S = require('../apps/api-gateway/dist/smart-wallet/scval.js');
const { toUnits, fromUnits, createSmartWallet } = require('../apps/api-gateway/dist/smart-wallet/service.js');
const { handleSmartWalletRoute } = require('../apps/api-gateway/dist/smart-wallet/routes.js');

const quiet = (fn) => {
  const err = console.error;
  console.error = () => {};
  try {
    return fn();
  } finally {
    console.error = err;
  }
};

const good = () => ({
  CRYPTO_WALLET: 'testers',
  CRYPTO_RELAYER_SECRET: Keypair.random().secret(),
  CRYPTO_WALLET_WASM_HASH: 'd462aa61dc000a758b97b283a8e3d0ef8b9c147c2987c9a0555ca1af2b81e09b',
  CRYPTO_VERIFIER_ID: 'CC6YUMRSAKYXRYXFPLEOCNE6XSYYUMHJWG6OX7DYZQGPM67FYMNJAWVF',
  CRYPTO_POLICY_ID: 'CCJY6HJ2TLSZDETWI2SCRXLMNF2SUHLDWM4FWZZX4DIKQIUOZCDWMDHF',
  CRYPTO_WALLET_TESTERS: '08031234567, +2348098765432',
});

test('off unless switched on, and any wrong setting keeps it off', () => {
  assert.equal(smartWalletConfigFromEnv({}), null, 'off by default');
  assert.equal(smartWalletConfigFromEnv({ ...good(), CRYPTO_WALLET: 'off' }), null);
  quiet(() => {
    assert.equal(smartWalletConfigFromEnv({ ...good(), CRYPTO_WALLET: 'yes' }), null);
    assert.equal(smartWalletConfigFromEnv({ ...good(), CRYPTO_RELAYER_SECRET: 'nope' }), null);
    assert.equal(smartWalletConfigFromEnv({ ...good(), CRYPTO_WALLET_WASM_HASH: 'abc' }), null);
    assert.equal(smartWalletConfigFromEnv({ ...good(), CRYPTO_VERIFIER_ID: 'GABC' }), null);
    assert.equal(smartWalletConfigFromEnv({ ...good(), CRYPTO_USDC_DAILY: '0' }), null);
    assert.equal(smartWalletConfigFromEnv({ ...good(), CRYPTO_NETWORK: 'mainnet' }), null, 'mainnet has no default RPC');
    assert.equal(smartWalletConfigFromEnv({ ...good(), CRYPTO_NETWORK: 'mainnet', CRYPTO_RPC_URL: 'https://soroban-testnet.stellar.org' }), null, 'a testnet RPC on mainnet');
    assert.equal(smartWalletConfigFromEnv({ ...good(), CRYPTO_NETWORK: 'mainnet', CRYPTO_RPC_URL: 'https://rpc.example.com', CRYPTO_HORIZON_URL: 'https://horizon-testnet.stellar.org' }), null, 'a testnet Horizon on mainnet');
  });
  const c = smartWalletConfigFromEnv(good());
  assert.equal(c.network, 'testnet');
  assert.equal(c.daily.USDC, 5_000_000_000n);
  assert.equal(c.daily.XLM, 40_000_000_000n);
  assert.equal(c.swap, false, 'swaps off (D5)');
  assert.equal(c.ridePay, false, 'ride pay off (D5)');
  assert.ok(c.testers.has('2348031234567') && c.testers.has('2348098765432'));
  const m = smartWalletConfigFromEnv({ ...good(), CRYPTO_NETWORK: 'mainnet', CRYPTO_RPC_URL: 'https://rpc.example.com' });
  assert.equal(m.tokens.USDC, TOKENS.mainnet.USDC);
  assert.equal(m.horizonUrl, 'https://horizon.stellar.org');
});

test('amounts: plain, positive, at most 7 decimals, exact both ways', () => {
  assert.equal(toUnits('1'), 10_000_000n);
  assert.equal(toUnits('0.0000001'), 1n);
  assert.equal(toUnits('12.5'), 125_000_000n);
  assert.equal(toUnits(' 3 '), 30_000_000n);
  for (const bad of ['0', '0.0', '-1', '1e3', '1.00000001', 'abc', '', null, '1,000']) assert.equal(toUnits(bad), null, String(bad));
  assert.equal(fromUnits(125_000_000n), '12.5');
  assert.equal(fromUnits('10000000'), '1');
  assert.equal(fromUnits(1n), '0.0000001');
});

test('a phone signature (DER) becomes raw r||s with low S, and still verifies', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const n = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
  for (let i = 0; i < 40; i++) {
    const msg = crypto.randomBytes(40);
    const der = crypto.sign('sha256', msg, privateKey);
    const raw = S.derToRawLowS(der);
    assert.equal(raw.length, 64);
    assert.ok(BigInt('0x' + raw.subarray(32).toString('hex')) <= n / 2n, 'low S');
    assert.ok(crypto.verify('sha256', msg, { key: publicKey, dsaEncoding: 'ieee-p1363' }, raw));
  }
  assert.throws(() => S.derToRawLowS(Buffer.from([1, 2, 3])));
});

test('a stored passkey (COSE) gives its P-256 key; other kinds are refused', () => {
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-65);
  const cose = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), raw.subarray(1, 33), Buffer.from([0x22, 0x58, 0x20]), raw.subarray(33)]);
  assert.deepEqual(S.coseToRawP256(cose), Buffer.from(raw));
  // Same key labelled alg -35 (ES384): not usable by the wallet.
  const es384 = Buffer.concat([cose.subarray(0, 4), Buffer.from([0x38, 0x22]), cose.subarray(5)]);
  assert.equal(S.coseToRawP256(es384), null, 'ES384');
  assert.equal(S.coseToRawP256(Buffer.from([0xa1, 0x01, 0x03])), null, 'RSA key type');
  assert.equal(S.coseToRawP256(Buffer.from('not cbor')), null);
  const data = S.keyData(raw, Buffer.alloc(20, 7));
  assert.equal(data.length, 85, 'key then credential id');
  assert.equal(S.keyData(raw, Buffer.alloc(300, 7)).length, 65, 'a credential id too long is left off');
});

test('drivers never get it; testers only while "testers"', () => {
  const config = smartWalletConfigFromEnv(good());
  const w = createSmartWallet({ config, chain: {}, prices: { current: async () => null }, redis: {}, origins: () => [], rpId: () => 'wheelersng.com' });
  assert.equal(w.allowed({ id: 'a', phone: '+2348031234567', role: 'RIDER' }), true);
  assert.equal(w.allowed({ id: 'b', phone: '+2348031234567', role: 'DRIVER' }), false, 'Timi: drivers see no crypto');
  assert.equal(w.allowed({ id: 'c', phone: '+2348000000000', role: 'RIDER' }), false, 'not a tester');
  const on = createSmartWallet({ config: { ...config, mode: 'on' }, chain: {}, prices: { current: async () => null }, redis: {}, origins: () => [], rpId: () => 'wheelersng.com' });
  assert.equal(on.allowed({ id: 'd', phone: null, role: 'BOTH' }), true);
  assert.equal(on.allowed({ id: 'e', phone: null, role: 'DRIVER' }), false);
});

test('routes: other paths are left alone; signed out is 401', async () => {
  const res = () => {
    const r = { status: 0, body: null, headers: {} };
    r.writeHead = (s, h) => { r.status = s; Object.assign(r.headers, h || {}); return r; };
    r.setHeader = (k, v) => { r.headers[k] = v; };
    r.end = (b) => { r.body = b ? JSON.parse(b) : null; };
    r.statusCode = 0;
    return r;
  };
  const req = { method: 'GET', headers: {} };
  assert.equal(await handleSmartWalletRoute(req, res(), { jwtSecret: 'x', wallet: null }, new URL('http://x/wallet/overview')), false);
  assert.equal(await handleSmartWalletRoute(req, res(), { jwtSecret: 'x', wallet: null }, new URL('http://x/wallet/cryptos')), false);
  const r = res();
  assert.equal(await handleSmartWalletRoute(req, r, { jwtSecret: 'x', wallet: null }, new URL('http://x/wallet/crypto')), true);
  assert.equal(r.status || r.statusCode, 401);
});

test('what a passkey signs is bound to the wallet, the payload and the rule', () => {
  const a = 'CCA7DZ2OJANVAU4J7TM4AZUHETOJK27X5YCZSMQ5FEQDGDI6NFS3UG7V';
  const b = 'CDVK6RIVIXDXCIZ4X6X66CML5NQ4WRKB2B3BBLWBBEZNM2Q7UFSROPV6';
  const p = Buffer.alloc(32, 7);
  const d = S.authDigest(a, p, [1]);
  assert.equal(d.length, 32);
  assert.notDeepEqual(d, S.authDigest(b, p, [1]), 'another wallet');
  assert.notDeepEqual(d, S.authDigest(a, Buffer.alloc(32, 8), [1]), 'another payload');
  assert.notDeepEqual(d, S.authDigest(a, p, [2]), 'another rule');
  assert.deepEqual(d, S.authDigest(a, p, [1]), 'stable');
});

test('ride prices in USDC: market rate plus the partner fee, rounded up to the cent', () => {
  const { usdcForNaira, USDC_RATE_WINDOW_MS } = require('../apps/api-gateway/dist/smart-wallet/service.js');
  assert.equal(USDC_RATE_WINDOW_MS, 30 * 60 * 1000, 'a rate holds 30 minutes');
  assert.equal(usdcForNaira(6200, 1388, 1), 4.52, '6200/1388 = 4.4669 → ×1.01 = 4.5115 → 4.52');
  assert.equal(usdcForNaira(1388, 1388, 0), 1, 'exact stays exact');
  assert.equal(usdcForNaira(1400, 1400, 1), 1.01, 'no floating-point extra cent');
  // Never short: for many fares, the USDC amount times the rate covers the fare plus the fee.
  for (let ngn = 1500; ngn <= 30000; ngn += 50) {
    const usdc = usdcForNaira(ngn, 1447.3, 1);
    assert.ok(usdc * 1447.3 >= ngn * 1.01 - 1e-6, `${ngn}`);
    assert.ok((usdc - 0.01) * 1447.3 < ngn * 1.01, `${ngn} not a cent too many`);
  }
});

test('the partner fee setting: 1% by default, 0 to 10 allowed, anything else keeps the wallet off', () => {
  assert.equal(smartWalletConfigFromEnv(good()).usdcFeePercent, 1);
  assert.equal(smartWalletConfigFromEnv({ ...good(), CRYPTO_USDC_FEE_PERCENT: '1.5' }).usdcFeePercent, 1.5);
  quiet(() => {
    assert.equal(smartWalletConfigFromEnv({ ...good(), CRYPTO_USDC_FEE_PERCENT: '-1' }), null);
    assert.equal(smartWalletConfigFromEnv({ ...good(), CRYPTO_USDC_FEE_PERCENT: 'one' }), null);
    assert.equal(smartWalletConfigFromEnv({ ...good(), CRYPTO_USDC_FEE_PERCENT: '25' }), null);
  });
});

test('the naira rate: the market crypto apps use (Quidax), only when it makes sense', async () => {
  const { createFx } = require('../apps/api-gateway/dist/smart-wallet/fx.js');
  const make = (ticker, official, calls = []) => {
    let t = 0;
    const fx = createFx({
      now: () => t,
      log: () => {},
      fetch: async (url) => {
        calls.push(url);
        if (url.includes('quidax')) return ticker ? { ok: true, json: async () => ({ data: { ticker } }) } : { ok: false, status: 503 };
        return official ? { ok: true, json: async () => ({ 'usd-coin': { ngn: official } }) } : { ok: false, status: 429 };
      },
    });
    return { fx, later: (ms) => { t += ms; } };
  };
  const day = { last: '1503.54', low: '1452.48', high: '1512.54' };
  assert.equal(await make(day, 1377.02).fx.ngnPerUsd(), 1503.54, 'today: ₦1,503.54, not the official ₦1,377');
  assert.equal(await make(day, null).fx.ngnPerUsd(), 1503.54, 'official feed down: the market rate still counts');
  assert.equal(await make(null, 1377).fx.ngnPerUsd(), null, 'market down: no rate (naira only)');
  assert.equal(await make({ ...day, last: '1700' }, 1377).fx.ngnPerUsd(), null, 'outside the day');
  assert.equal(await make({ last: '1900', low: '1890', high: '1910' }, 1377).fx.ngnPerUsd(), null, 'over 35% above official');
  assert.equal(await make({ last: '1250', low: '1240', high: '1260' }, 1377).fx.ngnPerUsd(), null, 'under official');
  assert.equal(await make({ last: '15035', low: '15000', high: '15100' }, null).fx.ngnPerUsd(), null, 'ten times off');
  const calls = [];
  const { fx, later } = make(day, 1377, calls);
  await fx.ngnPerUsd();
  await fx.ngnPerUsd();
  assert.equal(calls.filter((u) => u.includes('quidax')).length, 1, 'asked once a minute at most');
  later(61_000);
  await fx.ngnPerUsd();
  assert.equal(calls.filter((u) => u.includes('quidax')).length, 2);
});

test('the WhatsApp page link: opens only the crypto wallet, and only for 30 minutes', async () => {
  const { createWalletPageToken, verifyWalletPageToken } = require('../apps/api-gateway/dist/auth/local.js');
  const { cryptoPageUrl } = require('../apps/api-gateway/dist/smart-wallet/page-link.js');
  const secret = 'test-secret-for-page-links-0123456789';
  const url = cryptoPageUrl('https://app.wheelersng.com/', 'user-1', secret);
  assert.match(url, /^https:\/\/app\.wheelersng\.com\/widget\/wallet\/crypto\.html#t=/, 'token in the #fragment, never sent to a server');
  const token = decodeURIComponent(url.split('#t=')[1]);
  const s = verifyWalletPageToken(token, secret);
  assert.equal(s.scope, 'crypto');
  assert.equal(s.userId, 'user-1');
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  assert.equal(payload.exp - payload.iat, 30 * 60);
  assert.throws(() => verifyWalletPageToken(token, 'another-secret-another-secret-0123'), 'signed with our secret only');

  // Another page's link, or a crypto link with its scope edited, never opens the wallet (refused before any lookup).
  const res = () => { const r = { status: 0 }; r.writeHead = (st) => { r.status = st; return r; }; r.setHeader = () => {}; r.end = () => {}; return r; };
  for (const scope of ['deposit', 'withdraw', 'ride']) {
    const other = createWalletPageToken('user-1', scope, secret);
    const r = res();
    await handleSmartWalletRoute({ method: 'GET', headers: { authorization: `Bearer ${other}` } }, r, { jwtSecret: secret, wallet: null }, new URL('http://x/wallet/crypto'));
    assert.equal(r.status || r.statusCode, 401, `${scope} link refused`);
  }
  const [h, p, sig] = createWalletPageToken('user-1', 'deposit', secret).split('.');
  const edited = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), scope: 'crypto' })).toString('base64url');
  const r = res();
  await handleSmartWalletRoute({ method: 'GET', headers: { authorization: `Bearer ${h}.${edited}.${sig}` } }, r, { jwtSecret: secret, wallet: null }, new URL('http://x/wallet/crypto'));
  assert.equal(r.status || r.statusCode, 401, 'scope edited by hand: signature fails');
});

test('attacks on the crypto link: forged, swapped or carried to another page, it opens nothing', async () => {
  const { createWalletPageToken, verifyWalletPageToken, createLocalAccessToken, verifyLocalAccessToken } = require('../apps/api-gateway/dist/auth/local.js');
  const { handleWalletPageRoute } = require('../apps/api-gateway/dist/http/wallet-page.route.js');
  const secret = 'test-secret-for-page-links-0123456789';
  const res = () => { const r = { status: 0, body: '' }; r.writeHead = (st) => { r.status = st; return r; }; r.setHeader = () => {}; r.end = (b) => { r.body = String(b ?? ''); }; return r; };
  const crypto = createWalletPageToken('user-1', 'crypto', secret, 30 * 60);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);

  // alg "none" with no signature, and a payload signed by nobody: refused.
  const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'user-1', typ: 'wheelers.wallet.page', scope: 'crypto', iat: now, exp: now + 600 })}.`;
  assert.throws(() => verifyWalletPageToken(none, secret));
  // Out of time: refused.
  assert.throws(() => verifyWalletPageToken(createWalletPageToken('user-1', 'crypto', secret, -1), secret));
  // A link is never an app login, and an app login is never a link.
  assert.throws(() => verifyLocalAccessToken(crypto, secret));
  assert.throws(() => verifyWalletPageToken(createLocalAccessToken('user-1', secret), secret));

  // Carried to the naira wallet page: nothing that moves money or sets a PIN opens.
  for (const path of ['/wallet-page/withdraw', '/wallet-page/pin', '/wallet-page/pin-reset/start', '/wallet-page/pin-reset/complete', '/wallet-page/resolve-account', '/wallet-page/recovery-email/start']) {
    const r = res();
    await handleWalletPageRoute({ method: 'POST', headers: { authorization: `Bearer ${crypto}` } }, r, { jwtSecret: secret }, new URL(`http://x${path}`));
    assert.equal(r.status || r.statusCode, 403, `${path} refused`);
    assert.match(r.body, /LINK_WRONG_SCOPE/);
  }

  // Page-only paths answer 404 to anyone signed in some other way (here: nobody gets past sign-in at all).
  const r = res();
  await handleSmartWalletRoute({ method: 'POST', headers: { authorization: 'Bearer nonsense' } }, r, { jwtSecret: secret, wallet: null }, new URL('http://x/wallet/crypto/page/pin'));
  assert.equal(r.status || r.statusCode, 401);
});

test('a challenge given on the crypto page only makes a wallet-only passkey, and the app\'s only an app one', async () => {
  const { keepRegistration } = require('../apps/api-gateway/dist/http/passkey.route.js');
  const store = new Map();
  const redis = { get: async (k) => store.get(k) ?? null, set: async (k, v) => { store.set(k, String(v)); }, del: async (k) => { store.delete(k); } };
  const answer = { id: 'x', rawId: 'x', type: 'public-key', response: {} };

  // Only the app asked: the page's verify finds no challenge of its own (refused before any check or save).
  store.set('passkey:register:user-1', 'app-challenge');
  const fromPage = await keepRegistration(redis, 'user-1', answer, 'iPhone', true);
  assert.equal(fromPage.ok, false);
  assert.equal(fromPage.code, 'PASSKEY_EXPIRED');
  assert.equal(store.get('passkey:register:user-1'), 'app-challenge', "the app's challenge is left alone");

  // Only the page asked: the app's verify finds none.
  store.clear();
  store.set('passkey:register:wallet:user-1', 'page-challenge');
  const fromApp = await keepRegistration(redis, 'user-1', answer, 'iPhone', false);
  assert.equal(fromApp.ok, false);
  assert.equal(fromApp.code, 'PASSKEY_EXPIRED');
});

test('coins arriving: only our coins, to our wallets, real amounts; dust says nothing', () => {
  const { arrivalsFromEvents, arrivalText } = require('../apps/api-gateway/dist/smart-wallet/arrivals.js');
  const { xdr, Address, StrKey, nativeToScVal } = require('../apps/api-gateway/node_modules/@stellar/stellar-sdk');
  const tokens = TOKENS.testnet;
  const ours = StrKey.encodeContract(crypto.randomBytes(32));
  const other = StrKey.encodeContract(crypto.randomBytes(32));
  const sender = Keypair.random().publicKey();
  const sym = (s) => xdr.ScVal.scvSymbol(s).toXDR('base64');
  const addr = (a) => new Address(a).toScVal().toXDR('base64');
  const str = (s) => xdr.ScVal.scvString(s).toXDR('base64');
  const amt = (n) => nativeToScVal(n, { type: 'i128' }).toXDR('base64');
  let n = 0;
  const ev = (contractId, topic, value, extra = {}) => ({ id: `e${++n}`, ledger: 100, contractId, txHash: 'ab', topic, value, ...extra });
  const events = [
    ev(tokens.USDC, [sym('transfer'), addr(sender), addr(ours), str('USDC:G…')], amt(57_100_000n)),
    ev(tokens.XLM, [sym('mint'), addr(ours), str('native')], amt(100_000_000n)),
    ev(tokens.USDC, [sym('transfer'), addr(sender), addr(other), str('USDC')], amt(5n)), // not ours
    ev(tokens.USDC, [sym('transfer'), addr(ours), addr(ours), str('USDC')], amt(5n)), // to itself
    ev(StrKey.encodeContract(crypto.randomBytes(32)), [sym('transfer'), addr(sender), addr(ours), str('X')], amt(5n)), // another coin
    ev(tokens.USDC, [sym('burn'), addr(ours), str('USDC')], amt(5n)),
    ev(tokens.USDC, [sym('transfer'), addr(sender), addr(ours), str('USDC')], amt(0n)),
    ev(tokens.USDC, [sym('transfer'), addr(sender), addr(ours), str('USDC')], amt(9n), { inSuccessfulContractCall: false }),
    ev(tokens.USDC, [sym('transfer'), addr(sender), addr(ours), str('USDC')], nativeToScVal({ amount: 20_000_000n, to_muxed_id: 7n }, { type: { amount: ['symbol', 'i128'], to_muxed_id: ['symbol', 'u64'] } }).toXDR('base64')),
    ev(tokens.USDC, ['not-xdr', 'x', 'y', 'z'], 'zz'),
  ];
  const got = arrivalsFromEvents(events, tokens, new Set([ours]));
  assert.deepEqual(got.map((a) => [a.coin, a.units.toString(), a.from]), [['USDC', '57100000', sender], ['XLM', '100000000', null], ['USDC', '20000000', sender]]);

  assert.equal(arrivalText('USDC', 57_100_000n, 8585), '₦8,585 in USDC arrived in your crypto wallet.');
  assert.equal(arrivalText('USDC', 500_000n, 75), null, 'under ₦100 is dust');
  assert.equal(arrivalText('USDC', 57_190_000n, null), '5.71 USDC arrived in your crypto wallet.', 'no rate: rounded down, never more than arrived');
  assert.equal(arrivalText('XLM', 5_000_000n, null), null, 'no rate and under 1 XLM: dust');
});

test('the arrival watch: starts now, asks for our wallets only, and a flooded wallet cannot hide another rider\'s coins', async () => {
  const { createArrivalWatcher } = require('../apps/api-gateway/dist/smart-wallet/arrivals.js');
  const { StrKey } = require('../apps/api-gateway/node_modules/@stellar/stellar-sdk');
  const store = new Map();
  const redis = { get: async (k) => store.get(k) ?? null, set: async (k, v) => { store.set(k, String(v)); } };
  const asked = [];
  let pages = () => ({ events: [] });
  const rpc = { latestLedger: async () => 1000, events: async (q) => { asked.push(q); return pages(q); } };
  const w = createArrivalWatcher({ rpc, redis, tokens: TOKENS.testnet, network: 'testnet' });
  const wallets = Array.from({ length: 13 }, () => StrKey.encodeContract(crypto.randomBytes(32)));

  await w.scan(wallets);
  assert.equal(asked[0].startLedger, 1000, 'the first look starts now: old payments are never announced');
  assert.equal(asked.length, 2, '13 wallets: two requests of at most 12');
  for (const q of asked) {
    assert.ok(q.filters.length <= 5 && q.filters.every((f) => f.topics.length <= 5), 'the network allows 5 filters of 5');
    assert.ok(q.filters.every((f) => f.topics.every((t) => t[0] !== '*')), 'never every payment on the network');
  }
  assert.equal(store.get('smart-wallet:arrivals:from:testnet'), '1001');

  // Next minute, a stranger floods: every page is full and the batch is not finished by the last page.
  asked.length = 0;
  rpc.latestLedger = async () => 1100;
  pages = () => ({ events: Array.from({ length: 200 }, (_, i) => ({ id: `f${i}`, ledger: 1050, contractId: 'C?', txHash: 'x', topic: [], value: '' })), cursor: 'c' });
  await w.scan(wallets.slice(0, 1));
  assert.equal(asked[0].startLedger, 1001);
  assert.equal(store.get('smart-wallet:arrivals:from:testnet'), '1050', 'next time it reads again from where the flood stopped it');
  // A flood inside a single ledger still moves the watch on.
  store.set('smart-wallet:arrivals:from:testnet', '1050');
  await w.scan(wallets.slice(0, 1));
  assert.equal(store.get('smart-wallet:arrivals:from:testnet'), '1051');
});
