// Short trips up (Timi, 21 Dec 2026: short and very short trips +30%): the full share under shortRaiseKm, fading to
// nothing by shortRaiseEndKm, after the minimum fare and before the all-trips raise. 0 changes nothing.
//
//   node scripts/run-with-env.cjs node --test test/pricing-short.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

delete process.env.PRICING_RECOMMENDED_CUT_PERCENT;
const config = require('@wheleers/config');

// The live settings of 16 Dec 2026 that shape a price (as in pricing-raise.test.js), with the +10% raise that is live.
const live = {
  marketFloorOn: true, liftCap: 1, extraNgn: 1400, minOfferGapNgn: 900, marginPercent: 3, marketHigh: 1.28, hourCurveOn: false,
  quiet: { baseNgn: 500, perKmNgn: 301, perMinuteNgn: 28 },
  periodPremiums: { morning: { minNgn: 0, maxNgn: 500 }, afternoon: { minNgn: 0, maxNgn: 500 }, evening: { minNgn: 0, maxNgn: 500 }, night: { minNgn: 0, maxNgn: 500 } },
  lincOn: true, linc: { baseNgn: 766, perKmNgn: 229, perMinuteNgn: 100 }, lincMaxAbovePercent: 12,
  lincAbovePercent: 0, lincBelowPercent: 0, outerCapNgn: 17000, minOfferShare: 0.85, ceilingAboveNgn: 1000, raisePercent: 10,
};
const short30 = { ...live, shortRaisePercent: 30, shortRaiseKm: 8, shortRaiseEndKm: 14 };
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

test('off by default: nothing saved means no short raise, and 0 prices exactly as before', () => {
  const d = config.normalizePricingSettings({});
  assert.equal(d.shortRaisePercent, 0);
  assert.equal(d.shortRaiseKm, 8);
  assert.equal(d.shortRaiseEndKm, 14);
  for (const km of [1.2, 3, 6, 8, 10, 15.5, 30]) {
    assert.deepEqual(price({ ...live, shortRaisePercent: 0 }, km), price(live, km), `${km} km`);
  }
});

test('the factor: full under 8 km, half way at 11 km, nothing from 14 km', () => {
  const s = config.normalizePricingSettings(short30);
  assert.equal(config.shortRaiseFactor(0.4, s), 1.3);
  assert.equal(config.shortRaiseFactor(8, s), 1.3);
  assert.ok(Math.abs(config.shortRaiseFactor(11, s) - 1.15) < 1e-9);
  assert.equal(config.shortRaiseFactor(14, s), 1);
  assert.equal(config.shortRaiseFactor(25, s), 1);
  assert.equal(config.shortRaiseFactor(Number.NaN, s), 1);
});

test('+30%: very short and short trips show 30% more (the minimum fare too); 15.5 km is untouched', () => {
  for (const km of [1, 1.9, 4, 6, 7.9]) {
    const before = price(live, km);
    const after = price(short30, km);
    // Both raises then one rounding up to ₦50; the price before the +10% is a whole ₦50, so it is exact.
    const beforeRaise = price({ ...live, raisePercent: 0 }, km).suggestedFareNgn;
    assert.equal(after.suggestedFareNgn, up50(beforeRaise * 1.3 * 1.1), `${km} km: ${before.suggestedFareNgn} → ${after.suggestedFareNgn}`);
    assert.equal(after.setBy, before.setBy, `${km} km: still says which rule set it`);
  }
  // The ₦2,600 minimum: × 1.3 × 1.1 = ₦3,718 → ₦3,750.
  assert.equal(price(live, 1.2).suggestedFareNgn, 2900);
  assert.equal(price(short30, 1.2).suggestedFareNgn, 3750);
  assert.deepEqual(price(short30, 15.5), price(live, 15.5));
  assert.deepEqual(price(short30, 14), price(live, 14));
});

// Prices go up in ₦50 steps, so where the old price is flat for a stretch the fading raise may round 100 m more
// one step lower: ₦50 is allowed, never more.
test('no cliff: walking every 100 m to 20 km, a longer trip never shows more than ₦50 less than a shorter one where it did not before', () => {
  for (let km = 0.5; km < 20; km = Math.round((km + 0.1) * 10) / 10) {
    const next = Math.round((km + 0.1) * 10) / 10;
    const dropAfter = price(short30, km).suggestedFareNgn - price(short30, next).suggestedFareNgn;
    const dropBefore = price(live, km).suggestedFareNgn - price(live, next).suggestedFareNgn;
    assert.ok(dropAfter <= Math.max(50, dropBefore), `${km} → ${next} km drops ₦${dropAfter} (before: ₦${dropBefore})`);
  }
});

test('the server\'s own checks on an offer agree with the quote, the lowest offer is never above the price, and both limits rise', () => {
  for (const km of [1.2, 4, 6, 10]) {
    const before = price(live, km);
    const quote = price(short30, km);
    const limits = config.offerLimitsNgn(quote.suggestedFareNgn);
    assert.equal(limits.minOfferNgn, quote.minOfferNgn, `${km} km`);
    assert.equal(limits.maxOfferNgn, quote.maxOfferNgn, `${km} km`);
    assert.equal(config.validateRiderOffer(quote.minOfferNgn, quote.suggestedFareNgn).valid, true, `${km} km: the lowest offer shown is accepted`);
    assert.equal(config.validateRiderOffer(quote.minOfferNgn - 50, quote.suggestedFareNgn).valid, false, `${km} km: ₦50 under it is not`);
    assert.ok(quote.minOfferNgn <= quote.suggestedFareNgn, `${km} km: lowest offer not above the price`);
    assert.ok(quote.minOfferNgn >= before.minOfferNgn, `${km} km: lowest offer not lower than before`);
    assert.ok(quote.maxOfferNgn > before.maxOfferNgn, `${km} km: top bid rose`);
  }
});

test('the outer cap still holds on a short trip touching an outer area', () => {
  const capped = { ...short30, outerCapNgn: 3000 };
  const quote = price(capped, 6, { origin: area('alimosho'), destination: YABA });
  // The cap after the 6% cut (₦2,850), then the live +10% (₦3,135 → ₦3,150): never the short raise past it.
  assert.equal(quote.suggestedFareNgn, 3150);
});

test('saved values are kept through a save and a reload, and odd ones are held in range', () => {
  const kept = config.normalizePricingSettings(config.normalizePricingSettings(short30));
  assert.equal(kept.shortRaisePercent, 30);
  assert.equal(kept.shortRaiseKm, 8);
  assert.equal(kept.shortRaiseEndKm, 14);
  assert.equal(config.normalizePricingSettings({ shortRaisePercent: 150 }).shortRaisePercent, 100);
  assert.equal(config.normalizePricingSettings({ shortRaisePercent: -5 }).shortRaisePercent, 0);
  assert.equal(config.normalizePricingSettings({ shortRaisePercent: 'thirty' }).shortRaisePercent, 0);
  const backwards = config.normalizePricingSettings({ shortRaisePercent: 30, shortRaiseKm: 10, shortRaiseEndKm: 6 });
  assert.equal(backwards.shortRaiseEndKm, 10, 'it never fades out before the full raise ends');
  assert.equal(config.normalizePricingSettings({ shortRaiseKm: 15 }).shortRaiseEndKm, 15, 'a longer full raise pushes the default end out');
});
