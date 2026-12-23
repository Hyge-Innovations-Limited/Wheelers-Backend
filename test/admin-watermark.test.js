// Who sees the visible watermark (Timi, 23 Dec 2026: two admins first, everyone later): ADMIN_WATERMARK.
//   node --test test/admin-watermark.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { watermarkFor } = require('../apps/api-gateway/dist/admin/watermark.js');

test('unset or empty: nobody', () => {
  assert.equal(watermarkFor('timi', undefined), false);
  assert.equal(watermarkFor('timi', '  '), false);
});

test('a list of usernames: only them, any case and spacing', () => {
  assert.equal(watermarkFor('Timi', 'timi, ike'), true);
  assert.equal(watermarkFor('ike', 'timi, ike'), true);
  assert.equal(watermarkFor('juwon', 'timi, ike'), false);
  assert.equal(watermarkFor(null, 'timi, ike'), false);
  assert.equal(watermarkFor('tim', 'timi'), false);
});

test('all: every admin', () => {
  assert.equal(watermarkFor('juwon', 'ALL'), true);
  assert.equal(watermarkFor(null, 'all'), true);
});
