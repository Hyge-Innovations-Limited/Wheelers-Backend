// Our own router beside Google (ROUTING_PROVIDER=shadow, Timi 10 Dec 2026: our infra, not Google Maps). Off by default:
// ours is never asked. In shadow, every trip Google answers is also asked of ours and both are kept (RouteCompare),
// and the quote is exactly what it is without the shadow: same distance, minutes and price, never held up, never
// broken by ours being down or slow. Google faked, our router a stand-in; against the local Postgres.
//
//   node scripts/run-with-env.cjs node --test --test-force-exit test/own-router.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { PrismaClient } = require('@prisma/client');
const { configureMapsCache } = require('../apps/api-gateway/dist/maps/shared-cache.js');
const { CachedRoutePlanner } = require('../apps/api-gateway/dist/maps/cached-route-planner.js');
const { compareWithOwnRouter, ownRoute, lagosHourOfWeek, routingMode } = require('../apps/api-gateway/dist/maps/own-router.js');

const prisma = new PrismaClient();
const realFetch = globalThis.fetch;
const realEnv = { ROUTING_PROVIDER: process.env.ROUTING_PROVIDER, OSRM_URL: process.env.OSRM_URL };
const started = new Date();
let googleCalls = 0;
let router; let routerCalls = 0; let routerAnswer = { delayMs: 0, status: 200, body: null };

test.before(async () => {
  console.warn = () => {};
  configureMapsCache(null);
  router = http.createServer((req, res) => {
    routerCalls += 1;
    setTimeout(() => {
      res.writeHead(routerAnswer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(routerAnswer.body ?? { code: 'Ok', routes: [{ distance: 10_450.4, duration: 1500.6 }] }));
    }, routerAnswer.delayMs);
  });
  await new Promise((resolve) => router.listen(0, '127.0.0.1', resolve));
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    if (url.includes('computeRoutes')) {
      googleCalls += 1;
      return Response.json({ routes: [{ distanceMeters: 10_000, duration: '1200s', polyline: { encodedPolyline: '_p~iF~ps|U_ulLnnqC' } }] });
    }
    return realFetch(input, init);
  };
});
test.afterEach(() => {
  for (const [k, v] of Object.entries(realEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  routerAnswer = { delayMs: 0, status: 200, body: null };
});
test.after(async () => {
  globalThis.fetch = realFetch;
  router.closeAllConnections(); router.close();
  await prisma.routeCompare.deleteMany({ where: { createdAt: { gte: started }, originLng: { gte: 3.0001, lte: 3.0099 } } });
  await prisma.$disconnect();
});

const planner = new CachedRoutePlanner('https://routes.googleapis.com/', 'test-key');
// A different made-up trip per test (origin longitude 3.00xx), so rows are found and removed by it.
const trip = (n) => ({ origin: { lat: 6.5244, lng: 3.0 + n / 10_000 }, destination: { lat: 6.5158, lng: 3.3896 } });
const rowsFor = (n) => prisma.routeCompare.findMany({ where: { createdAt: { gte: started }, originLng: 3.0 + n / 10_000 } });
const settle = async (n, want) => { for (let i = 0; i < 50; i++) { if ((await rowsFor(n)).length >= want) return; await new Promise((r) => setTimeout(r, 40)); } };
const quoteOf = (q) => ({ km: q.distanceKm, s: q.durationSeconds, fare: q.suggestedFareNgn, min: q.minOfferNgn });

test('off by default: ours is never asked and nothing is kept', async () => {
  delete process.env.ROUTING_PROVIDER;
  assert.equal(routingMode(), 'google');
  process.env.OSRM_URL = `http://127.0.0.1:${router.address().port}`;
  const before = routerCalls;
  await planner.planRoute(trip(11));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(routerCalls, before);
  assert.equal((await rowsFor(11)).length, 0);
});

test('shadow: the quote is exactly Google\'s, and both answers are kept side by side', async () => {
  process.env.OSRM_URL = `http://127.0.0.1:${router.address().port}`;
  delete process.env.ROUTING_PROVIDER;
  const plain = quoteOf(await planner.planRoute(trip(21)));
  process.env.ROUTING_PROVIDER = 'shadow';
  const shadowed = quoteOf(await planner.planRoute(trip(22)));
  assert.deepEqual(shadowed, plain, 'same distance, minutes and price with the shadow on');
  assert.equal(shadowed.km, 10);
  await settle(22, 1);
  const [row] = await rowsFor(22);
  assert.ok(row, 'kept');
  assert.equal(row.googleKm, 10);
  assert.equal(row.googleSeconds, 1200);
  assert.equal(row.ownKm, 10.45);
  assert.equal(row.ownSeconds, 1501);
  assert.equal(row.ownError, null);
  assert.equal(row.hourOfWeek, lagosHourOfWeek(row.createdAt));
});

test('shadow: ours down, failing or slow: the quote comes as before, and the miss is kept with why', async () => {
  process.env.ROUTING_PROVIDER = 'shadow';
  process.env.OSRM_URL = 'http://127.0.0.1:9'; // nothing listens
  const down = await planner.planRoute(trip(31));
  assert.equal(down.distanceKm, 10);
  await settle(31, 1);
  assert.ok((await rowsFor(31))[0].ownError, 'down: kept with the reason');

  process.env.OSRM_URL = `http://127.0.0.1:${router.address().port}`;
  routerAnswer = { delayMs: 0, status: 400, body: { code: 'NoRoute' } };
  await planner.planRoute(trip(32));
  await settle(32, 1);
  assert.match((await rowsFor(32))[0].ownError, /NoRoute/);

  routerAnswer = { delayMs: 3000, status: 200, body: null };
  const t = Date.now();
  const slow = await planner.planRoute(trip(33));
  assert.ok(Date.now() - t < 1000, 'the quote never waits for ours');
  assert.equal(slow.distanceKm, 10);
  await settle(33, 1);
  assert.ok((await rowsFor(33))[0].ownError, 'slow: the 2 s limit, kept as a miss');
});

test('lagosHourOfWeek: Monday 00:00 Lagos is 0, Sunday 23:00 is 167', () => {
  assert.equal(lagosHourOfWeek(new Date('2026-12-06T23:00:00Z')), 0); // Monday 00:00 in Lagos (UTC+1)
  assert.equal(lagosHourOfWeek(new Date('2026-12-13T22:00:00Z')), 167); // Sunday 23:00 in Lagos
  assert.equal(lagosHourOfWeek(new Date('2026-12-10T07:30:00Z')), 3 * 24 + 8); // Thursday 08:30 in Lagos
});

test('ownRoute against the stand-in: points in, kilometres and seconds out', async () => {
  process.env.OSRM_URL = `http://127.0.0.1:${router.address().port}`;
  assert.deepEqual(await ownRoute([{ lat: 6.5, lng: 3.37 }, { lat: 6.45, lng: 3.47 }]), { distanceKm: 10.45, durationSeconds: 1501 });
});
