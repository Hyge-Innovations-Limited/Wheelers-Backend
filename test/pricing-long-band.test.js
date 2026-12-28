// The long raise is not pulled back by inDrive's band (Timi, 28 Dec 2026: "increase ride price by 20% for long trips
// 25km+", then "change the code so the band skips 25km+"). The band moves up with the raise, so a raised trip shows
// the raise over today's price; no long raise leaves every price as it was.
//
//   node scripts/run-with-env.cjs node --test test/pricing-long-band.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

delete process.env.PRICING_RECOMMENDED_CUT_PERCENT;
const config = require('@wheleers/config');

// The live settings of 28 Dec 2026: no long raise, no outer cap, inDrive's band at level 50 with cut, 10% cut from
// 9 km, long trips 20% cheaper from 30 km.
const live = {
  marketFloorOn: true, liftCap: 1, extraNgn: 1400, minOfferGapNgn: 900, marginPercent: 3, marketHigh: 1.28, hourCurveOn: false,
  quiet: { baseNgn: 500, perKmNgn: 301, perMinuteNgn: 28 },
  periodPremiums: { morning: { minNgn: 0, maxNgn: 500 }, afternoon: { minNgn: 0, maxNgn: 500 }, evening: { minNgn: 0, maxNgn: 500 }, night: { minNgn: 0, maxNgn: 500 } },
  lincOn: true, linc: { baseNgn: 766, perKmNgn: 229, perMinuteNgn: 100 }, lincMaxAbovePercent: 12,
  lincAbovePercent: 0, lincBelowPercent: 0, outerCapNgn: null, minOfferShare: 0.85, ceilingAboveNgn: 1000, raisePercent: 10,
  shortRaisePercent: 35, shortRaiseKm: 8, shortRaiseEndKm: 14, longRaisePercent: 0,
  indriveBandBelowPercent: 4, indriveBandAbovePercent: 0, indriveBandCuts: true, indriveBandLevel: 50,
  longCutPercent: 10, longCutKm: 9, longCutStartKm: 6,
  longDropPercent: 20, longDropKm: 30, longDropStartKm: 15,
};
const raised = { ...live, longRaisePercent: 20, longRaiseKm: 25, longRaiseStartKm: 23 };
const monday = new Date('2026-10-26T12:00:00.000Z');
const rush = new Date('2026-10-26T17:00:00.000Z');
const YABA = { lat: 6.5095, lng: 3.3711 };
const minutesFor = (km) => Math.round(km * 2.5 + 4);
const price = (settings, km, at = monday) => {
  config.setPricingSettings(settings);
  return config.calculateSuggestedFare(km, { durationSeconds: minutesFor(km) * 60, at, trafficRatio: 1, origin: YABA });
};
test.after(() => config.setPricingSettings({}));

test('with the band capping today, 25 km and longer show about 20% more (rounding and the cut aside)', () => {
  for (const at of [monday, rush]) {
    let capped = 0;
    for (const km of [25, 27, 30, 34.5, 40, 50]) {
      const before = price(live, km, at);
      const after = price(raised, km, at);
      if (before.setBy === 'indrive-band' || before.suggestedFareNgn <= before.indriveBandNgn) capped += 1;
      const ratio = after.suggestedFareNgn / before.suggestedFareNgn;
      assert.ok(ratio >= 1.17 && ratio <= 1.23, `${km} km: ₦${before.suggestedFareNgn} → ₦${after.suggestedFareNgn} (×${ratio.toFixed(3)})`);
    }
    assert.ok(capped > 0, 'the band was holding some of these trips today');
  }
});

test('under 23 km nothing moves; 23 to 25 km rises part of the way', () => {
  for (const km of [2, 5, 9, 14, 20, 22.9]) assert.deepEqual(price(raised, km), price(live, km), `${km} km`);
  const at24 = price(raised, 24).suggestedFareNgn / price(live, 24).suggestedFareNgn;
  assert.ok(at24 > 1.03 && at24 < 1.17, `24 km ×${at24.toFixed(3)}`);
});

test('no long raise: the band is exactly as before at every length', () => {
  for (const km of [3, 8, 12.5, 25, 31, 45]) {
    const off = price({ ...raised, longRaisePercent: 0 }, km);
    assert.deepEqual(off, price(live, km), `${km} km`);
  }
});

test('a longer trip never shows much less than a shorter one with the raise on', () => {
  let worst = 0;
  for (let km = 15; km <= 55; km = Math.round((km + 0.1) * 10) / 10) {
    const next = Math.round((km + 0.1) * 10) / 10;
    worst = Math.max(worst, price(raised, km).suggestedFareNgn - price(raised, next).suggestedFareNgn);
  }
  assert.ok(worst <= 100, `worst drop ₦${worst}`);
});
