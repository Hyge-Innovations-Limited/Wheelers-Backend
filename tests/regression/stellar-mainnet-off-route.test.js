// Regression (15 Dec 2026): with STELLAR_MAINNET off, an old testnet XLM ride (no mainnet lock) still changes
// route as before; a non-XLM ride is never read for a lock. Needs the StellarMove.priorHashes migration applied.
//   node scripts/run-with-env.cjs node --test --test-force-exit tests/regression/stellar-mainnet-off-route.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma } = require('@wheleers/db');
const { handleRideMessage } = require('../../apps/api-gateway/dist/websocket/handlers/ride.handler.js');
const { setMainnetWallet } = require('../../apps/api-gateway/dist/stellar-mainnet/registry.js');

const publisher = { publishRideEvent: async () => undefined, publishWalletEvent: async () => undefined, publishNotificationEvent: async () => undefined };
const redis = { setIfNotExists: async () => true, get: async () => null, set: async () => undefined, del: async () => undefined, incr: async () => 1, expire: async () => 1 };
const made = { users: [], drivers: [], rides: [] };

async function ride(paymentMethod) {
  const ru = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'RIDER', name: 'r' } });
  const du = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'DRIVER', name: 'd' } });
  const d = await prisma.driver.create({ data: { userId: du.id, status: 'ONLINE', lastSeenAt: new Date(), vehicleModel: 'Camry', vehiclePlate: 'KJA482XY' } });
  const r = await prisma.ride.create({ data: { riderId: ru.id, driverId: d.id, status: 'IN_PROGRESS', paymentMethod, pickupLat: 6.6018, pickupLng: 3.3515, pickupAddress: 'A, Ikeja', destLat: 6.4969, destLng: 3.3556, destAddress: 'B, Surulere', fareEstimateNgn: 5000, riderOfferNgn: 5000 } });
  made.users.push(ru.id, du.id); made.drivers.push(d.id); made.rides.push(r.id);
  return { ru, r };
}
test.after(async () => {
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

for (const method of ['XLM', 'WALLET']) {
  test(`switch off, ${method} ride with no mainnet lock: route change is not refused for its payment`, async () => {
    setMainnetWallet(null);
    const { ru, r } = await ride(method);
    const change = { rideId: r.id, destination: { lat: 6.4281, lng: 3.4219, address: 'Victoria Island' }, stops: [] };
    const out = await handleRideMessage('ride:route:update', change, { userId: ru.id, role: 'RIDER' }, publisher, {}, redis).catch((e) => e);
    assert.ok(!(out instanceof Error) || !/not available for this payment/.test(out.message), String(out && out.message));
  });
}
