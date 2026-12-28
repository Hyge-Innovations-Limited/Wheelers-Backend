// TomTom is asked when ours' answers are not in the area typed (Timi, 28 Dec 2026: "harvesters gbagada" gave only
// "Harvesters International Christian Center, Bariga"; "ask tomtom when the area isnt on ours"). Ours in the area
// typed, or no area typed: TomTom is not asked, as before. An older places-service that says no areas: as before.
//
//   node --test test/places-area-tomtom.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { buildPlaceIndex } = require('../apps/api-gateway/dist/places/engine.js');

const row = (id, name, kind, sub, area, lat, lng, src = 'overture') => ({ id, name, kind, sub, area, addr: null, lat, lng, src });
const ROWS = [
  row('pbd', 'Harvesters International Christian Center', 'place', 'christian_place_of_worship', 'Bariga', 6.5493, 3.38813),
  row('p48', 'Harvesters International Christian Center', 'place', 'christian_place_of_worship', 'Lekki Phase I', 6.43172, 3.46755),
  row('psh', 'Sheraton Hotel', 'place', 'hotel', 'Ikeja', 6.5967, 3.3497, 'osm'),
  row('ag', 'Gbagada', 'area', 'suburb', 'Gbagada', 6.5553, 3.3892, 'osm'),
  row('ab', 'Bariga', 'area', 'suburb', 'Bariga', 6.5381, 3.3878, 'osm'),
  row('ai', 'Ikeja', 'area', 'suburb', 'Ikeja', 6.6018, 3.3515, 'osm'),
  row('al', 'Lekki', 'area', 'suburb', 'Lekki', 6.4413, 3.4718, 'osm'),
];

test('the engine names the areas a search gives beside other words, never one searched alone', () => {
  const idx = buildPlaceIndex(ROWS);
  assert.deepEqual(idx.areasNamed('harvesters gbagada'), ['gbagada']);
  assert.deepEqual(idx.areasNamed('Sheraton Hotel Ikeja'), ['ikeja']);
  assert.deepEqual(idx.areasNamed('gbagada'), []);
  assert.deepEqual(idx.areasNamed('harvesters gbaga'), [], 'a word still being typed is no area yet');
  assert.deepEqual(idx.areasNamed('harvesters'), []);
});

// places-service, stood in for by the real engine on the rows above; `oldService` leaves `areas` out, as before.
let oldService = false;
let serviceUrl = '';
const index = buildPlaceIndex(ROWS);
const service = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const q = url.searchParams.get('q') ?? '';
  const body = { places: index.search(q, 8), ms: 0.1 };
  if (!oldService) body.areas = index.areasNamed(q);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
});

// TomTom, stood in for: one Harvesters in Gbagada, counted.
const realFetch = globalThis.fetch;
const tomtom = { calls: 0 };
const saved = { PLACES_SERVICE_URL: process.env.PLACES_SERVICE_URL, TOMTOM_API_KEY: process.env.TOMTOM_API_KEY };

test.before(async () => {
  await new Promise((resolve) => service.listen(0, '127.0.0.1', resolve));
  serviceUrl = `http://127.0.0.1:${service.address().port}`;
  process.env.PLACES_SERVICE_URL = serviceUrl;
  process.env.TOMTOM_API_KEY = 'tt-test-key';
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof URL ? input.href : input);
    if (!url.startsWith('https://api.tomtom.com/')) return realFetch(input, init);
    tomtom.calls += 1;
    return Response.json({ results: [
      { id: 'NG/POI/p0/9', type: 'POI', poi: { name: 'Harvesters Church Gbagada' }, address: { municipalitySubdivision: 'Gbagada', municipality: 'Lagos' }, position: { lat: 6.5521, lon: 3.3887 } },
    ] });
  };
});
test.after(() => {
  globalThis.fetch = realFetch;
  service.close();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

const { searchPlaces } = require('../apps/api-gateway/dist/places/lookup.js');

test('ours not in the area typed: TomTom is asked, and its answer in that area leads', async () => {
  const before = tomtom.calls;
  const { places, from } = await searchPlaces('harvesters gbagada', 5);
  assert.equal(tomtom.calls, before + 1, 'TomTom asked');
  assert.equal(from, 'both');
  assert.equal(places[0].name, 'Harvesters Church Gbagada');
  assert.ok(places.some((p) => p.area === 'Bariga'), 'ours still listed');
});

test('ours in the area typed, or no area typed: TomTom is not asked', async () => {
  const before = tomtom.calls;
  assert.equal((await searchPlaces('sheraton hotel ikeja', 5)).places[0].name, 'Sheraton Hotel');
  assert.equal((await searchPlaces('harvesters international', 5)).from, 'own');
  assert.equal((await searchPlaces('harvesters lekki', 5)).from, 'own', 'ours is in Lekki Phase I');
  assert.equal(tomtom.calls, before);
});

test('an older places-service that says no areas: as before, TomTom not asked', async () => {
  oldService = true;
  try {
    const before = tomtom.calls;
    const { from } = await searchPlaces('harvesters gbagada lagos', 5);
    assert.equal(from, 'own');
    assert.equal(tomtom.calls, before);
  } finally {
    oldService = false;
  }
});
