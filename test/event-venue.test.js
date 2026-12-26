// A place said as an event's name goes to where the event is held (events/venue.ts). Pure: the list is given.
//
//   npm run build && node --test test/event-venue.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { eventVenueQuery } = require('../apps/api-gateway/dist/events/venue.js');

const EVENTS = [
  { name: 'The Captain BNXN', venue: 'The Lekki Coliseum', area: 'Lekki Phase 1' },
  { name: 'Coca-Cola Rhythm Unplugged', venue: 'Eko Hotel and Suites', area: 'Victoria Island' },
  { name: 'Detty December Fest: Grand Opening Concert', venue: 'Detty December Village', area: 'Lagos' },
  { name: 'GEN Z FEST', venue: 'Nautica Beach Resort', area: 'Elegushi, Lekki' },
  { name: 'Lagos feat. Paris Festival', venue: 'J. Randle Centre', area: 'Onikan, Lagos Island' },
];

test('an event named: its venue and area', () => {
  assert.equal(eventVenueQuery('The Captain BNXN', EVENTS), 'The Lekki Coliseum, Lekki Phase 1');
  assert.equal(eventVenueQuery('captain bnxn concert', EVENTS), 'The Lekki Coliseum, Lekki Phase 1');
  assert.equal(eventVenueQuery('Rhythm Unplugged', EVENTS), 'Eko Hotel and Suites, Victoria Island', 'two words inside the name');
  assert.equal(eventVenueQuery('Detty December Fest', EVENTS), 'Detty December Village', 'the part before the colon; "Lagos" alone is no area');
  assert.equal(eventVenueQuery('genzfest', EVENTS), 'Nautica Beach Resort, Elegushi, Lekki', 'run together');
  assert.equal(eventVenueQuery('Gen-Z Fest, Lagos, Nigeria', EVENTS), 'Nautica Beach Resort, Elegushi, Lekki', 'the ", Lagos, Nigeria" a Flow adds');
});

test('anything else: null, the words are looked up as said', () => {
  for (const said of ['Lagos', 'Lekki', 'Eko Hotel', 'Ikeja City Mall', 'Unplugged', 'Paris', 'fest', '', 'December']) {
    assert.equal(eventVenueQuery(said, EVENTS), null, said);
  }
  assert.equal(eventVenueQuery('The Captain BNXN', []), null, 'over: off the list, so just words');
});
