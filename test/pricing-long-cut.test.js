// Medium and long trips down (Timi, 26 Dec 2026: "25% under what we have currently, not inDrive", "not all, median
// and long with very long"): nothing under longCutStartKm, the full share from longCutKm, last of all so the inDrive
// band cannot lift it back. 0 changes nothing.
//
//   node scripts/run-with-env.cjs node --test test/pricing-long-cut.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

delete process.env.PRICING_RECOMMENDED_CUT_PERCENT;
const config = require('@wheleers/config');

// The live settings of 26 Dec 2026 evening: no long raise, no outer cap, inDrive's band at its typical price (level 50),
// never above it and at most 4% under.
const live = {
  marketFloorOn: true, liftCap: 1, extraNgn: 1400, minOfferGapNgn: 900, marginPercent: 3, marketHigh: 1.28, hourCurveOn: false,
  quiet: { baseNgn: 500, perKmNgn: 301, perMinuteNgn: 28 },
  periodPremiums: { morning: { minNgn: 0, maxNgn: 500 }, afternoon: { minNgn: 0, maxNgn: 500 }, evening: { minNgn: 0, maxNgn: 500 }, night: { minNgn: 0, maxNgn: 500 } },
  lincOn: true, linc: { baseNgn: 766, perKmNgn: 229, perMinuteNgn: 100 }, lincMaxAbovePercent: 12,
  lincAbovePercent: 0, lincBelowPercent: 0, outerCapNgn: null, minOfferShare: 0.85, ceilingAboveNgn: 1000, raisePercent: 10,
  shortRaisePercent: 35, shortRaiseKm: 8, shortRaiseEndKm: 14, longRaisePercent: 0,
  indriveBandBelowPercent: 4, indriveBandAbovePercent: 0, indriveBandCuts: true, indriveBandLevel: 50,
};
const cut = { ...live, longCutPercent: 25, longCutKm: 9, longCutStartKm: 6 };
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

test('off by default: nothing saved means no cut, and 0 prices exactly as before', () => {
  const d = config.normalizePricingSettings({});
  assert.deepEqual([d.longCutPercent, d.longCutKm, d.longCutStartKm], [0, 10, 6]);
  assert.equal(config.normalizePricingSettings({ longCutPercent: 120 }).longCutPercent, 90);
  assert.equal(config.normalizePricingSettings({ longCutPercent: 25, longCutKm: 9, longCutStartKm: 20 }).longCutStartKm, 9);
  for (const km of [2, 5, 8, 12, 30, 55]) assert.deepEqual(price({ ...live, longCutPercent: 0 }, km), price(live, km), `${km} km`);
});

test('the share: nothing to 6 km, a straight line to the full 25% at 9 km, 25% beyond', () => {
  const s = config.normalizePricingSettings(cut);
  assert.equal(config.longCutShare(6, s), 0);
  assert.ok(Math.abs(config.longCutShare(7.5, s) - 0.125) < 1e-9);
  assert.equal(config.longCutShare(9, s), 0.25);
  assert.equal(config.longCutShare(80, s), 0.25);
  assert.equal(config.longCutShare(Number.NaN, s), 0);
});

test('short trips untouched; from 9 km every trip shows 25% under what it shows today, from Yaba, Alimosho and Ikorodu', () => {
  for (const origin of [YABA, area('alimosho'), area('ikorodu')]) {
    for (const km of [1.5, 3, 5, 6]) assert.deepEqual(price(cut, km, origin), price(live, km, origin), `${km} km`);
    for (const km of [9, 12, 20, 38, 55, 80]) {
      const was = price(live, km, origin).suggestedFareNgn;
      const now = price(cut, km, origin);
      assert.equal(now.suggestedFareNgn, up50(was * 0.75), `${km} km`);
      assert.equal(now.setBy, 'long-cut');
      assert.ok(now.minOfferNgn <= now.suggestedFareNgn && now.maxOfferNgn >= now.suggestedFareNgn, 'offer limits sit around the new price');
    }
  }
});

test('the inDrive band does not lift it back, and a longer trip never shows more than ₦50 less than a shorter one', () => {
  assert.ok(price(cut, 20).suggestedFareNgn < price(live, 20).indriveBandNgn * 0.96);
  for (const origin of [YABA, area('alimosho'), area('ikorodu')]) {
    let top = 0;
    for (let km = 1; km <= 40; km = Math.round((km + 0.1) * 10) / 10) {
      const p = price(cut, km, origin).suggestedFareNgn;
      assert.ok(p + 50 >= top, `${km} km (${p}) under a shorter trip (${top})`);
      top = Math.max(top, p);
    }
  }
});

// Very long trips at inDrive (Timi, 26 Dec 2026: "very long should match inDrive"): from 25 km the cut is 5% instead
// of 10%, changing over in a straight line from 20 km.
const far = { ...live, longCutPercent: 10, longCutKm: 9, longCutStartKm: 6, longCutFarPercent: 5, longCutFarKm: 25, longCutFarStartKm: 20 };

test('the far part: off unless saved as a number; 10% to 20 km, a line to 5% at 25 km, 5% beyond', () => {
  assert.equal(config.normalizePricingSettings({}).longCutFarPercent, null);
  assert.equal(config.normalizePricingSettings({ longCutFarPercent: '5' }).longCutFarPercent, null);
  const s = config.normalizePricingSettings(far);
  assert.equal(config.longCutShare(15, s), 0.1);
  assert.equal(config.longCutShare(20, s), 0.1);
  assert.ok(Math.abs(config.longCutShare(22.5, s) - 0.075) < 1e-9);
  assert.equal(config.longCutShare(25, s), 0.05);
  assert.equal(config.longCutShare(80, s), 0.05);
  assert.equal(config.longCutShare(5, s), 0, 'short trips still untouched');
  // With the cut off there is no far cut either.
  assert.equal(config.longCutShare(40, config.normalizePricingSettings({ ...far, longCutPercent: 0 })), 0);
});

test('very long trips show 5% under today, medium ones 10%, and a longer trip still never shows less', () => {
  for (const origin of [YABA, area('alimosho'), area('ikorodu')]) {
    for (const [km, share] of [[12, 0.1], [20, 0.1], [25, 0.05], [34.5, 0.05], [55, 0.05]]) {
      const was = price(live, km, origin).suggestedFareNgn;
      assert.equal(price(far, km, origin).suggestedFareNgn, up50(was * (1 - share)), `${km} km`);
    }
    for (const km of [1.5, 5]) assert.deepEqual(price(far, km, origin), price(live, km, origin), `${km} km`);
    let top = 0;
    for (let km = 1; km <= 60; km = Math.round((km + 0.1) * 10) / 10) {
      const p = price(far, km, origin).suggestedFareNgn;
      assert.ok(p + 50 >= top, `${km} km (${p}) under a shorter trip (${top})`);
      top = Math.max(top, p);
    }
  }
});
