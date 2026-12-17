// Regression guard (17 Dec 2026, commit 8445bcd "Every price +N%"): with raisePercent absent or 0 every price,
// the rider's lowest offer and the drivers' top bid are exactly what the code before the commit gave.
// The old pricing.ts (git 8445bcd~1) is compiled into a throw-away copy of the built config package and run
// side by side with the current build on a wide grid.
//
//   node scripts/run-with-env.cjs env WHATSAPP_WELCOME_FORM=off GOOGLE_PLACES_FALLBACK=off node --test --test-concurrency=1 --test-force-exit tests/regression/pricing-raise-off-golden.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

delete process.env.PRICING_RECOMMENDED_CUT_PERCENT;
const root = path.resolve(__dirname, '../..');
const cfgDir = path.join(root, 'packages/config');
const ts = require(path.join(root, 'node_modules/typescript'));

// --- build the "before" module -------------------------------------------------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pricing-before-'));
fs.cpSync(path.join(cfgDir, 'dist'), path.join(tmp, 'dist'), { recursive: true });
if (fs.existsSync(path.join(cfgDir, 'models'))) fs.cpSync(path.join(cfgDir, 'models'), path.join(tmp, 'models'), { recursive: true });
fs.symlinkSync(path.join(cfgDir, 'node_modules'), path.join(tmp, 'node_modules'));
fs.copyFileSync(path.join(cfgDir, 'package.json'), path.join(tmp, 'package.json'));
const oldSource = execFileSync('git', ['show', '8445bcd~1:packages/config/src/pricing.ts'], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString('utf8');
assert.ok(!/raisePercent/.test(oldSource), 'the before-source must not know the raise');
const out = ts.transpileModule(oldSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } });
fs.writeFileSync(path.join(tmp, 'dist/pricing.js'), out.outputText);
const before = require(path.join(tmp, 'dist/pricing.js'));
const after = require(path.join(cfgDir, 'dist/pricing.js'));
const { PRICING_AREAS } = require(path.join(cfgDir, 'dist/pricing-areas.js'));
test.after(() => { before.setPricingSettings({}); after.setPricingSettings({}); fs.rmSync(tmp, { recursive: true, force: true }); });

// --- settings ------------------------------------------------------------------------------------------------
// The production row of 16 Dec 2026: a JSON object with no raisePercent.
const live = {
  marketFloorOn: true, liftCap: 1, extraNgn: 1400, minOfferGapNgn: 900, marginPercent: 3, marketHigh: 1.28, hourCurveOn: false,
  quiet: { baseNgn: 500, perKmNgn: 301, perMinuteNgn: 28 },
  periodPremiums: { morning: { minNgn: 0, maxNgn: 500 }, afternoon: { minNgn: 0, maxNgn: 500 }, evening: { minNgn: 0, maxNgn: 500 }, night: { minNgn: 0, maxNgn: 500 } },
  lincOn: true, linc: { baseNgn: 766, perKmNgn: 229, perMinuteNgn: 100 }, lincMaxAbovePercent: 12,
  lincAbovePercent: 0, lincBelowPercent: 0, outerCapNgn: 17000, minOfferShare: 0.85, ceilingAboveNgn: 1000,
};
const variants = {
  'production row, no raisePercent': live,
  'production row after a JSON save and read': JSON.parse(JSON.stringify(live)),
  'nothing saved ({})': {},
  'raisePercent 0': { ...live, raisePercent: 0 },
  'raisePercent null': { ...live, raisePercent: null },
  'raisePercent undefined': { ...live, raisePercent: undefined },
  'raisePercent garbage': { ...live, raisePercent: 'abc' },
  'raisePercent negative (held to 0)': { ...live, raisePercent: -5 },
  'production row, Linc off': { ...live, lincOn: false },
  'production row, no outer cap': { ...live, outerCapNgn: null },
  'production row + linc night': { ...live, lincNightFactor: 1.15 },
};

// --- grid ----------------------------------------------------------------------------------------------------
const spot = (key) => { const a = PRICING_AREAS.find((x) => x.key === key); return { lat: a.center[0], lng: a.center[1] }; };
const YABA = { lat: 6.5095, lng: 3.3711 };
const ISLAND = { lat: 6.4281, lng: 3.4219 };
const IKEJA = { lat: 6.6018, lng: 3.3515 };
const places = [{}, { origin: YABA, destination: ISLAND }, { origin: ISLAND, destination: IKEJA }, { origin: IKEJA, destination: YABA }];
for (const a of PRICING_AREAS) { places.push({ origin: spot(a.key), destination: YABA }, { origin: YABA, destination: spot(a.key) }, { origin: spot(a.key), destination: spot(a.key) }); }
const kms = [0, 0.4, 1, 1.9, 3, 6, 10, 15.5, 22, 26.9, 35, 45, 60, 90, 150];
const mins = [2, 8, 15, 23, 45, 76, 120];
const times = ['2026-10-26T04:00:00Z', '2026-10-26T07:30:00Z', '2026-10-26T12:00:00Z', '2026-10-26T17:30:00Z', '2026-10-26T22:30:00Z', '2026-10-31T23:30:00Z', '2026-12-25T10:00:00Z', '2026-10-24T14:00:00Z'].map((t) => new Date(t));
const env = [
  {}, { trafficRatio: 1 }, { trafficRatio: 1.6 }, { rain: 'light' }, { rain: 'heavy' }, { surgeFactor: 1.4 }, { demandRatio: 2.5 },
  { demandFactor: 1.8 }, { trafficRatio: 1.3, rain: 'heavy', surgeFactor: 1.2 }, { tripKey: 'a|b|1' },
];

test('price grid: suggested, minOffer, maxOffer, setBy and the whole answer are identical, raise absent or 0', () => {
  let n = 0;
  const bad = [];
  for (const [vname, settings] of Object.entries(variants)) {
    before.setPricingSettings(settings);
    after.setPricingSettings(settings);
    assert.equal(after.raiseFactor(), 1, vname);
    let i = 0;
    for (const km of kms) for (const m of mins) {
      // thin the grid so each variant sees every km, minute, place, time and condition without a full product
      i++;
      const pl = places[(i * 7) % places.length];
      const at = times[(i * 3) % times.length];
      for (const e of env) {
        const f = { durationSeconds: m * 60, at, ...pl, ...e };
        const a = before.calculateSuggestedFare(km, f);
        const b = after.calculateSuggestedFare(km, f);
        n++;
        try {
          assert.deepEqual(b, a);
          assert.equal(b.suggestedFareNgn, a.suggestedFareNgn);
          assert.equal(b.minOfferNgn, a.minOfferNgn);
          assert.equal(b.maxOfferNgn, a.maxOfferNgn);
          assert.equal(b.setBy, a.setBy);
        } catch { if (bad.length < 8) bad.push(`${vname} ${km}km ${m}min ${JSON.stringify(e)} before=${JSON.stringify(a)} after=${JSON.stringify(b)}`); else bad.push('.'); }
      }
    }
  }
  assert.ok(n > 5000, `grid too small: ${n}`);
  assert.equal(bad.length, 0, `${bad.length} differ of ${n}: ${bad.slice(0, 8).join('\n')}`);
});

test('every place, every distance, every hour: full cross for the production row', () => {
  before.setPricingSettings(live);
  after.setPricingSettings(live);
  let n = 0;
  const bad = [];
  for (const pl of places) for (const km of [1.9, 7, 18, 40]) for (const at of times) {
    const f = { durationSeconds: km * 150, at, trafficRatio: 1, ...pl };
    const a = before.calculateSuggestedFare(km, f);
    const b = after.calculateSuggestedFare(km, f);
    n++;
    if (JSON.stringify(a) !== JSON.stringify(b)) bad.push(`${km} ${JSON.stringify(pl)} ${at.toISOString()}`);
  }
  assert.equal(bad.length, 0, `${bad.length} of ${n} differ: ${bad.slice(0, 5).join(' | ')}`);
});

test('offerLimitsNgn and validateRiderOffer agree for every price and offer, raise absent or 0', () => {
  let n = 0;
  const bad = [];
  const prices = [];
  for (let p = 0; p <= 40_000; p += 50) prices.push(p);
  prices.push(1, 49, 2599, 2601, 2625, 2675.5, 1e6);
  for (const [vname, settings] of Object.entries(variants)) {
    before.setPricingSettings(settings);
    after.setPricingSettings(settings);
    for (const p of prices) {
      n++;
      if (JSON.stringify(before.offerLimitsNgn(p)) !== JSON.stringify(after.offerLimitsNgn(p))) bad.push(`${vname} limits ${p}`);
      for (const o of [-1, 0, 1, 500, p * 0.5, p * 0.8, p * 0.85, p * 0.9, p - 50, p, p + 50, p * 2, NaN, Infinity]) {
        n++;
        if (JSON.stringify(before.validateRiderOffer(o, p)) !== JSON.stringify(after.validateRiderOffer(o, p))) bad.push(`${vname} offer ${o} on ${p}`);
      }
    }
    assert.equal(JSON.stringify(before.resolveMaxOfferNgn(undefined)), JSON.stringify(after.resolveMaxOfferNgn(undefined)));
    for (const km of kms) assert.equal(after.resolveMaxOfferNgn(km), before.resolveMaxOfferNgn(km), `${vname} resolveMax ${km}`);
  }
  assert.equal(bad.length, 0, `${bad.length} of ${n} differ: ${bad.slice(0, 8).join(' | ')}`);
});

test('the saved row loads the same: every old key reads as before, raisePercent reads 0', () => {
  for (const [vname, settings] of Object.entries(variants)) {
    const a = before.normalizePricingSettings(settings);
    const b = after.normalizePricingSettings(settings);
    assert.equal(b.raisePercent, 0, vname);
    const { raisePercent, ...rest } = b;
    assert.deepEqual(rest, a, vname);
    // the settings the live process keeps after setPricingSettings also match
    const sa = before.setPricingSettings(settings);
    const sb = after.setPricingSettings(settings);
    const { raisePercent: _r, ...restB } = sb;
    assert.deepEqual(restB, sa, vname);
  }
  assert.equal(after.DEFAULT_PRICING_SETTINGS.raisePercent, 0);
});

test('the raise is a real switch, not dead code: 10 changes the live price (guards a vacuous golden)', () => {
  after.setPricingSettings({ ...live, raisePercent: 10 });
  const on = after.calculateSuggestedFare(6, { durationSeconds: 900, at: times[2], trafficRatio: 1 });
  after.setPricingSettings(live);
  const off = after.calculateSuggestedFare(6, { durationSeconds: 900, at: times[2], trafficRatio: 1 });
  assert.ok(on.suggestedFareNgn > off.suggestedFareNgn);
});
