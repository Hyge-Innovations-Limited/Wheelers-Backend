// inDrive's band (Timi, 23 Dec 2026): never more than 8% over inDrive nor 5% under it, on every trip, last of
// all, and always a way back to normal (indrive band off gives exactly the prices from before).
//
//   node --test test/pricing-indrive-band.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('@wheleers/config');

const range = { minNgn: 0, maxNgn: 500 };
// As the live server prices on 23 Dec 2026 (Linc as the guide, the floor on, raise 10, short 35, long 25, outer cap),
// with the hour curve off for steady numbers.
const live = {
  marketFloorOn: true, liftCap: 1, extraNgn: 1400, minOfferGapNgn: 900, marginPercent: 3, marketHigh: 1.28, hourCurveOn: false,
  quiet: { baseNgn: 500, perKmNgn: 301, perMinuteNgn: 28 }, rush: { baseNgn: 575, perKmNgn: 293, perMinuteNgn: 58 },
  periodPremiums: { morning: range, afternoon: range, evening: range, night: range },
  lincOn: true, linc: { baseNgn: 766, perKmNgn: 229, perMinuteNgn: 100 }, lincBelowPercent: 0,
  raisePercent: 10, shortRaisePercent: 35, shortRaiseKm: 8, shortRaiseEndKm: 17, longRaisePercent: 25, longRaiseKm: 10, longRaiseStartKm: 10,
  outerCapNgn: 17000, minOfferShare: 0.85,
};
const band = { ...live, indriveBandBelowPercent: 4, indriveBandAbovePercent: 8 };
const monday = new Date(Date.UTC(2026, 11, 21, 9)); // 10:00 Lagos
const rush = new Date(Date.UTC(2026, 11, 21, 17)); // 18:00 Lagos
const area = (key) => { const a = config.PRICING_AREAS.find((x) => x.key === key); return { lat: a.center[0], lng: a.center[1] }; };
const YABA = { lat: 6.5095, lng: 3.3711 };
const price = (settings, km, minutes, more = {}) => {
  config.setPricingSettings(settings);
  return config.calculateSuggestedFare(km, { durationSeconds: minutes * 60, at: monday, trafficRatio: 1, ...more });
};
const TRIPS = [[2, 9], [4.1, 10], [9, 18], [13.7, 23], [16.4, 22], [20.6, 32], [34.5, 60], [45, 95]];
test.after(() => config.setPricingSettings({}));

test('off unless both sides are saved as numbers; the figures default to the ones fitted from the sheet', () => {
  for (const saved of [{}, { indriveBandBelowPercent: 5 }, { indriveBandAbovePercent: 8 }, { indriveBandBelowPercent: '5', indriveBandAbovePercent: 8 }]) {
    config.setPricingSettings(saved);
    const s = config.getPricingSettings();
    assert.deepEqual([s.indriveBandBelowPercent, s.indriveBandAbovePercent], [null, null], JSON.stringify(saved));
  }
  config.setPricingSettings({ indriveBandBelowPercent: 4, indriveBandAbovePercent: 8 });
  const s = config.getPricingSettings();
  assert.deepEqual([s.indriveBandBelowPercent, s.indriveBandAbovePercent, s.indriveBand, s.indriveBandCuts, s.indriveBandLevel, s.indriveBandTable], [4, 8, { baseNgn: 4200, perKmNgn: 425, perMinuteNgn: 4 }, false, 70, []]);
  // Level 70 at first: the price inDrive was at or under on 70 trips in 100, by trip length.
  assert.deepEqual(config.indriveBandTableOf(s).map((p) => [p.km, p.priceNgn]), [[4.1, 6100], [9, 10800], [13.7, 10800], [16.4, 12500], [20.6, 15100], [34.5, 19700]]);
  // Each level reads inDrive higher than the one before, at every trip length; an unknown level is 70.
  for (let i = 1; i < config.INDRIVE_BAND_LEVELS.length; i += 1) {
    const lo = config.INDRIVE_BAND_TABLES[config.INDRIVE_BAND_LEVELS[i - 1]]; const hi = config.INDRIVE_BAND_TABLES[config.INDRIVE_BAND_LEVELS[i]];
    hi.forEach((p, j) => { assert.ok(p.priceNgn >= lo[j].priceNgn); if (j) assert.ok(p.priceNgn >= hi[j - 1].priceNgn); });
  }
  config.setPricingSettings({ indriveBandLevel: 65 });
  assert.equal(config.getPricingSettings().indriveBandLevel, 70);
  // A level saved and then changed moves the table (it is never stored with the settings).
  config.setPricingSettings({ ...config.getPricingSettings(), indriveBandLevel: 50 });
  assert.equal(config.indriveBandTableOf(config.getPricingSettings())[1].priceNgn, 9900);
  // A saved table: sorted, one point a km, never under the point before; too few points (or []) means the figures.
  config.setPricingSettings({ indriveBandTable: [{ km: 10, priceNgn: 9000 }, { km: 5, priceNgn: 6000 }, { km: 10, priceNgn: 1 }, { km: 15, priceNgn: 8000 }, { km: -1, priceNgn: 5 }] });
  assert.deepEqual(config.getPricingSettings().indriveBandTable, [{ km: 5, priceNgn: 6000 }, { km: 10, priceNgn: 9000 }, { km: 15, priceNgn: 9000 }]);
  assert.deepEqual(config.indriveBandTableOf(config.getPricingSettings()), [{ km: 5, priceNgn: 6000 }, { km: 10, priceNgn: 9000 }, { km: 15, priceNgn: 9000 }]);
  for (const t of [[], [{ km: 5, priceNgn: 6000 }], 'x']) {
    config.setPricingSettings({ indriveBandTable: t });
    assert.deepEqual(config.getPricingSettings().indriveBandTable, [], JSON.stringify(t));
    assert.equal(config.indriveBandTableOf(config.getPricingSettings()).length, 6, 'the level table');
  }
  config.setPricingSettings({ indriveBandBelowPercent: 500, indriveBandAbovePercent: -3, indriveBand: { baseNgn: 3000, perKmNgn: 'x' } });
  const odd = config.getPricingSettings();
  assert.deepEqual([odd.indriveBandBelowPercent, odd.indriveBandAbovePercent, odd.indriveBand], [50, 0, { baseNgn: 3000, perKmNgn: 425, perMinuteNgn: 4 }]);
});

test('off: every price is exactly as before (the way back to normal)', () => {
  for (const [km, min] of TRIPS) {
    const before = price(live, km, min);
    const off = price({ ...band, indriveBandBelowPercent: null, indriveBandAbovePercent: null }, km, min);
    assert.deepEqual(off, { ...before, indriveBandNgn: null }, `${km} km`);
    assert.notEqual(off.setBy, 'indrive-band');
  }
});

test('on (Timi: "band should be higher than today", "-4% the lowest"): never under today, never more than 4% under inDrive', () => {
  let lifted = 0;
  for (const at of [monday, rush]) {
    for (const [km, min] of TRIPS) {
      const before = price(live, km, min, { at });
      const p = price(band, km, min, { at });
      assert.ok(p.suggestedFareNgn >= before.suggestedFareNgn, `${km} km: ₦${p.suggestedFareNgn}, today ₦${before.suggestedFareNgn}`);
      if (km >= 4.1) assert.ok(p.suggestedFareNgn >= p.indriveBandNgn * 0.96, `${km} km: ₦${p.suggestedFareNgn} against inDrive ₦${p.indriveBandNgn}`);
      if (p.suggestedFareNgn > before.suggestedFareNgn) { lifted += 1; assert.equal(p.setBy, 'indrive-band'); assert.ok(p.suggestedFareNgn <= p.indriveBandNgn * config.longRaiseFactor(km, config.getPricingSettings()) * 0.96 + 50); } else assert.equal(p.setBy, before.setBy);
      assert.ok(p.minOfferNgn <= p.suggestedFareNgn && p.maxOfferNgn >= p.suggestedFareNgn);
    }
  }
  assert.ok(lifted > 0, 'some trips go up');
});

test('with cut: every trip from the shortest in the table shows between 4% under and 8% over inDrive', () => {
  let lifted = 0; let lowered = 0;
  for (const at of [monday, rush]) {
    for (const [km, min] of TRIPS.filter(([km]) => km >= 4.1)) {
      const before = price(live, km, min, { at });
      const p = price({ ...band, indriveBandCuts: true }, km, min, { at });
      assert.ok(p.indriveBandNgn > 0);
      // The band moves up with the long raise (Timi, 28 Dec 2026), so it is measured against inDrive raised the same.
      const ratio = p.suggestedFareNgn / (p.indriveBandNgn * config.longRaiseFactor(km, config.getPricingSettings()));
      assert.ok(ratio >= 0.96 && ratio <= 1.08, `${km} km: ₦${p.suggestedFareNgn} against inDrive ₦${p.indriveBandNgn}`);
      assert.equal(p.suggestedFareNgn % 50, 0);
      assert.ok(p.minOfferNgn <= p.suggestedFareNgn && p.maxOfferNgn >= p.suggestedFareNgn);
      if (p.suggestedFareNgn > before.suggestedFareNgn) lifted += 1;
      if (p.suggestedFareNgn < before.suggestedFareNgn) lowered += 1;
      if (p.suggestedFareNgn !== before.suggestedFareNgn) assert.equal(p.setBy, 'indrive-band');
      else assert.equal(p.setBy, before.setBy);
    }
  }
  // The long raise (25% from 10 km here) moves the band up with it, so here it only lifts; with no long raise the cut
  // still brings trips made dear another way (the general raise) down to inDrive.
  for (const at of [monday, rush]) {
    for (const [km, min] of TRIPS.filter(([km]) => km >= 4.1)) {
      if (price({ ...band, indriveBandCuts: true, longRaisePercent: 0, raisePercent: 60 }, km, min, { at }).suggestedFareNgn < price({ ...live, longRaisePercent: 0, raisePercent: 60 }, km, min, { at }).suggestedFareNgn) lowered += 1;
    }
  }
  assert.ok(lifted > 0 && lowered > 0, `both ways: ${lifted} up, ${lowered} down`);
});

test('under the shortest trip in the table the band only lifts, cut or not', () => {
  const two = price({ ...band, indriveBandCuts: true, raisePercent: 50 }, 2, 9);
  const twoBefore = price({ ...live, raisePercent: 50 }, 2, 9);
  assert.equal(two.suggestedFareNgn, twoBefore.suggestedFareNgn);
  // Between points a straight line; past the last, the last stretch's rise; under the first, the first stretch's.
  assert.equal(price(band, 11.35, 30).indriveBandNgn, 10800);
  assert.equal(price(band, 6.55, 20).indriveBandNgn, Math.round(6100 + (4700 / 4.9) * 2.45));
  assert.equal(price(band, 40, 70).indriveBandNgn, Math.round(19700 + (4600 / 13.9) * 5.5));
  assert.equal(price(band, 2, 9).indriveBandNgn, Math.round(6100 - (4700 / 4.9) * 2.1));
});

test("inDrive's price for the band: its figures (no table) on the minutes, the hour, the area and our surge", () => {
  const plain = price({ ...band, indriveBandFigures: true }, 20, 40);
  assert.equal(plain.indriveBandNgn, 4200 + 425 * 20 + 4 * 40);
  // Rush hour with the curve off: the rush figures over the quiet ones, as the floor reads it.
  const atRush = price({ ...band, indriveBandFigures: true }, 20, 40, { at: rush });
  const quiet = 500 + 301 * 20 + 28 * 40; const busy = 575 + 293 * 20 + 58 * 40;
  assert.equal(atRush.indriveBandNgn, Math.round(plain.indriveBandNgn * (busy / quiet)));
  // The curve on: its multiplier for the hour.
  const curve = config.seedHourCurve(config.normalizePricingSettings(band));
  const curved = price({ ...band, indriveBandFigures: true, hourCurveOn: true, hourCurve: curve }, 20, 40, { at: rush });
  assert.equal(curved.indriveBandNgn, Math.round(plain.indriveBandNgn * config.curveValueAt(curve, rush)));
  // An outer-area pickup carries the area's lift, and the outer cap still holds: never lifted past it.
  const ikorodu = price({ ...band, indriveBandFigures: true }, 45, 95, { origin: area('ikorodu'), destination: YABA });
  const ikoroduBefore = price(live, 45, 95, { origin: area('ikorodu'), destination: YABA });
  const up50 = (x) => Math.ceil(Math.round(x * 100) / 100 / 50) * 50;
  const outerTop = up50(Math.max(config.MIN_FARE_NGN, up50(17000 * (1 - config.RECOMMENDED_CUT_PERCENT / 100))) * 1.1);
  assert.ok(ikorodu.indriveBandNgn * 0.96 > outerTop, 'the band alone would lift it past the cap');
  assert.equal(ikorodu.suggestedFareNgn, Math.max(ikoroduBefore.suggestedFareNgn, outerTop));
  // A trip with no length is not touched.
  assert.equal(price(band, 0, 0).indriveBandNgn, null);
});

test('a longer trip never shows much less than a shorter one with the band on', () => {
  for (const s of [band, { ...band, indriveBandCuts: true }]) {
    let worst = 0;
    for (let km = 1; km <= 40; km = Math.round((km + 0.1) * 10) / 10) {
      const next = Math.round((km + 0.1) * 10) / 10;
      const drop = price(s, km, km * 2.5 + 4).suggestedFareNgn - price(s, next, next * 2.5 + 4).suggestedFareNgn;
      worst = Math.max(worst, drop);
    }
    assert.ok(worst <= 400, `worst drop ₦${worst} (cut ${s.indriveBandCuts === true})`);
  }
});
