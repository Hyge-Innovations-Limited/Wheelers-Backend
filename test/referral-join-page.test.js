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
const { prisma, referralClient, campaignCodeClient } = require('@wheleers/db');
const local = require('../apps/api-gateway/dist/auth/local.js');
const {
  referralAppLink, joinCodeOf, openAppHref, handleReferralJoinRoute, handleInviteMatchRoute, playStoreUrl,
  PLAY_STORE_URL, APP_STORE_URL, APP_STORE_APP_URL, inviteTapKey,
} = require('../apps/api-gateway/dist/referrals/join-page.js');
const {
  handleGetReferralSummaryRoute, handleSetReferralCodeRoute, handleListReferralReferralsRoute, handleApplyReferralCodeRoute,
} = require('../apps/api-gateway/dist/http/referral.route.js');

/** Redis as the routes use it: get, set with a lifetime, del. */
function fakeRedis() {
  const map = new Map();
  return {
    map,
    get: async (key) => (map.has(key) ? map.get(key).value : null),
    set: async (key, value, ttl) => { map.set(key, { value, ttl }); },
    del: async (key) => { map.delete(key); },
  };
}
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) WhatsApp';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14) Mobile';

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

test('Open Wheelers: an Android intent that falls back to Google Play carrying the code, the app link elsewhere', () => {
  assert.equal(playStoreUrl('TIMI'), `${PLAY_STORE_URL}&referrer=wheelers_ref%3DTIMI`);
  assert.equal(playStoreUrl(''), PLAY_STORE_URL);
  const android = openAppHref('TIMI', true);
  assert.ok(android.startsWith('intent://join/TIMI#Intent;scheme=wheelersdriver;package=com.timmy133.wheelers.driver;'), android);
  assert.ok(android.includes(`S.browser_fallback_url=${encodeURIComponent(playStoreUrl('TIMI'))}`));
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

test("a code Wheelers owns (GENZFEST on a poster) is \"Your code\", on or off; a friend's code and no code read as before", async () => {
  const ours = `GZ${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;
  await campaignCodeClient.mint(ours, 'join page test');
  const server = await serve((req, res) => handleReferralJoinRoute(req, res, req.url.slice('/join/'.length)));
  const page = async (code, ua = IPHONE) => (await fetch(`${server.url}/join/${code}`, { headers: { 'user-agent': ua } })).text();
  try {
    for (const ua of [IPHONE, ANDROID, '']) {
      const html = await page(ours.toLowerCase(), ua);
      assert.ok(html.includes(`<small>Your code</small><b id="code">${ours}</b>`), `Your code, for "${ua}"`);
      assert.ok(!html.includes('friend'), 'no friend on it');
      assert.ok(html.includes(`enter ${ours} when you sign up`), 'the rest of the page is the same');
    }
    await campaignCodeClient.setActive(ours, false);
    assert.ok((await page(ours)).includes('<small>Your code</small>'), 'switched off: still ours');

    const friends = await page('TIMI');
    assert.ok(friends.includes('<small>Your friend&#39;s code</small><b id="code">TIMI</b>') || friends.includes(`<small>Your friend's code</small><b id="code">TIMI</b>`));
    assert.ok(!friends.includes('<small>Your code</small>'));
    const none = await page('%3Cb%3E');
    assert.ok(!none.includes('<small>'), 'no code, no label');
  } finally {
    server.close();
    await prisma.campaignCode.deleteMany({ where: { code: ours } });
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

test('the page moves on by itself: Android to the app or Play, iPhone to the App Store app, a computer stays', async () => {
  const server = await serve((req, res) => handleReferralJoinRoute(req, res, req.url.slice('/join/'.length)));
  const page = async (ua) => (await fetch(`${server.url}/join/TIMI`, { headers: { 'user-agent': ua } })).text();
  try {
    const android = await page(ANDROID);
    assert.ok(android.includes(`location.href=${JSON.stringify(openAppHref('TIMI', true))}`));
    assert.ok(android.includes(`href="${playStoreUrl('TIMI').replace(/&/g, '&amp;')}"`), 'the Play button carries the code too');
    assert.ok((await page(IPHONE)).includes(`location.href=${JSON.stringify(APP_STORE_APP_URL)}`));
    assert.ok(!(await page('Mozilla/5.0 (Macintosh)')).includes('location.href='));
  } finally {
    server.close();
  }
});

test('an iPhone tap is kept an hour under a hash of its address and answered once, to an iPhone asking', async () => {
  const redis = fakeRedis();
  const deps = { redisClient: redis, secret: SECRET };
  const join = await serve((req, res) => handleReferralJoinRoute(req, res, req.url.slice('/join/'.length), deps));
  const match = await serve((req, res) => handleInviteMatchRoute(req, res, deps));
  const tap = (code, ua, ip) => fetch(`${join.url}/join/${code}`, { headers: { 'user-agent': ua, 'x-forwarded-for': ip } });
  const ask = async (ip, os = 'ios') => (await (await fetch(`${match.url}/referrals/invite-match?os=${os}`, { headers: { 'x-forwarded-for': ip } })).json()).code;
  try {
    await tap('timi', IPHONE, '102.89.1.1');
    const key = inviteTapKey('102.89.1.1', SECRET);
    assert.equal(redis.map.get(key).value, 'TIMI');
    assert.equal(redis.map.get(key).ttl, 3600);
    assert.ok(![...redis.map.keys()].some((k) => k.includes('102.89')), 'the address itself is never stored');
    assert.equal(await ask('102.89.1.2'), null, 'another address');
    assert.equal(await ask('102.89.1.1', 'android'), null, 'not an iPhone asking');
    assert.equal(await ask('102.89.1.1'), 'TIMI');
    assert.equal(await ask('102.89.1.1'), null, 'once');

    await tap('ADA1', ANDROID, '102.89.1.3');
    assert.equal(redis.map.size, 0, 'Android taps are not kept: Play carries the code');
    await tap('AB', IPHONE, '102.89.1.4');
    assert.equal(redis.map.size, 0, 'not a code');

    // Two different codes from one address in the hour (a shared network): nobody gets either.
    await tap('TIMI', IPHONE, '102.89.1.5');
    await tap('TIMI', IPHONE, '102.89.1.5');
    assert.equal(await ask('102.89.1.5'), 'TIMI', 'the same code twice is still that code');
    await tap('TIMI', IPHONE, '102.89.1.6');
    await tap('ADA1', IPHONE, '102.89.1.6');
    await tap('TIMI', IPHONE, '102.89.1.6');
    assert.equal(await ask('102.89.1.6'), null);
  } finally {
    join.close();
    match.close();
  }
});

test('a code from a link is added with nothing typed only to an account made in the last day; typing is as before', async () => {
  const referrer = await person('Link Referrer');
  const { code } = await referralClient.setCustomCode(referrer.id, `A${Math.random().toString(36).slice(2, 9).toUpperCase()}`);
  const fresh = await person('Fresh Rider');
  const old = await person('Old Rider');
  await prisma.user.update({ where: { id: old.id }, data: { createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) } });
  const apply = await serve((req, res) => handleApplyReferralCodeRoute(req, res, { jwtSecret: SECRET }));
  const send = (userId, body) => fetch(apply.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${local.createLocalAccessToken(userId, SECRET, 3600)}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    const refused = await send(old.id, { code, auto: true });
    assert.equal(refused.status, 400);
    assert.equal(await prisma.referral.count({ where: { referredUserId: old.id } }), 0);
    assert.equal((await send(fresh.id, { code, auto: true })).status, 201);
    assert.equal((await prisma.referral.findUnique({ where: { referredUserId: fresh.id } })).referrerId, referrer.id);
    assert.equal((await send(old.id, { code })).status, 201, 'typed, an older account still adds one');
  } finally {
    apply.close();
  }
});
