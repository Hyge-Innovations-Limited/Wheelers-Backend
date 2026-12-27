// Long trips cheaper again and the drivers' top bid (Timi, 27 Dec 2026: "long is like 30km, very long is 40km, on long
// reduce by 20%, very long too"; "drivers should only be able to increase by 25%", measured on the suggested price).
// Both off until saved: `npm run pricing drop 20 30 15 save`, `npm run pricing bid cap 25 save`.
//
//   node scripts/run-with-env.cjs node --test test/pricing-drop-and-bid-cap.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

delete process.env.PRICING_RECOMMENDED_CUT_PERCENT;
const config = require('@wheleers/config');

// The live settings of 26 Dec 2026: no long raise, no outer cap, inDrive's band at level 50, 10% cut from 9 km.
const live = {
  marketFloorOn: true, liftCap: 1, extraNgn: 1400, minOfferGapNgn: 900, marginPercent: 3, marketHigh: 1.28, hourCurveOn: false,
  quiet: { baseNgn: 500, perKmNgn: 301, perMinuteNgn: 28 },
  periodPremiums: { morning: { minNgn: 0, maxNgn: 500 }, afternoon: { minNgn: 0, maxNgn: 500 }, evening: { minNgn: 0, maxNgn: 500 }, night: { minNgn: 0, maxNgn: 500 } },
  lincOn: true, linc: { baseNgn: 766, perKmNgn: 229, perMinuteNgn: 100 }, lincMaxAbovePercent: 12,
  lincAbovePercent: 0, lincBelowPercent: 0, outerCapNgn: null, minOfferShare: 0.85, ceilingAboveNgn: 1000, raisePercent: 10,
  shortRaisePercent: 35, shortRaiseKm: 8, shortRaiseEndKm: 14, longRaisePercent: 0,
  indriveBandBelowPercent: 4, indriveBandAbovePercent: 0, indriveBandCuts: true, indriveBandLevel: 50,
  longCutPercent: 10, longCutKm: 9, longCutStartKm: 6,
};
const drop = { ...live, longDropPercent: 20, longDropKm: 30, longDropStartKm: 15 };
const capped = { ...live, driverBidCapPercent: 25 };
const monday = new Date('2026-10-26T12:00:00.000Z');
const area = (key) => { const a = config.PRICING_AREAS.find((x) => x.key === key); return { lat: a.center[0], lng: a.center[1] }; };
const YABA = { lat: 6.5095, lng: 3.3711 };
const minutesFor = (km) => Math.round(km * 2.5 + 4);
const price = (settings, km, origin = YABA) => {
  config.setPricingSettings(settings);
  return config.calculateSuggestedFare(km, { durationSeconds: minutesFor(km) * 60, at: monday, trafficRatio: 1, origin });
};
const up50 = (n) => Math.ceil(Math.round(n * 100) / 100 / 50) * 50;
test.after(() => config.setPricingSettings({}));

test('off by default: nothing saved means no drop and the old top bid', () => {
  const d = config.normalizePricingSettings({});
  assert.deepEqual([d.longDropPercent, d.longDropKm, d.longDropStartKm, d.driverBidCapPercent], [0, 30, 20, null]);
  assert.equal(config.normalizePricingSettings({ driverBidCapPercent: 'x' }).driverBidCapPercent, null);
  assert.equal(config.normalizePricingSettings({ longDropPercent: 120 }).longDropPercent, 90);
  for (const km of [2, 12, 30, 55]) assert.deepEqual(price({ ...live, longDropPercent: 0, driverBidCapPercent: null }, km), price(live, km), `${km} km`);
});

test('drop: nothing to 15 km, a straight line to 20% at 30 km, 20% beyond (40 km too)', () => {
  const s = config.normalizePricingSettings(drop);
  assert.equal(config.longDropShare(15, s), 0);
  assert.ok(Math.abs(config.longDropShare(22.5, s) - 0.1) < 1e-9);
  assert.equal(config.longDropShare(30, s), 0.2);
  assert.equal(config.longDropShare(40, s), 0.2);
  for (const origin of [YABA, area('alimosho'), area('ikorodu')]) {
    for (const km of [3, 9, 15]) assert.deepEqual(price(drop, km, origin), price(live, km, origin), `${km} km`);
    for (const km of [30, 34.5, 40, 55]) {
      const was = price(live, km, origin).suggestedFareNgn;
      const now = price(drop, km, origin);
      assert.equal(now.suggestedFareNgn, up50(was * 0.8), `${km} km`);
      assert.equal(now.setBy, 'long-drop');
    }
  }
});

test('drop: a longer trip never shows more than ₦50 less than a shorter one', () => {
  for (const origin of [YABA, area('alimosho'), area('ikorodu')]) {
    let top = 0;
    for (let km = 1; km <= 60; km = Math.round((km + 0.1) * 10) / 10) {
      const p = price(drop, km, origin).suggestedFareNgn;
      assert.ok(p + 50 >= top, `${km} km (${p}) under a shorter trip (${top})`);
      top = Math.max(top, p);
    }
  }
});

test('bid cap: the top bid is the shown price + 25%, rounded down to ₦50; the top rate stays within it', () => {
  for (const km of [3, 8, 16, 30, 55]) {
    const q = price(capped, km);
    assert.equal(q.maxOfferNgn, Math.floor(q.suggestedFareNgn * 1.25 / 50) * 50, `${km} km`);
    const rates = config.rateLimitsPerKmNgn(q.suggestedFareNgn, km);
    assert.ok(config.fareFromRatePerKmNgn(rates.maxRateNgn, km) <= q.maxOfferNgn, `${km} km top rate`);
  }
});

test('bid cap: a driver cannot go past it, but may always take a rider\'s higher price; riders have no top', () => {
  config.setPricingSettings(capped);
  const shown = price(capped, 20).suggestedFareNgn;
  const top = Math.floor(shown * 1.25 / 50) * 50;
  assert.equal(config.validateDriverOffer(top, shown, shown).valid, true);
  assert.equal(config.validateDriverOffer(top + 50, shown, shown).valid, false);
  const generous = shown * 2;
  assert.equal(config.validateDriverOffer(generous, generous, shown).valid, true);
  assert.equal(config.validateRiderOffer(shown * 3, shown).valid, true);
  // Off: the old, higher ceiling.
  config.setPricingSettings(live);
  assert.equal(config.validateDriverOffer(top + 50, shown, shown).valid, true);
});
