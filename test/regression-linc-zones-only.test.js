// Regression guard for lincZonesOnly (null = every zone). A settings blob saved before the field existed
// (production: lincZonesOn true, no lincZonesOnly) must price every trip exactly as HEAD did.
// GOLDEN was computed with packages/config built from commit 5de9e93 (before the change).
//   npm -w @wheleers/config run build && node --test test/regression-linc-zones-only.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../packages/config/dist/index.js');

const GOLDEN = {"g0 z1 yaba-vi 2026-12-09T10:00:00Z":[5050,5478,"short"],"g0 z1 yaba-vi 2026-12-12T22:30:00Z":[5800,6300,"short"],"g0 z1 yaba-ikeja 2026-12-09T10:00:00Z":[8800,9544,"central"],"g0 z1 yaba-ikeja 2026-12-12T22:30:00Z":[10150,10976,"central"],"g0 z1 yaba-lekki 2026-12-09T10:00:00Z":[16000,17392,"island"],"g0 z1 yaba-lekki 2026-12-12T22:30:00Z":[18450,20000,"island"],"g0 z1 idimu-ikeja 2026-12-09T10:00:00Z":[13150,14268,"outer"],"g0 z1 idimu-ikeja 2026-12-12T22:30:00Z":[15100,16408,"outer"],"g0 z1 yaba-ikorodu 2026-12-09T10:00:00Z":[16000,20055,"outer"],"g0 z1 yaba-ikorodu 2026-12-12T22:30:00Z":[16000,23063,"outer"],"g0 z1 yaba-epe 2026-12-09T10:00:00Z":[39800,43203,"outer"],"g0 z1 yaba-epe 2026-12-12T22:30:00Z":[45750,49684,"outer"],"g0 z1 ikeja-idimu 2026-12-09T10:00:00Z":[7250,7902,"outer"],"g0 z1 ikeja-idimu 2026-12-12T22:30:00Z":[8400,9088,"outer"],"g0 z1 vi-lekki 2026-12-09T10:00:00Z":[4000,4343,"short"],"g0 z1 vi-lekki 2026-12-12T22:30:00Z":[4600,4995,"short"],"g0 z0 yaba-vi 2026-12-09T10:00:00Z":[5050,5478,"short"],"g0 z0 yaba-vi 2026-12-12T22:30:00Z":[5800,6300,"short"],"g0 z0 yaba-ikeja 2026-12-09T10:00:00Z":[8700,9450,"central"],"g0 z0 yaba-ikeja 2026-12-12T22:30:00Z":[10000,10867,"central"],"g0 z0 yaba-lekki 2026-12-09T10:00:00Z":[13950,15123,"island"],"g0 z0 yaba-lekki 2026-12-12T22:30:00Z":[16000,17392,"island"],"g0 z0 idimu-ikeja 2026-12-09T10:00:00Z":[12900,13988,"outer"],"g0 z0 idimu-ikeja 2026-12-12T22:30:00Z":[14850,16087,"outer"],"g0 z0 yaba-ikorodu 2026-12-09T10:00:00Z":[16000,19662,"outer"],"g0 z0 yaba-ikorodu 2026-12-12T22:30:00Z":[16000,22611,"outer"],"g0 z0 yaba-epe 2026-12-09T10:00:00Z":[39050,42356,"outer"],"g0 z0 yaba-epe 2026-12-12T22:30:00Z":[44850,48709,"outer"],"g0 z0 ikeja-idimu 2026-12-09T10:00:00Z":[7100,7747,"outer"],"g0 z0 ikeja-idimu 2026-12-12T22:30:00Z":[8200,8910,"outer"],"g0 z0 vi-lekki 2026-12-09T10:00:00Z":[4000,4343,"short"],"g0 z0 vi-lekki 2026-12-12T22:30:00Z":[4600,4995,"short"],"g1 z1 yaba-vi 2026-12-09T10:00:00Z":[2850,null,"short"],"g1 z1 yaba-vi 2026-12-12T22:30:00Z":[2850,null,"short"],"g1 z1 yaba-ikeja 2026-12-09T10:00:00Z":[5950,null,"central"],"g1 z1 yaba-ikeja 2026-12-12T22:30:00Z":[5950,null,"central"],"g1 z1 yaba-lekki 2026-12-09T10:00:00Z":[10350,null,"island"],"g1 z1 yaba-lekki 2026-12-12T22:30:00Z":[10350,null,"island"],"g1 z1 idimu-ikeja 2026-12-09T10:00:00Z":[10900,null,"outer"],"g1 z1 idimu-ikeja 2026-12-12T22:30:00Z":[10900,null,"outer"],"g1 z1 yaba-ikorodu 2026-12-09T10:00:00Z":[15950,null,"outer"],"g1 z1 yaba-ikorodu 2026-12-12T22:30:00Z":[15950,null,"outer"],"g1 z1 yaba-epe 2026-12-09T10:00:00Z":[39800,null,"outer"],"g1 z1 yaba-epe 2026-12-12T22:30:00Z":[45750,null,"outer"],"g1 z1 ikeja-idimu 2026-12-09T10:00:00Z":[5500,null,"outer"],"g1 z1 ikeja-idimu 2026-12-12T22:30:00Z":[5500,null,"outer"],"g1 z1 vi-lekki 2026-12-09T10:00:00Z":[2600,null,"short"],"g1 z1 vi-lekki 2026-12-12T22:30:00Z":[2600,null,"short"],"g1 z0 yaba-vi 2026-12-09T10:00:00Z":[2850,null,"short"],"g1 z0 yaba-vi 2026-12-12T22:30:00Z":[2850,null,"short"],"g1 z0 yaba-ikeja 2026-12-09T10:00:00Z":[5950,null,"central"],"g1 z0 yaba-ikeja 2026-12-12T22:30:00Z":[5950,null,"central"],"g1 z0 yaba-lekki 2026-12-09T10:00:00Z":[10350,null,"island"],"g1 z0 yaba-lekki 2026-12-12T22:30:00Z":[10350,null,"island"],"g1 z0 idimu-ikeja 2026-12-09T10:00:00Z":[10900,null,"outer"],"g1 z0 idimu-ikeja 2026-12-12T22:30:00Z":[10900,null,"outer"],"g1 z0 yaba-ikorodu 2026-12-09T10:00:00Z":[15950,null,"outer"],"g1 z0 yaba-ikorodu 2026-12-12T22:30:00Z":[15950,null,"outer"],"g1 z0 yaba-epe 2026-12-09T10:00:00Z":[39050,null,"outer"],"g1 z0 yaba-epe 2026-12-12T22:30:00Z":[44850,null,"outer"],"g1 z0 ikeja-idimu 2026-12-09T10:00:00Z":[5500,null,"outer"],"g1 z0 ikeja-idimu 2026-12-12T22:30:00Z":[5500,null,"outer"],"g1 z0 vi-lekki 2026-12-09T10:00:00Z":[2600,null,"short"],"g1 z0 vi-lekki 2026-12-12T22:30:00Z":[2600,null,"short"]};
const pts = { yaba: [6.5095, 3.3711], vi: [6.4264, 3.4296], ikeja: [6.5940, 3.3364], idimu: [6.5887, 3.2430], ikorodu: [6.6194, 3.5105], epe: [6.5841, 3.9786], lekki: [6.4474, 3.4723] };
const P = (n) => ({ lat: pts[n][0], lng: pts[n][1] });
const trips = [['yaba', 'vi', 5], ['yaba', 'ikeja', 12], ['yaba', 'lekki', 22], ['idimu', 'ikeja', 20], ['yaba', 'ikorodu', 30], ['yaba', 'epe', 70], ['ikeja', 'idimu', 9], ['vi', 'lekki', 3]];
const ats = ['2026-12-09T10:00:00Z', '2026-12-12T22:30:00Z'];
const live = () => {
  const s = { ...config.LIVE_PRICING_BASELINE, lincOn: true, lincZonesOn: true, lincBelowPercent: 2, ceilingAboveNgn: 1000, outerCapNgn: 17000, lincSamples: config.LINC_SAMPLES_SEEN };
  delete s.lincZonesOnly; // saved before the field existed
  return s;
};

test('settings saved without lincZonesOnly price every kind of trip as before the change', () => {
  let n = 0;
  for (const guide of [false, true]) for (const zones of [true, false]) {
    config.setPricingSettings(config.normalizePricingSettings({ ...live(), indriveGuideOn: guide, lincZonesOn: zones }));
    for (const [o, d, km] of trips) for (const at of ats) {
      const f = config.calculateSuggestedFare(km, { durationSeconds: km * 150, trafficRatio: 1.2, at: new Date(at), origin: P(o), destination: P(d), surgeFactor: 1.1, rain: 'light' });
      const key = `g${+guide} z${+zones} ${o}-${d} ${at}`;
      assert.deepEqual([f.suggestedFareNgn, f.lincNgn, f.lincZone], GOLDEN[key], key);
      n++;
    }
  }
  assert.equal(n, Object.keys(GOLDEN).length);
});

test('absent and null lincZonesOnly are the same; other saved settings round-trip unchanged', () => {
  const absent = config.normalizePricingSettings(live());
  assert.equal(absent.lincZonesOnly, null);
  assert.deepEqual(config.normalizePricingSettings({ ...live(), lincZonesOnly: null }), absent);
  assert.deepEqual(config.normalizePricingSettings(JSON.parse(JSON.stringify(absent))), absent);
  assert.equal(absent.lincZonesOn, true);
  assert.equal(absent.lincBelowPercent, 2);
  assert.equal(absent.ceilingAboveNgn, 1000);
  assert.equal(absent.outerCapNgn, 17000);
});
