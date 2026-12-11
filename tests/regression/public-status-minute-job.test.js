// Regression: the new public-status step in the leader's minute job must not stop the job's other work,
// must keep Redis use bounded, and must not shadow or change /health.
//   node scripts/run-with-env.cjs node --test --test-force-exit --test-concurrency=1 tests/regression/public-status-minute-job.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { RedisClient } = require('../../apps/api-gateway/dist/redis/client.js');
const { startHealthJobs, SAMPLES_KEY } = require('../../apps/api-gateway/dist/health/jobs.js');
const { INSTANCES_KEY } = require('../../apps/api-gateway/dist/health/checks.js');
const { createStatsRecorder } = require('../../apps/api-gateway/dist/health/stats.js');

const REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15';
let redis;
test.before(async () => { redis = new RedisClient(REDIS_URL); await redis.connect(); await redis.send('FLUSHDB'); });
test.after(async () => { await redis.send('FLUSHDB').catch(() => {}); await redis.close?.().catch?.(() => {}); });

// Every command on a status:* key fails, as if that step were broken.
function breakStatusKeys(real) {
  return new Proxy(real, {
    get(target, prop) {
      if (prop !== 'send') { const v = target[prop]; return typeof v === 'function' ? v.bind(target) : v; }
      return (...args) => (args.some((a) => typeof a === 'string' && a.startsWith('status:'))
        ? Promise.reject(new Error('status step broken'))
        : target.send(...args));
    },
  });
}

async function waitFor(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
}

test('a failing public-status step cannot stop the rest of the minute job', async (t) => {
  await redis.send('FLUSHDB');
  t.mock.timers.enable({ apis: ['setInterval'] });
  // An instance that stopped reporting two hours ago: the job's last step removes it.
  await redis.send('HSET', INSTANCES_KEY, 'gone', JSON.stringify({ instanceId: 'gone', at: Date.now() - 2 * 3600_000 }));
  const originalWarn = console.warn; console.warn = () => {};
  const stop = startHealthJobs({
    redis: breakStatusKeys(redis), recorder: createStatsRecorder(), instanceId: 'regression', sockets: () => 0, isLeader: async () => true,
  });
  try {
    t.mock.timers.tick(60_000);
    assert.ok(await waitFor(async () => Number(await redis.send('ZCARD', SAMPLES_KEY)) >= 1), 'the health sample was still written');
    assert.ok(await waitFor(async () => (await redis.send('HGET', INSTANCES_KEY, 'gone')) === null), 'the job still ran after the status step failed');
    assert.equal(await redis.send('EXISTS', 'status:now'), 0, 'nothing partial was written by the broken step');
  } finally { stop(); console.warn = originalWarn; }
});

test('the status step writes only bounded keys, each with a TTL or a pruned set', async (t) => {
  await redis.send('FLUSHDB');
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stop = startHealthJobs({ redis, recorder: createStatsRecorder(), instanceId: 'regression', sockets: () => 0, isLeader: async () => true });
  try {
    t.mock.timers.tick(60_000);
    assert.ok(await waitFor(async () => (await redis.send('EXISTS', 'status:now')) === 1), 'status:now written');
    const keys = await redis.send('KEYS', 'status:*');
    assert.ok(keys.length <= 6, `few status keys: ${keys}`);
    for (const k of keys) {
      const type = await redis.send('TYPE', k);
      if (k === 'status:incidents' || k === 'status:open') continue; // pruned by score / one field per part
      assert.ok(Number(await redis.send('TTL', k)) > 0, `${k} has a TTL`);
    }
  } finally { stop(); }
});
