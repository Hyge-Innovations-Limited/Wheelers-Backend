// Questions asked while a trip or price is on screen get a real answer instead
// of the trip card again with "I did not catch that".
//
//   node --test test/booking-questions.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { answerBookingQuestion } = require('../apps/api-gateway/dist/whatsapp/booking-questions.js');

test('"Is it a private vehicle to take two people??" — yes: private ride, up to 4 passengers, fare for the car', () => {
  const answer = answerBookingQuestion('Is it a private vehicle to take two people??');
  assert.ok(answer);
  assert.match(answer, /private ride/i);
  assert.match(answer, /up to 4 passengers/i);
  assert.match(answer, /not per person/i);
});

test('"And what time??" — ride for now, driver search starts on confirm, trip duration included', () => {
  const answer = answerBookingQuestion('And what time??', { durationSeconds: 3060 });
  assert.ok(answer);
  assert.match(answer, /ride for now/i);
  assert.match(answer, /once you confirm/i);
  assert.match(answer, /about 51 min/i);
  assert.match(answer, /later/i);
});

test('at the price step the answer says once you send your price', () => {
  const answer = answerBookingQuestion('what time will the driver come?', { durationSeconds: 600, nextStep: 'price' });
  assert.ok(answer);
  assert.match(answer, /once you send your price/i);
  assert.match(answer, /about 10 min/i);
});

test('several questions in one message are all answered, with fare, distance, payment and greeting', () => {
  const both = answerBookingQuestion('Is it private and what time?');
  assert.match(both, /private ride/i);
  assert.match(both, /ride for now/i);

  const fare = answerBookingQuestion('how much is it?', { suggestedFareNgn: 11850 });
  assert.match(fare, /₦11,850/);
  assert.match(fare, /name your price/i);

  const price = answerBookingQuestion('how far and how much?', {
    distanceKm: 25, durationSeconds: 3060, suggestedFareNgn: 11850, minOfferNgn: 10000, nextStep: 'price',
  });
  assert.match(price, /25\.0 km/);
  assert.match(price, /₦11,850/);
  assert.match(price, /₦10,000/);

  assert.match(answerBookingQuestion('how do I pay?'), /wallet/i);
  assert.match(answerBookingQuestion('hello'), /I'm here/i);
  assert.match(answerBookingQuestion('can it take 5 people?'), /up to 4 passengers/i);
});

test('"is it shared?" is answered with No — a private ride; Pidgin greetings do not trigger distance; "take 2 minutes" is not capacity', () => {
  const shared = answerBookingQuestion('is it a shared ride?');
  assert.match(shared, /^No — Wheelers is a private ride/i);
  const privateQuestion = answerBookingQuestion('is it private?');
  assert.match(privateQuestion, /^Yes — Wheelers is a private ride/i);
  assert.equal(answerBookingQuestion('will it take 2 minutes?'), null, 'not a passenger question');

  const greeting = answerBookingQuestion('how far you dey?');
  assert.match(greeting, /I'm here/i);
  assert.doesNotMatch(greeting, /km|ride for now/i);

  const distance = answerBookingQuestion('how far?', { distanceKm: 25, durationSeconds: 3060 });
  assert.match(distance, /25\.0 km/);
  assert.match(distance, /51 min/);
  assert.doesNotMatch(distance, /ride for now/i, 'a distance question is not a timing question');
});

test('payment answer is accurate: wallet holds the fare, cash only where offered', () => {
  const pay = answerBookingQuestion('can I pay cash?');
  assert.match(pay, /wallet/i);
  assert.match(pay, /cash is offered/i);
});

test('route-confirmation step says reply yes, price step says send your price', () => {
  const route = answerBookingQuestion('what time?', { durationSeconds: 600, nextStep: 'route' });
  assert.match(route, /once you reply \*yes\*/i);
  assert.match(route, /about 10 min/i);
});

test('plain chatter and price answers are not treated as questions', () => {
  assert.equal(answerBookingQuestion('hmm wetin be this'), null);
  assert.equal(answerBookingQuestion('two thousand'), null);
  assert.equal(answerBookingQuestion('yes'), null);
  assert.equal(answerBookingQuestion('Location: 6.5,3.3'), null);
});
