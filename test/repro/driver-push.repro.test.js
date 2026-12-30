// Repro for "drivers on the driver app do not receive push notifications".
// Issue Hunter S0 (plan 2026-10-28-driver-status-recording-stops).
//
// Tests marked CONTROL pass today and pin down what is NOT broken.
// Every other test FAILS today and names one cause.
//
//   npm -w @wheleers/api-gateway run build && node --test --test-force-exit test/repro/driver-push.repro.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { handleRideEvent } = require('../../apps/api-gateway/dist/kafka/consumer.js');

const realConsole = { ...console };
test.beforeEach(() => { console.log = console.info = console.warn = console.error = () => {}; });
test.afterEach(() => { Object.assign(console, realConsole); });

function memoryRedis() {
  const store = new Map();
  return {
    store,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async set(k, v) { store.set(k, v); },
    async del(k) { store.delete(k); },
    async setIfNotExists(k, v) { if (store.has(k)) return false; store.set(k, v); return true; },
    async send() { return null; },
  };
}
/** `isUserConnected` is whatever the test says: the real registry's answer for a socket that is open. */
function world(isUserConnected, flag = false) {
  const toApp = [];
  const pushes = [];
  return {
    toApp, pushes,
    deps: {
      driverStatusPushes: flag,
      registry: {
        sendToUser: async (userId, type, payload) => { toApp.push({ userId, type, payload }); },
        isUserConnected,
        hasUser: () => true,
      },
      redisClient: memoryRedis(),
      publisher: {
        publishRideEvent: async () => {}, publishDriverEvent: async () => {}, publishWalletEvent: async () => {},
        publishNotificationEvent: async (e) => { if (e.eventType === 'PUSH_SEND') pushes.push(e); },
      },
    },
  };
}
const now = () => new Date().toISOString();
const DRIVER_USER = '00000000-0000-4000-8000-0000000000d1';

// ---- (f) a bid status the driver is told about on the socket only ----
test('(f) the rider is paying for this driver: a driver away from the app gets a push, not only a socket message', async () => {
  const w = world(async () => false, true); // no socket at all; DRIVER_STATUS_PUSHES_ENABLED on
  await handleRideEvent({ eventType: 'RIDE_RIDER_PAYING', rideId: 'ride-1', riderId: 'rider-1', driverUserId: DRIVER_USER, timestamp: now() }, w.deps, new Map());
  assert.equal(w.toApp.filter((m) => m.type === 'ride:rider_paying').length, 1, 'the socket message is sent');
  assert.equal(w.pushes.filter((p) => p.userId === DRIVER_USER).length, 1, 'BUG: nothing reaches a driver whose app is away');
});

// ---- (b) Redis/registry error counted as "connected" ----
test('(b) latent: when presence cannot be read, the driver is pushed (today the error counts as connected and nothing is sent)', async () => {
  const w = world(async () => { throw new Error('redis down'); });
  // The real registry swallows Redis errors itself (returns false), so this only bites if isUserConnected ever throws.
  await handleRideEvent({
    eventType: 'RIDE_OFFER_SENT', rideId: 'ride-2', riderId: 'rider-2', driverId: 'drv-2', driverUserId: DRIVER_USER,
    pickup: { lat: 6.5, lng: 3.3, address: 'Akoka' }, destination: { lat: 6.51, lng: 3.37, address: 'Yaba' }, stops: [],
    fareEstimateNgn: 3000, riderOfferNgn: 3500, suggestedFareNgn: 3000, paymentMethod: 'WALLET', repriced: true,
    expiresAt: new Date(Date.now() + 60000).toISOString(), bidsCloseAt: new Date(Date.now() + 60000).toISOString(), timestamp: now(),
  }, w.deps, new Map()).catch(() => {});
  assert.equal(w.pushes.filter((p) => p.userId === DRIVER_USER).length, 1, 'BUG: a presence error is treated as "connected"');
});

// ---- CONTROL (a): connected means no push, whatever state the app is in ----
test('CONTROL (a): a driver with an open socket gets NO push for a repriced request, even if the app is in the background (the gateway has no way to know)', async () => {
  const w = world(async () => true);
  await handleRideEvent({
    eventType: 'RIDE_OFFER_SENT', rideId: 'ride-3', riderId: 'rider-3', driverId: 'drv-3', driverUserId: DRIVER_USER,
    pickup: { lat: 6.5, lng: 3.3, address: 'Akoka' }, destination: { lat: 6.51, lng: 3.37, address: 'Yaba' }, stops: [],
    fareEstimateNgn: 3000, riderOfferNgn: 3500, suggestedFareNgn: 3000, paymentMethod: 'WALLET', repriced: true,
    expiresAt: new Date(Date.now() + 60000).toISOString(), bidsCloseAt: new Date(Date.now() + 60000).toISOString(), timestamp: now(),
  }, w.deps, new Map()).catch(() => {});
  assert.equal(w.pushes.length, 0);
});

// ---- CONTROL (f): a new request is NOT gated by presence; ride-service pushes it for every driver ----
test('CONTROL (f): ride-service sends PUSH_SEND "ride:request" for every driver of a broadcast', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../apps/ride-service/src/producers/ride-events.producer.ts'), 'utf8');
  assert.match(src, /eventType: 'PUSH_SEND'[\s\S]{0,400}type: 'ride:request'/);
});

// ---- (c) + (d) + (e): the driver app. Read from the app repo; skipped if it is not next to this one. ----
const APP = path.resolve(__dirname, '../../../Wheelersapp');
const haveApp = fs.existsSync(path.join(APP, 'app.json'));

test('(e)/(d) Android build has Firebase config (google-services.json), without which an Android phone cannot get an Expo push token at all', { skip: !haveApp && 'app repo not found' }, () => {
  const appJson = JSON.parse(fs.readFileSync(path.join(APP, 'app.json'), 'utf8'));
  const cfg = fs.readFileSync(path.join(APP, 'app.config.js'), 'utf8');
  const configured = Boolean(appJson.expo?.android?.googleServicesFile) || /googleServicesFile/.test(cfg);
  assert.ok(configured, 'BUG: neither app.json nor app.config.js sets android.googleServicesFile');
});

test('(c) the app creates an Android notification channel before asking for a push token', { skip: !haveApp && 'app repo not found' }, () => {
  const src = fs.readFileSync(path.join(APP, 'lib/notifications.tsx'), 'utf8');
  assert.match(src, /setNotificationChannelAsync/, 'BUG: no channel is created, pushes land on the default one');
});

test('(d) a failed token registration is logged / retried, not swallowed silently', { skip: !haveApp && 'app repo not found' }, () => {
  const src = fs.readFileSync(path.join(APP, 'lib/notifications.tsx'), 'utf8');
  const body = src.slice(src.indexOf('const registerDeviceToken'), src.indexOf('const refreshNotifications'));
  assert.match(body, /catch\s*(\([^)]*\))?\s*\{[^}]*(console\.|log|report|retry)/s, 'BUG: catch {} ignores every error, including "Default FirebaseApp is not initialized"');
});
