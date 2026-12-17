// Every price up by raisePercent, after every other rule (Timi, 17 Dec 2026: all trips +10%): the minimum fare and
// the outer cap included, with the rider's lowest offer and the drivers' top bid moving with it. 0 changes nothing.
//
//   node scripts/run-with-env.cjs node --test test/pricing-raise.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

delete process.env.PRICING_RECOMMENDED_CUT_PERCENT;
const config = require('@wheleers/config');

// The live settings of 16 Dec 2026 that shape a price (Linc as the guide, held at Linc, the outer cap).
const live = {
  marketFloorOn: true, liftCap: 1, extraNgn: 1400, minOfferGapNgn: 900, marginPercent: 3, marketHigh: 1.28, hourCurveOn: false,
  quiet: { baseNgn: 500, perKmNgn: 301, perMinuteNgn: 28 },
  periodPremiums: { morning: { minNgn: 0, maxNgn: 500 }, afternoon: { minNgn: 0, maxNgn: 500 }, evening: { minNgn: 0, maxNgn: 500 }, night: { minNgn: 0, maxNgn: 500 } },
  lincOn: true, linc: { baseNgn: 766, perKmNgn: 229, perMinuteNgn: 100 }, lincMaxAbovePercent: 12,
  lincAbovePercent: 0, lincBelowPercent: 0, outerCapNgn: 17000, minOfferShare: 0.85, ceilingAboveNgn: 1000,
};
const monday = new Date('2026-10-26T12:00:00.000Z');
const area = (key) => { const a = config.PRICING_AREAS.find((x) => x.key === key); return { lat: a.center[0], lng: a.center[1] }; };
const YABA = { lat: 6.5095, lng: 3.3711 };
const trips = [
  ['at the minimum fare', 1.9, 8, {}],
  ['short', 6, 15, {}],
  ['across town', 15.5, 23, {}],
  ['long', 26.9, 76, {}],
  ['outer area, at the cap', 45, 95, { origin: area('alimosho'), destination: YABA }],
];
// Rounded to the kobo first, as the code does: a plain ceil would turn 3000 × 1.1 (3300.0000000000005) into ₦3,350.
const up50 = (n) => Math.ceil(Math.round(n * 100) / 100 / 50) * 50;
const price = (settings, km, minutes, places) => {
  config.setPricingSettings(settings);
  return config.calculateSuggestedFare(km, { durationSeconds: minutes * 60, at: monday, trafficRatio: 1, ...places });
};
test.after(() => config.setPricingSettings({}));

test('off by default: nothing saved means no raise, and 0 prices exactly as before', () => {
  assert.equal(config.normalizePricingSettings({}).raisePercent, 0);
  assert.equal(config.normalizePricingSettings(live).raisePercent, 0);
  for (const [name, km, minutes, places] of trips) {
    const before = price(live, km, minutes, places);
    const zero = price({ ...live, raisePercent: 0 }, km, minutes, places);
    assert.deepEqual(zero, before, name);
  }
});

test('10%: every trip, the minimum fare and the outer cap included, shows its price +10% (rounded up to ₦50)', () => {
  for (const [name, km, minutes, places] of trips) {
    const before = price(live, km, minutes, places);
    const raised = price({ ...live, raisePercent: 10 }, km, minutes, places);
    assert.equal(raised.suggestedFareNgn, up50(before.suggestedFareNgn * 1.1), name);
    assert.equal(raised.setBy, before.setBy, `${name}: still says which rule set it`);
  }
  assert.equal(price({ ...live, raisePercent: 10 }, 1.9, 8, {}).suggestedFareNgn, 2900, 'the ₦2,600 minimum shows ₦2,900');
  assert.equal(price({ ...live, raisePercent: 10 }, 45, 95, trips[4][3]).suggestedFareNgn, 17_600, 'the ₦16,000 outer cap shows ₦17,600');
});

test('the lowest offer and the top bid move with it, and the lowest offer is never above the price shown', () => {
  for (const [name, km, minutes, places] of trips) {
    const before = price(live, km, minutes, places);
    const raised = price({ ...live, raisePercent: 10 }, km, minutes, places);
    // Within one ₦50 step of the old limit +10% (the price shown was rounded up before the limits were taken).
    assert.ok(Math.abs(raised.minOfferNgn - before.minOfferNgn * 1.1) <= 100, `${name}: lowest ${before.minOfferNgn} → ${raised.minOfferNgn}`);
    assert.ok(Math.abs(raised.maxOfferNgn - before.maxOfferNgn * 1.1) <= 100, `${name}: top bid ${before.maxOfferNgn} → ${raised.maxOfferNgn}`);
    assert.ok(raised.minOfferNgn <= raised.suggestedFareNgn, `${name}: lowest offer not above the price`);
    assert.ok(raised.minOfferNgn > before.minOfferNgn, `${name}: lowest offer rose`);
    assert.ok(raised.maxOfferNgn > before.maxOfferNgn, `${name}: top bid rose`);
  }
});

test('the server\'s own checks on an offer agree with the quote (the same limits from the price shown)', () => {
  config.setPricingSettings({ ...live, raisePercent: 10 });
  for (const [name, km, minutes, places] of trips) {
    const quote = config.calculateSuggestedFare(km, { durationSeconds: minutes * 60, at: monday, trafficRatio: 1, ...places });
    const limits = config.offerLimitsNgn(quote.suggestedFareNgn);
    assert.equal(limits.minOfferNgn, quote.minOfferNgn, name);
    assert.equal(limits.maxOfferNgn, quote.maxOfferNgn, name);
    assert.equal(config.validateRiderOffer(quote.minOfferNgn, quote.suggestedFareNgn).valid, true, `${name}: the lowest offer shown is accepted`);
    assert.equal(config.validateRiderOffer(quote.minOfferNgn - 50, quote.suggestedFareNgn).valid, false, `${name}: ₦50 under it is not`);
  }
});

test('a saved raise is kept through a save and a reload, and an odd value is held to 0–50', () => {
  const kept = config.normalizePricingSettings(config.normalizePricingSettings({ ...live, raisePercent: 10 }));
  assert.equal(kept.raisePercent, 10);
  assert.equal(config.normalizePricingSettings({ raisePercent: 80 }).raisePercent, 50);
  assert.equal(config.normalizePricingSettings({ raisePercent: -5 }).raisePercent, 0);
  assert.equal(config.normalizePricingSettings({ raisePercent: 'ten' }).raisePercent, 0);
});

test('exact +10%, no floating-point ₦50 extra: ₦3,000 → ₦3,300, ₦6,000 → ₦6,600, ₦12,000 → ₦13,200', () => {
  config.setPricingSettings({ ...live, raisePercent: 10 });
  // offerLimitsNgn and the shown price both go through the same rounding; check it on round prices directly.
  const raiseShown = (n) => {
    // A trip whose price before the raise is exactly n: find one by distance, then compare.
    for (let km = 1; km <= 60; km += 0.1) {
      config.setPricingSettings(live);
      const before = config.calculateSuggestedFare(km, { durationSeconds: km * 150, at: monday, trafficRatio: 1 });
      if (before.suggestedFareNgn !== n) continue;
      config.setPricingSettings({ ...live, raisePercent: 10 });
      return config.calculateSuggestedFare(km, { durationSeconds: km * 150, at: monday, trafficRatio: 1 }).suggestedFareNgn;
    }
    return null;
  };
  for (const [n, want] of [[3000, 3300], [6000, 6600], [12000, 13200]]) {
    const got = raiseShown(n);
    assert.notEqual(got, null, `a trip priced ₦${n} before the raise is in the grid`);
    assert.equal(got, want, `₦${n} → ₦${want}`);
  }
  // The arithmetic itself, on every ₦50 price from ₦2,600 to ₦30,000: never more than 10% + one ₦50 step, never a
  // step more than the exact figure needs.
  for (let n = 2600; n <= 30000; n += 50) {
    const exact = n * 11 / 10; // integer arithmetic: no floating-point error
    assert.equal(up50(n * 1.1), Math.ceil(exact / 50) * 50, `₦${n}`);
  }
});
