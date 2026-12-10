// Our own place search (Timi, 10 Dec 2026: our infra, not Google Maps): the engine, the real Lagos data file, and the
// gateway's door (/places/search, /places/pick) in front of places-service. The switch (SEARCH_PROVIDER) off or the
// service down must leave the app on Google, never on an empty box. Against the local Postgres for the picks.
//
//   node scripts/run-with-env.cjs node --test --test-force-exit test/places.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const { gunzipSync } = require('node:zlib');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { buildPlaceIndex, tokens } = require('../apps/api-gateway/dist/places/engine.js');
const { handlePlacesRoute } = require('../apps/api-gateway/dist/http/places.route.js');
const { createLocalAccessToken } = require('../apps/api-gateway/dist/auth/local.js');

const prisma = new PrismaClient();
const SECRET = 'places-test-secret-at-least-32-characters-long';
const made = { places: [], picks: [] };
const realEnv = { SEARCH_PROVIDER: process.env.SEARCH_PROVIDER, PLACES_SERVICE_URL: process.env.PLACES_SERVICE_URL };
const realWarn = console.warn;
test.beforeEach(() => { console.warn = () => {}; });
test.afterEach(() => {
  console.warn = realWarn;
  for (const [k, v] of Object.entries(realEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});
test.after(async () => {
  await prisma.placePick.deleteMany({ where: { typed: { startsWith: 'places-test' } } });
  await prisma.place.deleteMany({ where: { id: { in: made.places } } });
  await prisma.$disconnect();
});

const km = (a, b) => {
  const r = Math.PI / 180, dLa = (b.lat - a.lat) * r, dLo = (b.lng - a.lng) * r;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLo / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
};

const row = (id, name, kind, sub, area, lat, lng, src = 'osm', extra = {}) => ({ id, name, kind, sub, area, lat, lng, src, ...extra });
const small = buildPlaceIndex([
  row('a1', 'Yaba', 'area', 'suburb', 'Lagos Mainland', 6.5095, 3.3711),
  row('a2', 'Ikeja', 'area', 'suburb', 'Ikeja', 6.6018, 3.3515),
  row('p1', 'Ikeja City Mall', 'place', 'shopping_mall', 'Alausa', 6.6154, 3.3573),
  row('p2', 'Ikeja City Mall', 'place', 'shopping_mall', 'Alausa', 6.6156, 3.3575, 'overture', { conf: 0.9 }), // a twin 30 m off
  row('p3', 'Ojuelegba Bus Stop', 'place', 'bus_stop', 'Surulere', 6.5094, 3.3638),
  row('p4', 'Ojuelegba Road', 'street', 'street', 'Surulere', 6.5050, 3.3600, 'osm', { w: 4 }),
  row('p5', 'Lagos University Teaching Hospital', 'place', 'hospital', 'Idi-Araba', 6.5178, 3.3536),
  row('p6', 'Nameless', 'place', 'place', null, Number.NaN, 3.3),
]);

test('engine: words, starts of words, one letter off, short names, kind words, no twins', () => {
  assert.equal(small.size, 7, 'a row without a usable pin is left out');
  assert.equal(small.search('ikeja city mall')[0].id, 'p1');
  assert.equal(small.search('ikeja city mall').filter((p) => p.name === 'Ikeja City Mall').length, 1, 'the twin 30 m off is not shown twice');
  assert.equal(small.search('ojuel')[0].name.startsWith('Ojuelegba'), true, 'the start of a word finds it');
  assert.equal(small.search('ojuelegaa bus stop')[0].id, 'p3', 'one letter off, and the bus stop over the road');
  assert.equal(small.search('ojuelegba rd')[0].id, 'p4', 'rd is road, and a road was asked for');
  assert.equal(small.search('LUTH')[0].id, 'p5', 'the short name Lagos people use');
  assert.deepEqual(small.search(''), []);
  assert.deepEqual(small.search('zzzz qqqq'), []);
  assert.deepEqual(tokens('B/Stop, Ikeja'), ['bus', 'stop', 'ikeja']);
});

test('the real Lagos file: loads, and the well-known searches land where they should', () => {
  const rows = gunzipSync(readFileSync(`${__dirname}/../data/places/lagos-places.jsonl.gz`)).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(rows.length > 50_000, `${rows.length} places`);
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length, 'every id once');
  assert.ok(rows.every((r) => r.name && r.name !== 'undefined' && Number.isFinite(r.lat) && Number.isFinite(r.lng)), 'every row has a name and a pin');
  assert.ok(rows.every((r) => r.lat > 6.2 && r.lat < 6.8 && r.lng > 2.6 && r.lng < 4.4), 'every pin is in the Lagos box');
  const index = buildPlaceIndex(rows);
  // Google Maps' pins, read on 10 Dec 2026 (the maps sandbox's test sets).
  for (const [q, at, within] of [
    ['Ikeja City Mall', { lat: 6.6136, lng: 3.3576 }, 0.5],
    ['Dopemu bus stop', { lat: 6.6107, lng: 3.3125 }, 0.5],
    ['Yaba', { lat: 6.5095, lng: 3.3711 }, 2],
    ['Lekki Phase 1', { lat: 6.4478, lng: 3.4723 }, 2],
  ]) {
    const first = index.search(q, 8)[0];
    assert.ok(first, `${q}: nothing found`);
    assert.ok(km(first, at) <= within, `${q}: first answer ${first.name} is ${km(first, at).toFixed(2)} km off`);
  }
  const started = performance.now();
  for (const q of ['i', 'ik', 'ike', 'ikej', 'ikeja', 'ikeja c', 'ikeja ci', 'ikeja cit', 'ikeja city']) index.search(q, 8);
  assert.ok(performance.now() - started < 500, 'nine keystrokes well under half a second together');
});

// The gateway's door, with a stand-in places-service.
async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}
async function gatewayDoor() {
  return listen((req, res) => {
    const url = new URL(req.url, 'http://x');
    handlePlacesRoute(req, res, { jwtSecret: SECRET }, url).then((done) => { if (!done) { res.writeHead(404); res.end(); } });
  });
}
async function standInService({ delayMs = 0, status = 200 } = {}) {
  const seen = [];
  const s = await listen((req, res) => {
    seen.push(req.url);
    setTimeout(() => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ places: [
        { id: 'p00000000000000a1', name: 'Ikeja City Mall', kind: 'place', sub: 'mall', area: 'Alausa', lat: 6.6154, lng: 3.3573, src: 'osm', score: 2 },
        { id: 'p00000000000000a2', name: 'Ikeja', kind: 'area', sub: 'suburb', area: 'Ikeja', lat: 6.6018, lng: 3.3515, src: 'osm', score: 1.9 },
      ], ms: 1 }));
    }, delayMs);
  });
  return { ...s, seen };
}
const token = () => createLocalAccessToken(randomUUID(), SECRET);
const get = (base, path, auth = token()) => fetch(base + path, { headers: auth ? { authorization: `Bearer ${auth}` } : {} });

test('search: no sign-in is refused; the switch off answers "google" without asking places-service', async () => {
  const door = await gatewayDoor();
  const service = await standInService();
  process.env.PLACES_SERVICE_URL = service.url;
  try {
    assert.equal((await get(door.url, '/places/search?q=ikeja', null)).status, 401);
    delete process.env.SEARCH_PROVIDER;
    assert.deepEqual(await (await get(door.url, '/places/search?q=ikeja')).json(), { provider: 'google' });
    process.env.SEARCH_PROVIDER = 'google';
    assert.deepEqual(await (await get(door.url, '/places/search?q=ikeja')).json(), { provider: 'google' });
    assert.equal(service.seen.length, 0, 'places-service was never asked while the switch is off');
  } finally { door.server.close(); service.server.close(); }
});

test('search: switch on, our places with the line under the name and the whole address', async () => {
  const door = await gatewayDoor();
  const service = await standInService();
  process.env.PLACES_SERVICE_URL = service.url;
  process.env.SEARCH_PROVIDER = 'own';
  try {
    const answer = await (await get(door.url, '/places/search?q=ikeja%20city')).json();
    assert.equal(answer.provider, 'own');
    assert.deepEqual(answer.places[0], { id: 'p00000000000000a1', name: 'Ikeja City Mall', area: 'Alausa, Lagos', address: 'Ikeja City Mall, Alausa, Lagos', kind: 'place', lat: 6.6154, lng: 3.3573 });
    assert.equal(answer.places[1].area, 'Lagos', 'an area does not repeat its own name under it');
    assert.match(service.seen[0], /^\/search\?q=ikeja%20city&limit=8$/);
    const one = await (await get(door.url, '/places/search?q=i')).json();
    assert.deepEqual(one, { provider: 'own', places: [] }, 'one letter: nothing asked yet');
    assert.equal(service.seen.length, 1);
  } finally { door.server.close(); service.server.close(); }
});

test('search: places-service down, failing or slow: "google", so the rider is never left with an empty box', async () => {
  const door = await gatewayDoor();
  process.env.SEARCH_PROVIDER = 'own';
  try {
    process.env.PLACES_SERVICE_URL = 'http://127.0.0.1:9'; // nothing listens
    assert.deepEqual(await (await get(door.url, '/places/search?q=ikeja')).json(), { provider: 'google' });
    const failing = await standInService({ status: 503 });
    process.env.PLACES_SERVICE_URL = failing.url;
    assert.deepEqual(await (await get(door.url, '/places/search?q=ikeja')).json(), { provider: 'google' });
    failing.server.close();
    const slow = await standInService({ delayMs: 2500 });
    process.env.PLACES_SERVICE_URL = slow.url;
    const started = Date.now();
    assert.deepEqual(await (await get(door.url, '/places/search?q=ikeja')).json(), { provider: 'google' });
    assert.ok(Date.now() - started < 2300, 'the time limit (1.5 s) answered, not the slow service');
    slow.server.closeAllConnections(); slow.server.close();
  } finally { door.server.close(); }
});

test('pick: kept with what was typed, the place picked counts up, its change time does not move', async () => {
  const id = `test:${randomUUID().slice(0, 12)}`;
  made.places.push(id);
  const before = await prisma.place.create({ data: { id, name: 'Places Test Spot', kind: 'place', lat: 6.5, lng: 3.35, src: 'test' } });
  const door = await gatewayDoor();
  try {
    const post = (body, auth = token()) => fetch(`${door.url}/places/pick`, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) });
    assert.equal((await post({ typed: 'places-test spot' }, null)).status, 401);
    assert.equal((await post({})).status, 400);
    assert.equal((await fetch(`${door.url}/places/pick`, { headers: { authorization: `Bearer ${token()}` } })).status, 405);
    assert.equal((await post({ typed: 'places-test spot', placeId: id, position: 2, lat: 6.5, lng: 3.35 })).status, 202);
    assert.equal((await post({ typed: 'places-test nothing like it' })).status, 202, 'a pick with no place (set on map) is kept too');
    const picks = await prisma.placePick.findMany({ where: { typed: { startsWith: 'places-test' } }, orderBy: { createdAt: 'asc' } });
    assert.equal(picks.length, 2);
    assert.equal(picks[0].placeId, id);
    assert.equal(picks[0].position, 2);
    assert.equal(picks[1].placeId, null);
    const after = await prisma.place.findUnique({ where: { id } });
    assert.equal(after.picks, 1);
    assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime(), 'places-service does not reload for a pick');
  } finally { door.server.close(); }
});
