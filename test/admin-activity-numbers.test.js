// Who sees all of the Activity page (Timi, 31 Dec 2026: "only me and Ike"): ADMIN_ACTIVITY_FULL.
//   node --test test/admin-activity-numbers.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { activityFullFor, limitedPeople } = require('../apps/api-gateway/dist/admin/activity-numbers.js');

const staff = (username) => ({ adminId: 'a1', role: 'STAFF', username });
const owner = (username) => ({ adminId: 'a2', role: 'OWNER', username });

test('a list of usernames: only them, any case and spacing, whatever their role', () => {
  assert.equal(activityFullFor(owner('Timi'), 'timi, ike'), true);
  assert.equal(activityFullFor(staff('IKE'), 'timi, ike'), true);
  assert.equal(activityFullFor(staff('juwon'), 'timi, ike'), false);
  assert.equal(activityFullFor(owner('someoneelse'), 'timi, ike'), false, 'an owner not named is limited too');
  assert.equal(activityFullFor(staff('tim'), 'timi'), false);
  assert.equal(activityFullFor(staff(null), 'timi'), false);
});

test('unset or empty: owners only', () => {
  assert.equal(activityFullFor(owner('timi'), undefined), true);
  assert.equal(activityFullFor(staff('ike'), '  '), false);
  assert.equal(activityFullFor({ adminId: 'a3', role: 'SUPPORT', username: 'desk' }, undefined), false);
});

test('all: every admin', () => {
  assert.equal(activityFullFor(staff('juwon'), 'ALL'), true);
});

test('the admin API key always sees it all', () => {
  assert.equal(activityFullFor({ adminId: null, role: 'OWNER', username: null }, 'timi'), true);
});

test('everyone else sees half the people, rounded up (Timi, 1 Jan 2027: 27 shows as 14)', () => {
  assert.deepEqual([27, 12, 2, 1, 0].map(limitedPeople), [14, 6, 1, 1, 0]);
});
