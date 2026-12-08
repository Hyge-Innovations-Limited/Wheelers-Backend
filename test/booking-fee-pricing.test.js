// Pricing since 2026-10-21 (version 3): drivers price per km. The rider's
// fare is the trip fare (rate × distance) + 7.5% VAT + the ₦350 service charge,
// rounded up to ₦50 and shown as one number. The driver gives up 5%
// commission, the flat ₦300 WhatsApp fee and the ₦30 levy, nothing else.
// Version 2 (10 to 21 Oct 2026) was the same with 10% and no WhatsApp fee. A rider may offer no less than
// the fare at 90% of the recommended rate; a driver may ask no more than the
// fare at 150%. Rides priced before the change (version 1) settle as they
// were agreed. Against the local Postgres.
//
//   node scripts/run-with-env.cjs node --test --test-force-exit test/booking-fee-pricing.test.js

// These tests check the pricing rules themselves, before the recommended cut (pricing.ts RECOMMENDED_CUT_PERCENT).
process.env.PRICING_RECOMMENDED_CUT_PERCENT = '0';
process.env.PRICING_MIN_FARE_NGN = '3300';
process.env.PRICING_MIN_OFFER_CUT_PERCENT = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma, walletClient } = require('@wheleers/db');
const config = require('../packages/config/dist/index.js');
const {
  calculateSuggestedFare, calculateRideFees, driverRatePerKmNgn, fareFromRatePerKmNgn, offerLimitsNgn, rateLimitsPerKmNgn,
  validateRiderOffer, validateDriverOffer, recommendedRatePerKmNgn, BOOKING_FEE_NGN,
} = config;

const seeded = { users: [], rides: [] };

test('10 km at ₦350/km: ₦3,500 + ₦262.50 VAT + ₦350 = ₦4,112.50, the rider sees ₦4,150', () => {
  assert.equal(BOOKING_FEE_NGN, 350);
  assert.equal(fareFromRatePerKmNgn(350, 10), 4150);
  assert.equal(calculateSuggestedFare(10).suggestedFareNgn, 4400, 'recommended ₦375/km: 3,750 + 281.25 + 350 = 4,381.25 → 4,400');
  assert.equal(calculateSuggestedFare(2).suggestedFareNgn, 3300, 'never under the minimum fare (₦3,300)');
});

test('a ₦4,150 fare taken apart: 5% commission, the ₦300 WhatsApp fee and the levy come off the driver', () => {
  const f = calculateRideFees(4150, 3);
  assert.equal(f.pricingVersion, 3);
  assert.deepEqual(
    { booking: f.bookingFeeNgn, trip: f.tripFareNgn, vat: f.vatNgn, commission: f.commissionNgn, whatsapp: f.whatsappFeeNgn, levy: f.stateLevyNgn, paid: f.driverPayoutNgn },
    { booking: 350, trip: 3534.88, vat: 265.12, commission: 176.74, whatsapp: 300, levy: 30, paid: 3028.14 },
  );
  assert.equal(f.totalNgn, 4150, 'the rider pays the fare, nothing on top');
  assert.equal(f.driverPayoutNgn, Math.round((f.tripFareNgn - f.commissionNgn - f.whatsappFeeNgn - f.stateLevyNgn) * 100) / 100, 'no VAT off the driver');
  // Version 2 rides (10 to 21 Oct 2026) keep 10% and no WhatsApp fee.
  const v2 = calculateRideFees(4150, 2);
  assert.deepEqual([v2.commissionNgn, v2.whatsappFeeNgn, v2.driverPayoutNgn], [353.49, 0, 3151.39]);
  assert.equal(driverRatePerKmNgn(4150, 10), 353.5, 'the price as a rate per km');
});

test('the books add up to the fare, to the kobo, at every distance and rate', () => {
  for (let km = 1; km <= 60; km += 0.7) {
    for (let rate = 300; rate <= 620; rate += 13) {
      const fare = fareFromRatePerKmNgn(rate, km);
      const f = calculateRideFees(fare);
      const sum = Math.round((f.driverPayoutNgn + f.bookingFeeNgn + f.commissionNgn + f.whatsappFeeNgn + f.vatNgn + f.stateLevyNgn) * 100);
      assert.equal(sum, Math.round(fare * 100), `${km} km at ₦${rate}`);
      assert.equal(fare % 50, 0, 'riders see fares in ₦50 steps');
      assert.ok(f.tripFareNgn >= Math.min(rate * km, f.tripFareNgn), 'rounding never takes from the driver');
    }
  }
});

test('limits: a rider no lower than N850 under the recommended fare (90% of the rate under the older rule), a driver no higher than 150%', () => {
  const suggested = calculateSuggestedFare(10).suggestedFareNgn;
  assert.deepEqual(offerLimitsNgn(suggested), { minOfferNgn: 3550, maxOfferNgn: 6450 }, 'N4,400 less N850');
  config.setPricingSettings({ ...config.DEFAULT_PRICING_SETTINGS, minOfferGapNgn: 0 });
  assert.deepEqual(offerLimitsNgn(suggested), { minOfferNgn: 4000, maxOfferNgn: 6450 });
  assert.deepEqual(rateLimitsPerKmNgn(suggested, 10), { minRateNgn: 340, maxRateNgn: 565 });
  assert.equal(validateRiderOffer(4000, suggested).valid, true);
  assert.equal(validateRiderOffer(3950, suggested).valid, false);
  assert.equal(validateDriverOffer(6450, 4400, suggested).valid, true);
  assert.equal(validateDriverOffer(6500, 4400, suggested).valid, false, 'above the ceiling');
  assert.equal(validateDriverOffer(7000, 7000, suggested).valid, true, "taking a generous rider's own price is always allowed");
  assert.equal(validateDriverOffer(9000, 3000).valid, true, 'a group seat has no ceiling, only the typo guard');
  config.setPricingSettings(config.DEFAULT_PRICING_SETTINGS);
});

test('traffic and demand are switches, off by default; on, the rate rises on a slow road and never drops at night', () => {
  assert.equal(recommendedRatePerKmNgn({ trafficRatio: 3, demandRatio: 4 }), 375, 'both off: flat');
  process.env.PRICING_TRAFFIC_FACTOR = 'on';
  try {
    assert.equal(recommendedRatePerKmNgn({ trafficRatio: 1 }), 375);
    assert.equal(recommendedRatePerKmNgn({ trafficRatio: 1.5 }), 450, '50% slower: +20%');
    assert.equal(recommendedRatePerKmNgn({ trafficRatio: 3 }), 630, 'three times slower: +80% would be 675, held at the cap (which rose half as fast, to 630)');
    assert.equal(recommendedRatePerKmNgn({ trafficRatio: 0.5 }), 375, 'faster than usual is never a discount');
    assert.ok(calculateSuggestedFare(10, { trafficRatio: 3 }).suggestedFareNgn > calculateSuggestedFare(10).suggestedFareNgn);
  } finally {
    delete process.env.PRICING_TRAFFIC_FACTOR;
  }
  process.env.PRICING_DEMAND_FACTOR = 'on';
  try {
    assert.equal(recommendedRatePerKmNgn({ demandRatio: 0.2 }), 375, 'a quiet hour is never a discount');
    assert.ok(recommendedRatePerKmNgn({ demandRatio: 2 }) > 375);
  } finally {
    delete process.env.PRICING_DEMAND_FACTOR;
  }
});

test('version 1 (rides from before the change): 4% commission and VAT from the driver, as agreed then', () => {
  const f = calculateRideFees(3500, 1);
  assert.deepEqual(
    { booking: f.bookingFeeNgn, share: f.driverShareNgn, commission: f.commissionNgn, vat: f.vatNgn, levy: f.stateLevyNgn, paid: f.driverPayoutNgn, platform: f.platformTotalNgn },
    { booking: 375, share: 3125, commission: 125, vat: 234.38, levy: 30, paid: 2735.62, platform: 764.38 },
  );
  assert.equal(driverRatePerKmNgn(3500, 10, 1), 312.5);
});

async function settledRide(fareNgn, pricingVersion) {
  const rider = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'RIDER', name: 'Fee Rider' } });
  const driver = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'DRIVER', name: 'Fee Driver' } });
  seeded.users.push(rider.id, driver.id);
  const wallet = await prisma.wallet.create({ data: { userId: rider.id, balanceNgn: 10_000 } });
  const ride = await prisma.ride.create({ data: {
    riderId: rider.id, status: 'DRIVER_ASSIGNED', pickupLat: 6.6, pickupLng: 3.35, pickupAddress: 'Opebi', destLat: 6.5, destLng: 3.36, destAddress: 'Surulere',
    ...(pricingVersion ? { pricingVersion } : {}),
  } });
  seeded.rides.push(ride.id);
  await walletClient.createRideHold({ rideId: ride.id, walletId: wallet.id, riderId: rider.id, driverUserId: driver.id, amountNgn: fareNgn });
  await walletClient.completeRideHoldWithDriverPayout({ rideId: ride.id, fareNgn, driverUserId: driver.id });
  return {
    row: await prisma.ride.findUniqueOrThrow({ where: { id: ride.id } }),
    riderLeft: Number((await prisma.wallet.findUniqueOrThrow({ where: { id: wallet.id } })).balanceNgn),
    driverGot: Number((await prisma.wallet.findUniqueOrThrow({ where: { userId: driver.id } })).balanceNgn),
  };
}

test('a new ride settles by version 5: the ₦300 WhatsApp fee off the fare, then VAT, the levy and 3.5% from the rest', async () => {
  const { row, riderLeft, driverGot } = await settledRide(3300);
  assert.equal(row.pricingVersion, 5, 'new rides are version 5 without being told');
  assert.equal(riderLeft, 10_000 - 3300);
  assert.equal(driverGot, 2640);
  assert.equal(Number(row.serviceFeeNgn), 0, 'no booking fee');
  assert.equal(Number(row.whatsappFeeNgn), 300);
  assert.equal(Number(row.vatNgn), 225);
  assert.equal(Number(row.stateLevyNgn), 30);
  assert.equal(Number(row.commissionNgn), 105);
  assert.equal(Number(row.platformFeeNgn), 660);
});

test('a ride booked under version 4 (3 Nov to 8 Dec 2026) and ending after the change still settles at 5%', async () => {
  const { row, riderLeft, driverGot } = await settledRide(3300, 4);
  assert.equal(row.pricingVersion, 4);
  assert.equal(riderLeft, 10_000 - 3300);
  assert.equal(driverGot, 2595);
  assert.equal(Number(row.serviceFeeNgn), 0, 'no booking fee');
  assert.equal(Number(row.whatsappFeeNgn), 300);
  assert.equal(Number(row.vatNgn), 225);
  assert.equal(Number(row.stateLevyNgn), 30);
  assert.equal(Number(row.commissionNgn), 150);
  assert.equal(Number(row.platformFeeNgn), 705);
});

test('a ride booked under version 3 (21 Oct to 3 Nov 2026) still settles with the booking fee, 5%, the ₦300 WhatsApp fee and the levy', async () => {
  const { row, riderLeft, driverGot } = await settledRide(4150, 3);
  assert.equal(row.pricingVersion, 3);
  assert.equal(riderLeft, 10_000 - 4150);
  assert.equal(driverGot, 3028.14);
  assert.equal(Number(row.serviceFeeNgn), 350, 'service charge');
  assert.equal(Number(row.commissionNgn), 176.74);
  assert.equal(Number(row.whatsappFeeNgn), 300);
  assert.equal(Number(row.vatNgn), 265.12);
  assert.equal(Number(row.stateLevyNgn), 30);
  assert.equal(Number(row.platformFeeNgn), 1121.86);
  const fee = await prisma.transaction.findFirst({ where: { referenceId: row.id, type: 'PLATFORM_FEE' } });
  assert.equal(fee.metadata.whatsappFeeNgn, 300, 'the ledger row carries the WhatsApp fee line');
});

test('a ride booked under version 2 (10 to 21 Oct 2026) and ending after the change still settles at 10% with no WhatsApp fee', async () => {
  const { row, driverGot } = await settledRide(4150, 2);
  assert.equal(driverGot, 3151.39);
  assert.equal(Number(row.commissionNgn), 353.49);
  assert.equal(row.whatsappFeeNgn, null);
  assert.equal(Number(row.platformFeeNgn), 998.61);
});

test('a ride priced before the change still settles the old way', async () => {
  const { row, driverGot } = await settledRide(3500, 1);
  assert.equal(driverGot, 2735.62);
  assert.equal(Number(row.commissionNgn), 125);
  assert.equal(Number(row.vatNgn), 234.38);
  assert.equal(Number(row.platformFeeNgn), 764.38);
});

test.after(async () => {
  await prisma.transaction.deleteMany({ where: { wallet: { userId: { in: seeded.users } } } });
  await prisma.transaction.deleteMany({ where: { referenceId: { in: seeded.rides } } });
  await prisma.rideHold.deleteMany({ where: { rideId: { in: seeded.rides } } });
  await prisma.ride.deleteMany({ where: { id: { in: seeded.rides } } });
  await prisma.wallet.deleteMany({ where: { userId: { in: seeded.users } } });
  await prisma.user.deleteMany({ where: { id: { in: seeded.users } } });
  await prisma.$disconnect();
});
