// Where a price's route comes from (Timi, 10 Dec 2026: Google refused us; TomTom main, our own router the backup,
// Google out). Default: TomTom, then ours (OSRM), never Google; priced the same way whoever answered. With
// ROUTING_PROVIDER=google (the way back): Google, then TomTom. Google, TomTom and our router all faked.
//
//   npm -w @wheleers/config run build && node --test --test-force-exit test/route-backup.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { GoogleMapsRoutePlanner, calculateSuggestedFare, routeProvider } = require('../packages/config/dist/index.js');

const realFetch = globalThis.fetch;
const realEnv = { TOMTOM_API_KEY: process.env.TOMTOM_API_KEY, ROUTING_PROVIDER: process.env.ROUTING_PROVIDER, OSRM_URL: process.env.OSRM_URL };
const seen = { google: 0, tomtom: 0, own: 0, tomtomUrl: '', ownUrl: '' };
let google = 'ok';
let tomtom = 'ok';
let own = 'ok';
let router;

test.before(async () => {
  console.warn = () => {};
  // Our router, stood in for: an OSRM answer with a line (Google's polyline encoding, which OSRM uses too).
  router = http.createServer((req, res) => {
    seen.own += 1;
    seen.ownUrl = req.url;
    if (own === 'refused') { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"code":"NoRoute"}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'Ok', routes: [{ distance: 18_120.4, duration: 1250.4, geometry: '_p~iF~ps|U_ulLnnqC' }] }));
  });
  await new Promise((resolve) => router.listen(0, '127.0.0.1', resolve));
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof URL ? input.href : input);
    if (url.includes('computeRoutes')) {
      seen.google += 1;
      if (google === 'down') throw new TypeError('fetch failed');
      if (google === 'refused') return new Response('{"error":{"status":"PERMISSION_DENIED"}}', { status: 403, headers: { 'content-type': 'application/json' } });
      return Response.json({ routes: [{ distanceMeters: 12_000, duration: '1500s', polyline: { encodedPolyline: '_p~iF~ps|U_ulLnnqC' } }] });
    }
    if (url.startsWith('https://api.tomtom.com/routing/')) {
      seen.tomtom += 1;
      seen.tomtomUrl = url;
      if (tomtom === 'down') throw new TypeError('fetch failed');
      if (tomtom === 'refused') return new Response('{}', { status: 403 });
      const points = Array.from({ length: 900 }, (_, i) => ({ latitude: 6.5095 - i * 0.00007, longitude: 3.3711 + i * 0.00011 }));
      return Response.json({ routes: [{ summary: { lengthInMeters: 17_699, travelTimeInSeconds: 1620, noTrafficTravelTimeInSeconds: 1200 }, legs: [{ points }] }] });
    }
    return realFetch(input, init);
  };
});
test.beforeEach(() => {
  process.env.TOMTOM_API_KEY = 'tt-key';
  process.env.OSRM_URL = `http://127.0.0.1:${router.address().port}`;
  delete process.env.ROUTING_PROVIDER;
});
test.afterEach(() => {
  google = 'ok'; tomtom = 'ok'; own = 'ok';
  for (const [k, v] of Object.entries(realEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});
test.after(() => { globalThis.fetch = realFetch; router.closeAllConnections(); router.close(); });

const planner = new GoogleMapsRoutePlanner('https://routes.googleapis.com/', 'google-key');
const trip = { origin: { lat: 6.5095, lng: 3.3711 }, destination: { lat: 6.4478, lng: 3.4723 } };
const priced = (km, s) => calculateSuggestedFare(km, { durationSeconds: s, origin: trip.origin, destination: trip.destination });

test('default: TomTom, priced as any route would be; Google and our router never asked', async () => {
  assert.equal(routeProvider(), 'tomtom');
  const before = { ...seen };
  const r = await planner.planRoute(trip);
  assert.equal(r.provider, 'tomtom');
  assert.equal(r.distanceKm, 17.699);
  assert.equal(r.durationSeconds, 1620);
  assert.equal(r.suggestedFareNgn, priced(17.699, 1620).suggestedFareNgn);
  assert.equal(r.minOfferNgn, priced(17.699, 1620).minOfferNgn);
  assert.ok(r.geometry.coordinates.length <= 301 && r.geometry.coordinates.length >= 2, 'a few hundred points draw the line');
  assert.deepEqual(r.geometry.coordinates.at(-1), { lat: 6.5095 - 899 * 0.00007, lng: 3.3711 + 899 * 0.00011 }, 'the line ends where the route ends');
  assert.equal(seen.google, before.google, 'Google never asked');
  assert.equal(seen.own, before.own, 'our router never asked while TomTom answers');
  assert.match(seen.tomtomUrl, /calculateRoute\/6\.5095,3\.3711:6\.4478,3\.4723\/json\?key=tt-key/);
});

test('TomTom down, refusing or with no key: our own router, priced the same way; Google never asked', async () => {
  const before = seen.google;
  for (const how of ['down', 'refused', 'no key']) {
    if (how === 'no key') { delete process.env.TOMTOM_API_KEY; tomtom = 'ok'; } else tomtom = how;
    const r = await planner.planRoute(trip);
    assert.equal(r.provider, 'own', how);
    assert.equal(r.distanceKm, 18.12);
    assert.equal(r.durationSeconds, 1250);
    assert.equal(r.suggestedFareNgn, priced(18.12, 1250).suggestedFareNgn);
    assert.ok(r.geometry.coordinates.length >= 2, 'the line from our router');
  }
  assert.match(seen.ownUrl, /^\/route\/v1\/driving\/3\.371100,6\.509500;3\.472300,6\.447800\?overview=simplified&geometries=polyline/);
  assert.equal(seen.google, before, 'Google never asked');
});

test('TomTom and our router both failing: an error saying both, never a made-up price', async () => {
  tomtom = 'refused';
  own = 'refused';
  await assert.rejects(planner.planRoute(trip), /No route: TomTom .* and our own router .* both failed/);
  process.env.OSRM_URL = 'http://127.0.0.1:9';
  await assert.rejects(planner.planRoute(trip), /both failed/);
});

test('with stops: every point goes to TomTom, and to our router, in order', async () => {
  await planner.planRoute({ ...trip, stops: [{ lat: 6.5, lng: 3.4 }] });
  assert.match(seen.tomtomUrl, /calculateRoute\/6\.5095,3\.3711:6\.5,3\.4:6\.4478,3\.4723\/json/);
  tomtom = 'down';
  await planner.planRoute({ ...trip, stops: [{ lat: 6.5, lng: 3.4 }] });
  assert.match(seen.ownUrl, /driving\/3\.371100,6\.509500;3\.400000,6\.500000;3\.472300,6\.447800\?/);
});

test('ROUTING_PROVIDER=google (the way back): Google, then TomTom when Google fails; Google\'s error when both fail', async () => {
  process.env.ROUTING_PROVIDER = 'google';
  assert.equal(routeProvider(), 'google');
  const g = await planner.planRoute(trip);
  assert.equal(g.provider, undefined);
  assert.equal(g.distanceKm, 12);
  google = 'refused';
  assert.equal((await planner.planRoute(trip)).provider, 'tomtom');
  tomtom = 'refused';
  await assert.rejects(planner.planRoute(trip), /Google Maps route request failed with status 403/);
  delete process.env.TOMTOM_API_KEY;
  await assert.rejects(planner.planRoute(trip), /Google Maps route request failed with status 403/);
});

test('TomTom\'s line comes as Google\'s encoding (precision 5), decoded the same way', async () => {
  const realStub = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof URL ? input.href : input);
    if (url.startsWith('https://api.tomtom.com/routing/')) {
      assert.match(url, /routeRepresentation=encodedPolyline/);
      return Response.json({ routes: [{ summary: { lengthInMeters: 5000, travelTimeInSeconds: 600 }, legs: [{ encodedPolyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@', encodedPolylinePrecision: 5 }] }] });
    }
    return realStub(input, init);
  };
  try {
    const r = await planner.planRoute(trip);
    assert.deepEqual(r.geometry.coordinates, [{ lat: 38.5, lng: -120.2 }, { lat: 40.7, lng: -120.95 }, { lat: 43.252, lng: -126.453 }]);
  } finally { globalThis.fetch = realStub; }
});

test('TOMTOM_MINUTES_FIX: off by default; on, TomTom minutes read like Google by part of the Lagos day; distance and the traffic ratio untouched', async () => {
  const { tomtomMinutesFactor, TOMTOM_MINUTES_FIX } = require('../packages/config/dist/index.js');
  const realFix = process.env.TOMTOM_MINUTES_FIX;
  try {
    delete process.env.TOMTOM_MINUTES_FIX;
    assert.equal(tomtomMinutesFactor(new Date('2026-12-10T08:00:00Z')), 1, 'off: as TomTom gives them');
    process.env.TOMTOM_MINUTES_FIX = 'on';
    // Lagos is UTC+1: 06:00 UTC is 07:00 in Lagos.
    assert.equal(tomtomMinutesFactor(new Date('2026-12-10T06:00:00Z')), TOMTOM_MINUTES_FIX.morning);
    assert.equal(tomtomMinutesFactor(new Date('2026-12-10T13:00:00Z')), TOMTOM_MINUTES_FIX.afternoon);
    assert.equal(tomtomMinutesFactor(new Date('2026-12-10T16:00:00Z')), TOMTOM_MINUTES_FIX.evening, '17:00 Lagos');
    assert.equal(tomtomMinutesFactor(new Date('2026-12-10T21:00:00Z')), TOMTOM_MINUTES_FIX.night, '22:00 Lagos');
    assert.equal(tomtomMinutesFactor(new Date('2026-12-10T03:00:00Z')), TOMTOM_MINUTES_FIX.night, '04:00 Lagos');
    assert.deepEqual(TOMTOM_MINUTES_FIX, { morning: 1.15, afternoon: 1.15, evening: 1.11, night: 1.13 });
    const r = await planner.planRoute(trip);
    assert.equal(r.provider, 'tomtom');
    assert.equal(r.distanceKm, 17.699, 'distance untouched');
    assert.equal(r.durationSeconds, Math.round(1620 * tomtomMinutesFactor()), 'minutes multiplied by the part of the day now');
    process.env.TOMTOM_MINUTES_FIX = 'off';
    assert.equal((await planner.planRoute(trip)).durationSeconds, 1620, 'off again: as TomTom gives them');
  } finally {
    if (realFix === undefined) delete process.env.TOMTOM_MINUTES_FIX; else process.env.TOMTOM_MINUTES_FIX = realFix;
  }
});
