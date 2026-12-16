// Google, the last place search asked (Timi, 10 Dec 2026: "9 Tayo Joseph Street" was in Bolt's list, powered by
// Google, and in neither ours nor TomTom's). Driven through the real doors: the app's /places/search and
// /places/place, the ride page's suggest and place, the bot's geocodeAddress, and nameForSpot. places-service and
// Google are stood in for; any Google call is counted and checked.
//
//   npm -w @wheleers/api-gateway run build
//   node scripts/run-with-env.cjs node --test --test-force-exit test/google-fallback.test.js

process.env.SEARCH_PROVIDER = 'own';
process.env.OSRM_URL = 'http://127.0.0.1:9'; // no router: spots are named from places alone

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
const SECRET = 'google-fallback-test-secret-at-least-32-chars';
const realFetch = globalThis.fetch;
const realWarn = console.warn;
const realEnv = { ...process.env };
const made = { users: [] };

// Google, stood in for: what it was asked, and what it answers.
const g = { calls: [], status: 200, near: null };
const TAYO = { latitude: 6.4975, longitude: 3.353 };
function standInGoogle() {
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input instanceof URL ? input.href : input);
    if (url.startsWith('https://api.tomtom.com/')) return Response.json({ results: [] });
    if (!/googleapis\.com/.test(url)) return realFetch(input, init);
    const body = init.body ? JSON.parse(init.body) : null;
    g.calls.push({ url, body, headers: init.headers ?? {} });
    if (g.status !== 200) return new Response('{}', { status: g.status });
    if (url.endsWith('/places:autocomplete') && /kuto/i.test(body?.input ?? '')) {
      return Response.json({ suggestions: [
        { placePrediction: { placeId: 'ChIJabeokutaKuto01', text: { text: 'Kuto Market, Abeokuta, Ogun State, Nigeria' },
          structuredFormat: { mainText: { text: 'Kuto Market' }, secondaryText: { text: 'Abeokuta, Ogun State, Nigeria' } } } },
      ] });
    }
    if (url.endsWith('/places:autocomplete')) {
      return Response.json({ suggestions: [
        { placePrediction: { placeId: 'ChIJtayoJoseph9abc', text: { text: '9 Tayo Joseph Street, Surulere, Lagos, Nigeria' },
          structuredFormat: { mainText: { text: '9 Tayo Joseph Street' }, secondaryText: { text: 'Surulere, Lagos, Nigeria' } } } },
        { placePrediction: { placeId: 'ChIJallenAvenue001', text: { text: 'Allen Avenue, Ikeja, Lagos, Nigeria' },
          structuredFormat: { mainText: { text: 'Allen Avenue' }, secondaryText: { text: 'Ikeja, Lagos, Nigeria' } } } },
      ] });
    }
    if (url.includes('/v1/places/ChIJtayoJoseph9abc')) return Response.json({ location: TAYO });
    if (url.includes('/v1/places/ChIJabeokutaKuto01')) return Response.json({ location: { latitude: 7.15, longitude: 3.35 } });
    if (url.includes('/v1/places/')) return new Response('{}', { status: 404 });
    if (url.includes('/maps/api/geocode/json')) {
      return Response.json({ status: 'OK', results: [{ address_components: [
        { long_name: '12', types: ['street_number'] },
        { long_name: 'Razak Balogun Street', types: ['route'] },
        { long_name: 'Surulere', types: ['sublocality_level_1', 'sublocality'] },
        { long_name: 'Lagos', types: ['locality'] },
      ] }] });
    }
    return new Response('{}', { status: 500 });
  };
}

// places-service, stood in for: a "Joseph Street" in Ikeja (one of the words, not all); the mall in full.
let service;
async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}
test.before(async () => {
  service = await listen((req, res) => {
    const url = new URL(req.url, 'http://x');
    const q = (url.searchParams.get('q') ?? '').toLowerCase();
    res.writeHead(200, { 'content-type': 'application/json' });
    if (url.pathname === '/near') return res.end('{"place":null,"area":null}');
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
  await prisma.placePick.deleteMany({ where: { typed: { startsWith: 'google-fallback-test' } } });
  await prisma.wallet.deleteMany({ where: { userId: { in: made.users } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch(() => {});
  await prisma.$disconnect();
});
test.beforeEach(() => {
  console.warn = () => {};
  google.wakeGoogle();
  google.useGoogleCounter(null);
  wakeTomTom();
  g.calls = []; g.status = 200;
  delete process.env.TOMTOM_API_KEY;
  delete process.env.GOOGLE_PLACES_DAILY_MAX;
  process.env.GOOGLE_PLACES_FALLBACK = 'on';
  process.env.GOOGLE_MAPS_API_KEY = 'google-test-key';
  standInGoogle();
});
test.afterEach(() => {
  console.warn = realWarn;
  globalThis.fetch = realFetch;
  for (const k of ['GOOGLE_PLACES_FALLBACK', 'GOOGLE_MAPS_API_KEY', 'GOOGLE_PLACES_DAILY_MAX', 'TOMTOM_API_KEY']) {
    if (realEnv[k] === undefined) delete process.env[k]; else process.env[k] = realEnv[k];
  }
});

const autocompletes = () => g.calls.filter((c) => c.url.endsWith('/places:autocomplete'));

test('switch off (the default) or no key: Google never asked, the search as before', async () => {
  delete process.env.GOOGLE_PLACES_FALLBACK;
  const off = await searchPlaces('9 Tayo Joseph Street', 8, undefined, { google: { session: 'sess_0123456789' } });
  assert.deepEqual(off.google, []);
  assert.deepEqual(off.places.map((p) => p.name), ['9 Joseph Street'], 'ours as before');
  process.env.GOOGLE_PLACES_FALLBACK = 'off';
  assert.deepEqual((await searchPlaces('9 Tayo Joseph Street', 8, undefined, { google: {} })).google, []);
  process.env.GOOGLE_PLACES_FALLBACK = 'on';
  delete process.env.GOOGLE_MAPS_API_KEY;
  assert.deepEqual((await searchPlaces('9 Tayo Joseph Street', 8, undefined, { google: {} })).google, []);
  assert.equal(await nameForSpot(6.4975, 3.353), null, 'no Google for a spot either');
  assert.equal(g.calls.length, 0);
});

test('on: asked only when nothing ours carries every word; only its answers carrying a word; Nigeria leaning to Lagos, in the session', async () => {
  const found = await searchPlaces('9 Tayo Joseph Street', 8, { lat: 6.5, lng: 3.36 }, { google: { session: 'sess_0123456789' } });
  assert.deepEqual(found.google, [{ id: 'gChIJtayoJoseph9abc', name: '9 Tayo Joseph Street', area: 'Surulere', town: 'Lagos', full: true }], 'Allen Avenue left out');
  assert.deepEqual(found.places.map((p) => p.name), ['9 Joseph Street'], 'ours still there');
  const [call] = autocompletes();
  assert.equal(call.body.input, '9 Tayo Joseph Street');
  assert.equal(call.body.sessionToken, 'sess_0123456789');
  assert.deepEqual(call.body.includedRegionCodes, ['ng']);
  assert.equal(call.body.locationRestriction, undefined, 'no Lagos box: anywhere in Nigeria');
  assert.ok(call.body.locationBias.rectangle.low.latitude > 6 && call.body.locationBias.rectangle.high.latitude < 7, 'leaning to Lagos');
  assert.deepEqual(call.body.origin, { latitude: 6.5, longitude: 3.36 });
  assert.equal(call.headers['X-Goog-Api-Key'], 'google-test-key');

  await searchPlaces('9 Tayo Joseph Street', 8, undefined, { google: {} });
  assert.equal(autocompletes().length, 1, 'the same words again within 10 minutes: kept, not asked');
  assert.deepEqual((await searchPlaces('Ikeja City Mall', 8, undefined, { google: {} })).google, []);
  assert.deepEqual((await searchPlaces('9 Tayo Joseph Street', 8)).google, [], 'a caller that did not ask gets none');
  for (const q of ['tay', 'tayo jo', 'bus stop']) assert.deepEqual((await searchPlaces(q, 8, undefined, { google: {} })).google, [], q);
  assert.equal(autocompletes().length, 1, 'ours had the mall; half-typed or kind words only: Google not asked');
  await searchPlaces('tayo j', 8, undefined, { google: {} });
  assert.equal(autocompletes().at(-1).body.input, 'tayo', '"j" may start "junction": the words before it (as typed a moment ago, so usually kept)');
  await searchPlaces('Tayo Joseph', 8, undefined, { google: { session: 'not a token!' } });
  assert.equal(autocompletes()[1].body.sessionToken, undefined, 'a bad session is left off, never sent');
});

test('the app: Google first only with g=1, no pin, google: true; the pin on pick, in the session; picks keep no Google place', async () => {
  const door = await listen((req, res) => {
    handlePlacesRoute(req, res, { jwtSecret: SECRET }, new URL(req.url, 'http://x')).then((done) => { if (!done) { res.writeHead(404); res.end(); } });
  });
  const auth = { authorization: `Bearer ${local.createLocalAccessToken(randomUUID(), SECRET)}` };
  try {
    const old = await (await realFetch(`${door.url}/places/search?q=9%20tayo%20joseph%20street`, { headers: auth })).json();
    assert.ok(old.places.every((p) => !p.google && typeof p.lat === 'number'), 'an older app (no g=1): never Google');
    assert.equal(g.calls.length, 0);
    const now = await (await realFetch(`${door.url}/places/search?q=9%20tayo%20joseph%20street&g=1&session=sess_0123456789`, { headers: auth })).json();
    assert.deepEqual(now.places[0], { id: 'gChIJtayoJoseph9abc', name: '9 Tayo Joseph Street', area: 'Surulere, Lagos', address: '9 Tayo Joseph Street, Surulere, Lagos', kind: 'place', google: true });
    assert.equal(now.places[1].name, '9 Joseph Street');

    const pick = await realFetch(`${door.url}/places/place?id=gChIJtayoJoseph9abc&session=sess_0123456789`, { headers: auth });
    assert.deepEqual(await pick.json(), { place: { lat: TAYO.latitude, lng: TAYO.longitude } });
    const details = g.calls.find((c) => c.url.includes('/v1/places/ChIJtayoJoseph9abc'));
    assert.match(details.url, /\?sessionToken=sess_0123456789$/);
    assert.equal(details.headers['X-Goog-FieldMask'], 'location', 'the location field only, the cheapest');
    // Outside Lagos: found (anywhere in Nigeria), under its own town, and its pin on pick, so the app says
    // "Wheelers is only in Lagos for now", not "could not be found".
    const kuto = await (await realFetch(`${door.url}/places/search?q=kuto%20market&g=1&session=sess_0123456789`, { headers: auth })).json();
    assert.deepEqual(kuto.places.find((p) => p.google), { id: 'gChIJabeokutaKuto01', name: 'Kuto Market', area: 'Abeokuta, Ogun State', address: 'Kuto Market, Abeokuta, Ogun State', kind: 'place', google: true });
    assert.deepEqual(await (await realFetch(`${door.url}/places/place?id=gChIJabeokutaKuto01&session=sess_0123456789`, { headers: auth })).json(), { place: { lat: 7.15, lng: 3.35 } });
    assert.equal((await realFetch(`${door.url}/places/place?id=gChIJnowhereAtAll1`, { headers: auth })).status, 404);
    assert.equal((await realFetch(`${door.url}/places/place?id=../../etc`, { headers: auth })).status, 400);
    assert.equal((await realFetch(`${door.url}/places/place?id=gChIJtayoJoseph9abc`)).status, 401, 'signed in only');

    const r = await realFetch(`${door.url}/places/pick`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ typed: 'google-fallback-test tayo', placeId: 'gChIJtayoJoseph9abc', position: 0, lat: TAYO.latitude, lng: TAYO.longitude }) });
    assert.equal(r.status, 202);
    const [kept] = await prisma.placePick.findMany({ where: { typed: 'google-fallback-test tayo' } });
    assert.deepEqual([kept.placeId, kept.position, kept.lat, kept.lng], [null, null, null, null], 'only what was typed: Google\'s place is not ours to keep');
  } finally { door.server.close(); }
});

test('refusals rest Google (403: 10 minutes), and the day\'s allowance is shared through Redis and kept', async () => {
  g.status = 403;
  await searchPlaces('Tayo Joseph', 8, undefined, { google: {} });
  assert.equal(google.googleResting(), true);
  await searchPlaces('Tayo Joseph Street', 8, undefined, { google: {} });
  assert.equal(g.calls.length, 1, 'not asked again while resting');

  google.wakeGoogle();
  g.status = 200; g.calls = [];
  const store = new Map();
  google.useGoogleCounter(async (cmd, key, ...rest) => {
    if (cmd === 'INCR' || cmd === 'DECR') { const n = (store.get(key) ?? 0) + (cmd === 'INCR' ? 1 : -1); store.set(key, n); return n; }
    if (cmd === 'GET') return store.get(key) ?? null;
    if (cmd === 'SET') { store.set(key, rest[0]); return 'OK'; }
    return 'OK';
  });
  process.env.GOOGLE_PLACES_DAILY_MAX = '5';
  for (const q of ['Tayo Joseph one', 'Tayo Joseph two', 'Tayo Joseph three', 'Tayo Joseph four', 'Tayo Joseph five', 'Tayo Joseph six']) {
    await searchPlaces(q, 8, undefined, { google: {} });
  }
  assert.equal(g.calls.length, 4, 'suggestions stop at 80% of the day (4 of 5)');
  assert.equal(await google.googleCallsToday(), 4, 'counted in Redis; the refused one given back');
  assert.ok([...store.keys()].some((k) => /^places:google:\d{4}-\d{2}-\d{2}$/.test(k)));
  assert.ok(store.has('places:google:listed:gChIJtayoJoseph9abc'), 'what was listed is known to every process');
  assert.deepEqual(await placeById('gChIJtayoJoseph9abc'), { lat: TAYO.latitude, lng: TAYO.longitude }, 'the last fifth is kept for picks');
  assert.equal(g.calls.length, 5);
  assert.deepEqual(await placeById('gChIJtayoJoseph9abc'), { lat: TAYO.latitude, lng: TAYO.longitude }, 'kept 10 minutes: no sixth call');
  assert.equal(g.calls.length, 5, 'over the day: nothing more');
});

test('one rider cannot spend the day: their own allowance; ids never listed and spots outside the area never reach Google', async () => {
  process.env.GOOGLE_PLACES_USER_DAILY_MAX = '2';
  try {
    for (const q of ['Tayo Joseph uno', 'Tayo Joseph dos', 'Tayo Joseph tres']) await searchPlaces(q, 8, undefined, { google: { who: 'rider-a' } });
    assert.equal(autocompletes().length, 2, 'rider A: two, then none');
    await searchPlaces('Tayo Joseph cuatro', 8, undefined, { google: { who: 'rider-b' } });
    assert.equal(autocompletes().length, 3, 'rider B still gets Google');
  } finally { delete process.env.GOOGLE_PLACES_USER_DAILY_MAX; }
  g.calls = [];
  for (let i = 0; i < 5; i++) assert.equal(await placeById(`gChIJmadeUpId0000${i}`), null);
  assert.equal(g.calls.length, 0, 'an id no search listed is never sent to Google');
  assert.equal(await nameForSpot(51.5, -0.14), null, 'London');
  assert.equal(await nameForSpot(0, 0), null);
  assert.equal(g.calls.length, 0, 'outside the service area: Google not asked');
  await nameForSpot(6.4975, 3.353);
  await nameForSpot(6.49751, 3.35301);
  assert.equal(g.calls.length, 1, 'the same spot (to about 10 m) within 10 minutes: kept');
});

test('fewer calls while typing: a half-typed kind word reuses the words before it; "Lagos State", "near" do not send for Google', async () => {
  for (const q of ['9 Tayo Joseph', '9 Tayo Joseph S', '9 Tayo Joseph St', '9 Tayo Joseph Str', '9 Tayo Joseph Stree']) {
    const r = await searchPlaces(q, 8, undefined, { google: {} });
    if (q.length > 13) assert.equal(r.google[0]?.name, '9 Tayo Joseph Street', q);
  }
  assert.deepEqual(autocompletes().map((c) => c.body.input), ['9 Tayo Joseph'], 'one Google call for the whole street');
  await searchPlaces('Ikeja City Mall Lagos State', 8, undefined, { google: {} });
  await searchPlaces('Ikeja City Mall near', 8, undefined, { google: {} });
  assert.equal(autocompletes().length, 1, 'ours has the mall: where-words do not make it a miss');
});

test('the bot: a Google answer missing a typed word goes after ours, not first', async () => {
  const r = await geocoding.textSearchPlaces('', 'Joseph Ikotun', undefined, 5);
  assert.deepEqual(r.map((p) => p.name), ['Joseph Street', '9 Tayo Joseph Street'], 'ours (one word) first, Google (one word) after');
});

test('a spot ours and TomTom cannot name: Google names it, last', async () => {
  assert.equal(await nameForSpot(6.4975, 3.353), '12 Razak Balogun Street, Surulere');
  assert.equal(g.calls.length, 1);
  assert.match(g.calls[0].url, /geocode\/json\?latlng=6\.497500,3\.353000&key=google-test-key$/);
});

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

test('the ride page: Google first and marked, its pick from Google in the page\'s session; the bot takes Google\'s first', async () => {
  const rider = randomUUID();
  await prisma.user.create({ data: { id: rider, privyDid: `whatsapp:+23480${Math.floor(1e8 + Math.random() * 9e8)}`, role: 'RIDER', name: 'Google Fallback', privacyConsent: 'AGREED' } });
  await prisma.wallet.create({ data: { userId: rider, balanceNgn: 0 } });
  made.users.push(rider);
  const found = await page(rider, '/ride-page/suggest?q=9%20tayo%20joseph%20street&session=sess_0123456789');
  assert.equal(found.status, 200);
  assert.deepEqual(found.body.places[0], { placeId: 'gChIJtayoJoseph9abc', name: '9 Tayo Joseph Street', area: 'Surulere, Lagos', address: '9 Tayo Joseph Street, Surulere, Lagos', google: true });
  assert.equal(found.body.places[1].google, undefined, 'ours unmarked');
  assert.equal(autocompletes()[0].body.sessionToken, 'sess_0123456789');
  const picked = await page(rider, '/ride-page/place?id=gChIJtayoJoseph9abc&session=sess_0123456789');
  assert.deepEqual(picked.body, { place: { lat: TAYO.latitude, lng: TAYO.longitude } });
  assert.equal((await page(rider, '/ride-page/place?id=gChIJabeokutaKuto01')).body.code, 'PLACE_NOT_FOUND', 'an id no search of ours listed: Google never asked');
  // Listed by a search (anywhere in Nigeria now), under its own town; picked: "Wheelers is only in Lagos for now".
  const kuto = await page(rider, '/ride-page/suggest?q=kuto%20market&session=sess_0123456789');
  assert.deepEqual(kuto.body.places.find((p) => p.google), { placeId: 'gChIJabeokutaKuto01', name: 'Kuto Market', area: 'Abeokuta, Ogun State', address: 'Kuto Market, Abeokuta, Ogun State', google: true });
  const outside = await page(rider, '/ride-page/place?id=gChIJabeokutaKuto01&session=sess_0123456789');
  assert.deepEqual([outside.status, outside.body.code], [400, 'OUTSIDE_SERVICE_AREA']);

  google.wakeGoogle(); g.calls = [];
  const bot = await geocoding.geocodeAddress('', '9 Tayo Joseph Street');
  assert.deepEqual([bot.lat, bot.lng, bot.formattedAddress], [TAYO.latitude, TAYO.longitude, '9 Tayo Joseph Street, Surulere, Lagos']);
  assert.equal(g.calls.length, 2, 'one suggestion and one pin');
  delete process.env.GOOGLE_PLACES_FALLBACK;
  google.wakeGoogle(); g.calls = [];
  assert.match((await geocoding.geocodeAddress('', '9 Tayo Joseph Street')).formattedAddress, /^9 Joseph Street/, 'off: the bot as before');
  assert.equal(g.calls.length, 0);
});
