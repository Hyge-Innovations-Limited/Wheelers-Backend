// No booking without the Terms and Privacy Policy (Timi, 2 Jan 2027): an account that has not AGREED (declined, or
// never answered) is refused Book now (socket ride:request), Schedule, Group ride and Interstate with code
// CONSENT_REQUIRED; prices still work. BOOKING_NEEDS_CONSENT=off stops it.
//
//   npm run build && node scripts/run-with-env.cjs node --test --test-force-exit test/booking-consent.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma } = require('@wheleers/db');

const { createLocalAccessToken } = require('../apps/api-gateway/dist/auth/local.js');
const { handleRideMessage } = require('../apps/api-gateway/dist/websocket/handlers/ride.handler.js');
const rideRoutes = require('../apps/api-gateway/dist/http/ride.route.js');
const interstate = require('../apps/api-gateway/dist/http/interstate.route.js');
const groupRoutes = require('../apps/api-gateway/dist/http/group-ride.route.js');
const { mayBook } = require('../apps/api-gateway/dist/rides/booking-consent.js');

const SECRET = 'test-secret-booking-consent-0123456789abcdef';
const made = [];
const trip = { pickup: { lat: 6.5244, lng: 3.387, address: 'Akoka' }, destination: { lat: 6.5095, lng: 3.3711, address: 'Yaba' }, offerNgn: 5000 };

test.after(async () => {
  await prisma.user.deleteMany({ where: { id: { in: made } } }).catch(() => {});
  await prisma.$disconnect();
});

async function rider(privacyConsent) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:consent:${id}`, role: 'RIDER', name: 'Consent rider', ...(privacyConsent ? { privacyConsent } : {}) } });
  made.push(id);
  return { id, token: createLocalAccessToken(id, SECRET) };
}

function fakeHttp(method, { token, body } = {}) {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = {
    method,
    url: '/',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    async *[Symbol.asyncIterator]() { for (const chunk of raw) yield chunk; },
  };
  const res = {
    statusCode: 0, body: null, headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    writeHead(code) { this.statusCode = code; },
    end(text) { this.raw = text ? String(text) : ''; this.body = this.raw ? JSON.parse(this.raw) : null; },
  };
  return { req, res };
}

async function post(handler, token, body, deps = {}) {
  const { req, res } = fakeHttp('POST', { token, body });
  await handler(req, res, { jwtSecret: SECRET, ...deps });
  return { status: res.statusCode, body: res.body };
}

const never = { planRoute: async () => { throw new Error('must not be reached'); } };

test('Book now: declined or never answered is refused with CONSENT_REQUIRED before anything is planned', async () => {
  for (const consent of [undefined, 'PENDING', 'DECLINED']) {
    const r = await rider(consent);
    await assert.rejects(
      handleRideMessage('ride:request', trip, { userId: r.id, role: 'RIDER' }, { publishRideEvent: async () => { throw new Error('published'); } }, never, undefined),
      (error) => error.code === 'CONSENT_REQUIRED' && /Accept the Terms and Privacy Policy/.test(error.message),
      String(consent),
    );
  }
});

test('an agreed rider passes the check; BOOKING_NEEDS_CONSENT=off lets anyone through', async () => {
  const agreed = await rider('AGREED');
  const declined = await rider('DECLINED');
  assert.equal(await mayBook(agreed.id), true);
  assert.equal(await mayBook(declined.id), false);
  process.env.BOOKING_NEEDS_CONSENT = 'off';
  try {
    assert.equal(await mayBook(declined.id), true);
  } finally {
    delete process.env.BOOKING_NEEDS_CONSENT;
  }
});

test('Schedule, Interstate and Group ride answer 403 CONSENT_REQUIRED for an account that has not agreed', async () => {
  const r = await rider('DECLINED');
  const body = { scheduledFor: new Date(Date.now() + 2 * 3600_000).toISOString(), ...trip };
  const expect = { error: 'Accept the Terms and Privacy Policy to book a ride.', code: 'CONSENT_REQUIRED' };
  const scheduled = await post(rideRoutes.handleCreateScheduledRideRoute, r.token, body, { routePlanner: never });
  assert.equal(scheduled.status, 403);
  assert.deepEqual(scheduled.body, expect);
  for (const handler of [interstate.handleCreateInterstateBookingRoute, interstate.handleCreateInterstateCharterRoute]) {
    const res = await post(handler, r.token, {});
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, expect);
  }
  const was = process.env.GROUP_RIDE_LIVE;
  process.env.GROUP_RIDE_LIVE = 'on';
  try {
    const group = await post(groupRoutes.handleCreateGroupRideMatchRequestRoute, r.token, {}, { redisClient: undefined });
    assert.equal(group.status, 403);
    assert.deepEqual(group.body, expect);
  } finally {
    if (was === undefined) delete process.env.GROUP_RIDE_LIVE; else process.env.GROUP_RIDE_LIVE = was;
  }
});
