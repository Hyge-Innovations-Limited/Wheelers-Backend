/**
 * What the own-key wallet kept from the passkey wallet when that was removed
 * (step 7, 19 Dec 2026): the naira rate for USDC ride prices, the WhatsApp
 * crypto page link (read only) and its attacks, and the arrival line's
 * WhatsApp rules. No network, no database.
 * Run: npm --workspace @wheleers/api-gateway run build && node --test test/own-wallet-kept.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { handleOwnWalletRoute } = require('../apps/api-gateway/dist/own-wallet/routes.js');
const { arrivalTeller } = require('../apps/api-gateway/dist/own-wallet/arrivals.js');

test('the naira rate: the market crypto apps use (Quidax), only when it makes sense', async () => {
  const { createFx } = require('../apps/api-gateway/dist/own-wallet/fx.js');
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

test('the half-hour rate: one kept before Linq (Quidax) never shows once Linq is the source', async () => {
  const { createWindowRate } = require('../apps/api-gateway/dist/own-wallet/prices.js');
  const store = new Map();
  const redis = {
    get: async (k) => store.get(k) ?? null,
    set: async (k, v) => { store.set(k, v); },
    setIfNotExists: async (k, v) => (store.has(k) ? false : (store.set(k, v), true)),
  };
  const at = new Date('2026-12-21T18:10:00Z');
  const now = () => at;
  // Before the deploy: Quidax set this half hour and "last".
  const quidax = createWindowRate({ fx: { ngnPerUsd: async () => 1450 }, redis, now });
  assert.equal((await quidax()).ngnPerUsd, 1450);
  // After: Linq is the source; the same half hour shows Linq's rate at once.
  let linq = 1530.25;
  const linqRate = createWindowRate({ fx: { source: 'linq', ngnPerUsd: async () => linq }, redis, now });
  assert.equal((await linqRate()).ngnPerUsd, 1530.25, 'Linq now, not the Quidax ₦1,450 kept for this half hour');
  linq = 1600;
  assert.equal((await linqRate()).ngnPerUsd, 1530.25, 'held for the half hour');
  // Linq not answering in a new half hour: its own last rate, never Quidax's.
  at.setTime(at.getTime() + 30 * 60_000);
  linq = null;
  assert.equal((await linqRate()).ngnPerUsd, 1530.25);
  const fresh = new Map();
  const none = createWindowRate({ fx: { source: 'linq', ngnPerUsd: async () => null }, redis: { ...redis, get: async (k) => fresh.get(k) ?? store.get(k.includes(':linq:') ? '' : k) ?? null }, now });
  assert.equal(await none(), null, 'no Linq rate ever kept: no rate (naira only), the Quidax one is not used');
});

test('the WhatsApp page link: opens only the crypto page, and only for 30 minutes', async () => {
  const { createWalletPageToken, verifyWalletPageToken } = require('../apps/api-gateway/dist/auth/local.js');
  const { cryptoPageUrl } = require('../apps/api-gateway/dist/own-wallet/page-link.js');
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
    await handleOwnWalletRoute({ method: 'GET', headers: { authorization: `Bearer ${other}` } }, r, { jwtSecret: secret, wallet: null }, new URL('http://x/wallet/own'));
    assert.equal(r.status || r.statusCode, 401, `${scope} link refused`);
  }
  const [h, p, sig] = createWalletPageToken('user-1', 'deposit', secret).split('.');
  const edited = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), scope: 'crypto' })).toString('base64url');
  const r = res();
  await handleOwnWalletRoute({ method: 'GET', headers: { authorization: `Bearer ${h}.${edited}.${sig}` } }, r, { jwtSecret: secret, wallet: null }, new URL('http://x/wallet/own'));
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
  await handleOwnWalletRoute({ method: 'POST', headers: { authorization: 'Bearer nonsense' } }, r, { jwtSecret: secret, wallet: null }, new URL('http://x/wallet/own/page/qr'));
  assert.equal(r.status || r.statusCode, 401);
});
test('an arrival is never told while the rider is on the ride page, and only to a chat user', async () => {
  const sent = [];
  const tell = arrivalTeller({ onRidePage: async (u) => u === 'on-page', chatPhone: async (u) => (u === 'app-only' ? null : '+2348000000000'), send: async (p, t) => { sent.push([p, t]); } });
  await tell('on-page', 'x');
  await tell('app-only', 'x');
  await tell('chat', '₦8,150 in USDC arrived in your crypto wallet.');
  assert.deepEqual(sent, [['+2348000000000', '₦8,150 in USDC arrived in your crypto wallet.']]);
});
