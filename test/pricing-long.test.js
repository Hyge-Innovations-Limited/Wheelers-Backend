// Long trips up (Timi, 22 Dec 2026: 10.8 km trips were cheap, +25% from 10 km up): the full share from longRaiseKm,
// fading in from longRaiseStartKm (none: it starts at once), with the short raise, before the all-trips raise.
// 0 changes nothing.
//
//   node scripts/run-with-env.cjs node --test test/pricing-long.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

delete process.env.PRICING_RECOMMENDED_CUT_PERCENT;
const config = require('@wheleers/config');

// The live settings of 16 Dec 2026 that shape a price (as in pricing-short.test.js), with the live +10% and short +35%.
const live = {
  marketFloorOn: true, liftCap: 1, extraNgn: 1400, minOfferGapNgn: 900, marginPercent: 3, marketHigh: 1.28, hourCurveOn: false,
  quiet: { baseNgn: 500, perKmNgn: 301, perMinuteNgn: 28 },
  periodPremiums: { morning: { minNgn: 0, maxNgn: 500 }, afternoon: { minNgn: 0, maxNgn: 500 }, evening: { minNgn: 0, maxNgn: 500 }, night: { minNgn: 0, maxNgn: 500 } },
  lincOn: true, linc: { baseNgn: 766, perKmNgn: 229, perMinuteNgn: 100 }, lincMaxAbovePercent: 12,
  lincAbovePercent: 0, lincBelowPercent: 0, outerCapNgn: 17000, minOfferShare: 0.85, ceilingAboveNgn: 1000, raisePercent: 10,
  shortRaisePercent: 35, shortRaiseKm: 8, shortRaiseEndKm: 14,
};
const long25 = { ...live, longRaisePercent: 25, longRaiseKm: 10, longRaiseStartKm: 10 };
const faded = { ...long25, longRaiseStartKm: 8 };
const monday = new Date('2026-10-26T12:00:00.000Z');
const area = (key) => { const a = config.PRICING_AREAS.find((x) => x.key === key); return { lat: a.center[0], lng: a.center[1] }; };
const YABA = { lat: 6.5095, lng: 3.3711 };
const minutesFor = (km) => Math.round(km * 2.5 + 4);
const price = (settings, km, places = {}) => {
  config.setPricingSettings(settings);
  return config.calculateSuggestedFare(km, { durationSeconds: minutesFor(km) * 60, at: monday, trafficRatio: 1, ...places });
};
const up50 = (n) => Math.ceil(Math.round(n * 100) / 100 / 50) * 50;
test.after(() => config.setPricingSettings({}));

test('off by default: nothing saved means no long raise, and 0 prices exactly as before', () => {
  const d = config.normalizePricingSettings({});
  assert.deepEqual([d.longRaisePercent, d.longRaiseKm, d.longRaiseStartKm], [0, 10, 10]);
  for (const km of [1.2, 6, 9.9, 10, 10.8, 15.5, 30]) {
    assert.deepEqual(price({ ...live, longRaisePercent: 0 }, km), price(live, km), `${km} km`);
  }
});

test('the factor: nothing under 10 km, the full 25% from 10 km; faded, a straight line from 8 km', () => {
  const s = config.normalizePricingSettings(long25);
  assert.equal(config.longRaiseFactor(9.99, s), 1);
  assert.equal(config.longRaiseFactor(10, s), 1.25);
  assert.equal(config.longRaiseFactor(40, s), 1.25);
  assert.equal(config.longRaiseFactor(Number.NaN, s), 1);
  const f = config.normalizePricingSettings(faded);
  assert.equal(config.longRaiseFactor(8, f), 1);
  assert.ok(Math.abs(config.longRaiseFactor(9, f) - 1.125) < 1e-9);
  assert.equal(config.longRaiseFactor(10, f), 1.25);
});

test('+25% from 10 km: 10 km and up show 25% more on top of today (short raise and +10% kept); under 10 km untouched', () => {
  for (const km of [1.2, 5, 8, 9.9]) assert.deepEqual(price(long25, km), price(live, km), `${km} km`);
  for (const km of [10, 10.8, 12, 15.5, 20]) {
    const before = price({ ...live, raisePercent: 0 }, km);
    const short = config.shortRaiseFactor(km, config.normalizePricingSettings(live));
    // The price before both raises is the 6%-cut price; short × long × 1.1, then one rounding up to ₦50.
    const base = price({ ...live, raisePercent: 0, shortRaisePercent: 0 }, km).suggestedFareNgn;
    const after = price(long25, km);
    assert.equal(after.suggestedFareNgn, up50(Math.round(base * short * 1.25 * 100) / 100 * 1.1), `${km} km (before ${before.suggestedFareNgn})`);
    assert.ok(after.suggestedFareNgn > price(live, km).suggestedFareNgn * 1.2, `${km} km: about 25% up`);
  }
});

// Where the short raise fades out (8 → 14 km) the old price is nearly flat, and a ₦50 rounding dip there grows to ₦100
// with 25% on top (the live server already shows ₦100 at 13.4 → 13.5 km). Never more than that.
test('a longer trip never shows more than ₦100 less than a shorter one, walking every 100 m to 30 km, step or faded', () => {
  for (const s of [long25, faded]) {
    for (let km = 0.5; km < 30; km = Math.round((km + 0.1) * 10) / 10) {
      const next = Math.round((km + 0.1) * 10) / 10;
      const dropAfter = price(s, km).suggestedFareNgn - price(s, next).suggestedFareNgn;
      const dropBefore = price(live, km).suggestedFareNgn - price(live, next).suggestedFareNgn;
      assert.ok(dropAfter <= Math.max(100, dropBefore), `${km} → ${next} km drops ₦${dropAfter} (start ${s.longRaiseStartKm})`);
    }
  }
});

test('the server\'s own checks on an offer agree with the quote, and the lowest offer is never above the price', () => {
  for (const km of [10, 10.8, 15.5, 25]) {
    const quote = price(long25, km);
    const limits = config.offerLimitsNgn(quote.suggestedFareNgn);
    assert.equal(limits.minOfferNgn, quote.minOfferNgn, `${km} km`);
    assert.equal(limits.maxOfferNgn, quote.maxOfferNgn, `${km} km`);
    assert.equal(config.validateRiderOffer(quote.minOfferNgn, quote.suggestedFareNgn).valid, true, `${km} km: the lowest offer shown is accepted`);
    assert.ok(quote.minOfferNgn <= quote.suggestedFareNgn, `${km} km`);
    assert.ok(quote.maxOfferNgn > price(live, km).maxOfferNgn, `${km} km: top bid rose`);
  }
});

test('the outer cap still holds: a long trip from an outer area never shows above it', () => {
  const from = (s, km) => price(s, km, { origin: area('alimosho'), destination: YABA }).suggestedFareNgn;
  // ₦17,000 after the 6% cut (₦16,000), then the live +10%: ₦17,600, raised or not.
  assert.equal(from(live, 30), 16100);
  assert.equal(from(long25, 30), 17600, '₦16,100 × 1.25 is over the cap: held at it');
  assert.equal(from(live, 40), 17600);
  assert.equal(from(long25, 40), 17600, 'already at the cap: unchanged');
  // Not an outer area: no cap, the full 25%.
  assert.ok(price(long25, 30).suggestedFareNgn > 17600);
});

test('saved values are kept through a save and a reload, and odd ones are held in range', () => {
  const kept = config.normalizePricingSettings(config.normalizePricingSettings(faded));
  assert.deepEqual([kept.longRaisePercent, kept.longRaiseKm, kept.longRaiseStartKm], [25, 10, 8]);
  assert.equal(config.normalizePricingSettings({ longRaisePercent: 150 }).longRaisePercent, 100);
  assert.equal(config.normalizePricingSettings({ longRaisePercent: -5 }).longRaisePercent, 0);
  assert.equal(config.normalizePricingSettings({ longRaisePercent: 'lots' }).longRaisePercent, 0);
  assert.equal(config.normalizePricingSettings({ longRaiseKm: 12, longRaiseStartKm: 15 }).longRaiseStartKm, 12, 'never starts after the full raise');
  assert.equal(config.normalizePricingSettings({ longRaiseKm: 12 }).longRaiseStartKm, 12, 'no start saved: no fade');
});
