// The rider app's invite link (Timi, 14 Dec 2026): app.wheelersng.com/join/CODE
// opens the Wheelers app with the code, or the stores; the summary gives the app
// that link beside the WhatsApp one older apps share; ?all=1 lists everyone a
// rider invited, while the list without it stays the last 30. Against the local Postgres.
//
//   node scripts/run-with-env.cjs node --test --test-force-exit test/referral-join-page.test.js

const test = require('node:test');
const http = require('node:http');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma, referralClient } = require('@wheleers/db');
const local = require('../apps/api-gateway/dist/auth/local.js');
const {
  referralAppLink, joinCodeOf, openAppHref, handleReferralJoinRoute, PLAY_STORE_URL, APP_STORE_URL,
} = require('../apps/api-gateway/dist/referrals/join-page.js');
const {
  handleGetReferralSummaryRoute, handleSetReferralCodeRoute, handleListReferralReferralsRoute,
} = require('../apps/api-gateway/dist/http/referral.route.js');

const SECRET = 'test-secret-for-the-referral-join-page';
const BASE = 'https://app.wheelersng.com';
const made = [];

async function person(name = 'Join Tester') {
  const user = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'RIDER', name } });
  made.push(user.id);
  return user;
}

/** A tiny server around one handler. */
async function serve(handler) {
  const server = http.createServer((req, res) => { void handler(req, res); });
  await new Promise((resolve) => server.listen(0, resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test.after(async () => {
  await prisma.referral.deleteMany({ where: { OR: [{ referrerId: { in: made } }, { referredUserId: { in: made } }] } });
  await prisma.referralCode.deleteMany({ where: { userId: { in: made } } });
  await prisma.user.deleteMany({ where: { id: { in: made } } });
  await prisma.$disconnect();
});

test('the invite link is app.wheelersng.com/join/CODE, tidied, whatever the base looks like', () => {
  assert.equal(referralAppLink('TIMI', BASE), 'https://app.wheelersng.com/join/TIMI');
  assert.equal(referralAppLink('timi', `${BASE}/`), 'https://app.wheelersng.com/join/TIMI');
  assert.equal(referralAppLink('ti mi!', `${BASE}/some/path`), 'https://app.wheelersng.com/join/TIMI');
  assert.equal(joinCodeOf('timi'), 'TIMI');
  assert.equal(joinCodeOf('ti%20mi'), 'TIMI');
  assert.equal(joinCodeOf('%E0%A4%A'), '', 'a broken escape is no code');
  assert.equal(joinCodeOf('AB'), '', 'too short');
  assert.equal(joinCodeOf(''), '');
});

test('Open Wheelers: an Android intent that falls back to Google Play, the app link elsewhere', () => {
  const android = openAppHref('TIMI', true);
  assert.ok(android.startsWith('intent://join/TIMI#Intent;scheme=wheelersdriver;package=com.timmy133.wheelers.driver;'), android);
  assert.ok(android.includes(`S.browser_fallback_url=${encodeURIComponent(PLAY_STORE_URL)}`));
  assert.ok(android.endsWith(';end'));
  assert.equal(openAppHref('TIMI', false), 'wheelersdriver://join/TIMI');
});

test('the page shows the code, opens the app for each phone, and names both stores', async () => {
  const server = await serve((req, res) => handleReferralJoinRoute(req, res, req.url.slice('/join/'.length)));
  const at = (code, ua) => fetch(`${server.url}/join/${code}`, { headers: { 'user-agent': ua } });
  try {
    const iphone = await at('timi', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)');
    assert.equal(iphone.status, 200);
    assert.match(iphone.headers.get('content-type'), /text\/html/);
    assert.equal(iphone.headers.get('cache-control'), 'no-store');
    const page = await iphone.text();
    assert.ok(page.includes('<b id="code">TIMI</b>'));
    assert.ok(page.includes('href="wheelersdriver://join/TIMI"'));
    assert.ok(page.includes(PLAY_STORE_URL) && page.includes(APP_STORE_URL));
    assert.ok(page.includes('enter TIMI when you sign up'));
    // The page's own style and script carry the nonce its policy names; nothing else may run.
    const csp = iphone.headers.get('content-security-policy');
    const nonce = /'nonce-([^']+)'/.exec(csp)[1];
    assert.ok(csp.startsWith("default-src 'none'"));
    assert.ok(page.includes(`<style nonce="${nonce}">`) && page.includes(`<script nonce="${nonce}">`));

    const androidPage = await (await at('TIMI', 'Mozilla/5.0 (Linux; Android 14) Mobile')).text();
    assert.ok(androidPage.includes('href="intent://join/TIMI#Intent;scheme=wheelersdriver;package=com.timmy133.wheelers.driver;'));

    // Not a code: the page still offers the app and the stores, with no code on it.
    const none = await (await at('%3Cb%3E', '')).text();
    assert.ok(!none.includes('id="code"') && !none.includes('<b>'));
    assert.ok(none.includes('href="wheelersdriver://"'));
  } finally {
    server.close();
  }
});

test('the summary and a new code give the app link, and the WhatsApp link older apps share is unchanged', async () => {
  const rider = await person();
  const token = local.createLocalAccessToken(rider.id, SECRET, 3600);
  const deps = { jwtSecret: SECRET, appBaseUrl: BASE };
  const summary = await serve((req, res) => handleGetReferralSummaryRoute(req, res, deps));
  const setCode = await serve((req, res) => handleSetReferralCodeRoute(req, res, deps));
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  try {
    const before = await (await fetch(summary.url, { headers })).json();
    assert.equal(before.code ?? null, null);
    assert.equal(before.appLink, null, 'no code, no link');

    const code = `J${Math.random().toString(36).slice(2, 9).toUpperCase()}`;
    const saved = await (await fetch(setCode.url, { method: 'PUT', headers, body: JSON.stringify({ code }) })).json();
    assert.equal(saved.appLink, `${BASE}/join/${code}`);
    assert.ok(saved.shareLink.startsWith('https://wa.me/'), saved.shareLink);

    const after = await (await fetch(summary.url, { headers })).json();
    assert.equal(after.appLink, `${BASE}/join/${code}`);
    assert.ok(after.shareLink.startsWith('https://wa.me/') && after.shareLink.endsWith(`REF-${code}`));
  } finally {
    summary.close();
    setCode.close();
  }
});

test('the list: the last 30 as before, everyone with ?all=1, first names only', async () => {
  const referrer = await person('Referrer Person');
  const { code } = await referralClient.setCustomCode(referrer.id, `L${Math.random().toString(36).slice(2, 9).toUpperCase()}`);
  const day = 24 * 60 * 60 * 1000;
  for (let i = 0; i < 33; i += 1) {
    const friend = await person(`Friend${i} Surname`);
    await prisma.referral.create({
      data: {
        referrerId: referrer.id, referredUserId: friend.id, code,
        appliedAt: new Date(Date.now() - i * 60_000), expiresAt: new Date(Date.now() + 30 * day), closesAt: new Date(Date.now() + 60 * day),
      },
    });
  }
  const token = local.createLocalAccessToken(referrer.id, SECRET, 3600);
  const list = await serve((req, res) => handleListReferralReferralsRoute(req, res, { jwtSecret: SECRET }));
  const get = async (query) => (await fetch(`${list.url}/referrals/me/referrals${query}`, { headers: { authorization: `Bearer ${token}` } })).json();
  try {
    const last = await get('');
    assert.equal(last.items.length, 30);
    const all = await get('?all=1');
    assert.equal(all.items.length, 33);
    assert.equal(all.items[0].referredUser, 'Friend0', 'newest first, first name only');
    assert.ok(!JSON.stringify(all.items).includes('Surname'));
    assert.equal((await get('?all=yes')).items.length, 30, 'only all=1 asks for everyone');
  } finally {
    list.close();
  }
});
