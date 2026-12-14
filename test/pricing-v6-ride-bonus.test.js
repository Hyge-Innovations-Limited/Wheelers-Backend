// Pricing version 6, the Ride bonus (Timi, 15 Dec 2026), behind DRIVER_RIDE_BONUS=on: 5% commission and the ₦30 levy
// from the trip fare (the fare less ₦300); no VAT, no WhatsApp fee; the ₦300 goes to the driver as the Ride bonus.
// What the rider pays does not move. A ride keeps the version it was stamped with, so the switch never re-splits a
// ride already agreed. Real Postgres for the money paths.
//
//   npm run build && node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/pricing-v6-ride-bonus.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const {
  calculateRideFees, currentPricingVersion, pricingVersionOf, RIDE_BONUS_NGN, tripFareNgn, fareFromRatePerKmNgn,
  driverRatePerKmNgn, CURRENT_PRICING_VERSION,
} = require('../packages/config/dist/index.js');
const { walletClient, rideClient } = require('../packages/db/dist/index.js');

const prisma = new PrismaClient();
const made = { users: [], rides: [], drivers: [] };
const round2 = (n) => Math.round(n * 100) / 100;
const adds = (f) => round2(f.driverPayoutNgn + f.bookingFeeNgn + f.whatsappFeeNgn + f.vatNgn + f.stateLevyNgn + f.commissionNgn);

test.afterEach(() => { delete process.env.DRIVER_RIDE_BONUS; });
test.after(async () => {
  await prisma.rideHold.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.transaction.deleteMany({ where: { OR: [{ wallet: { userId: { in: made.users } } }, { referenceId: { in: made.rides } }] } });
  await prisma.rideStop.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.wallet.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

// ── The split ─────────────────────────────────────────────────────────────

test('a ₦3,300 ride: trip fare 3,000, commission 150, levy 30, no VAT or WhatsApp fee, Ride bonus 300: the driver gets ₦3,120', () => {
  const f = calculateRideFees(3300, 6);
  assert.equal(f.tripFareNgn, 3000);
  assert.equal(f.commissionNgn, 150);
  assert.equal(f.stateLevyNgn, 30);
  assert.equal(f.vatNgn, 0);
  assert.equal(f.whatsappFeeNgn, 0);
  assert.equal(f.bookingFeeNgn, 0);
  assert.equal(f.rideBonusNgn, 300);
  assert.equal(f.driverPayoutNgn, 3120);
  assert.equal(f.platformTotalNgn, 180, 'Wheelers: commission and the levy');
  assert.equal(f.totalNgn, 3300, 'the rider pays the same');
  assert.equal(f.pricingVersion, 6);
});

test('the driver gets fare − 5% of (fare − ₦300) − ₦30 at any fare, and every line adds up to the fare', () => {
  for (const fare of [2600, 3300, 3350, 4150, 5000, 8450, 12800, 47250]) {
    const f = calculateRideFees(fare, 6);
    assert.equal(f.driverPayoutNgn, round2(fare - round2((fare - RIDE_BONUS_NGN) * 0.05) - 30), `payout at ${fare}`);
    assert.equal(adds(f), f.fareNgn, `adds up at ${fare}`);
    assert.equal(f.platformTotalNgn, round2(f.fareNgn - f.driverPayoutNgn));
    assert.ok(f.driverPayoutNgn > calculateRideFees(fare, 5).driverPayoutNgn, `more than version 5 at ${fare}`);
  }
  assert.equal(calculateRideFees(2600, 6).driverPayoutNgn, 2455);
  assert.equal(calculateRideFees(8450, 6).driverPayoutNgn, 8012.5);
});

test('a fare too small to carry the lines never makes the driver pay to work', () => {
  for (const fare of [0, 10, 100, 300, 320]) {
    const f = calculateRideFees(fare, 6);
    assert.ok(f.driverPayoutNgn >= 0, `never below zero at ${fare}`);
    assert.equal(adds(f), round2(fare), `adds up at ${fare}`);
  }
  assert.deepEqual([calculateRideFees(10, 6).driverPayoutNgn, calculateRideFees(10, 6).stateLevyNgn], [0, 10], 'the levy shrinks first');
});

test('the rider\'s price and the driver\'s rate per km are worked the same as version 5', () => {
  for (const fare of [2600, 3300, 8450]) assert.equal(tripFareNgn(fare, 6), tripFareNgn(fare, 5));
  assert.equal(driverRatePerKmNgn(4150, 10, 6), driverRatePerKmNgn(4150, 10, 5));
  assert.equal(fareFromRatePerKmNgn(350, 10), 4150);
});

// ── The switch ────────────────────────────────────────────────────────────

test('switch off: new rides are version 5 and every split is version 5\'s (nothing moves)', () => {
  delete process.env.DRIVER_RIDE_BONUS;
  assert.equal(currentPricingVersion(), 5);
  assert.equal(CURRENT_PRICING_VERSION, 5);
  assert.deepEqual(calculateRideFees(3300), calculateRideFees(3300, 5));
  assert.equal(calculateRideFees(3300).driverPayoutNgn, 2640);
  assert.equal(calculateRideFees(3300, 5).rideBonusNgn, 0);
  process.env.DRIVER_RIDE_BONUS = 'off';
  assert.equal(currentPricingVersion(), 5);
});

test('switch on: new rides are version 6; stored versions read back as they are', () => {
  process.env.DRIVER_RIDE_BONUS = 'on';
  assert.equal(currentPricingVersion(), 6);
  assert.equal(calculateRideFees(3300).driverPayoutNgn, 3120);
  assert.equal(pricingVersionOf(6), 6);
  assert.equal(pricingVersionOf('6'), 6);
  assert.equal(pricingVersionOf(5), 5);
  assert.equal(pricingVersionOf(99), 5, 'an unknown version is never read as the bonus');
  process.env.DRIVER_RIDE_BONUS = ' ON ';
  assert.equal(currentPricingVersion(), 6);
});

test('earlier versions do not move', () => {
  assert.equal(calculateRideFees(3300, 5).driverPayoutNgn, 2640);
  assert.equal(calculateRideFees(3300, 4).driverPayoutNgn, 2595);
  assert.equal(calculateRideFees(3300, 3).driverPayoutNgn, 2276.98);
  assert.equal(calculateRideFees(3300, 3).bookingFeeNgn, 350);
});

// ── Money, on a real database ─────────────────────────────────────────────

async function user(role) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:v6:${id}`, role, name: `V6 ${role}`, phone: '+2348030000066' } });
  made.users.push(id);
  return id;
}
async function driver(balanceNgn = 0) {
  const userId = await user('DRIVER');
  const d = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status: 'ONLINE', lastSeenAt: new Date(), vehicleModel: 'Corolla', vehiclePlate: 'KJA6' } });
  made.drivers.push(d.id);
  await prisma.wallet.create({ data: { userId, balanceNgn } });
  return { id: d.id, userId };
}
async function ride(riderId, extra) {
  const r = await prisma.ride.create({
    data: { riderId, status: 'IN_PROGRESS', pickupLat: 6.6, pickupLng: 3.35, pickupAddress: 'Opebi', destLat: 6.5, destLng: 3.36, destAddress: 'Surulere', fareEstimateNgn: 3300, riderOfferNgn: 3300, agreedFareNgn: 3300, startedAt: new Date(), ...extra },
  });
  made.rides.push(r.id);
  return r;
}
const balanceOf = async (userId) => Number((await prisma.wallet.findUnique({ where: { userId } })).balanceNgn);

test('a version 6 wallet ride: the driver is paid ₦3,120 and the ride and ledger carry the split', async () => {
  const riderId = await user('RIDER');
  const wallet = await prisma.wallet.create({ data: { userId: riderId, balanceNgn: 5000 } });
  const d = await driver(0);
  const r = await ride(riderId, { driverId: d.id, paymentMethod: 'WALLET', pricingVersion: 6 });
  await walletClient.createRideHold({ rideId: r.id, walletId: wallet.id, riderId, driverUserId: d.userId, amountNgn: 3300 });
  await walletClient.completeRideHoldWithDriverPayout({ rideId: r.id, fareNgn: 3300, driverUserId: d.userId });

  assert.equal(await balanceOf(d.userId), 3120);
  assert.equal(await balanceOf(riderId), 1700, 'the rider pays the same ₦3,300');
  const saved = await prisma.ride.findUnique({ where: { id: r.id } });
  assert.deepEqual(
    [Number(saved.platformFeeNgn), Number(saved.commissionNgn), Number(saved.vatNgn), Number(saved.whatsappFeeNgn), Number(saved.serviceFeeNgn), Number(saved.stateLevyNgn)],
    [180, 150, 0, 0, 0, 30],
  );
  const fee = await prisma.transaction.findFirst({ where: { referenceId: r.id, type: 'PLATFORM_FEE', direction: 'CREDIT' } });
  assert.deepEqual([fee.metadata.pricingVersion, fee.metadata.rideBonusNgn, Number(fee.amountNgn)], [6, 300, 180]);
});

test('a version 5 ride ending after the switch is on still settles as version 5', async () => {
  process.env.DRIVER_RIDE_BONUS = 'on';
  const riderId = await user('RIDER');
  const wallet = await prisma.wallet.create({ data: { userId: riderId, balanceNgn: 5000 } });
  const d = await driver(0);
  const r = await ride(riderId, { driverId: d.id, paymentMethod: 'WALLET', pricingVersion: 5 });
  await walletClient.createRideHold({ rideId: r.id, walletId: wallet.id, riderId, driverUserId: d.userId, amountNgn: 3300 });
  await walletClient.completeRideHoldWithDriverPayout({ rideId: r.id, fareNgn: 3300, driverUserId: d.userId });
  assert.equal(await balanceOf(d.userId), 2640);
  assert.equal(await rideClient.pricingVersionOf(r.id), 5);
});

test('a version 6 cash ride: the driver owes ₦180 (commission and levy), not ₦660', async () => {
  const riderId = await user('RIDER');
  const d = await driver(1000);
  const r = await ride(riderId, { driverId: d.id, paymentMethod: 'CASH', pricingVersion: 6 });
  const taken = await walletClient.takeCashRideFees({ rideId: r.id, fareNgn: 3300 });
  assert.equal(taken.applied, true);
  assert.equal(taken.owedNgn, 180);
  assert.equal(taken.driverPayoutNgn, 3120);
  assert.equal(await balanceOf(d.userId), 820);
});

test('rides are stamped with the switch\'s version when they are made', async () => {
  const riderId = await user('RIDER');
  const base = () => ({ id: randomUUID(), riderId, pickupLat: 6.6, pickupLng: 3.35, pickupAddress: 'Opebi', destLat: 6.5, destLng: 3.36, destAddress: 'Surulere', fareEstimateNgn: 3300 });
  delete process.env.DRIVER_RIDE_BONUS;
  const off = await rideClient.create(base());
  made.rides.push(off.id);
  process.env.DRIVER_RIDE_BONUS = 'on';
  const on = await rideClient.create(base());
  made.rides.push(on.id);
  assert.equal((await prisma.ride.findUnique({ where: { id: off.id } })).pricingVersion, 5);
  assert.equal((await prisma.ride.findUnique({ where: { id: on.id } })).pricingVersion, 6);
});
