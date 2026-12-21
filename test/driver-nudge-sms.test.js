// The one text each driver gets from `npm run drivers:sms` (Timi, 21 Dec 2026): approved drivers are told they are
// approved (they never read the email); the rest are told what to do in the app; never anything about papers.
const test = require('node:test');
const assert = require('node:assert/strict');
const { nudgeGroup, nudgeText, firstName, APP_LINK } = require('../apps/api-gateway/dist/sms/driver-nudge.js');

const driver = (kycStatus, extra = {}) => ({ kycStatus, name: 'ADEBAYO tunde', rejectedFields: [], fieldStatuses: null, ...extra });

test('first names: tidied; anything odd is left out', () => {
  assert.equal(firstName('ADEBAYO tunde'), 'Adebayo');
  assert.equal(firstName("o'neil"), "O'neil");
  assert.equal(firstName(''), null);
  assert.equal(firstName('0803 123 4567'), null);
  assert.equal(firstName('driver@mail.com'), null);
});

test('each group: the right words, the name, the link, one SMS, never papers', () => {
  const cases = [
    [driver('APPROVED'), 'approved', /^Hi Adebayo, you have been approved to drive with Wheelers\. Open the app and go online/],
    [driver('SUBMITTED'), 'submitted', /^Hi Adebayo, we are checking your sign-up and will text you once you are approved\.$/],
    [driver('REJECTED', { rejectedFields: ['licence'] }), 'needs-fix', /needs a fix: driver's licence\. Open the app to send it again/],
    [driver('REJECTED', { rejectedFields: ['licence', 'selfie', 'vehiclePhotos'] }), 'needs-fix', /driver's licence, face check and vehicle photos\. Open the app to send them again/],
    [driver('REJECTED'), 'needs-fix', /needs a fix\. Open the app to see what to send again/],
    [driver('PENDING'), 'not-started', /^Hi Adebayo, finish signing up to drive and earn\. Open the app and send your documents/],
  ];
  for (const [d, group, words] of cases) {
    const text = nudgeText(d);
    assert.equal(nudgeGroup(d), group);
    assert.match(text, words);
    assert.ok(text.length <= 160 && !text.endsWith('...'), `one SMS: ${text}`);
    assert.doesNotMatch(text, /^Wheelers:/, 'no "Wheelers:" in front: the sender shows it');
    assert.doesNotMatch(text, /registration|roadworth|papers/i, 'nothing about papers');
    if (group !== 'submitted') assert.ok(text.endsWith(APP_LINK), 'ends with the link');
    assert.match(text, /^[\x20-\x7E]+$/, 'plain characters only');
  }
});

test('a long name never pushes the text past one SMS; no name reads as a sentence', () => {
  const long = nudgeText(driver('APPROVED', { name: 'Oluwaseyifunmilayoo' }));
  assert.ok(long.length <= 160 && !long.endsWith('...'), long);
  assert.equal(nudgeText(driver('PENDING', { name: null })), `Finish signing up to drive and earn. Open the app and send your documents: ${APP_LINK}`);
});
