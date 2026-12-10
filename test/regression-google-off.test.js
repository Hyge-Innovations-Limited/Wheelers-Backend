// Regression guard for e4d39ab (Google, the last place search, GOOGLE_PLACES_FALLBACK off by default).
// With the switch off every door answers as at d87eb60: same shape, no `google` key, no Google call, even when the
// caller says g=1 and carries a session. An old app (no g=1) never gets Google even with the switch on.
//
//   npm -w @wheleers/api-gateway run build
//   node scripts/run-with-env.cjs env WHATSAPP_WELCOME_FORM=off node --test --test-force-exit test/regression-google-off.test.js

process.env.SEARCH_PROVIDER = 'own';
process.env.OSRM_URL = 'http://127.0.0.1:9';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { handlePlacesRoute } = require('../apps/api-gateway/dist/http/places.route.js');
const { handleRidePageRoute } = require('../apps/api-gateway/dist/http/ride-page.route.js');
const { searchPlaces, nameForSpot, placeById } = require('../apps/api-gateway/dist/places/lookup.js');
const google = require('../apps/api-gateway/dist/places/google-search.js');
const { wakeTomTom } = require('../apps/api-gateway/dist/places/tomtom-search.js');
const geocoding = require('../apps/api-gateway/dist/LLM/geocoding.js');
const local = require('../apps/api-gateway/dist/auth/local.js');

const prisma = new PrismaClient();
const SECRET = 'regression-google-off-secret-at-least-32-chars';
const realFetch = globalThis.fetch;
const realWarn = console.warn;
const realEnv = { ...process.env };
const made = { users: [] };
const googleCalls = [];

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}
let service;
test.before(async () => {
  service = await listen((req, res) => {
    const url = new URL(req.url, 'http://x');
    const q = (url.searchParams.get('q') ?? '').toLowerCase();
    res.writeHead(200, { 'content-type': 'application/json' });
    if (url.pathname === '/near') return res.end('{"place":{"id":"p00000000000000n1","name":"Herbert Macaulay Way","kind":"street","sub":"street","area":"Yaba","lat":6.5,"lng":3.37},"area":"Yaba"}');
    if (url.pathname === '/place') return res.end('{"place":{"id":"p00000000000000a1","name":"Ikeja City Mall","kind":"place","sub":"mall","area":"Alausa","lat":6.6154,"lng":3.3573}}');
    res.end(JSON.stringify({ places: q.includes('joseph') ? [
      { id: 'p00000000000000j1', name: 'Joseph Street', kind: 'street', sub: 'street', area: 'Ikeja', lat: 6.6, lng: 3.35, score: 1.5 },
    ] : q.includes('ikeja city') ? [
      { id: 'p00000000000000a1', name: 'Ikeja City Mall', kind: 'place', sub: 'mall', area: 'Alausa', lat: 6.6154, lng: 3.3573, score: 2 },
    ] : [] }));
  });
  process.env.PLACES_SERVICE_URL = service.url;
});
test.after(async () => {
  service.server.close();
  globalThis.fetch = realFetch;
  await prisma.placePick.deleteMany({ where: { typed: { startsWith: 'regression-google-off' } } });
  await prisma.wallet.deleteMany({ where: { userId: { in: made.users } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch(() => {});
  await prisma.$disconnect();
});
test.beforeEach(() => {
  console.warn = () => {};
  google.wakeGoogle();
  google.useGoogleCounter(null);
  wakeTomTom();
  googleCalls.length = 0;
  delete process.env.TOMTOM_API_KEY;
  delete process.env.GOOGLE_PLACES_FALLBACK; // off, the default
  process.env.GOOGLE_MAPS_API_KEY = 'google-test-key'; // a key is there: only the switch keeps Google away
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input instanceof URL ? input.href : input);
    if (url.startsWith('https://api.tomtom.com/')) return Response.json({ results: [] });
    if (/googleapis\.com/.test(url)) {
      googleCalls.push(url);
      if (url.endsWith('/places:autocomplete')) {
        return Response.json({ suggestions: [{ placePrediction: { placeId: 'ChIJtayoJoseph9abc', text: { text: '9 Tayo Joseph Street, Surulere, Lagos' },
          structuredFormat: { mainText: { text: '9 Tayo Joseph Street' }, secondaryText: { text: 'Surulere, Lagos, Nigeria' } } } }] });
      }
      return Response.json({ location: { latitude: 6.4975, longitude: 3.353 } });
    }
    return realFetch(input, init);
  };
});
test.afterEach(() => {
  console.warn = realWarn;
  globalThis.fetch = realFetch;
  for (const k of ['GOOGLE_PLACES_FALLBACK', 'GOOGLE_MAPS_API_KEY']) {
    if (realEnv[k] === undefined) delete process.env[k]; else process.env[k] = realEnv[k];
  }
});

const SESSION = 'sess_0123456789';
function memoryRedis() {
  const store = new Map();
  return {
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async set(k, v) { store.set(k, v); },
    async del(k) { store.delete(k); },
    async send(cmd, key) { if (cmd === 'INCR') { const n = Number(store.get(`n:${key}`) ?? 0) + 1; store.set(`n:${key}`, String(n)); return n; } return null; },
  };
}
async function page(userId, url) {
  const bearer = local.createWalletPageToken(userId, 'ride', SECRET, local.RIDE_PAGE_TOKEN_TTL_SECONDS);
  const req = { method: 'GET', headers: { authorization: `Bearer ${bearer}` }, async *[Symbol.asyncIterator]() {} };
  const res = { statusCode: 200, body: null, setHeader() {}, writeHead(code) { this.statusCode = code; return this; }, end(text) { this.body = text ? JSON.parse(text) : null; } };
  const deps = { jwtSecret: SECRET, redisClient: memoryRedis(), publisher: {}, paymentsClient: {}, googleMapsApiKey: '', routePlanner: {} };
  await handleRidePageRoute(req, res, deps, new URL(`http://x${url}`));
  return { status: res.statusCode, body: res.body };
}
const withDoor = async (fn) => {
  const door = await listen((req, res) => {
    handlePlacesRoute(req, res, { jwtSecret: SECRET }, new URL(req.url, 'http://x')).then((done) => { if (!done) { res.writeHead(404); res.end(); } });
  });
  const auth = { authorization: `Bearer ${local.createLocalAccessToken(randomUUID(), SECRET)}` };
  try { await fn(door.url, auth); } finally { door.server.close(); }
};
const get = async (url, auth) => { const r = await realFetch(url, { headers: auth }); return { status: r.status, body: await r.json().catch(() => null) }; };

test('off: lookup answers with no Google even when asked for it; spots and picks as before', async () => {
  const asked = await searchPlaces('9 Tayo Joseph Street', 8, undefined, { google: { session: SESSION } });
  const plain = await searchPlaces('9 Tayo Joseph Street', 8);
  assert.deepEqual(asked.google, []);
  assert.deepEqual(asked.places, plain.places);
  assert.equal(asked.from, plain.from);
  assert.deepEqual(asked.places.map((p) => p.name), ['9 Joseph Street']);
  assert.equal(await nameForSpot(6.5, 3.37), 'Herbert Macaulay Way, Yaba', 'named by ours as before');
  assert.equal(await nameForSpot(6.4975, 3.353) === null || typeof await nameForSpot(6.4975, 3.353) === 'string', true);
  assert.deepEqual(await placeById('p00000000000000a1'), { lat: 6.6154, lng: 3.3573 }, 'ours by id');
  assert.equal(await placeById('gChIJtayoJoseph9abc', SESSION), null, 'a Google id is nobody\'s while off');
  assert.equal(googleCalls.length, 0);
});

test('off: app doors /places/search (g=1 or not), /places/reverse, /places/pick, /places/place answer as before', async () => {
  await withDoor(async (base, auth) => {
    const old = await get(`${base}/places/search?q=9%20tayo%20joseph%20street`, auth);
    const nu = await get(`${base}/places/search?q=9%20tayo%20joseph%20street&g=1&session=${SESSION}`, auth);
    assert.equal(old.status, 200);
    assert.deepEqual(nu.body, old.body, 'g=1 changes nothing while off');
    assert.equal(old.body.provider, 'own');
    assert.deepEqual(old.body.places.map((p) => Object.keys(p).sort()), [['address', 'area', 'id', 'kind', 'lat', 'lng', 'name']], 'the exact fields an old app parses');
    assert.ok(old.body.places.every((p) => !('google' in p) && typeof p.lat === 'number' && typeof p.lng === 'number'));
    const mall = await get(`${base}/places/search?q=ikeja%20city%20mall&g=1&session=${SESSION}`, auth);
    assert.deepEqual(mall.body.places.map((p) => p.name), ['Ikeja City Mall']);
    assert.deepEqual((await get(`${base}/places/search?q=a`, auth)).body, { provider: 'own', places: [] });
    assert.equal((await get(`${base}/places/search?q=ikeja`)).status, 401);

    assert.deepEqual((await get(`${base}/places/reverse?lat=6.5&lng=3.37`, auth)).body, { provider: 'own', label: 'Herbert Macaulay Way, Yaba' });
    assert.equal((await get(`${base}/places/reverse?lat=x&lng=3`, auth)).status, 400);

    assert.deepEqual((await get(`${base}/places/place?id=p00000000000000a1`, auth)).body, { place: { lat: 6.6154, lng: 3.3573 } });
    assert.equal((await get(`${base}/places/place?id=gChIJtayoJoseph9abc`, auth)).status, 404, 'a Google id: not found while off');

    const post = (body) => realFetch(`${base}/places/pick`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post({ typed: 'regression-google-off mall', placeId: 'p00000000000000a1', position: 1, lat: 6.6154, lng: 3.3573 })).status, 202);
    const [kept] = await prisma.placePick.findMany({ where: { typed: 'regression-google-off mall' } });
    assert.deepEqual([kept.placeId, kept.position, kept.lat, kept.lng], ['p00000000000000a1', 1, 6.6154, 3.3573], 'our own pick kept whole');
    assert.equal((await post({ typed: 'regression-google-off long', placeId: 'x'.repeat(100), lat: 6.5, lng: 3.3 })).status, 202);
    const [lng] = await prisma.placePick.findMany({ where: { typed: 'regression-google-off long' } });
    assert.equal(lng.placeId, null, 'an id over 64 characters is still not kept');
    assert.equal((await post({ placeId: 'p00000000000000a1' })).status, 400);
  });
  assert.equal(googleCalls.length, 0);
});

test('on: an old app (no g=1) is never given Google and its answer equals the switch-off answer', async () => {
  await withDoor(async (base, auth) => {
    const off = await get(`${base}/places/search?q=9%20tayo%20joseph%20street`, auth);
    process.env.GOOGLE_PLACES_FALLBACK = 'on';
    google.wakeGoogle();
    const on = await get(`${base}/places/search?q=9%20tayo%20joseph%20street`, auth);
    assert.deepEqual(on.body, off.body);
    const onMall = await get(`${base}/places/search?q=ikeja%20city%20mall&g=1&session=${SESSION}`, auth);
    assert.deepEqual(onMall.body.places.map((p) => p.name), ['Ikeja City Mall'], 'a full match: Google not asked even for g=1');
    assert.equal(googleCalls.length, 0);
  });
});

test('off: the ride page suggest and place answer as before, nothing marked Google', async () => {
  const rider = randomUUID();
  await prisma.user.create({ data: { id: rider, privyDid: `whatsapp:+23480${Math.floor(1e8 + Math.random() * 9e8)}`, role: 'RIDER', name: 'Regression Google Off', privacyConsent: 'AGREED' } });
  await prisma.wallet.create({ data: { userId: rider, balanceNgn: 0 } });
  made.users.push(rider);
  const s = await page(rider, `/ride-page/suggest?q=9%20tayo%20joseph%20street&session=${SESSION}`);
  assert.equal(s.status, 200);
  assert.deepEqual(s.body.places.map((p) => Object.keys(p).sort()), [['address', 'area', 'name', 'placeId']]);
  assert.equal(s.body.places[0].name, '9 Joseph Street');
  const none = await page(rider, '/ride-page/suggest?q=zzzzqqqq');
  assert.deepEqual(none.body, { places: [] }, 'no results renders the empty list as before');
  const p = await page(rider, '/ride-page/place?id=p00000000000000a1');
  assert.deepEqual(p.body, { place: { lat: 6.6154, lng: 3.3573 } });
  assert.equal(googleCalls.length, 0);
});

test('off: the bot\'s geocoding as before, no Google call', async () => {
  const r = await geocoding.geocodeAddress('', '9 Tayo Joseph Street');
  assert.match(r.formattedAddress, /^9 Joseph Street/);
  const m = await geocoding.geocodeAddress('', 'Ikeja City Mall');
  assert.equal(m.name, 'Ikeja City Mall');
  assert.equal(googleCalls.length, 0);
});
