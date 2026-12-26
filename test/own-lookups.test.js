// Our own search under the WhatsApp bot and the ride page (Timi, 10 Dec 2026: Google refused us; ours main, TomTom
// the backup, Google only for the map picture). The real places-service is started on the local database's Place table
// (npm run places:load), and the bot's own address functions and the ride page's search and pick are driven through
// their real code. Any call to Google fails the test. No TomTom key here, so every answer is ours.
//
//   npm run places:load   (once, on the local database)
//   node scripts/run-with-env.cjs node --test --test-force-exit test/own-lookups.test.js

process.env.SEARCH_PROVIDER = 'own';
delete process.env.TOMTOM_API_KEY;
process.env.OSRM_URL = 'http://127.0.0.1:9'; // no router here: spots are named from our places alone
const PORT = 3200 + (process.pid % 500);
process.env.PLACES_SERVICE_URL = `http://127.0.0.1:${PORT}`;

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { PrismaClient } = require('@prisma/client');
const geocoding = require('../apps/api-gateway/dist/LLM/geocoding.js');
const { handleRidePageRoute } = require('../apps/api-gateway/dist/http/ride-page.route.js');
const local = require('../apps/api-gateway/dist/auth/local.js');

const prisma = new PrismaClient();
const JWT_SECRET = 'test-secret-that-is-at-least-32-characters-long';
const realFetch = globalThis.fetch;
const made = { users: [] };
let service;
const googleCalls = [];

const km = (a, b) => {
  const r = Math.PI / 180, dLa = (b.lat - a.lat) * r, dLo = (b.lng - a.lng) * r;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLo / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
};

test.before(async () => {
  const places = await prisma.place.count({ where: { active: true } });
  assert.ok(places > 50_000, `the local Place table has ${places} places: run npm run places:load first`);
  service = spawn(process.execPath, [path.join(__dirname, '../apps/api-gateway/dist/places/server.js')], {
    env: { ...process.env, PLACES_PORT: String(PORT) }, stdio: 'ignore',
  });
  for (let i = 0; i < 120; i++) {
    const health = await realFetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.json()).catch(() => null);
    if (health?.ok) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof URL ? input.href : input);
    if (/googleapis\.com/.test(url)) { googleCalls.push(url); throw new Error('Google must not be asked'); }
    return realFetch(input, init);
  };
  console.info = console.warn = () => {};
});
test.after(async () => {
  globalThis.fetch = realFetch;
  service?.kill();
  await prisma.wallet.deleteMany({ where: { userId: { in: made.users } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch(() => {});
  await prisma.$disconnect();
  assert.deepEqual(googleCalls, [], 'Google was never asked');
});

// Google Maps' pins for these, read on 10 Dec 2026 (the maps sandbox's test sets).
const ICM = { lat: 6.6136, lng: 3.3576 };
const DOPEMU_STOP = { lat: 6.6107, lng: 3.3125 };
const IKORODU = { lat: 6.6194, lng: 3.5105 };

test('the bot: a named place, a bus stop and a misspelling land where Google puts them', async () => {
  const [mall] = await geocoding.findPlaceOptions('', 'Ikeja City Mall');
  assert.ok(mall && km(mall, ICM) < 0.5, `Ikeja City Mall: ${mall?.formattedAddress} ${mall && km(mall, ICM).toFixed(2)} km off`);
  assert.match(mall.formattedAddress, /^Ikeja City Mall, .*Lagos$/);
  const stop = await geocoding.geocodeAddress('', 'Dopemu bus stop');
  assert.ok(stop && km(stop, DOPEMU_STOP) < 0.5, `Dopemu bus stop: ${stop?.formattedAddress} ${stop && km(stop, DOPEMU_STOP).toFixed(2)} km off`);
  // One letter off in a word of five letters or more (shorter words must be exact: "cty" for "city" is not found).
  const typo = await geocoding.geocodeAddress('', 'Ikeja City Malll');
  assert.ok(typo && km(typo, ICM) < 0.5, 'one letter off still finds it');
  // A house number: ours knows the street (TomTom, which knows houses, is off here).
  const [house] = await geocoding.findPlaceOptions('', '31 Emily Akinola, Akoka');
  assert.ok(house && /Emily Akinola/.test(house.formattedAddress) && km(house, { lat: 6.5272, lng: 3.3886 }) < 1, `31 Emily Akinola: ${house?.formattedAddress}`);
  const half = await geocoding.geocodeAddress('', 'Ikeja City Mal'); // a word's start needs 3 letters
  assert.ok(half && km(half, ICM) < 0.5, 'the start of the last word finds it');
});

test('the bot, as with Google: a town looked up is its middle; a list of places never lists the town; its spots are offered', async () => {
  const town = await geocoding.geocodeAddress('', 'Ikorodu');
  assert.ok(town && km(town, IKORODU) < 3, `Ikorodu looked up: its middle (${town?.formattedAddress})`);
  const listed = await geocoding.textSearchPlaces('', 'Ikorodu', undefined, 8);
  assert.ok(listed.length >= 2, `${listed.length} places for Ikorodu`);
  assert.ok(listed.every((p) => p.name.trim().toLowerCase() !== 'ikorodu'), 'the town itself is not in the list');
  const terminal = await geocoding.geocodeAddress('', 'Ikorodu terminal');
  assert.ok(terminal && km(terminal, IKORODU) < 4.5, 'a stop in the town, named: found');
  const spots = await geocoding.findAreaSpots('', 'Ikorodu', IKORODU);
  assert.ok(spots.length >= 3, `${spots.length} spots`);
  for (const s of spots) {
    assert.ok(km(s, IKORODU) < 4.5, `${s.formattedAddress} is ${km(s, IKORODU).toFixed(1)} km from Ikorodu`);
    assert.equal(typeof s.distanceKm, 'number');
  }
});

test('the bot: a list of places for a word, all inside the service area; a shared pin named from our places', async () => {
  const shoprites = await geocoding.textSearchPlaces('', 'Shoprite', undefined, 5);
  assert.ok(shoprites.length >= 2, `${shoprites.length} Shoprites`);
  assert.ok(shoprites.every((p) => /shoprite/i.test(p.name ?? p.formattedAddress)));
  const pin = await geocoding.reverseGeocode('', 6.615405, 3.357267);
  assert.match(pin.formattedAddress, /^Ikeja City Mall, /, 'a pin on the mall, with no router to name the road, reads as the mall');
  assert.equal(pin.countryCode, 'NG');
  const nowhere = await geocoding.reverseGeocode('', 6.7, 2.62);
  assert.ok(nowhere, 'a pin nothing can name still comes back, as its coordinates or an area');
});

test('the bot: a name with many branches ("harvesters") lists up to eight of them, nearest first; a named place stays as it was', async () => {
  const YABA = { lat: 6.5095, lng: 3.3711 };
  const branches = await geocoding.findPlaceOptions('', 'harvesters', { near: YABA, limit: 5 });
  assert.ok(branches.length > 5 && branches.length <= 8, `${branches.length} Harvesters: more than the usual five, at most eight`);
  assert.ok(branches.every((p) => /harvesters/i.test(p.name ?? p.formattedAddress)), 'every one is a Harvesters');
  const kms = branches.map((p) => p.distanceKm);
  assert.deepEqual(kms, [...kms].sort((a, b) => a - b), `nearest first: ${kms.join(', ')}`);
  assert.match(branches[0].name, /HarvestersYaba/, 'from Yaba, the Yaba branch leads');
  // One called exactly that (the mall, then its shops): the list is the usual one, never widened.
  const mall = await geocoding.findPlaceOptions('', 'Ikeja City Mall', { near: YABA, limit: 5 });
  assert.ok(mall.length <= 5, `${mall.length} for Ikeja City Mall`);
  assert.match(mall[0].formattedAddress, /^Ikeja City Mall, /);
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
  const bearer = local.createWalletPageToken(userId, 'ride', JWT_SECRET, local.RIDE_PAGE_TOKEN_TTL_SECONDS);
  const req = { method: 'GET', headers: { authorization: `Bearer ${bearer}` }, async *[Symbol.asyncIterator]() {} };
  const res = { statusCode: 200, body: null, setHeader() {}, writeHead(code) { this.statusCode = code; return this; }, end(text) { this.body = text ? JSON.parse(text) : null; } };
  // No Google key at all: the page's search must not need one.
  const deps = { jwtSecret: JWT_SECRET, redisClient: memoryRedis(), publisher: {}, paymentsClient: {}, googleMapsApiKey: '', routePlanner: {} };
  await handleRidePageRoute(req, res, deps, new URL(`http://x${url}`));
  return { status: res.statusCode, body: res.body };
}

test('the ride page: search and pick from ours, with no Google key at all', async () => {
  const rider = randomUUID();
  await prisma.user.create({ data: { id: rider, privyDid: `whatsapp:+23480${Math.floor(1e8 + Math.random() * 9e8)}`, role: 'RIDER', name: 'Own Lookups', privacyConsent: 'AGREED' } });
  await prisma.wallet.create({ data: { userId: rider, balanceNgn: 0 } });
  made.users.push(rider);
  const found = await page(rider, '/ride-page/suggest?q=ikeja%20city%20mall&session=sess_0123456789');
  assert.equal(found.status, 200);
  const first = found.body.places[0];
  assert.match(first.placeId, /^p[0-9a-f]{16}$/, 'our own id, saying nothing about the source');
  assert.equal(first.name, 'Ikeja City Mall');
  assert.match(first.address, /^Ikeja City Mall, .*Lagos$/);
  const picked = await page(rider, `/ride-page/place?id=${first.placeId}`);
  assert.equal(picked.status, 200);
  assert.ok(km(picked.body.place, ICM) < 0.5, 'the pick lands on the mall');
  assert.equal((await page(rider, '/ride-page/place?id=pffffffffffffffff')).body.code, 'PLACE_NOT_FOUND');
});
