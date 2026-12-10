// The route backup (Timi, 10 Dec 2026: the backup is TomTom, not Google): when Google fails, TomTom's route is priced
// the same way, so a Google failure no longer means no price. Google answering: TomTom never asked. No TomTom key, or
// TomTom failing too: Google's error as before. Google and TomTom faked.
//
//   npm -w @wheleers/config run build && node --test --test-force-exit test/route-backup.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { GoogleMapsRoutePlanner, calculateSuggestedFare } = require('../packages/config/dist/index.js');

const realFetch = globalThis.fetch;
const realKey = process.env.TOMTOM_API_KEY;
const seen = { google: 0, tomtom: 0, tomtomUrl: '' };
let google = 'ok';
let tomtom = 'ok';

test.before(() => {
  console.warn = () => {};
  globalThis.fetch = async (input) => {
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
      if (tomtom === 'refused') return new Response('{}', { status: 403 });
      const points = Array.from({ length: 900 }, (_, i) => ({ latitude: 6.5095 - i * 0.00007, longitude: 3.3711 + i * 0.00011 }));
      return Response.json({ routes: [{ summary: { lengthInMeters: 17_699, travelTimeInSeconds: 1620, noTrafficTravelTimeInSeconds: 1200 }, legs: [{ points }] }] });
    }
    throw new Error(`unexpected ${url}`);
  };
});
test.afterEach(() => { google = 'ok'; tomtom = 'ok'; if (realKey === undefined) delete process.env.TOMTOM_API_KEY; else process.env.TOMTOM_API_KEY = realKey; });
test.after(() => { globalThis.fetch = realFetch; });

const planner = new GoogleMapsRoutePlanner('https://routes.googleapis.com/', 'google-key');
const trip = { origin: { lat: 6.5095, lng: 3.3711 }, destination: { lat: 6.4478, lng: 3.4723 } };

test('Google answers: its route, TomTom never asked', async () => {
  process.env.TOMTOM_API_KEY = 'tt-key';
  const before = seen.tomtom;
  const r = await planner.planRoute(trip);
  assert.equal(r.distanceKm, 12);
  assert.equal(r.provider, undefined);
  assert.equal(seen.tomtom, before);
});

test('Google down or refusing: TomTom\'s route, priced exactly as Google\'s would be for the same distance and minutes', async () => {
  process.env.TOMTOM_API_KEY = 'tt-key';
  for (const how of ['down', 'refused']) {
    google = how;
    const r = await planner.planRoute(trip);
    assert.equal(r.provider, 'tomtom', how);
    assert.equal(r.distanceKm, 17.699);
    assert.equal(r.durationSeconds, 1620);
    const same = calculateSuggestedFare(17.699, { durationSeconds: 1620, origin: trip.origin, destination: trip.destination });
    assert.equal(r.suggestedFareNgn, same.suggestedFareNgn);
    assert.equal(r.minOfferNgn, same.minOfferNgn);
    assert.ok(r.geometry.coordinates.length <= 301 && r.geometry.coordinates.length >= 2, 'a few hundred points draw the line');
    assert.deepEqual(r.geometry.coordinates.at(-1), { lat: 6.5095 - 899 * 0.00007, lng: 3.3711 + 899 * 0.00011 }, 'the line ends where the route ends');
    assert.ok(r.geometry.bounds.northEast.lat >= r.geometry.bounds.southWest.lat);
  }
  assert.match(seen.tomtomUrl, /calculateRoute\/6\.5095,3\.3711:6\.4478,3\.4723\/json\?key=tt-key/);
  assert.match(seen.tomtomUrl, /travelMode=car/);
});

test('no TomTom key, or TomTom refusing too: Google\'s error, as before the backup', async () => {
  google = 'refused';
  delete process.env.TOMTOM_API_KEY;
  await assert.rejects(planner.planRoute(trip), /Google Maps route request failed with status 403/);
  process.env.TOMTOM_API_KEY = 'tt-key';
  tomtom = 'refused';
  await assert.rejects(planner.planRoute(trip), /Google Maps route request failed with status 403/);
});

test('with stops: every point goes to TomTom in order', async () => {
  process.env.TOMTOM_API_KEY = 'tt-key';
  google = 'down';
  await planner.planRoute({ ...trip, stops: [{ lat: 6.5, lng: 3.4 }] });
  assert.match(seen.tomtomUrl, /calculateRoute\/6\.5095,3\.3711:6\.5,3\.4:6\.4478,3\.4723\/json/);
});
