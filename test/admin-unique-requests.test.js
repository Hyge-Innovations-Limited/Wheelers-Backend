/**
 * "Unique requests" on admin Rides (Timi, 1 Jan 2027): one rider searching again and again for the same trip is one
 * request, shown by its newest try with how many tries it took.
 *
 *   node scripts/run-with-env.cjs node --test --test-force-exit test/admin-unique-requests.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma, adminMetricsClient } = require('@wheleers/db');

const made = { users: [], rides: [] };
test.after(async () => {
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch(() => {});
  await prisma.$disconnect();
});

async function rider(name) {
  const u = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'RIDER', name } });
  made.users.push(u.id);
  return u;
}
const YABA = { pickupLat: 6.5100, pickupLng: 3.3700, pickupAddress: '12 Herbert Macaulay Way, Yaba' };
const VI = { destLat: 6.4300, destLng: 3.4200, destAddress: 'Adeola Odeku Street, Victoria Island' };
async function ride(riderId, minutesAgo, data = {}) {
  const row = await prisma.ride.create({ data: {
    riderId, ...YABA, ...VI, riderOfferNgn: 6000, status: 'CANCELLED',
    createdAt: new Date(Date.now() - minutesAgo * 60_000), ...data,
  } });
  made.rides.push(row.id);
  return row;
}
const mine = (page, riderId) => page.items.filter((item) => item.riderId === riderId);

test('four tries at the same trip are one request, shown by the newest with its tries', async () => {
  const ada = await rider('Ada Retry');
  await ride(ada.id, 50);
  await ride(ada.id, 40, { pickupLat: 6.5120 }); // ~220 m away: still the same pickup
  await ride(ada.id, 25);
  const last = await ride(ada.id, 10, { status: 'COMPLETED' });

  const page = await adminMetricsClient.listRides({ unique: true, q: ada.id, limit: 100 });
  assert.deepEqual(mine(page, ada.id).map((i) => [i.id, i.tries, i.status]), [[last.id, 4, 'COMPLETED']]);
  assert.equal(page.total, 1);
  assert.equal(page.requests, 4);

  const plain = await adminMetricsClient.listRides({ q: ada.id, limit: 100 });
  assert.equal(mine(plain, ada.id).length, 4, 'without the filter every ride is still a row');
  assert.equal(plain.items[0].tries, undefined);
});

test('a different destination, a far pickup, or a long gap is a new request', async () => {
  const bola = await rider('Bola Many');
  await ride(bola.id, 300);                                                                  // A
  await ride(bola.id, 100);                                                                  // B: 200 min after A
  await ride(bola.id, 90, { destLat: 6.6000, destLng: 3.3500, destAddress: 'Ikeja' });      // C: other destination
  await ride(bola.id, 80, { pickupLat: 6.5300 });                                           // D: pickup ~2.2 km away
  const page = await adminMetricsClient.listRides({ unique: true, q: bola.id, limit: 100 });
  assert.equal(mine(page, bola.id).length, 4);
  assert.ok(mine(page, bola.id).every((i) => i.tries === 1));
});

test('status and search apply to the newest try: Cancelled means requests that ended with no trip', async () => {
  const chi = await rider('Chi Served');
  await ride(chi.id, 30);
  await ride(chi.id, 20, { status: 'COMPLETED' });
  const dayo = await rider('Dayo Unserved');
  await ride(dayo.id, 30);
  const gaveUp = await ride(dayo.id, 20);

  const cancelled = await adminMetricsClient.listRides({ unique: true, status: 'CANCELLED', limit: 100, q: 'Herbert Macaulay' });
  assert.ok(!cancelled.items.some((i) => i.riderId === chi.id), 'served in the end: not an unserved request');
  assert.deepEqual(mine(cancelled, dayo.id).map((i) => [i.id, i.tries]), [[gaveUp.id, 2]]);
});

test('two riders asking for the same trip are two requests, and paging past the end still counts', async () => {
  const e = await rider('Efe One');
  const f = await rider('Femi Two');
  await ride(e.id, 15);
  await ride(f.id, 14);
  const both = await adminMetricsClient.listRides({ unique: true, q: 'Herbert Macaulay', limit: 100 });
  assert.equal(mine(both, e.id).length, 1);
  assert.equal(mine(both, f.id).length, 1);

  const past = await adminMetricsClient.listRides({ unique: true, q: e.id, limit: 25, offset: 50 });
  assert.deepEqual(past.items, []);
  assert.equal(past.total, 1);
  assert.equal(past.hasMore, false);
});

test('a search with % or _ is taken literally', async () => {
  const page = await adminMetricsClient.listRides({ unique: true, q: '%_%', limit: 5 });
  assert.ok(page.items.every((i) => `${i.pickupAddress}${i.destAddress}`.includes('%_%')));
});
