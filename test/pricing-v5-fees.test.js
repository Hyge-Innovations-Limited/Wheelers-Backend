// Pricing version 5 (8 Dec 2026; Timi: "7.5% VAT and 3.5% for us"): as version 4, with 3.5% commission from the
// driver in place of 5%. The ₦300 WhatsApp fee comes off the fare; VAT 7.5%, the ₦30 levy and the commission come
// out of what is left. What the rider pays does not move. Rides agreed before it settle as they were agreed.
process.env.PRICING_RECOMMENDED_CUT_PERCENT = '0';
process.env.PRICING_MIN_FARE_NGN = '3300';
process.env.PRICING_MIN_OFFER_CUT_PERCENT = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateRideFees, CURRENT_PRICING_VERSION, COMMISSION_RATE, pricingVersionOf, tripFareNgn, fareFromRatePerKmNgn, driverRatePerKmNgn } = require('../packages/config/dist/index.js');

const adds = (f) => Math.round((f.driverPayoutNgn + f.bookingFeeNgn + f.whatsappFeeNgn + f.vatNgn + f.stateLevyNgn + f.commissionNgn) * 100) / 100;

test('a ₦3,300 ride: 3,000 after the WhatsApp fee, then VAT 225, levy 30, commission 105: the driver gets ₦2,640', () => {
  const f = calculateRideFees(3300, 5);
  assert.equal(f.bookingFeeNgn, 0);
  assert.equal(f.whatsappFeeNgn, 300);
  assert.equal(f.tripFareNgn, 3000);
  assert.equal(f.vatNgn, 225);
  assert.equal(f.stateLevyNgn, 30);
  assert.equal(f.commissionNgn, 105);
  assert.equal(f.driverPayoutNgn, 2640);
  assert.equal(f.platformTotalNgn, 660);
  assert.equal(f.totalNgn, 3300);
  assert.equal(f.pricingVersion, 5);
});

test('a ₦10,000 ride: the driver gets ₦8,603, Wheelers ₦300 + ₦339.50', () => {
  const f = calculateRideFees(10000, 5);
  assert.equal(f.tripFareNgn, 9700);
  assert.equal(f.vatNgn, 727.5);
  assert.equal(f.commissionNgn, 339.5);
  assert.equal(f.driverPayoutNgn, 8603);
});

test('new rides are version 5, and a fare with no version named settles by it', () => {
  assert.equal(CURRENT_PRICING_VERSION, 5);
  assert.equal(COMMISSION_RATE, 0.035);
  assert.equal(pricingVersionOf(5), 5);
  assert.equal(pricingVersionOf('5'), 5);
  assert.deepEqual(calculateRideFees(3300), calculateRideFees(3300, 5));
});

test('rides agreed before it settle exactly as they were agreed: versions 1 to 4 do not move', () => {
  assert.equal(pricingVersionOf(4), 4);
  assert.equal(pricingVersionOf('4'), 4);
  const v4 = calculateRideFees(3300, 4);
  assert.equal(v4.commissionNgn, 150, 'version 4 is still 5%');
  assert.equal(v4.driverPayoutNgn, 2595);
  assert.equal(v4.pricingVersion, 4);
  assert.equal(calculateRideFees(10000, 4).driverPayoutNgn, 8457.5);
  assert.equal(calculateRideFees(3300, 3).driverPayoutNgn, 2276.98, 'version 3 unchanged');
  assert.equal(calculateRideFees(3300, 3).bookingFeeNgn, 350);
  const v2 = calculateRideFees(3300, 2);
  assert.equal(v2.commissionNgn, Math.round(v2.tripFareNgn * 0.1 * 100) / 100, 'version 2 is still 10%');
  const v1 = calculateRideFees(3300, 1);
  assert.equal(v1.commissionNgn, Math.round(v1.tripFareNgn * 0.04 * 100) / 100, 'version 1 is still 4%');
  // A ride stored with no version was priced before versions were kept: the version 2 rules.
  assert.equal(pricingVersionOf(null), 2);
});

test('only the commission line differs from version 4, at any fare, and the driver gets exactly that much more', () => {
  for (const fare of [3300, 3350, 4150, 5025.5, 12800, 47250]) {
    const four = calculateRideFees(fare, 4);
    const five = calculateRideFees(fare, 5);
    for (const key of ['fareNgn', 'totalNgn', 'bookingFeeNgn', 'whatsappFeeNgn', 'tripFareNgn', 'vatNgn', 'stateLevyNgn']) {
      assert.equal(five[key], four[key], `${key} at ${fare}`);
    }
    assert.equal(five.commissionNgn, Math.round(five.tripFareNgn * 0.035 * 100) / 100, `3.5% at ${fare}`);
    const more = Math.round((five.driverPayoutNgn - four.driverPayoutNgn) * 100) / 100;
    assert.equal(more, Math.round((four.commissionNgn - five.commissionNgn) * 100) / 100, `the driver's gain is the commission's fall at ${fare}`);
  }
});

test('every line adds up to what the rider paid, at any fare', () => {
  for (const fare of [3300, 3350, 4150, 5025.5, 12800, 47250]) {
    const f = calculateRideFees(fare, 5);
    assert.equal(adds(f), f.fareNgn, `fare ${fare}`);
    assert.equal(f.platformTotalNgn, Math.round((f.fareNgn - f.driverPayoutNgn) * 100) / 100);
  }
});

test('a fare settled too small never makes the driver pay to work', () => {
  for (const fare of [0, 100, 300, 320, 400]) {
    const f = calculateRideFees(fare, 5);
    assert.ok(f.driverPayoutNgn >= 0, `fare ${fare}`);
    assert.equal(adds(f), f.fareNgn, `fare ${fare} still adds up`);
  }
});

test('what the rider pays is built exactly as before: the rate per km and the fare it makes do not move', () => {
  assert.equal(tripFareNgn(3300), tripFareNgn(3300, 4));
  assert.equal(tripFareNgn(4150, 5), tripFareNgn(4150, 4));
  assert.equal(fareFromRatePerKmNgn(350, 10), 4150);
  assert.equal(driverRatePerKmNgn(4150, 10, 5), driverRatePerKmNgn(4150, 10, 4));
});
