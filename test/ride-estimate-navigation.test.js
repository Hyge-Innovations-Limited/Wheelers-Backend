// A driver's navigation line asks POST /rides/estimate for the route (app lib/use-live-route.ts). It is not a rider
// looking at a price, so it must not be logged as ride_estimate_requested (Timi, 31 Dec 2026: the analytics price
// checks counted drivers on trips). A rider's price check still is. No database: the user lookup and the activity
// log are stand-ins.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const db = require('@wheleers/db');
const local = require('../apps/api-gateway/dist/auth/local.js');
const { handleRideEstimateRoute } = require('../apps/api-gateway/dist/http/ride.route.js');

const SECRET = 'test-secret-ride-estimate-navigation';
const USER_ID = '00000000-0000-4000-8000-0000000000e1';
const logged = [];
let server;
let base;

const routePlanner = {
  planRoute: async () => ({
    distanceKm: 7.8,
    durationSeconds: 1500,
    suggestedFareNgn: 5050,
    minOfferNgn: 4200,
    ratePerKmNgn: 300,
    geometry: { type: 'LineString', coordinates: [{ lat: 6.6, lng: 3.35 }, { lat: 6.55, lng: 3.37 }] },
    ridePrice: null,
  }),
};

const realFindById = db.userClient.findById;
const realRecord = db.activityClient.record;

test.before(async () => {
  db.userClient.findById = async (id) => ({ id, sessionsEndedAt: null });
  db.activityClient.record = async (row) => {
    logged.push(row);
  };
  server = http.createServer((req, res) => {
    void handleRideEstimateRoute(req, res, { jwtSecret: SECRET, routePlanner });
  });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  db.userClient.findById = realFindById;
  db.activityClient.record = realRecord;
  await new Promise((resolve) => server.close(resolve));
});

async function estimate(extra) {
  const token = local.createLocalAccessToken(USER_ID, SECRET, 3600);
  const response = await fetch(`${base}/rides/estimate`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      pickup: { lat: 6.6018, lng: 3.3515, address: 'Ikeja' },
      destination: { lat: 6.5244, lng: 3.3792, address: 'Yaba' },
      stops: [],
      ...extra,
    }),
  });
  const body = await response.json();
  // logActivity does not wait for the write: give it its turn.
  await new Promise((resolve) => setImmediate(resolve));
  return { status: response.status, body };
}

test('a rider price check is logged as ride_estimate_requested', async () => {
  logged.length = 0;
  const { status, body } = await estimate({});
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.suggestedFareNgn, 5050);
  const rows = logged.filter((row) => row.eventType === 'ride_estimate_requested');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].userId, USER_ID);
});

test('a driver navigation route is answered the same but not logged', async () => {
  logged.length = 0;
  const { status, body } = await estimate({ purpose: 'navigation' });
  assert.equal(status, 200, JSON.stringify(body));
  assert.ok(Array.isArray(body.route.coordinates) && body.route.coordinates.length > 1, 'the route line still comes back');
  assert.equal(logged.filter((row) => row.eventType === 'ride_estimate_requested').length, 0);
});

test('any other purpose is still logged (only navigation is left out)', async () => {
  logged.length = 0;
  const { status } = await estimate({ purpose: 'something-else' });
  assert.equal(status, 200);
  assert.equal(logged.filter((row) => row.eventType === 'ride_estimate_requested').length, 1);
});
