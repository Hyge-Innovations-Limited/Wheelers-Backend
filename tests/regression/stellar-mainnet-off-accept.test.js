// Regression (15 Dec 2026, Stellar mainnet): with STELLAR_MAINNET off (no wallet registered) the app's accept
// behaves as on cf414ac. Every payment string an old app sends books as WALLET or CASH, never XLM; 'stellar' is
// refused before anything is held or published; a refused wallet accept holds nothing.
//   node scripts/run-with-env.cjs node --test --test-force-exit tests/regression/stellar-mainnet-off-accept.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma, driverBidClient } = require('@wheleers/db');
const { handleRideMessage } = require('../../apps/api-gateway/dist/websocket/handlers/ride.handler.js');
const { mainnetWallet, setMainnetWallet } = require('../../apps/api-gateway/dist/stellar-mainnet/registry.js');

const seeded = { users: [], drivers: [], rides: [] };
const published = [];
const publisher = {
  publishRideEvent: async (e) => { published.push(e); },
  publishWalletEvent: async () => undefined,
  publishNotificationEvent: async () => undefined,
};
const memoryRedis = () => {
  const map = new Map();
  return {
    setIfNotExists: async (k, v) => (map.has(k) ? false : (map.set(k, v), true)),
    get: async (k) => map.get(k) ?? null,
    set: async (k, v) => { map.set(k, v); },
    del: async (k) => { map.delete(k); },
  };
};
async function person(role, balanceNgn) {
  const user = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role, name: `${role} off` } });
  seeded.users.push(user.id);
  if (balanceNgn != null) await prisma.wallet.create({ data: { userId: user.id, balanceNgn } });
  return user;
}
async function scene(balance) {
  const rider = await person('RIDER', balance);
  const du = await person('DRIVER');
  const driver = await prisma.driver.create({ data: { userId: du.id, status: 'ONLINE', lastSeenAt: new Date(), vehicleModel: 'Camry', vehiclePlate: 'KJA482XY' } });
  seeded.drivers.push(driver.id);
  const ride = await prisma.ride.create({ data: { riderId: rider.id, status: 'MATCHING', pickupLat: 6.6018, pickupLng: 3.3515, pickupAddress: 'A, Ikeja', destLat: 6.4969, destLng: 3.3556, destAddress: 'B, Surulere', fareEstimateNgn: 5000, riderOfferNgn: 5000 } });
  seeded.rides.push(ride.id);
  await driverBidClient.record({ rideId: ride.id, driverId: driver.id, driverUserId: du.id, riderId: rider.id, etaSeconds: 300, amountNgn: 5000 });
  return { rider, du, driver, ride };
}
const accept = (s, paymentMethod, extra = {}) => handleRideMessage('ride:accept_offer',
  { rideId: s.ride.id, driverId: s.driver.id, driverUserId: s.du.id, agreedFareNgn: 5000, ...(paymentMethod === undefined ? {} : { paymentMethod }), ...extra },
  { userId: s.rider.id, role: 'RIDER' }, publisher, {}, memoryRedis());

test.after(async () => {
  await prisma.rideHold.deleteMany({ where: { rideId: { in: seeded.rides } } });
  await prisma.driverBid.deleteMany({ where: { rideId: { in: seeded.rides } } });
  await prisma.ride.deleteMany({ where: { id: { in: seeded.rides } } });
  await prisma.wallet.deleteMany({ where: { userId: { in: seeded.users } } });
  await prisma.driver.deleteMany({ where: { id: { in: seeded.drivers } } });
  await prisma.user.deleteMany({ where: { id: { in: seeded.users } } });
  await prisma.$disconnect();
});

test('switch off: no mainnet wallet is registered', () => {
  setMainnetWallet(null);
  assert.equal(mainnetWallet(), null);
});

for (const method of ['wallet_balance', 'WALLET', 'wallet', undefined, 'bogus', 'xlm']) {
  test(`old app sends paymentMethod ${String(method)}: books from the funded wallet as WALLET, never XLM`, async () => {
    const s = await scene(20000);
    const before = published.length;
    const answer = await accept(s, method);
    assert.notEqual(answer.type, 'ride:accept_offer:rejected', JSON.stringify(answer));
    const event = published.slice(before).find((e) => e.rideId === s.ride.id);
    assert.ok(event, 'the accept went out');
    assert.equal(event.paymentMethod, 'WALLET');
    assert.equal(await prisma.rideHold.count({ where: { rideId: s.ride.id } }), 1, 'naira held as before');
  });
}

test('old app sends cash: books as CASH, nothing held', async () => {
  const s = await scene(0);
  const before = published.length;
  const answer = await accept(s, 'cash');
  if (answer.type === 'ride:accept_offer:rejected') {
    assert.equal(answer.payload.reason, 'cash_unavailable'); // the same refusal main gives
  } else {
    assert.equal(published.slice(before).find((e) => e.rideId === s.ride.id).paymentMethod, 'CASH');
  }
  assert.equal(await prisma.rideHold.count({ where: { rideId: s.ride.id } }), 0);
});

test('unfunded wallet is still refused as insufficient_funds and holds nothing', async () => {
  const s = await scene(0);
  const before = published.length;
  const answer = await accept(s, 'wallet_balance');
  assert.equal(answer.payload.reason, 'insufficient_funds');
  assert.equal(published.slice(before).filter((e) => e.rideId === s.ride.id).length, 0);
  assert.equal(await prisma.rideHold.count({ where: { rideId: s.ride.id } }), 0);
});

test("'stellar' with the switch off is refused (stellar_unavailable): nothing held, nothing published, no XLM ride", async () => {
  const s = await scene(20000);
  const before = published.length;
  const answer = await accept(s, 'stellar', { stellarQuoteId: 'x' });
  assert.deepEqual([answer.type, answer.payload.reason], ['ride:accept_offer:rejected', 'stellar_unavailable']);
  assert.equal(published.slice(before).filter((e) => e.rideId === s.ride.id).length, 0);
  assert.equal(await prisma.rideHold.count({ where: { rideId: s.ride.id } }), 0);
});
