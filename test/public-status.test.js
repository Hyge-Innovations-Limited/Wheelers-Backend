/**
 * The public status page (GET /status, wheelersng.com/status; Timi, 11 Dec 2026): five parts named for
 * riders and drivers, a bar a day for 90 days, incidents, never an inside name or number.
 * Redis is in memory here (no database needed).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const ps = require('../apps/api-gateway/dist/health/public-status.js');
const route = require('../apps/api-gateway/dist/http/public-status.route.js');

const MIN = 60_000;

function fakeRedis() {
  const kv = new Map();
  const hashes = new Map();
  const zsets = new Map();
  const h = (k) => { if (!hashes.has(k)) hashes.set(k, new Map()); return hashes.get(k); };
  const z = (k) => { if (!zsets.has(k)) zsets.set(k, []); return zsets.get(k); };
  const bound = (v) => (v === '+inf' ? Infinity : v === '-inf' ? -Infinity : Number(v));
  return {
    kv, hashes, zsets,
    async send(cmd, ...a) {
      switch (cmd) {
        case 'GET': return kv.get(a[0]) ?? null;
        case 'SET': if (a.includes('NX') && kv.has(a[0])) return null; kv.set(a[0], String(a[1])); return 'OK';
        case 'EXPIRE': return 1;
        case 'HINCRBY': { const m = h(a[0]); m.set(a[1], String(Number(m.get(a[1]) ?? 0) + Number(a[2]))); return Number(m.get(a[1])); }
        case 'HSET': h(a[0]).set(a[1], String(a[2])); return 1;
        case 'HGET': return h(a[0]).get(a[1]) ?? null;
        case 'HDEL': return h(a[0]).delete(a[1]) ? 1 : 0;
        case 'HGETALL': return [...h(a[0]).entries()].flat();
        case 'ZADD': z(a[0]).push([Number(a[1]), a[2]]); z(a[0]).sort((x, y) => x[0] - y[0]); return 1;
        case 'ZRANGEBYSCORE': return z(a[0]).filter(([s]) => s >= bound(a[1]) && s <= bound(a[2])).map(([, v]) => v);
        case 'ZREMRANGEBYSCORE': { const list = z(a[0]); const keep = list.filter(([s]) => !(s >= bound(a[1]) && s <= bound(a[2]))); zsets.set(a[0], keep); return list.length - keep.length; }
        case 'EVAL': { const k = a[2]; const n = Number(kv.get(k) ?? 0) + 1; kv.set(k, String(n)); return n; }
        default: throw new Error(`fake redis: ${cmd}`);
      }
    },
  };
}

const check = (key, status, core = true) => ({ key, label: key, status, latencyMs: 5, detail: 'x', core });
const healthy = [check('postgres', 'up'), check('redis', 'up'), check('gateway', 'up'), check('kafka', 'down', false), check('stellar', 'down', false)];
const all = (status) => Object.fromEntries(ps.PARTS.map((p) => [p.key, status]));
// Noon in Lagos, so a run of minutes stays on one day.
const NOON = Date.UTC(2026, 11, 11, 11, 0, 0);

async function minutes(redis, from, count, statuses) {
  for (let i = 0; i < count; i++) await ps.recordPublicMinute(redis, statuses, from + i * MIN);
  return from + count * MIN;
}

test('the parts: the core checks for all; the ride service for booking and both apps; Kafka and Stellar never', () => {
  assert.deepEqual(ps.partStatuses(healthy, 'up'), all('up'), 'Kafka and Stellar down change nothing public');
  assert.deepEqual(ps.partStatuses([...healthy.slice(0, 2), check('gateway', 'down')], 'up'), all('down'));
  assert.deepEqual(ps.partStatuses([check('postgres', 'degraded'), check('redis', 'up'), check('gateway', 'up')], 'up'), all('degraded'));
  assert.deepEqual(ps.partStatuses(healthy, 'down'), { booking: 'down', 'rider-app': 'down', 'driver-app': 'down', payments: 'up', maps: 'up' });
  assert.deepEqual(ps.partStatuses(healthy, null), all('up'), 'no ride service here: not counted');
});

test('the ride service: never seen is not counted, seen lately is up, gone quiet is down', async () => {
  const redis = fakeRedis();
  await redis.send('ZADD', 'health:vitals', String(NOON - MIN), JSON.stringify({ at: NOON - MIN, svc: 'api-gateway', id: 'b' }));
  assert.equal(await ps.rideServiceState(redis, NOON), null, 'never seen');
  await redis.send('ZADD', 'health:vitals', String(NOON - MIN), JSON.stringify({ at: NOON - MIN, svc: 'ride-service', id: 'a' }));
  assert.equal(await ps.rideServiceState(redis, NOON), 'up');
  assert.equal(await ps.rideServiceState(redis, NOON + 10 * MIN), 'down', 'seen before, quiet 10 minutes');
});

test('a day: 5 down minutes is down, any down or 15 slow is slow, nothing recorded is no data', () => {
  assert.equal(ps.dayStatus(0, 0, 0), 'none');
  assert.equal(ps.dayStatus(1400, 0, 0), 'up');
  assert.equal(ps.dayStatus(1400, 14, 0), 'up');
  assert.equal(ps.dayStatus(1400, 15, 0), 'degraded');
  assert.equal(ps.dayStatus(1400, 0, 1), 'degraded');
  assert.equal(ps.dayStatus(1400, 0, 5), 'down');
});

test('an outage of the ride service: one incident for booking and both apps, the day and uptime follow', async () => {
  const redis = fakeRedis();
  let at = await minutes(redis, NOON, 30, all('up'));
  at = await minutes(redis, at, 6, ps.partStatuses(healthy, 'down'));
  at = await minutes(redis, at, 4, all('up'));
  const s = await ps.buildPublicStatus(redis, at);
  assert.equal(s.overall, 'up');
  assert.equal(s.incidents.length, 1);
  assert.deepEqual(s.incidents[0].parts, ['Booking on WhatsApp', 'Rider app', 'Driver app']);
  assert.equal(s.incidents[0].status, 'down');
  assert.equal(s.incidents[0].minutes, 6);
  const booking = s.parts.find((p) => p.key === 'booking');
  const payments = s.parts.find((p) => p.key === 'payments');
  assert.equal(booking.days.length, 90);
  assert.equal(booking.days[89].status, 'down');
  assert.equal(booking.days[0].status, 'none', 'before records: no data, never "up"');
  assert.equal(booking.uptimePct, 85, '34 of 40 minutes');
  assert.equal(payments.uptimePct, 100);
  assert.equal(payments.days[89].status, 'up');
});

test('slow for a minute or two is not news; slow for 5 minutes is shown; an ongoing one has no end', async () => {
  const redis = fakeRedis();
  let at = await minutes(redis, NOON, 2, all('degraded'));
  at = await minutes(redis, at, 3, all('up'));
  assert.equal((await ps.buildPublicStatus(redis, at)).incidents.length, 0);
  at = await minutes(redis, at, 6, all('degraded'));
  at = await minutes(redis, at, 1, all('up'));
  const shown = (await ps.buildPublicStatus(redis, at)).incidents;
  assert.equal(shown.length, 1);
  assert.equal(shown[0].parts.length, 5, 'the same span across all five parts is one incident');
  assert.equal(shown[0].status, 'degraded');
  // Unshown blips are not even kept.
  assert.equal(redis.zsets.get('status:incidents').length, 5, 'the 6-minute one per part; the 2-minute one not stored');
  // One slow minute going on now: not news either.
  at = await minutes(redis, at, 1, all('degraded'));
  assert.equal((await ps.buildPublicStatus(redis, at - MIN)).incidents.length, 1, 'only the old one');
  at = await minutes(redis, at, 2, all('up'));
  at = await minutes(redis, at + 17_000, 2, ps.partStatuses([check('postgres', 'down')], 'up'));
  const now = await ps.buildPublicStatus(redis, at - MIN);
  assert.equal(now.overall, 'down');
  assert.equal(now.incidents[0].to, null, 'ongoing');
  assert.equal(now.incidents[0].from % MIN, 0, 'times to the minute');
});

test('one count a clock minute, even with two leaders around a hand-over', async () => {
  const redis = fakeRedis();
  await ps.recordPublicMinute(redis, all('up'), NOON);
  await ps.recordPublicMinute(redis, all('down'), NOON + 20_000);
  const s = await ps.buildPublicStatus(redis, NOON + 30_000);
  assert.equal(s.parts[0].uptimePct, 100, 'the second in the same minute is not counted');
});

test('the gateway stopped for 30 minutes: those minutes are down for every part', async () => {
  const redis = fakeRedis();
  let at = await minutes(redis, NOON, 10, all('up'));
  at = await minutes(redis, at + 30 * MIN, 1, all('up'));
  const s = await ps.buildPublicStatus(redis, at);
  assert.equal(s.incidents.length, 1);
  assert.equal(s.incidents[0].parts.length, 5);
  assert.equal(s.incidents[0].status, 'down');
  assert.ok(s.incidents[0].minutes >= 30);
  assert.ok(s.parts.every((p) => p.uptimePct < 30), 'about 11 of 41 minutes up');
  // A restart (under 5 minutes) is not an outage.
  const r2 = fakeRedis();
  let b = await minutes(r2, NOON, 5, all('up'));
  b = await minutes(r2, b + 2 * MIN, 1, all('up'));
  assert.equal((await ps.buildPublicStatus(r2, b)).incidents.length, 0);
});

test('nothing recorded lately: unknown, never "all working"', async () => {
  const redis = fakeRedis();
  await minutes(redis, NOON, 3, all('up'));
  const s = await ps.buildPublicStatus(redis, NOON + 20 * MIN);
  assert.equal(s.overall, 'unknown');
  assert.ok(s.parts.every((p) => p.status === 'unknown'));
});

test('GET /status: never an inside name or number; cached; no per-address limit; GET and HEAD only; Redis failing keeps the last good answer', async () => {
  const redis = fakeRedis();
  await minutes(redis, Date.now() - 3 * MIN, 3, ps.partStatuses([check('postgres', 'down'), check('redis', 'up'), check('gateway', 'up'), check('kafka', 'down', false)], 'down'));
  route.forgetPublicStatus();
  const server = http.createServer(async (rq, rs) => {
    const url = new URL(rq.url, 'http://x');
    if (await route.handlePublicStatusRoute(rq, rs, { redis }, url)) return;
    rs.statusCode = 404; rs.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const first = await fetch(`${base}/status`);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('cache-control'), 'public, max-age=30');
    const body = await first.json();
    const text = JSON.stringify(body);
    assert.doesNotMatch(text, /postgres|redis|kafka|stellar|gateway|ride-service|latency|detail|\bms\b|database|instance/i, 'no inside names');
    assert.deepEqual(Object.keys(body).sort(), ['generatedAt', 'incidents', 'overall', 'parts']);
    assert.deepEqual(Object.keys(body.parts[0]).sort(), ['days', 'key', 'name', 'status', 'uptimePct']);
    assert.equal(body.overall, 'down');
    // Cached: a minute recorded now is not seen for 30 seconds.
    await ps.recordPublicMinute(redis, all('up'));
    assert.equal((await (await fetch(`${base}/status`)).json()).generatedAt, body.generatedAt);
    assert.equal((await fetch(`${base}/status`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${base}/status`, { method: 'HEAD' })).status, 200, 'uptime monitors');
    // The website's server shares its address with many: never refused for asking often, and no key per address.
    let last;
    for (let i = 0; i < 80; i++) last = await fetch(`${base}/status`, { headers: { 'x-forwarded-for': `10.0.0.${i}` } });
    assert.equal(last.status, 200);
    assert.ok(![...redis.kv.keys()].some((k) => k.startsWith('status:ip:')), 'nothing written per address');
    // Redis fails when the 30 seconds are up: the last good answer stays (never "no data, no incidents").
    route.forgetPublicStatus();
    const good = await (await fetch(`${base}/status`)).json();
    const send = redis.send;
    redis.send = async () => { throw new Error('redis down'); };
    const realNow = Date.now;
    Date.now = () => realNow() + 31_000;
    try {
      const during = await fetch(`${base}/status`);
      assert.equal(during.status, 200);
      assert.deepEqual(await during.json(), good);
    } finally { Date.now = realNow; redis.send = send; }
    // Nothing ever built and Redis down: 503, said plainly.
    route.forgetPublicStatus();
    redis.send = async () => { throw new Error('redis down'); };
    try {
      assert.equal((await fetch(`${base}/status`)).status, 503);
    } finally { redis.send = send; }
  } finally {
    server.close();
  }
});
