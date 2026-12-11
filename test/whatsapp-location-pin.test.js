// A WhatsApp shared pin names the spot for the rider's own id, so the per-rider daily Google cap
// (30) is shared with the rider app and the booking page, not skipped.
const test = require('node:test');
const assert = require('node:assert/strict');
const geocoding = require('../apps/api-gateway/dist/LLM/geocoding.js');
const { locationPin } = require('../apps/api-gateway/dist/whatsapp/stages/location-pin.js');

test('a shared pin asks for the spot name with the rider user id as who', async () => {
  const real = geocoding.reverseGeocode;
  const calls = [];
  geocoding.reverseGeocode = async (...args) => { calls.push(args); return null; };
  const realWarn = console.warn; console.warn = () => {};
  try {
    const store = new Map();
    const redisClient = { async get(k) { return store.get(k) ?? null; }, async set(k, v) { store.set(k, v); }, async del(k) { store.delete(k); } };
    const ctx = {
      activeRideId: null, bookingStage: undefined, msgInfo: {}, phone: '2348000000001',
      user: { id: 'user-123' }, deps: { redisClient, googleMapsApiKey: 'k' },
      // Benin City: outside Lagos, so the stage answers and stops there.
      locationLat: 6.335, locationLng: 5.6037,
    };
    assert.equal(await locationPin(ctx), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][3], 'user-123');
  } finally { geocoding.reverseGeocode = real; console.warn = realWarn; }
});
