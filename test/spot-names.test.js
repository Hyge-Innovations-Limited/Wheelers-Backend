// A spot's name, Google first (Timi, 11 Dec 2026): nameForSpot, the app's /places/reverse, and the booking page's
// reverseGeocode, with Google, TomTom, our places-service and our router all faked at fetch. Redis is a small fake.
//
//   node --test --test-force-exit test/spot-names.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { nameForSpot } = require('../apps/api-gateway/dist/places/lookup.js');
const { useGoogleCounter, wakeGoogle, googleResting } = require('../apps/api-gateway/dist/places/google-search.js');
const { wakeTomTom } = require('../apps/api-gateway/dist/places/tomtom-search.js');
const { handlePlacesRoute } = require('../apps/api-gateway/dist/http/places.route.js');
const { reverseGeocode } = require('../apps/api-gateway/dist/LLM/geocoding.js');
const { createLocalAccessToken } = require('../apps/api-gateway/dist/auth/local.js');

const SECRET = 'spot-names-test-secret-at-least-32-characters';
const SPOT = { lat: 6.5107, lng: 3.3689 }; // Surulere
const ENV = ['SPOT_NAMES', 'GOOGLE_MAPS_API_KEY', 'TOMTOM_API_KEY', 'GOOGLE_NAMES_DAILY_MAX', 'GOOGLE_NAMES_USER_DAILY_MAX', 'GOOGLE_REVERSE_WAIT_MS', 'SEARCH_PROVIDER', 'GOOGLE_PLACES_FALLBACK'];
const realEnv = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const realFetch = global.fetch;
const realWarn = console.warn;

function fakeRedis() {
  const store = new Map();
  const r = {
    store, down: false,
    send: async (cmd, key, ...rest) => {
      if (r.down) throw new Error('redis down');
      if (cmd === 'GET') return store.get(key) ?? null;
      if (cmd === 'SET') { store.set(key, rest[0]); return 'OK'; }
      if (cmd === 'INCR') { const n = Number(store.get(key) ?? 0) + 1; store.set(key, String(n)); return n; }
      if (cmd === 'EXPIRE' || cmd === 'DECR') return 1;
      return null;
    },
  };
  return r;
}

let redis, calls;
const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const googleBody = (components, types) => ({ status: 'OK', results: [{ types: types ?? ['street_address'], address_components: components }] });
const comp = (long_name, ...types) => ({ long_name, types });
const STREET = googleBody([comp('Razak Balogun Street', 'route'), comp('Surulere', 'sublocality_level_1', 'sublocality'), comp('Lagos', 'locality')]);

// Per-test fakes: what each service answers (a function, a body, or an Error to throw).
let fakes, passthrough = '';
function install() {
  calls = { google: 0, tomtom: 0, ours: 0, road: 0, urls: [] };
  fakes = { google: () => ok(STREET), tomtom: () => ok({ addresses: [{ address: { streetName: 'Bode Thomas Street', municipalitySubdivision: 'Aguda' } }] }), near: () => ok({ place: null, area: null }), road: () => ok({ code: 'No', waypoints: [] }) };
  global.fetch = async (url, init) => {
    const u = String(url); if (passthrough && u.startsWith(passthrough)) return realFetch(url, init); calls.urls.push(u);
    const run = async (name, f) => { calls[name] += 1; const v = typeof f === 'function' ? await f(init) : f; if (v instanceof Error) throw v; return v; };
    if (u.includes('maps.googleapis.com/maps/api/geocode')) return run('google', fakes.google);
    if (u.includes('api.tomtom.com')) return run('tomtom', fakes.tomtom);
    if (u.includes('/near?')) return run('ours', fakes.near);
    if (u.includes('/nearest/v1/driving')) return run('road', fakes.road);
    throw new Error(`unexpected fetch ${u}`);
  };
}
test.beforeEach(() => {
  console.warn = () => {};
  redis = fakeRedis(); useGoogleCounter(redis.send); wakeGoogle(); wakeTomTom();
  process.env.GOOGLE_MAPS_API_KEY = 'test-google-key'; process.env.TOMTOM_API_KEY = 'test-tomtom-key';
  // Google first is opt-in (SPOT_NAMES=google); the tests below that want it run with it on.
  for (const k of ['SPOT_NAMES', 'GOOGLE_NAMES_DAILY_MAX', 'GOOGLE_NAMES_USER_DAILY_MAX', 'GOOGLE_REVERSE_WAIT_MS', 'SEARCH_PROVIDER', 'GOOGLE_PLACES_FALLBACK']) delete process.env[k];
  process.env.SPOT_NAMES = 'google';
  install();
});
test.afterEach(() => {
  passthrough = '';
  console.warn = realWarn; global.fetch = realFetch; useGoogleCounter(null);
  for (const [k, v] of Object.entries(realEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

test('Google answers first: its street and area, no other service asked for the label', async () => {
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng, 'u1'), 'Razak Balogun Street, Surulere');
  assert.equal(calls.google, 1); assert.equal(calls.tomtom, 0);
});

test('no street: the named place stands in; a house number stays with the street', async () => {
  fakes.google = () => ok(googleBody([comp('Ojuelegba Bus Stop', 'point_of_interest'), comp('Surulere', 'sublocality_level_1')]));
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng), 'Ojuelegba Bus Stop, Surulere');
  fakes.google = () => ok(googleBody([comp('15', 'street_number'), comp('Aiyetoro Street', 'route'), comp('Akoka', 'sublocality_level_1')]));
  assert.equal(await nameForSpot(6.5207, 3.3989), '15 Aiyetoro Street, Akoka');
});

test('Google slower than the wait: TomTom answers, and nothing is kept so the next look tries Google again', async () => {
  process.env.GOOGLE_REVERSE_WAIT_MS = '30';
  fakes.google = (init) => new Promise((resolve, reject) => { init.signal.addEventListener('abort', () => reject(new Error('aborted'))); setTimeout(() => resolve(ok(STREET)), 400); });
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng), 'Bode Thomas Street, Aguda');
  assert.equal([...redis.store.keys()].filter((k) => k.startsWith('places:gname:v1')).length, 0, 'a slow answer is not kept');
  assert.equal(googleResting(), false, 'a slow answer does not rest Google');
  fakes.google = () => ok(STREET);
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng), 'Razak Balogun Street, Surulere');
});

test('Google refuses (403, or REQUEST_DENIED): TomTom at once, and Google rests so the next look does not ask', async () => {
  fakes.google = () => ({ ok: false, status: 403, json: async () => ({}) });
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng), 'Bode Thomas Street, Aguda');
  assert.equal(googleResting(), true);
  await nameForSpot(6.52, 3.37);
  assert.equal(calls.google, 1, 'rested: no second call');
  wakeGoogle(); install(); fakes.google = () => ok({ status: 'REQUEST_DENIED', results: [] });
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng), 'Bode Thomas Street, Aguda');
  assert.equal(googleResting(), true);
});

test('the day\'s cap (GOOGLE_NAMES_DAILY_MAX): after it TomTom, until the next Lagos day, counted apart from search\'s count', async () => {
  process.env.GOOGLE_NAMES_DAILY_MAX = '2';
  redis.store.set(`places:google:${new Date(Date.now() + 3600_000).toISOString().slice(0, 10)}`, '9999'); // search\'s own count: not ours
  assert.equal(await nameForSpot(6.5100, 3.3600), 'Razak Balogun Street, Surulere');
  assert.equal(await nameForSpot(6.5200, 3.3700), 'Razak Balogun Street, Surulere');
  assert.equal(await nameForSpot(6.5300, 3.3800), 'Bode Thomas Street, Aguda', 'the third look: over the cap');
  assert.equal(calls.google, 2);
  assert.equal(await nameForSpot(6.5400, 3.3900), 'Bode Thomas Street, Aguda');
  assert.equal(calls.google, 2, 'still none');
  // A cache hit is not a call: the first spot is still answered by Google's kept name.
  assert.equal(await nameForSpot(6.5100, 3.3600), 'Razak Balogun Street, Surulere');
});

test('one rider\'s cap: 30 a day, then TomTom for that rider only', async () => {
  process.env.GOOGLE_NAMES_USER_DAILY_MAX = '2';
  assert.equal(await nameForSpot(6.5100, 3.3600, 'rider-a'), 'Razak Balogun Street, Surulere');
  assert.equal(await nameForSpot(6.5200, 3.3700, 'rider-a'), 'Razak Balogun Street, Surulere');
  assert.equal(await nameForSpot(6.5300, 3.3800, 'rider-a'), 'Bode Thomas Street, Aguda');
  assert.equal(await nameForSpot(6.5400, 3.3900, 'rider-b'), 'Razak Balogun Street, Surulere', 'another rider is not held back');
  assert.equal(calls.google, 3);
  delete process.env.GOOGLE_NAMES_USER_DAILY_MAX; // the default is 30
  for (let i = 0; i < 30; i += 1) await nameForSpot(6.50 + i * 0.003, 3.30 + i * 0.003, 'rider-c');
  assert.equal(calls.google, 3 + 30);
  await nameForSpot(6.59, 3.39, 'rider-c');
  assert.equal(calls.google, 3 + 30, 'the 31st look is TomTom\'s');
});

test('a plus code or "Unnamed Road" is never shown: TomTom\'s street with Google\'s area', async () => {
  fakes.google = () => ok({ status: 'OK', results: [
    { types: ['plus_code'], address_components: [comp('GFVQ+VQ4', 'plus_code'), comp('Surulere', 'sublocality_level_1')] },
    { types: ['route'], address_components: [comp('Unnamed Road', 'route'), comp('Surulere', 'sublocality_level_1')] },
  ] });
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng), 'Bode Thomas Street, Surulere');
  fakes.google = () => ok(googleBody([comp('GFVQ+VQ4', 'route'), comp('GFVQ+VQ4', 'point_of_interest'), comp('Yaba', 'sublocality_level_1')]));
  assert.equal(await nameForSpot(6.52, 3.38), 'Bode Thomas Street, Yaba');
});

test('no street from Google: TomTom\'s street goes with Google\'s area, ahead of ours', async () => {
  fakes.google = () => ok(googleBody([comp('Unnamed Road', 'route'), comp('Surulere', 'sublocality_level_1')]));
  fakes.near = () => ok({ place: null, area: { name: 'Yaba' } });
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng), 'Bode Thomas Street, Surulere');
});

test('a kept name makes no call, and the key is a ~20 m square: a step of 5 m shares it, 200 m does not', async () => {
  const MID = { lat: 6.5106, lng: 3.3688 }; // the middle of a square
  await nameForSpot(MID.lat, MID.lng);
  assert.equal(calls.google, 1);
  const keys = [...redis.store.keys()].filter((k) => k.startsWith('places:gname:v1'));
  assert.equal(keys.length, 1);
  assert.equal(await nameForSpot(MID.lat + 0.00008, MID.lng - 0.00008), 'Razak Balogun Street, Surulere');
  assert.equal(calls.google, 1, 'the same square: kept');
  await nameForSpot(MID.lat + 0.002, MID.lng);
  assert.equal(calls.google, 2);
});

test('Google\'s answer is the only one kept under its name: TomTom\'s is never written to the Google keep', async () => {
  fakes.google = () => ({ ok: false, status: 500, json: async () => ({}) });
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng), 'Bode Thomas Street, Aguda');
  assert.equal([...redis.store.keys()].filter((k) => k.startsWith('places:gname:v1')).length, 0);
  fakes.google = () => ok(googleBody([comp('Surulere', 'sublocality_level_1')]));
  await nameForSpot(6.53, 3.39);
  const kept = [...redis.store.entries()].find(([k]) => k.startsWith('places:gname:v1'));
  assert.deepEqual(JSON.parse(kept[1]), { street: null, place: null, area: 'Surulere' }, 'only what Google said');
});

test('Redis down: no count, so no Google; TomTom answers', async () => {
  redis.down = true;
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng, 'u1'), 'Bode Thomas Street, Aguda');
  assert.equal(calls.google, 0);
  useGoogleCounter(null);
  assert.equal(await nameForSpot(6.52, 3.38, 'u1'), 'Bode Thomas Street, Aguda');
  assert.equal(calls.google, 0, 'no Redis given at all');
});

test('SPOT_NAMES=own is exactly today: Google not asked; ours + road first, then TomTom', async () => {
  process.env.SPOT_NAMES = 'own';
  fakes.near = () => ok({ place: { name: 'Ojuelegba Bus Stop', area: 'Surulere' }, area: null });
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng, 'u1'), 'Ojuelegba Bus Stop, Surulere');
  fakes.near = () => ok({ place: null, area: null });
  assert.equal(await nameForSpot(6.52, 3.38), 'Bode Thomas Street, Aguda');
  assert.equal(calls.google, 0);
  assert.equal(redis.store.size, 0);
});

test('SPOT_NAMES unset behaves as own: Google is not asked and nothing is counted', async () => {
  delete process.env.SPOT_NAMES;
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng, 'u1'), 'Bode Thomas Street, Aguda');
  assert.equal(calls.google, 0); assert.equal(redis.store.size, 0);
  process.env.SPOT_NAMES = 'garbage';
  await nameForSpot(6.52, 3.38, 'u1');
  assert.equal(calls.google, 0);
});

test('a rider over the names cap makes no further Google calls through /places/reverse (the old reverse call is not made either)', async () => {
  process.env.GOOGLE_PLACES_FALLBACK = 'on';
  process.env.GOOGLE_NAMES_USER_DAILY_MAX = '1';
  fakes.google = () => ok({ status: 'ZERO_RESULTS', results: [] });
  fakes.tomtom = () => ok({ addresses: [] });
  const s = await serve({ jwtSecret: SECRET });
  const token = createLocalAccessToken('rider-capped', SECRET);
  passthrough = `http://127.0.0.1:${s.port}`;
  const call = (lat, lng) => fetch(`${passthrough}/places/reverse?lat=${lat}&lng=${lng}`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.json());
  try {
    await call(6.5100, 3.3600); // the rider's one name
    const before = calls.google;
    await call(6.5200, 3.3700); await call(6.5300, 3.3800); // over the cap
    assert.equal(calls.google, before, 'no Google call once the rider is over the cap');
  } finally { passthrough = ''; await s.close(); }
});

test('no Google key: today\'s order, whatever SPOT_NAMES says', async () => {
  delete process.env.GOOGLE_MAPS_API_KEY;
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng), 'Bode Thomas Street, Aguda');
  assert.equal(calls.google, 0);
});

test('Google has no street and no place and no area: today\'s order carries on (ours + road)', async () => {
  fakes.google = () => ok({ status: 'ZERO_RESULTS', results: [] });
  fakes.road = () => ok({ code: 'Ok', waypoints: [{ name: 'Herbert Macaulay Way', distance: 12 }] });
  fakes.near = () => ok({ place: null, area: { name: 'Yaba' } });
  assert.equal(await nameForSpot(6.5095, 3.3711), 'Herbert Macaulay Way, Yaba');
});

test('outside the service area Google is not asked', async () => {
  await nameForSpot(51.5, -0.12);
  assert.equal(calls.google, 0);
});

async function serve(deps) {
  const server = http.createServer(async (req, res) => { if (!(await handlePlacesRoute(req, res, deps, new URL(req.url, 'http://x')))) { res.statusCode = 404; res.end('{}'); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, close: () => new Promise((r) => server.close(r)) };
}
test('the app\'s /places/reverse gives Google\'s name and counts it against that rider; the booking page\'s reverseGeocode too', async () => {
  const s = await serve({ jwtSecret: SECRET });
  const token = createLocalAccessToken('rider-route', SECRET);
  passthrough = `http://127.0.0.1:${s.port}`;
  const call = () => fetch(`${passthrough}/places/reverse?lat=${SPOT.lat}&lng=${SPOT.lng}`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.json());
  try {
    assert.deepEqual(await call(), { provider: 'own', label: 'Razak Balogun Street, Surulere' });
    assert.ok([...redis.store.keys()].some((k) => k.startsWith('places:gnames:u:') && k.includes('rider-route')), 'counted for the rider the route knows');
    process.env.SEARCH_PROVIDER = 'own';
    const found = await reverseGeocode('', 6.5301, 3.3801, 'rider-page');
    assert.equal(found.formattedAddress, 'Razak Balogun Street, Surulere');
    assert.ok([...redis.store.keys()].some((k) => k.includes('rider-page')));
  } finally { passthrough = ''; await s.close(); }
});

test('Redis that hangs: Google is skipped after 300 ms, not 3 s; TomTom answers', async () => {
  useGoogleCounter(() => new Promise(() => {}));
  const started = Date.now();
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng, 'u1'), 'Bode Thomas Street, Aguda');
  assert.ok(Date.now() - started < 1_500, `took ${Date.now() - started} ms`);
  assert.equal(calls.google, 0);
});

test('the Redis command client not connected: Google is skipped at once, with no Redis command sent', async () => {
  let sent = 0;
  useGoogleCounter(async () => { sent += 1; return null; }, () => false);
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng, 'u1'), 'Bode Thomas Street, Aguda');
  assert.equal(sent, 0); assert.equal(calls.google, 0);
});

test('Google asked once for the spot, so the old reverse call is not made again (SPOT_NAMES=google with GOOGLE_PLACES_FALLBACK=on)', async () => {
  process.env.GOOGLE_PLACES_FALLBACK = 'on';
  fakes.google = () => ok({ status: 'ZERO_RESULTS', results: [] });
  fakes.tomtom = () => ok({ addresses: [] });
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng, 'u1'), null);
  assert.equal(calls.google, 1, 'one Google call, not two');
});

test('Google gave a street but no area and ours has no road: Google\'s street leads, with the next area found', async () => {
  fakes.google = () => ok(googleBody([comp('Razak Balogun Street', 'route')]));
  assert.equal(await nameForSpot(SPOT.lat, SPOT.lng), 'Razak Balogun Street, Aguda');
  // Ours has a road: ours still leads.
  fakes.road = () => ok({ code: 'Ok', waypoints: [{ name: 'Adeniran Ogunsanya Street', distance: 10 }] });
  assert.equal(await nameForSpot(6.52, 3.38), 'Adeniran Ogunsanya Street, Aguda');
});

test('two lookups of the same new square at once make one Google call', async () => {
  fakes.google = () => new Promise((resolve) => setTimeout(() => resolve(ok(STREET)), 80));
  const [a, b] = await Promise.all([nameForSpot(SPOT.lat, SPOT.lng, 'u1'), nameForSpot(SPOT.lat, SPOT.lng, 'u2')]);
  assert.equal(a, 'Razak Balogun Street, Surulere'); assert.equal(b, a);
  assert.equal(calls.google, 1);
});

test('a cap (the day\'s or a rider\'s) is not logged as a failure; a real failure still is', async () => {
  const warns = [];
  console.warn = (...a) => warns.push(a.join(' '));
  const failures = () => warns.filter((w) => w.includes('Google did not name')).length;
  fakes.google = () => new Error('boom');
  await nameForSpot(6.5400, 3.3900, 'rider-c');
  assert.equal(failures(), 1);
  fakes.google = () => ok(STREET);
  process.env.GOOGLE_NAMES_USER_DAILY_MAX = '1';
  await nameForSpot(6.5100, 3.3600, 'rider-a');
  await nameForSpot(6.5200, 3.3700, 'rider-a');
  process.env.GOOGLE_NAMES_DAILY_MAX = '1';
  await nameForSpot(6.5300, 3.3800, 'rider-b');
  assert.equal(failures(), 1, 'the two caps added no warning: ' + warns.join(' | '));
});
