// A place said with a description after it (seen 26 Dec 2026: "Nautica Beach Resort — around the Elegushi" found
// nothing three times while the name alone was found). Pure.
//
//   npm run build && node --test test/place-said-words.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { nameBeforeDescription } = require('../apps/api-gateway/dist/LLM/geocoding.js');

test('the name before a dash or a bracket', () => {
  assert.equal(nameBeforeDescription('Nautica Beach Resort — around the Elegushi'), 'Nautica Beach Resort');
  assert.equal(nameBeforeDescription('Nautica Beach Resort — Eti-Osa, Lekki, around the Elegushi axis.'), 'Nautica Beach Resort');
  assert.equal(nameBeforeDescription('Nautica Beach Resort - Lekki'), 'Nautica Beach Resort');
  assert.equal(nameBeforeDescription('Nautica Beach Resort–Elegushi'), 'Nautica Beach Resort');
  assert.equal(nameBeforeDescription('Eko Hotel (the main gate)'), 'Eko Hotel');
});

test('nothing to cut: null', () => {
  for (const said of ['Eti-Osa', 'Lekki-Epe Expressway', 'Ikeja City Mall', '— Lekki', 'Ab - c']) {
    assert.equal(nameBeforeDescription(said), null, said);
  }
});
