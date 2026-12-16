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
const { backupId, backupPin, isBackupId, wakeTomTom, tomtomResting } = require('../apps/api-gateway/dist/places/tomtom-search.js');
const { searchPlaces } = require('../apps/api-gateway/dist/places/lookup.js');
const { createLocalAccessToken } = require('../apps/api-gateway/dist/auth/local.js');

const prisma = new PrismaClient();
const SECRET = 'places-test-secret-at-least-32-characters-long';
const made = { places: [], picks: [] };
const realEnv = { SEARCH_PROVIDER: process.env.SEARCH_PROVIDER, PLACES_SERVICE_URL: process.env.PLACES_SERVICE_URL, TOMTOM_API_KEY: process.env.TOMTOM_API_KEY };
const realWarn = console.warn;
test.beforeEach(() => { console.warn = () => {}; wakeTomTom(); });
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

test('search: no sign-in is refused; ours by default; SEARCH_PROVIDER=google (the way back) answers "google" without asking places-service', async () => {
  const door = await gatewayDoor();
  const service = await standInService();
  process.env.PLACES_SERVICE_URL = service.url;
  try {
    assert.equal((await get(door.url, '/places/search?q=ikeja', null)).status, 401);
    delete process.env.SEARCH_PROVIDER;
    assert.equal((await (await get(door.url, '/places/search?q=ikeja')).json()).provider, 'own', 'ours by default');
    const asked = service.seen.length;
    process.env.SEARCH_PROVIDER = 'google';
    assert.deepEqual(await (await get(door.url, '/places/search?q=ikeja')).json(), { provider: 'google' });
    assert.deepEqual(await (await get(door.url, '/places/reverse?lat=6.5&lng=3.37')).json(), { provider: 'google' });
    assert.equal(service.seen.length, asked, 'places-service never asked while the switch says google');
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

// TomTom, stood in for: answers inside and outside Lagos, counted.
const realFetch = globalThis.fetch;
const tomtom = { calls: 0, fail: false };
function standInTomTom() {
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof URL ? input.href : input);
    if (!url.startsWith('https://api.tomtom.com/')) return realFetch(input, init);
    tomtom.calls += 1;
    assert.match(url, /key=tt-test-key/);
    assert.match(url, /countrySet=NG/);
    if (tomtom.fail) return new Response('{}', { status: 403 });
    return Response.json({ results: [
      { id: 'NG/POI/p0/1', type: 'POI', poi: { name: 'Chisco Bus Stop' }, address: { municipalitySubdivision: 'Lekki', municipality: 'Lagos' }, position: { lat: 6.4419, lon: 3.5129 } },
      { id: 'NG/POI/p0/2', type: 'POI', poi: { name: 'Chisco Abuja' }, address: { municipality: 'Abuja' }, position: { lat: 9.07, lon: 7.48 } },
    ] });
  };
}

test('search: ours finds nothing, or is down, failing or slow: TomTom answers (anywhere in Nigeria, Lagos first, outside Lagos under its own town); never Google once on', async () => {
  const door = await gatewayDoor();
  process.env.SEARCH_PROVIDER = 'own';
  process.env.TOMTOM_API_KEY = 'tt-test-key';
  standInTomTom();
  const chiscoLekki = { id: backupId(6.4419, 3.5129, 'NG/POI/p0/1'), name: 'Chisco Bus Stop', area: 'Lekki, Lagos', address: 'Chisco Bus Stop, Lekki, Lagos', kind: 'place', lat: 6.4419, lng: 3.5129 };
  // Found, never called Lagos: picking it is refused with "Wheelers is only in Lagos for now".
  const chiscoAbuja = { id: backupId(9.07, 7.48, 'NG/POI/p0/2'), name: 'Chisco Abuja', area: 'Abuja', address: 'Chisco Abuja, Abuja', kind: 'place', lat: 9.07, lng: 7.48 };
  const chisco = [chiscoLekki, chiscoAbuja];
  try {
    const empty = await listen((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"places":[],"ms":1}'); });
    process.env.PLACES_SERVICE_URL = empty.url;
    assert.deepEqual(await (await get(door.url, '/places/search?q=chisco%20bus%20stop')).json(), { provider: 'own', places: chisco }, 'ours found nothing');
    empty.server.close();

    process.env.PLACES_SERVICE_URL = 'http://127.0.0.1:9'; // nothing listens
    assert.deepEqual((await (await get(door.url, '/places/search?q=chisco%20bus%20sto')).json()).places, chisco, 'ours down');
    const failing = await standInService({ status: 503 });
    process.env.PLACES_SERVICE_URL = failing.url;
    assert.deepEqual((await (await get(door.url, '/places/search?q=chisco%20bus')).json()).places, chisco, 'ours failing');
    failing.server.close();
    const slow = await standInService({ delayMs: 2500 });
    process.env.PLACES_SERVICE_URL = slow.url;
    const started = Date.now();
    assert.deepEqual((await (await get(door.url, '/places/search?q=chisco%20busstop')).json()).places, chisco, 'ours slow');
    assert.ok(Date.now() - started < 2300, 'the 1.5 s limit answered, not the slow service');
    slow.server.closeAllConnections(); slow.server.close();

    const before = tomtom.calls;
    process.env.PLACES_SERVICE_URL = 'http://127.0.0.1:9';
    await get(door.url, '/places/search?q=chisco%20bus%20stop');
    assert.equal(tomtom.calls, before, 'the same words again within 10 minutes: kept, TomTom not asked');
    for (const halfTyped of ['chi', 'chisco%20b', 'chisco%20bu']) {
      assert.deepEqual((await (await get(door.url, `/places/search?q=${halfTyped}`)).json()).places, [], halfTyped);
    }
    assert.equal(tomtom.calls, before, 'a word still being typed (under 3 letters, or under 4 in all) is not sent to TomTom');

    const ours = await standInService();
    process.env.PLACES_SERVICE_URL = ours.url;
    const calls = tomtom.calls;
    assert.equal((await (await get(door.url, '/places/search?q=ikeja%20city')).json()).places[0].name, 'Ikeja City Mall');
    assert.equal(tomtom.calls, calls, 'ours answered: TomTom never asked');
    ours.server.close();

    tomtom.fail = true;
    process.env.PLACES_SERVICE_URL = 'http://127.0.0.1:9';
    assert.deepEqual(await (await get(door.url, '/places/search?q=nowhere%20at%20all')).json(), { provider: 'own', places: [] }, 'both down: nothing, and still not Google');
    delete process.env.TOMTOM_API_KEY;
    assert.deepEqual(await (await get(door.url, '/places/search?q=nowhere%20again')).json(), { provider: 'own', places: [] }, 'no TomTom key: nothing');
  } finally {
    door.server.close();
    globalThis.fetch = realFetch;
    tomtom.fail = false;
    delete process.env.TOMTOM_API_KEY;
  }
});

test('pick of a TomTom place: only what was typed is kept, never its place or pin', async () => {
  const door = await gatewayDoor();
  try {
    const r = await fetch(`${door.url}/places/pick`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token()}` },
      body: JSON.stringify({ typed: 'places-test chisco', placeId: backupId(6.44, 3.51, 'NG/POI/x'), position: 0, lat: 6.44, lng: 3.51 }) });
    assert.equal(r.status, 202);
    const [pick] = await prisma.placePick.findMany({ where: { typed: 'places-test chisco' } });
    assert.deepEqual([pick.placeId, pick.position, pick.lat, pick.lng], [null, null, null, null]);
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
    const picks = await prisma.placePick.findMany({ where: { typed: { in: ['places-test spot', 'places-test nothing like it'] } }, orderBy: { createdAt: 'asc' } });
    assert.equal(picks.length, 2);
    assert.equal(picks[0].placeId, id);
    assert.equal(picks[0].position, 2);
    assert.equal(picks[1].placeId, null);
    const after = await prisma.place.findUnique({ where: { id } });
    assert.equal(after.picks, 1);
    assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime(), 'places-service does not reload for a pick');
  } finally { door.server.close(); }
});

test('backup ids carry their pin, anywhere in Nigeria, and nothing else passes for one', () => {
  const id = backupId(6.4419, 3.5129, 'NG/POI/p0/1');
  assert.match(id, /^b6441900_3512900_[0-9a-f]{8}$/);
  assert.equal(isBackupId(id), true);
  assert.deepEqual(backupPin(id), { lat: 6.4419, lng: 3.5129 });
  assert.deepEqual(backupPin(backupId(9.07, 7.48, 'abuja')), { lat: 9.07, lng: 7.48 }, 'Abuja is found (its trip is refused in words)');
  assert.equal(backupPin(backupId(51.5, 0.12, 'london')), null, 'outside Nigeria: not a place');
  for (const bad of ['p0123456789abcdef', 'b6441900_3512900', 'b6441900_3512900_zz', 'ChIJabc', '']) assert.equal(isBackupId(bad), false, bad);
});

test('reverse: a spot as words, ours first (the road there, else a landmark; with its area), TomTom when ours has one part', async () => {
  const door = await gatewayDoor();
  let near = { place: null, area: { name: 'Yaba' } };
  const service = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url.startsWith('/near') ? near : { places: [] }));
  });
  let roadName = 'Herbert Macaulay Way';
  const osrm = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'Ok', waypoints: [{ name: roadName, distance: 12 }] }));
  });
  process.env.SEARCH_PROVIDER = 'own';
  process.env.PLACES_SERVICE_URL = service.url;
  process.env.OSRM_URL = osrm.url;
  process.env.TOMTOM_API_KEY = 'tt-test-key';
  let tomtomReverse = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof URL ? input.href : input);
    if (url.startsWith('https://api.tomtom.com/search/2/reverseGeocode/')) {
      tomtomReverse += 1;
      return Response.json({ addresses: [{ address: { streetName: 'Ikorodu Road', municipalitySubdivision: 'Ketu', municipality: 'Lagos' } }] });
    }
    return realFetch(input, init);
  };
  const label = async () => (await (await get(door.url, '/places/reverse?lat=6.5095&lng=3.3711')).json()).label;
  try {
    assert.equal(await label(), 'Herbert Macaulay Way, Yaba', 'the road there, and the area');
    near = { place: { name: 'Ikeja City Mall', area: 'Alausa' }, area: { name: 'Agidingbi' } };
    assert.equal(await label(), 'Herbert Macaulay Way, Alausa', 'the road first; the place\'s own area');
    roadName = '';
    assert.equal(await label(), 'Ikeja City Mall, Alausa', 'no road: the landmark there');
    roadName = 'Herbert Macaulay Way';
    assert.equal(tomtomReverse, 0, 'ours could say two things: TomTom not asked');
    near = { place: null, area: null };
    assert.equal(await label(), 'Herbert Macaulay Way, Ketu', 'ours had only the road: TomTom gives the area');
    roadName = '';
    assert.equal(await label(), 'Ikorodu Road, Ketu', 'ours had nothing: TomTom');
    delete process.env.TOMTOM_API_KEY;
    assert.equal(await label(), null, 'nothing anywhere: null, never made up');
    assert.equal((await get(door.url, '/places/reverse?lat=x&lng=3')).status, 400);
    assert.equal((await get(door.url, '/places/reverse?lat=6.5&lng=3.3', null)).status, 401);
  } finally {
    door.server.close(); service.server.close(); osrm.server.close();
    globalThis.fetch = realFetch;
    delete process.env.OSRM_URL;
    delete process.env.TOMTOM_API_KEY;
  }
});

test('a house number: ours (without the number) and TomTom beside it, merged; the number kept on streets; TomTom slow never holds it up', async () => {
  const service = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    const q = new URL(req.url, 'http://x').searchParams.get('q');
    res.end(JSON.stringify({ places: q === 'Aiyetoro Street Akoka' ? [
      { id: 'p1', name: 'Aiyetoro Street', kind: 'street', sub: 'street', area: 'Fadeyi', lat: 6.5282, lng: 3.3648, score: 1.9 },
    ] : [] }));
  });
  process.env.PLACES_SERVICE_URL = service.url;
  process.env.TOMTOM_API_KEY = 'tt-test-key';
  let delayMs = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof URL ? input.href : input);
    if (!url.startsWith('https://api.tomtom.com/')) return realFetch(input, init);
    assert.match(url, /lat=6\.49610&lon=3\.36100/, 'TomTom told where the rider is');
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    return Response.json({ results: [
      { id: 'T1', type: 'Street', address: { streetName: 'Ayetoro Street', municipalitySubdivision: 'Akoka', municipality: 'Lagos' }, position: { lat: 6.52634, lon: 3.38698 } },
      { id: 'T2', type: 'Cross Street', address: { streetName: 'Ayetoro Street & Wulemotu Ajoke Street', municipalitySubdivision: 'Akoka' }, position: { lat: 6.5278, lon: 3.38745 } },
      { id: 'T3', type: 'Street', address: { streetName: 'Church Street', municipalitySubdivision: 'Akoka' }, position: { lat: 6.5294, lon: 3.3905 } },
    ] });
  };
  const surulere = { lat: 6.4961, lng: 3.361 };
  try {
    const found = await searchPlaces('15 Aiyetoro Street Akoka', 8, surulere);
    assert.equal(found.from, 'both');
    assert.deepEqual(found.places.map((p) => [p.name, p.area]), [['15 Ayetoro Street', 'Akoka'], ['15 Aiyetoro Street', 'Fadeyi']],
      'the one in the area named first, the number kept; a crossing and a street without the words left out');
    wakeTomTom();
    delayMs = 2000;
    const started = Date.now();
    const slow = await searchPlaces('15 Aiyetoro Street Akoka', 8, { lat: 6.4961, lng: 3.361 });
    assert.ok(Date.now() - started < 1200, 'TomTom waited for 0.8 s at most beside ours');
    assert.deepEqual(slow.places.map((p) => p.name), ['15 Aiyetoro Street']);
  } finally { service.server.close(); globalThis.fetch = realFetch; delete process.env.TOMTOM_API_KEY; }
});

test('nearness settles equal matches, never a better one; a named place ours found does not send for TomTom', async () => {
  const service = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    const q = new URL(req.url, 'http://x').searchParams.get('q');
    res.end(JSON.stringify({ places: q === 'Aiyetoro Street' ? [
      { id: 'p1', name: 'Aiyetoro Street', kind: 'street', sub: 'street', area: 'Dopemu', lat: 6.6039, lng: 3.3202, score: 1.9 },
      { id: 'p2', name: 'Aiyetoro Street', kind: 'street', sub: 'street', area: 'Ijesha Tedo', lat: 6.4917, lng: 3.3442, score: 1.9 },
    ] : q === 'Ikeja City Mall' ? [
      { id: 'p3', name: 'Ikeja City Mall', kind: 'place', sub: 'mall', area: 'Agidingbi', lat: 6.6154, lng: 3.3573, score: 2.07 },
      { id: 'p4', name: 'Ikeja Shopping Centre', kind: 'place', sub: 'mall', area: 'Isolo', lat: 6.5452, lng: 3.3268, score: 1.6 },
    ] : [] }));
  });
  process.env.PLACES_SERVICE_URL = service.url;
  process.env.TOMTOM_API_KEY = 'tt-test-key';
  let tomtomCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof URL ? input.href : input);
    if (url.startsWith('https://api.tomtom.com/')) { tomtomCalls += 1; return Response.json({ results: [] }); }
    return realFetch(input, init);
  };
  const surulere = { lat: 6.4961, lng: 3.361 };
  try {
    assert.deepEqual((await searchPlaces('Aiyetoro Street', 8, surulere)).places.map((p) => p.area), ['Ijesha Tedo', 'Dopemu'], 'the nearer of two equal matches first');
    assert.deepEqual((await searchPlaces('Aiyetoro Street', 8)).places.map((p) => p.area), ['Dopemu', 'Ijesha Tedo'], 'no position (an older app): ours in its own order');
    assert.equal((await searchPlaces('Ikeja City Mall', 8, surulere)).places[0].name, 'Ikeja City Mall', 'the better match, though 13 km away, beats a nearer weaker one');
    assert.equal(tomtomCalls, 0, 'ours found them: TomTom not asked');
  } finally { service.server.close(); globalThis.fetch = realFetch; delete process.env.TOMTOM_API_KEY; }
});

test('a last word still being typed ("15 Aiyetoro s"): the words before it answer, so the list does not blink empty', async () => {
  const service = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    const q = new URL(req.url, 'http://x').searchParams.get('q');
    res.end(JSON.stringify({ places: q === 'Aiyetoro' ? [{ id: 'p1', name: 'Aiyetoro Street', kind: 'street', sub: 'street', area: 'Fadeyi', lat: 6.53, lng: 3.37 }] : [] }));
  });
  process.env.PLACES_SERVICE_URL = service.url;
  delete process.env.TOMTOM_API_KEY;
  try {
    assert.equal((await searchPlaces('15 Aiyetoro s')).places[0].name, '15 Aiyetoro Street', 'the house number kept on the street');
    assert.equal((await searchPlaces('Aiyetoro str')).from, 'none', 'a last word of three letters is a word: nothing is dropped');
  } finally { service.server.close(); }
});

test('TomTom refusing (429) or too slow: left alone for a minute, every search in it goes on at once without it', async () => {
  const empty = await listen((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"places":[]}'); });
  process.env.PLACES_SERVICE_URL = empty.url;
  process.env.TOMTOM_API_KEY = 'tt-test-key';
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof URL ? input.href : input);
    if (url.startsWith('https://api.tomtom.com/')) { calls += 1; return new Response('{}', { status: 429 }); }
    return realFetch(input, init);
  };
  try {
    assert.deepEqual((await searchPlaces('nowhere one')).places, []);
    assert.equal(calls, 1);
    assert.equal(tomtomResting(), true);
    const started = Date.now();
    for (const q of ['nowhere two', 'nowhere three', 'nowhere four']) assert.deepEqual((await searchPlaces(q)).places, []);
    assert.equal(calls, 1, 'not asked again within the minute');
    assert.ok(Date.now() - started < 300, 'and nothing waited on it');
    wakeTomTom();
    await searchPlaces('nowhere five');
    assert.equal(calls, 2, 'after the rest, asked again');
  } finally { empty.server.close(); globalThis.fetch = realFetch; delete process.env.TOMTOM_API_KEY; }
});
