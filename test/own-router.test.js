// Our own router beside the route a price is made from (ROUTE_COMPARE=on; Timi 10 Dec 2026: TomTom main, ours the
// backup). Off by default: nothing kept. On, every trip TomTom answers is also asked of ours and both are kept
// (RouteCompare), and the quote is exactly what it is without the comparison: same distance, minutes and price, never
// held up, never broken by ours being down or slow. When TomTom fails and ours made the price, nothing is compared.
// TomTom faked, our router a stand-in; against the local Postgres.
//
//   node scripts/run-with-env.cjs node --test --test-force-exit test/own-router.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { PrismaClient } = require('@prisma/client');
const { configureMapsCache } = require('../apps/api-gateway/dist/maps/shared-cache.js');
const { CachedRoutePlanner } = require('../apps/api-gateway/dist/maps/cached-route-planner.js');
const { ownRoute, lagosHourOfWeek, compareOn } = require('../apps/api-gateway/dist/maps/own-router.js');

const prisma = new PrismaClient();
const realFetch = globalThis.fetch;
const realEnv = { ROUTE_COMPARE: process.env.ROUTE_COMPARE, OSRM_URL: process.env.OSRM_URL, TOMTOM_API_KEY: process.env.TOMTOM_API_KEY, ROUTING_PROVIDER: process.env.ROUTING_PROVIDER };
const started = new Date();
let tomtomCalls = 0;
let tomtomDown = false;
let tomtomDelayMs = 0;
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
    if (url.startsWith('https://api.tomtom.com/routing/')) {
      tomtomCalls += 1;
      if (tomtomDelayMs) await new Promise((r) => setTimeout(r, tomtomDelayMs));
      if (tomtomDown) return new Response('{}', { status: 503 });
      return Response.json({ routes: [{ summary: { lengthInMeters: 10_000, travelTimeInSeconds: 1200, noTrafficTravelTimeInSeconds: 900 }, legs: [{ points: [{ latitude: 6.52, longitude: 3.0 }, { latitude: 6.5158, longitude: 3.3896 }] }] }] });
    }
    return realFetch(input, init);
  };
});
test.beforeEach(() => { process.env.TOMTOM_API_KEY = 'tt-key'; delete process.env.ROUTING_PROVIDER; });
test.afterEach(() => {
  for (const [k, v] of Object.entries(realEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  routerAnswer = { delayMs: 0, status: 200, body: null };
  tomtomDown = false;
  tomtomDelayMs = 0;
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
  delete process.env.ROUTE_COMPARE;
  assert.equal(compareOn(), false);
  process.env.OSRM_URL = `http://127.0.0.1:${router.address().port}`;
  const before = routerCalls;
  await planner.planRoute(trip(11));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(routerCalls, before);
  assert.equal((await rowsFor(11)).length, 0);
});

test('on: the quote is exactly TomTom\'s, and both answers are kept side by side', async () => {
  process.env.OSRM_URL = `http://127.0.0.1:${router.address().port}`;
  delete process.env.ROUTE_COMPARE;
  const plain = quoteOf(await planner.planRoute(trip(21)));
  process.env.ROUTE_COMPARE = 'on';
  const compared = quoteOf(await planner.planRoute(trip(22)));
  assert.deepEqual(compared, plain, 'same distance, minutes and price with the comparison on');
  assert.equal(compared.km, 10);
  await settle(22, 1);
  const [row] = await rowsFor(22);
  assert.ok(row, 'kept');
  assert.equal(row.provider, 'tomtom');
  assert.equal(row.mainKm, 10);
  assert.equal(row.mainSeconds, 1200);
  assert.equal(row.ownKm, 10.45);
  assert.equal(row.ownSeconds, 1501);
  assert.equal(row.ownError, null);
  assert.equal(row.hourOfWeek, lagosHourOfWeek(row.createdAt));
});

test('on: ours down, failing or slow: the quote comes as before, and the miss is kept with why', async () => {
  process.env.ROUTE_COMPARE = 'on';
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

  routerAnswer = { delayMs: 4000, status: 200, body: null };
  const t = Date.now();
  const slow = await planner.planRoute(trip(33));
  assert.ok(Date.now() - t < 1000, 'the quote never waits for ours');
  assert.equal(slow.distanceKm, 10);
  await settle(33, 1);
  await new Promise((r) => setTimeout(r, 3200));
  assert.ok((await rowsFor(33))[0]?.ownError, 'slow: the 3 s limit, kept as a miss');
});

test('our router\'s answer (TomTom failing) is never kept: the next quote asks TomTom again', async () => {
  const { RedisClient } = require('../apps/api-gateway/dist/redis/client.js');
  const redis = new RedisClient(process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15');
  await redis.connect();
  configureMapsCache(redis);
  process.env.OSRM_URL = `http://127.0.0.1:${router.address().port}`;
  const n = 51 + (Date.now() % 40); // a trip no earlier run has left in the cache
  try {
    tomtomDown = true;
    assert.equal((await planner.planRoute(trip(n))).distanceKm, 10.45, 'ours, while TomTom is down');
    tomtomDown = false;
    const before = tomtomCalls;
    assert.equal((await planner.planRoute(trip(n))).distanceKm, 10, 'TomTom back: its answer, not the kept one');
    assert.equal(tomtomCalls, before + 1);
    const again = tomtomCalls;
    await planner.planRoute(trip(n));
    assert.equal(tomtomCalls, again, 'and TomTom\'s answer is kept as before');
  } finally {
    configureMapsCache(null);
    await redis.disconnect();
  }
});

test('TomTom slower than 3 s: the quote goes out on our router; TomTom\'s late answer is kept, so the next quote is TomTom\'s', async () => {
  const { RedisClient } = require('../apps/api-gateway/dist/redis/client.js');
  const redis = new RedisClient(process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15');
  await redis.connect();
  configureMapsCache(redis);
  process.env.OSRM_URL = `http://127.0.0.1:${router.address().port}`;
  const n = 51 + ((Date.now() + 17) % 40);
  try {
    tomtomDelayMs = 3600;
    const started = Date.now();
    const first = await planner.planRoute(trip(n));
    const waited = Date.now() - started;
    assert.equal(first.distanceKm, 10.45, 'our router priced it');
    assert.ok(waited >= 2900 && waited < 3600, `waited ${waited} ms for TomTom, no more than 3 s`);
    await new Promise((r) => setTimeout(r, 1200)); // TomTom answers at 3.6 s and is kept
    tomtomDelayMs = 0;
    const calls = tomtomCalls;
    const second = await planner.planRoute(trip(n));
    assert.equal(second.distanceKm, 10, 'the next quote: TomTom\'s, from the kept answer');
    assert.equal(tomtomCalls, calls, 'TomTom not asked again');
  } finally {
    configureMapsCache(null);
    await redis.disconnect();
  }
});

test('on, and TomTom failing: our router made the price, so nothing is compared with itself', async () => {
  process.env.ROUTE_COMPARE = 'on';
  process.env.OSRM_URL = `http://127.0.0.1:${router.address().port}`;
  tomtomDown = true;
  const q = await planner.planRoute(trip(41));
  assert.equal(q.distanceKm, 10.45, 'our router\'s distance');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await rowsFor(41)).length, 0);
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
