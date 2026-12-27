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

test('plain chatter and price answers are not treated as questions', () => {
  assert.equal(answerBookingQuestion('hmm wetin be this'), null);
  assert.equal(answerBookingQuestion('two thousand'), null);
  assert.equal(answerBookingQuestion('yes'), null);
  assert.equal(answerBookingQuestion('Location: 6.5,3.3'), null);
});
