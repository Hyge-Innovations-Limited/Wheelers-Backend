// The database pool's settings (packages/db/src/prisma.ts). A connection is kept an hour, not Prisma's five
// minutes: a new connection has run nothing yet, so every read's first run on it is slow (Timi, 6 Dec 2026).
//
//   node --test test/db-pool-url.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildDatasourceUrl, CONNECTION_LIFETIME_SECONDS } = require('../packages/db/dist/index.js');

const DB = 'postgresql://user:pw@localhost:5432/wheelers';

test('a plain URL gets the pool size, the wait and the hour', () => {
  assert.equal(CONNECTION_LIFETIME_SECONDS, 3600);
  assert.equal(buildDatasourceUrl(DB), `${DB}?connection_limit=20&pool_timeout=30&max_idle_connection_lifetime=3600`);
  assert.equal(buildDatasourceUrl(`${DB}?schema=public`), `${DB}?schema=public&connection_limit=20&pool_timeout=30&max_idle_connection_lifetime=3600`);
});

test('what the URL sets itself is left alone', () => {
  // Its own pool size: as before, nothing about the pool is added; the hour still is.
  assert.equal(buildDatasourceUrl(`${DB}?connection_limit=5`), `${DB}?connection_limit=5&max_idle_connection_lifetime=3600`);
  // Its own lifetime wins.
  assert.equal(buildDatasourceUrl(`${DB}?max_idle_connection_lifetime=120`), `${DB}?max_idle_connection_lifetime=120&connection_limit=20&pool_timeout=30`);
  assert.equal(buildDatasourceUrl(`${DB}?connection_limit=5&max_idle_connection_lifetime=0`), `${DB}?connection_limit=5&max_idle_connection_lifetime=0`);
});

test('no URL, no setting', () => {
  assert.equal(buildDatasourceUrl(''), undefined);
});
