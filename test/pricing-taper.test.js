// The long-trip taper (Timi, 26 Dec 2026: "don't cap"): past taperKm, each further km costs only taperPercent% of
// what it would. Off (null) changes nothing; it never lifts a price; a longer trip still costs more.
//
//   node scripts/run-with-env.cjs node --test test/pricing-taper.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

delete process.env.PRICING_RECOMMENDED_CUT_PERCENT;
const config = require('@wheleers/config');

// The live settings that shape a long price (as in pricing-long.test.js), with long +25% and the inDrive band.
const live = {
  marketFloorOn: true, liftCap: 1, extraNgn: 1400, minOfferGapNgn: 900, marginPercent: 3, marketHigh: 1.28, hourCurveOn: false,
  quiet: { baseNgn: 500, perKmNgn: 301, perMinuteNgn: 28 },
  periodPremiums: { morning: { minNgn: 0, maxNgn: 500 }, afternoon: { minNgn: 0, maxNgn: 500 }, evening: { minNgn: 0, maxNgn: 500 }, night: { minNgn: 0, maxNgn: 500 } },
  lincOn: true, linc: { baseNgn: 766, perKmNgn: 229, perMinuteNgn: 100 }, lincMaxAbovePercent: 12,
  lincAbovePercent: 0, lincBelowPercent: 0, outerCapNgn: null, minOfferShare: 0.85, ceilingAboveNgn: 1000, raisePercent: 10,
  shortRaisePercent: 35, shortRaiseKm: 8, shortRaiseEndKm: 14, longRaisePercent: 25, longRaiseKm: 10, longRaiseStartKm: 10,
  indriveBandBelowPercent: 4, indriveBandAbovePercent: 8,
};
const taper = { ...live, taperKm: 20, taperPercent: 40 };
const monday = new Date('2026-10-26T12:00:00.000Z');
const area = (key) => { const a = config.PRICING_AREAS.find((x) => x.key === key); return { lat: a.center[0], lng: a.center[1] }; };
const YABA = { lat: 6.5095, lng: 3.3711 };
const minutesFor = (km) => Math.round(km * 2.5 + 4);
const price = (settings, km, origin = YABA, minutes = minutesFor(km)) => {
  config.setPricingSettings(settings);
  return config.calculateSuggestedFare(km, { durationSeconds: minutes * 60, at: monday, trafficRatio: 1, origin });
};
test.after(() => config.setPricingSettings({}));

test('off by default: nothing saved, or a saved value that is not a number, means no taper and the same prices', () => {
  assert.equal(config.normalizePricingSettings({}).taperKm, null);
  assert.equal(config.normalizePricingSettings({}).taperPercent, 40);
  assert.equal(config.normalizePricingSettings({ taperKm: '30' }).taperKm, null);
  assert.equal(config.normalizePricingSettings({ taperKm: 2 }).taperKm, 5);
  assert.equal(config.normalizePricingSettings({ taperKm: 30, taperPercent: 140 }).taperPercent, 100);
  for (const km of [5, 19.9, 20, 25, 38, 55, 80]) {
    assert.deepEqual(price({ ...live, taperKm: null }, km), price(live, km), `${km} km`);
  }
});

test('at the start and under it nothing moves; past it, the price at 20 km plus 40% of the rest', () => {
  for (const km of [3, 10, 15, 19.9, 20]) assert.deepEqual(price(taper, km), price(live, km), `${km} km`);
  for (const km of [25, 38, 55, 80]) {
    const full = price(live, km).suggestedFareNgn;
    const at20 = price(live, 20, YABA, minutesFor(km) * (20 / km)).suggestedFareNgn;
    const want = Math.ceil(Math.round((at20 + 0.4 * (full - at20)) * 100) / 100 / 50) * 50;
    const got = price(taper, km);
    assert.equal(got.suggestedFareNgn, Math.min(full, want), `${km} km`);
    assert.ok(got.suggestedFareNgn < full, `${km} km is cheaper`);
    assert.equal(got.setBy, 'taper');
    assert.ok(got.minOfferNgn <= got.suggestedFareNgn && got.maxOfferNgn >= got.suggestedFareNgn, 'offer limits sit around the new price');
  }
});

test('never lifts a price, and a longer trip never shows less than a shorter one (Yaba, Alimosho, Ikorodu)', () => {
  for (const origin of [YABA, area('alimosho'), area('ikorodu')]) {
    let last = 0;
    for (let km = 15; km <= 90; km = Math.round((km + 0.5) * 10) / 10) {
      const p = price(taper, km, origin).suggestedFareNgn;
      assert.ok(p <= price(live, km, origin).suggestedFareNgn, `${km} km not lifted`);
      assert.ok(p + 50 >= last, `${km} km (${p}) not under a shorter trip (${last})`);
      last = Math.max(last, p);
    }
  }
});

test('100% is no taper; the outer cap, when on, still holds', () => {
  for (const km of [25, 55]) assert.equal(price({ ...taper, taperPercent: 100 }, km).suggestedFareNgn, price(live, km).suggestedFareNgn);
  const capped = { ...taper, outerCapNgn: 17000 };
  const top = price({ ...live, outerCapNgn: 17000 }, 80, area('alimosho')).suggestedFareNgn;
  for (const km of [25, 38, 55, 80]) assert.ok(price(capped, km, area('alimosho')).suggestedFareNgn <= top, `${km} km under the cap`);
});

/* ── Where the taper ends (Timi, 2 Jan 2027: taper 18 20 took 80 km from ₦39,400 to ₦18,700) ───── */

const ended = { ...live, taperKm: 18, taperPercent: 20, taperEndKm: 40 };

test('the end: no end as before; an end at or under the start, or not a number, is no end', () => {
  assert.equal(config.normalizePricingSettings({}).taperEndKm, null);
  assert.equal(config.normalizePricingSettings({ taperKm: 18, taperEndKm: 40 }).taperEndKm, 40);
  assert.equal(config.normalizePricingSettings({ taperKm: 18, taperEndKm: 18 }).taperEndKm, null);
  assert.equal(config.normalizePricingSettings({ taperKm: 18, taperEndKm: '40' }).taperEndKm, null);
  assert.equal(config.normalizePricingSettings({ taperKm: null, taperEndKm: 40 }).taperEndKm, null, 'taper off: no end');
  for (const km of [25, 55, 80]) {
    assert.deepEqual(price({ ...taper, taperEndKm: null }, km), price(taper, km), `${km} km, no end: as before`);
  }
});

test('up to the end: the taper as before; past it, the naira taken off at the end and no more', () => {
  const noEnd = { ...ended, taperEndKm: null };
  for (const km of [18, 25, 34.5, 40]) assert.equal(price(ended, km).suggestedFareNgn, price(noEnd, km).suggestedFareNgn, `${km} km: same as no end`);
  for (const km of [45, 55, 80, 100]) {
    const full = price(live, km).suggestedFareNgn;
    const at18 = price(live, 18, YABA, minutesFor(km) * (18 / km)).suggestedFareNgn;
    const at40 = price(live, 40, YABA, minutesFor(km) * (40 / km)).suggestedFareNgn;
    const want = Math.ceil(Math.round((full - 0.8 * (at40 - at18)) * 100) / 100 / 50) * 50;
    const got = price(ended, km).suggestedFareNgn;
    assert.equal(got, want, `${km} km`);
    assert.ok(got > price(noEnd, km).suggestedFareNgn, `${km} km dearer than with no end`);
    assert.ok(got < full, `${km} km still cheaper than no taper`);
  }
});

test('with an end: never lifts a price, and a longer trip never shows less than a shorter one, to 120 km', () => {
  for (const origin of [YABA, area('alimosho'), area('ikorodu')]) {
    let last = 0;
    for (let km = 10; km <= 120; km = Math.round((km + 0.5) * 10) / 10) {
      const p = price(ended, km, origin).suggestedFareNgn;
      assert.ok(p <= price(live, km, origin).suggestedFareNgn, `${km} km not lifted`);
      assert.ok(p + 50 >= last, `${km} km (${p}) not under a shorter trip (${last})`);
      last = Math.max(last, p);
    }
  }
});
