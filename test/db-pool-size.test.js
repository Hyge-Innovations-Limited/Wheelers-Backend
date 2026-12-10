// A process's own database pool (DB_POOL_SIZE, set in ecosystem.config.cjs: places-service needs 2, not 10), so the
// services together stay inside what Postgres accepts (~97; scripts/check-env.mjs counts it). Without it, nothing changes.
//
//   npm -w @wheleers/db run build && node --test test/db-pool-size.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildDatasourceUrl } = require('../packages/db/dist/index.js');

const real = process.env.DB_POOL_SIZE;
test.afterEach(() => { if (real === undefined) delete process.env.DB_POOL_SIZE; else process.env.DB_POOL_SIZE = real; });

test('no DB_POOL_SIZE: the URL\'s own pool size is kept, as before', () => {
  delete process.env.DB_POOL_SIZE;
  assert.equal(buildDatasourceUrl('postgresql://u:p@h:5432/db?connection_limit=10'), 'postgresql://u:p@h:5432/db?connection_limit=10&max_idle_connection_lifetime=3600');
  assert.equal(buildDatasourceUrl('postgresql://u:p@h:5432/db'), 'postgresql://u:p@h:5432/db?connection_limit=20&pool_timeout=30&max_idle_connection_lifetime=3600');
});

test('DB_POOL_SIZE=2: that process gets a pool of 2, whatever the URL says', () => {
  process.env.DB_POOL_SIZE = '2';
  assert.equal(buildDatasourceUrl('postgresql://u:p@h:5432/db?connection_limit=10&pool_timeout=30'), 'postgresql://u:p@h:5432/db?connection_limit=2&pool_timeout=30&max_idle_connection_lifetime=3600');
  assert.equal(buildDatasourceUrl('postgresql://u:p@h:5432/db?sslmode=disable&connection_limit=10'), 'postgresql://u:p@h:5432/db?sslmode=disable&connection_limit=2&max_idle_connection_lifetime=3600');
  assert.match(buildDatasourceUrl('postgresql://u:p@h:5432/db'), /\?connection_limit=2&max_idle_connection_lifetime=3600$/);
});

test('a DB_POOL_SIZE that is not a positive number is ignored', () => {
  for (const bad of ['', '0', '-3', 'two']) {
    process.env.DB_POOL_SIZE = bad;
    assert.equal(buildDatasourceUrl('postgresql://u:p@h:5432/db?connection_limit=10'), 'postgresql://u:p@h:5432/db?connection_limit=10&max_idle_connection_lifetime=3600', bad);
  }
});

test('the services together fit what Postgres accepts at a pool of 10: places-service counts as its own 2', () => {
  const apps = require('../ecosystem.config.cjs').apps.filter((a) => a.name !== 'watchdog');
  const own = apps.map((a) => Number.parseInt(a.env?.DB_POOL_SIZE ?? '', 10)).filter((n) => n > 0);
  assert.deepEqual(own, [2]);
  assert.equal(apps.find((a) => a.name === 'places-service').env.DB_POOL_SIZE, '2');
  assert.ok((apps.length - own.length) * 10 + own.reduce((a, b) => a + b, 0) <= 97);
});
