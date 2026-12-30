/**
 * REPRO: ride:cancel refuses a COMPLETED ride (tripHasStarted) but not a DISPUTED one. DISPUTED is a finished trip
 * that was started and paid for; a cancel would reach rideClient.cancel (unguarded update) and the wallet refund path.
 * Expected: DISPUTED counts as "trip started / over", like COMPLETED. Fails today.
 *
 * Run: npm run build && set +H && node scripts/run-with-env.cjs node --test --test-force-exit --test-concurrency=1 test/repro/cancel-disputed-ride.repro.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { tripHasStarted } = require('../../apps/api-gateway/dist/rides/trip-started.js');

const redis = { get: async () => null };

test('COMPLETED is refused (control, passes)', async () => {
  assert.equal(await tripHasStarted(redis, { id: 'r1', status: 'COMPLETED' }), true);
});

test('DISPUTED ride is refused a cancel like COMPLETED', async () => {
  assert.equal(await tripHasStarted(redis, { id: 'r2', status: 'DISPUTED' }), true);
});
