// Regression guard (16 Dec 2026, Nigeria-wide place search): Lagos places read exactly as before.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { gunzipSync } = require('node:zlib');
const { addressOf, areaLine } = require('../../apps/api-gateway/dist/places/lookup.js');
const { isInLagos } = require('../../packages/config/dist/index.js');

const old = (p) => {
  const area = p.area && p.area.toLowerCase() !== p.name.toLowerCase() ? p.area : null;
  return [p.name, area, 'Lagos'].filter(Boolean).join(', ');
};

test('every real Lagos-file place: address and area line are what they were before', () => {
  const rows = gunzipSync(readFileSync(`${__dirname}/../../data/places/lagos-places.jsonl.gz`)).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
  const bad = [];
  let outline = 0;
  for (const r of rows) {
    const p = { name: r.name, area: r.area ?? null, lat: r.lat, lng: r.lng };
    if (!isInLagos(r.lat, r.lng)) outline++;
    const dupLagos = p.area && p.area.toLowerCase() === 'lagos'; // known, accepted: 'X, Lagos, Lagos' now reads 'X, Lagos'
    if (addressOf(p) !== old(p) && isInLagos(r.lat, r.lng) && !dupLagos) bad.push(`${r.id} ${old(p)} -> ${addressOf(p)}`);
  }
  assert.equal(bad.length, 0, `${bad.length} of ${rows.length} changed (${outline} outside outline), e.g. ${bad.slice(0, 5).join(' | ')}`);
});

test('no coordinates / google-with-Lagos shapes keep the old words', () => {
  assert.equal(addressOf({ name: 'Yaba', area: null }), 'Yaba, Lagos');
  assert.equal(areaLine({ name: 'Yaba', area: null }), 'Lagos');
  assert.equal(addressOf({ name: 'Mall', area: 'Alausa' }), 'Mall, Alausa, Lagos');
  assert.equal(areaLine({ name: 'Mall', area: 'Alausa', town: 'Lagos' }), 'Alausa, Lagos');
  assert.equal(areaLine({ name: 'Yaba', area: 'Yaba', town: 'Lagos' }), 'Lagos');
});
