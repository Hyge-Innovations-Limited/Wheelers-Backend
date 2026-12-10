// Regression guard for lincRecentDays (null = off). With the setting absent, null or not a number, every fare,
// zone lift and zone count must equal what the code before this change (HEAD 850346b) gave.
// Golden file: regression-linc-recent-days.golden.json, computed from a separate build of HEAD's packages/config:
//   REGRESSION_GEN_DIST=/path/to/head/packages/config/dist/index.js node test/regression-linc-recent-days.test.js
// Live check against a HEAD build (optional): REGRESSION_HEAD_DIST=<same path> node --test test/regression-linc-recent-days.test.js
//   npm -w @wheleers/config run build && node --test test/regression-linc-recent-days.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const GOLDEN_FILE = path.join(__dirname, 'regression-linc-recent-days.golden.json');
const OFF_VALUES = { absent: undefined, null: null, string: '14', boolTrue: true, boolFalse: false, nan: NaN, infinity: Infinity, object: { a: 1 }, array: [14], numberString: '7' };

function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// The live settings (Timi, 10 Dec 2026), saved without lincRecentDays; plus variants.
function blobs(config) {
  const live = { ...config.LIVE_PRICING_BASELINE, lincOn: true, lincZonesOn: true, lincZonesOnly: ['outer'], lincAbovePercent: -3.5, lincBelowPercent: 2, ceilingAboveNgn: 1000, outerCapNgn: 17000, linc: { baseNgn: 571, perKmNgn: 200, perMinuteNgn: 119 }, lincBonusPercent: 10, lincSamples: config.LINC_SAMPLES_SEEN };
  delete live.lincRecentDays;
  return {
    live,
    'every zone': { ...live, lincZonesOnly: null },
    'island+short': { ...live, lincZonesOnly: ['island', 'short'] },
    'zones off': { ...live, lincZonesOn: false, lincZonesOnly: null },
    'linc off': { ...live, lincOn: false },
    'guide on': { ...live, indriveGuideOn: true },
    'dated samples': { ...live, lincSamples: [...config.LINC_SAMPLES_SEEN, { km: 12, minutes: 30, priceNgn: 9000, at: '2026-12-08T13:00:00Z', zone: 'central' }, { km: 4, minutes: 15, priceNgn: 3100, at: '2026-12-09T09:00:00Z', zone: 'short' }, { km: 25, minutes: 50, priceNgn: 11000, at: '2026-12-09T20:00:00Z', zone: 'island' }] },
  };
}

function compute(config, withValue) {
  const out = {};
  const rand = rng(20261210);
  const trips = [];
  for (let i = 0; i < 300; i++) {
    const pt = () => ({ lat: 6.38 + rand() * 0.35, lng: 3.15 + rand() * 0.45 });
    const km = Math.round((1 + rand() * rand() * 80) * 10) / 10;
    const at = new Date(Date.UTC(2026, 11, 1 + Math.floor(rand() * 20), Math.floor(rand() * 24), Math.floor(rand() * 60)));
    trips.push({ km, at, o: pt(), d: pt(), tf: 1 + rand() * 0.8, surge: rand() < 0.5 ? 1 : 1 + rand() * 0.4, rain: ['none', 'light', 'heavy'][Math.floor(rand() * 3)] });
  }
  for (const [name, blob] of Object.entries(blobs(config))) {
    const b = { ...blob };
    if (withValue !== undefined || withValue === undefined && 'lincRecentDays' in blob) { /* handled below */ }
    if (withValue.set) b.lincRecentDays = withValue.value;
    const settings = config.normalizePricingSettings(JSON.parse(JSON.stringify(b, (k, v) => (typeof v === 'number' && !Number.isFinite(v) ? { __num: String(v) } : v), 0), (k, v) => (v && v.__num ? Number(v.__num) : v)));
    config.setPricingSettings(settings);
    const z = config.lincZoneLifts(settings);
    const rows = trips.map((t) => {
      const f = config.calculateSuggestedFare(t.km, { durationSeconds: Math.round(t.km * 150), trafficRatio: t.tf, at: t.at, origin: t.o, destination: t.d, surgeFactor: t.surge, rain: t.rain });
      return [f.suggestedFareNgn, f.lincNgn, f.lincZone];
    });
    out[name] = { lifts: z.lifts, counts: z.counts, rows };
  }
  return out;
}

if (process.env.REGRESSION_GEN_DIST) {
  fs.writeFileSync(GOLDEN_FILE, JSON.stringify(compute(require(process.env.REGRESSION_GEN_DIST), { set: false })));
  console.log('golden written');
  process.exit(0);
}

const config = require('../packages/config/dist/index.js');
const golden = JSON.parse(fs.readFileSync(GOLDEN_FILE, 'utf8'));

for (const [label, value] of Object.entries(OFF_VALUES)) {
  test(`lincRecentDays ${label}: fares, zone lifts and counts equal the code before the change`, () => {
    const now = compute(config, { set: label !== 'absent', value });
    assert.deepEqual(Object.keys(now), Object.keys(golden));
    let n = 0;
    for (const name of Object.keys(golden)) {
      assert.deepEqual(now[name].lifts, golden[name].lifts, `${name} lifts`);
      assert.deepEqual(now[name].counts, golden[name].counts, `${name} counts`);
      assert.equal(now[name].rows.length, golden[name].rows.length);
      now[name].rows.forEach((r, i) => { assert.deepEqual(r, golden[name].rows[i], `${name} trip ${i}`); n++; });
    }
    assert.equal(n, 7 * 300);
  });
}

test('normalize: absent or non-number lincRecentDays is null; "recent" is all false when off', () => {
  for (const [label, value] of Object.entries(OFF_VALUES)) {
    const s = config.normalizePricingSettings({ ...blobs(config).live, ...(label === 'absent' ? {} : { lincRecentDays: value }) });
    assert.equal(s.lincRecentDays, null, label);
    assert.ok(Object.values(config.lincZoneLifts(s).recent).every((r) => r === false), label);
  }
});

test('live run against a HEAD build, when given (REGRESSION_HEAD_DIST)', { skip: !process.env.REGRESSION_HEAD_DIST && 'set REGRESSION_HEAD_DIST to compare live' }, () => {
  const head = compute(require(process.env.REGRESSION_HEAD_DIST), { set: false });
  const now = compute(config, { set: true, value: null });
  assert.deepEqual(now, head);
});
