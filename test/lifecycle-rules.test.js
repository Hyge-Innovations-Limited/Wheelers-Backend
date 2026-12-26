// Mr James's in-app messages: who is due which, and the limits (lifecycle/rules.ts). Pure: the facts are given.
//
//   npm run build && node --test test/lifecycle-rules.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { driverMessageDue, riderMessageDue, hoursByDay, isNight } = require('../apps/api-gateway/dist/lifecycle/rules.js');
const { LIFECYCLE_MESSAGES, APPROVED_MESSAGE } = require('../apps/api-gateway/dist/lifecycle/messages.js');

const H = 3_600_000;
const D = 24 * H;
// 26 Dec 2026, 14:00 Lagos (13:00 UTC): daytime.
const NOW = new Date('2026-12-26T13:00:00Z');
const at = (msAgo) => new Date(NOW.getTime() - msAgo);
const none = { last: {}, lastAny: null };

const driver = (over = {}) => ({
  userId: 'd1', online: false, approvedAt: at(30 * H), shiftsEver: 0, lastOnlineAt: null, recentShifts: [],
  onlineHoursEver: 0, completedTrips: 0, firstCompletedAt: null, lastCompletedAt: null, recentCompletedAt: [], ...over,
});
const rider = (over = {}) => ({
  userId: 'r1', signedUpAt: at(2 * H), appSince: at(2 * H), ridesEver: 0, firstRide: null, lastRideCreatedAt: null,
  completedRides: 0, firstCompletedAt: null, lastCompletedAt: null, lastEstimateAt: null, ...over,
});

test('the words: no "Drive mode" anywhere, no [2], approval is Mr James\'s', () => {
  for (const [key, m] of Object.entries(LIFECYCLE_MESSAGES)) {
    assert.doesNotMatch(`${m.title} ${m.body}`, /drive mode|\[\d\]/i, key);
    assert.ok(m.title.length <= 100 && m.body.length <= 500, key);
  }
  assert.equal(APPROVED_MESSAGE.title, "You're approved");
  assert.match(APPROVED_MESSAGE.body, /^Your Wheelers driver account is ready/);
});

test('approved, never online: 24 h first, the 72 h one only 48 h after it', () => {
  assert.equal(driverMessageDue(driver({ approvedAt: at(20 * H) }), none, NOW), null);
  assert.equal(driverMessageDue(driver(), none, NOW), 'd_never_online_24h');
  const sent24 = (ago) => ({ last: { d_never_online_24h: at(ago) }, lastAny: at(ago) });
  assert.equal(driverMessageDue(driver({ approvedAt: at(80 * H) }), sent24(30 * H), NOW), null);
  assert.equal(driverMessageDue(driver({ approvedAt: at(80 * H) }), sent24(49 * H), NOW), 'd_never_online_72h');
  // Both sent: nothing more about it.
  const both = { last: { d_never_online_24h: at(10 * D), d_never_online_72h: at(8 * D) }, lastAny: at(8 * D) };
  assert.equal(driverMessageDue(driver({ approvedAt: at(12 * D) }), both, NOW), null);
});

test('online now: nothing about going online; first trip still said', () => {
  assert.equal(driverMessageDue(driver({ online: true }), none, NOW), null);
  assert.equal(driverMessageDue(driver({ online: true, shiftsEver: 3, completedTrips: 1, firstCompletedAt: at(2 * H) }), none, NOW), 'd_first_trip');
});

test('away: 3, 7, 14 (with a trip) and 30 days', () => {
  const away = (days, trips = 1) => driver({ shiftsEver: 5, lastOnlineAt: at(days * D), completedTrips: trips, firstCompletedAt: at(60 * D), lastCompletedAt: at((days + 1) * D) });
  assert.equal(driverMessageDue(away(2), none, NOW), null);
  assert.equal(driverMessageDue(away(4), none, NOW), 'd_away_3d');
  assert.equal(driverMessageDue(away(8), none, NOW), 'd_away_7d');
  assert.equal(driverMessageDue(away(15), none, NOW), 'd_away_14d');
  assert.equal(driverMessageDue(away(15, 0), none, NOW), null);
  assert.equal(driverMessageDue(away(40), none, NOW), 'd_away_30d');
  // The same again only after its gap.
  assert.equal(driverMessageDue(away(40), { last: { d_away_30d: at(20 * D) }, lastAny: at(20 * D) }, NOW), null);
  assert.equal(driverMessageDue(away(40), { last: { d_away_30d: at(61 * D) }, lastAny: at(61 * D) }, NOW), 'd_away_30d');
});

test('online 3 h over 2 shifts, no trip: the first-trip encouragement', () => {
  assert.equal(driverMessageDue(driver({ shiftsEver: 2, onlineHoursEver: 3.5, lastOnlineAt: at(5 * H) }), none, NOW), 'd_no_trip_yet');
});

test('short day yesterday: under 2 h and at most one trip', () => {
  // Yesterday 10:00–11:00 Lagos.
  const shift = { startedAt: new Date('2026-12-25T09:00:00Z'), endedAt: new Date('2026-12-25T10:00:00Z') };
  const f = driver({ shiftsEver: 10, onlineHoursEver: 30, lastOnlineAt: shift.endedAt, recentShifts: [shift], completedTrips: 8, firstCompletedAt: at(40 * D), lastCompletedAt: at(10 * D) });
  assert.equal(driverMessageDue(f, none, NOW), 'd_short_session');
  const long = { startedAt: new Date('2026-12-25T07:00:00Z'), endedAt: new Date('2026-12-25T10:00:00Z') };
  assert.notEqual(driverMessageDue({ ...f, recentShifts: [long] }, none, NOW), 'd_short_session');
});

test('hours by day split a shift over midnight Lagos', () => {
  const days = hoursByDay([{ startedAt: new Date('2026-12-24T22:00:00Z'), endedAt: new Date('2026-12-25T00:00:00Z') }], NOW);
  assert.deepEqual([...days.values()], [1, 1]);
});

test('one a day, and none at night', () => {
  assert.equal(driverMessageDue(driver(), { last: { d_away_3d: at(40 * D) }, lastAny: at(5 * H) }, NOW), null);
  const night = new Date('2026-12-26T21:30:00Z'); // 22:30 Lagos
  assert.equal(isNight(night), true);
  assert.equal(driverMessageDue(driver(), none, night), null);
  assert.equal(riderMessageDue(rider(), none, night), null);
});

test('rider: welcome, then a first app booking straight away (even at night)', () => {
  assert.equal(riderMessageDue(rider({ appSince: at(10 * 60_000) }), none, NOW), null);
  assert.equal(riderMessageDue(rider(), none, NOW), 'r_welcome');
  const booking = rider({ ridesEver: 1, firstRide: { createdAt: at(2 * 60_000), channel: 'APP', status: 'MATCHING' }, lastRideCreatedAt: at(2 * 60_000) });
  const night = new Date('2026-12-26T22:00:00Z'); // 23:00 Lagos
  const nightRide = { createdAt: new Date(night.getTime() - 2 * 60_000), channel: 'APP', status: 'REQUESTED' };
  assert.equal(riderMessageDue(rider({ ridesEver: 1, firstRide: nightRide, lastRideCreatedAt: nightRide.createdAt }), none, night), 'r_first_booking');
  assert.equal(riderMessageDue(booking, { last: { r_welcome: at(30 * 60_000) }, lastAny: at(30 * 60_000) }, NOW), 'r_first_booking');
  const whatsapp = rider({ ridesEver: 1, firstRide: { createdAt: at(2 * 60_000), channel: 'WHATSAPP', status: 'MATCHING' }, lastRideCreatedAt: at(2 * 60_000) });
  assert.notEqual(riderMessageDue(whatsapp, none, NOW), 'r_first_booking');
});

test('rider left a price on screen 10 to 60 minutes ago, nothing booked', () => {
  assert.equal(riderMessageDue(rider({ ridesEver: 3, completedRides: 3, lastEstimateAt: at(20 * 60_000), lastRideCreatedAt: at(9 * D), lastCompletedAt: at(9 * D), firstCompletedAt: at(30 * D) }), none, NOW), 'r_left_booking');
  assert.notEqual(riderMessageDue(rider({ ridesEver: 3, completedRides: 3, lastEstimateAt: at(20 * 60_000), lastRideCreatedAt: at(15 * 60_000), lastCompletedAt: at(9 * D), firstCompletedAt: at(30 * D) }), none, NOW), 'r_left_booking');
  assert.notEqual(riderMessageDue(rider({ lastEstimateAt: at(5 * 60_000) }), none, NOW), 'r_left_booking');
});

test('rider: first ride, second-ride nudge, regular, away', () => {
  assert.equal(riderMessageDue(rider({ ridesEver: 1, completedRides: 1, firstCompletedAt: at(3 * H), lastCompletedAt: at(3 * H), lastRideCreatedAt: at(4 * H) }), none, NOW), 'r_first_ride');
  const one = rider({ ridesEver: 1, completedRides: 1, firstCompletedAt: at(4 * D), lastCompletedAt: at(4 * D), lastRideCreatedAt: at(4 * D + H) });
  assert.equal(riderMessageDue(one, { last: { r_first_ride: at(4 * D) }, lastAny: at(4 * D) }, NOW), 'r_second_ride');
  assert.equal(riderMessageDue(rider({ ridesEver: 3, completedRides: 3, firstCompletedAt: at(20 * D), lastCompletedAt: at(2 * D), lastRideCreatedAt: at(2 * D + H) }), none, NOW), 'r_regular');
  assert.equal(riderMessageDue(rider({ ridesEver: 3, completedRides: 3, firstCompletedAt: at(60 * D), lastCompletedAt: at(20 * D), lastRideCreatedAt: at(20 * D) }), none, NOW), 'r_away_14d');
  assert.equal(riderMessageDue(rider({ ridesEver: 3, completedRides: 3, firstCompletedAt: at(90 * D), lastCompletedAt: at(40 * D), lastRideCreatedAt: at(40 * D) }), none, NOW), 'r_away_30d');
});
