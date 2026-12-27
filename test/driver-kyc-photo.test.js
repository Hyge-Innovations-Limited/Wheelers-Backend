// Sending the application one photo at a time (13 Dec 2026): a cheap phone
// could not build the one 20–50 MB request that carried the licence, the
// selfie and up to ten car photos, and showed "Your application was not sent".
// POST /drivers/kyc/photo stores one photo and answers an id; Submit and Send
// for review take the ids in place of the photos. Older apps still send the
// photos themselves. Real Postgres (local), fresh accounts per test, storage
// faked.
//
//   npm -w @wheleers/db run build && npm -w @wheleers/api-gateway run build
//   node scripts/run-with-env.cjs node --test --test-force-exit test/driver-kyc-photo.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');

const kycRoute = require('../apps/api-gateway/dist/http/driver-kyc.route.js');
const adminRoute = require('../apps/api-gateway/dist/http/admin.route.js');
const fields = require('../apps/api-gateway/dist/drivers/kyc-fields.js');
const local = require('../apps/api-gateway/dist/auth/local.js');

const JWT_SECRET = 'test-secret-that-is-at-least-32-characters-long';
const ADMIN_KEY = 'test-admin-key';
const prisma = new PrismaClient();
const made = [];
const uploads = [];
let base;
let httpServer;
let failUploads = false;

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString('base64');
const PDF = Buffer.from('%PDF-1.4 a licence').toString('base64');

const storage = {
  async upload({ driverId, type, mimeType }) {
    if (failUploads) throw new Error('R2 is down');
    const ext = mimeType === 'application/pdf' ? 'pdf' : mimeType === 'image/png' ? 'png' : 'jpg';
    const key = `test/${driverId}/${type}-${uploads.length}.${ext}`;
    uploads.push({ key, mimeType, driverId, type });
    return key;
  },
  async getSignedUrl(key) {
    return `https://signed.test/${key}`;
  },
  async fileTypeOf(key) {
    return key.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg';
  },
};

test.before(async () => {
  console.info = () => {};
  console.warn = () => {};
  console.error = () => {};
  const deps = {
    jwtSecret: JWT_SECRET, kycStorage: storage, adminApiKey: ADMIN_KEY,
    publisher: { publishNotificationEvent: async () => {} },
  };
  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    const admin = path.match(/^\/admin\/drivers\/([^/]+)\/(reject|field-review)$/);
    if (path === '/drivers/kyc/photo') return kycRoute.handleDriverKycPhotoRoute(req, res, deps);
    if (path === '/drivers/kyc/submit') return kycRoute.handleDriverKycSubmitRoute(req, res, deps);
    if (path === '/drivers/kyc/resubmit') return kycRoute.handleDriverKycResubmitRoute(req, res, deps);
    if (admin && admin[2] === 'reject') return adminRoute.handleAdminRejectDriverRoute(req, res, deps, admin[1]);
    if (admin && admin[2] === 'field-review') return adminRoute.handleAdminFieldReviewRoute(req, res, deps, admin[1]);
    res.statusCode = 404; res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  httpServer = server;
});

test.after(async () => {
  httpServer?.close();
  const userIds = made.map((d) => d.userId);
  const driverIds = made.map((d) => d.driverId);
  await prisma.driverKycReview.deleteMany({ where: { driverId: { in: driverIds } } });
  await prisma.driverKycSubmission.deleteMany({ where: { driverId: { in: driverIds } } });
  await prisma.driver.deleteMany({ where: { id: { in: driverIds } } });
  await prisma.userActivityEvent.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

async function newDriver(kycStatus = 'PENDING') {
  const userId = randomUUID();
  await prisma.user.create({ data: { id: userId, privyDid: `test:kyc-photo:${userId}`, role: 'DRIVER', name: 'Test Driver' } });
  const driver = await prisma.driver.create({ data: { userId, kycStatus, verifiedPhone: '+234803' + String(Math.floor(Math.random() * 1e7)).padStart(7, '0'), phoneVerifiedAt: new Date() } });
  const d = { userId, driverId: driver.id, token: local.createLocalAccessToken(userId, JWT_SECRET) };
  made.push(d);
  return d;
}

async function call(method, path, { token, admin, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (admin) headers['x-admin-key'] = ADMIN_KEY;
  const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function photo(d, part, image = JPEG) {
  const r = await call('POST', '/drivers/kyc/photo', { token: d.token, body: { part, image } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(typeof r.body.photo, 'string');
  return r.body.photo;
}

const car = { vehicleMake: 'Toyota', vehicleModel: 'Camry', vehiclePlate: 'LAG23469', vehicleYear: 2019 };
const submission = (driverId) => prisma.driverKycSubmission.findUnique({ where: { driverId } });
const kycOf = async (driverId) => (await prisma.driver.findUnique({ where: { id: driverId } })).kycStatus;

/** Every photo sent on its own, then a Submit that carries only ids. */
async function sentOneByOne(d, vehicleCount = 7) {
  const licencePhoto = await photo(d, 'licence', PDF);
  const selfiePhoto = await photo(d, 'selfie');
  const vehiclePhotos = [];
  for (let i = 0; i < vehicleCount; i += 1) vehiclePhotos.push(await photo(d, 'vehicle'));
  return { licencePhoto, selfiePhoto, vehiclePhotos };
}

test('photos sent one by one, then a Submit with only their ids: under review with exactly those files, none stored twice', async () => {
  const d = await newDriver();
  const ids = await sentOneByOne(d);
  const storedBefore = uploads.filter((u) => u.driverId === d.driverId).map((u) => u.key);
  assert.equal(storedBefore.length, 9);

  const body = { ...ids, ...car, selfieCheck: 'passed', legalName: 'Ada Obi' };
  // The whole Submit is small now: ids, not photos.
  assert.ok(JSON.stringify(body).length < 5_000);
  const r = await call('POST', '/drivers/kyc/submit', { token: d.token, body });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await kycOf(d.driverId), 'SUBMITTED');

  const s = await submission(d.driverId);
  assert.equal(s.licenceImageKey, storedBefore[0]);
  assert.match(s.licenceImageKey, /\.pdf$/);
  assert.equal(s.selfieKey, storedBefore[1]);
  assert.equal(s.selfieCheck, 'passed');
  assert.deepEqual(s.vehicleImageKeys, storedBefore.slice(2));
  assert.equal(uploads.filter((u) => u.driverId === d.driverId).length, 9, 'Submit stored nothing again');
});

test("another driver's photo id, a licence id used as the selfie, or a changed id: refused, nothing changes", async () => {
  const other = await newDriver();
  const theirs = await sentOneByOne(other);
  const d = await newDriver();
  const mine = await sentOneByOne(d);

  const stolen = await call('POST', '/drivers/kyc/submit', { token: d.token, body: { ...mine, selfiePhoto: theirs.selfiePhoto, ...car } });
  assert.equal(stolen.status, 400);
  assert.equal(stolen.body.code, 'BAD_PHOTO');

  const swapped = await call('POST', '/drivers/kyc/submit', { token: d.token, body: { ...mine, selfiePhoto: mine.licencePhoto, ...car } });
  assert.equal(swapped.body.code, 'BAD_PHOTO');

  const [keyPart, sig] = mine.vehiclePhotos[0].split('.');
  const forged = `${Buffer.from(`test/${d.driverId}/vehicle-x.jpg`).toString('base64url')}.${sig}`;
  const changed = await call('POST', '/drivers/kyc/submit', { token: d.token, body: { ...mine, vehiclePhotos: [forged, ...mine.vehiclePhotos.slice(1)], ...car } });
  assert.equal(changed.body.code, 'BAD_PHOTO');
  assert.ok(keyPart.length > 0);

  const huge = await call('POST', '/drivers/kyc/submit', { token: d.token, body: { ...mine, licencePhoto: 'a'.repeat(100_000), ...car } });
  assert.equal(huge.body.code, 'BAD_PHOTO');

  assert.equal(await kycOf(d.driverId), 'PENDING');
  assert.equal(await submission(d.driverId), null);
});

test('more than ten car photo ids: the first ten are kept; front and back (two) are enough; one: still asked for', async () => {
  const d = await newDriver();
  const ids = await sentOneByOne(d, 12);
  const r = await call('POST', '/drivers/kyc/submit', { token: d.token, body: { ...ids, ...car } });
  assert.equal(r.status, 200);
  assert.equal((await submission(d.driverId)).vehicleImageKeys.length, 10);

  const two = await newDriver();
  const pair = await sentOneByOne(two, 2);
  const ok = await call('POST', '/drivers/kyc/submit', { token: two.token, body: { ...pair, ...car } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual((await submission(two.driverId)).vehicleImageKeys, pair.vehiclePhotos.map((id) => kycRoute.keyOfPhotoId(JWT_SECRET, two.driverId, 'vehicle', id)), 'front then back, in the order sent');

  const three = await newDriver();
  const withSide = await sentOneByOne(three, 3);
  assert.equal((await call('POST', '/drivers/kyc/submit', { token: three.token, body: { ...withSide, ...car } })).status, 200);
  assert.equal((await submission(three.driverId)).vehicleImageKeys.length, 3);

  const few = await newDriver();
  const short = await sentOneByOne(few, 1);
  const r2 = await call('POST', '/drivers/kyc/submit', { token: few.token, body: { ...short, ...car } });
  assert.equal(r2.status, 400);
  assert.equal(await kycOf(few.driverId), 'PENDING');
});

test('Send for review after a rejection takes ids too, and only for what was sent back', async () => {
  const d = await newDriver();
  assert.equal((await call('POST', '/drivers/kyc/submit', { token: d.token, body: { ...(await sentOneByOne(d)), ...car } })).status, 200);
  for (const field of fields.KYC_FIELDS) {
    const no = field === 'selfie';
    const r = await call('POST', `/admin/drivers/${d.driverId}/field-review`, {
      admin: true, body: { field, status: no ? 'rejected' : 'approved', reason: no ? 'face not clear' : '' },
    });
    assert.equal(r.status, 200);
  }
  assert.equal((await call('POST', `/admin/drivers/${d.driverId}/reject`, { admin: true, body: { rejectedFields: ['selfie'], reason: 'selfie' } })).status, 200);
  const before = await submission(d.driverId);

  const selfiePhoto = await photo(d, 'selfie');
  const r = await call('POST', '/drivers/kyc/resubmit', { token: d.token, body: { selfiePhoto, selfieCheck: 'skipped' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.resubmitted, ['selfie']);
  const after = await submission(d.driverId);
  assert.notEqual(after.selfieKey, before.selfieKey);
  assert.equal(after.selfieCheck, 'skipped');
  assert.equal(after.licenceImageKey, before.licenceImageKey);
  assert.deepEqual(after.vehicleImageKeys, before.vehicleImageKeys);
});

test('the photo route: an approved driver, a missing part or image, signed out, and storage down are each refused in words', async () => {
  const approved = await newDriver('APPROVED');
  const a = await call('POST', '/drivers/kyc/photo', { token: approved.token, body: { part: 'selfie', image: JPEG } });
  assert.equal(a.status, 409);
  assert.equal(a.body.code, 'ALREADY_APPROVED');

  const d = await newDriver();
  for (const body of [{ part: 'nin', image: JPEG }, { part: 'selfie' }, { part: 'selfie', image: '' }, { image: JPEG }]) {
    const r = await call('POST', '/drivers/kyc/photo', { token: d.token, body });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'BAD_UPLOAD');
  }
  assert.equal((await call('POST', '/drivers/kyc/photo', { body: { part: 'selfie', image: JPEG } })).status, 401);

  failUploads = true;
  try {
    const down = await call('POST', '/drivers/kyc/photo', { token: d.token, body: { part: 'selfie', image: JPEG } });
    assert.equal(down.status, 500);
    assert.equal(down.body.error, 'That photo was not saved. Please try again.');
  } finally {
    failUploads = false;
  }
});

test('a big licence PDF (12 MB) that the one-request Submit took is taken on its own too', async () => {
  const d = await newDriver();
  const big = Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.alloc(12 * 1024 * 1024, 0x20)]).toString('base64');
  const r = await call('POST', '/drivers/kyc/photo', { token: d.token, body: { part: 'licence', image: big } });
  assert.equal(r.status, 200);
  assert.match(uploads.at(-1).key, /\.pdf$/);
});

test('an older app that sends every photo in one request still works as before', async () => {
  const d = await newDriver();
  const r = await call('POST', '/drivers/kyc/submit', {
    token: d.token,
    body: { licenceImage: PDF, selfieImage: JPEG, vehicleImages: Array.from({ length: 7 }, () => JPEG), ...car },
  });
  assert.equal(r.status, 200);
  const s = await submission(d.driverId);
  assert.match(s.licenceImageKey, /\.pdf$/);
  assert.equal(s.vehicleImageKeys.length, 7);
});

test('a photo id is only read when it is short and well formed', () => {
  const driverId = randomUUID();
  const key = `kyc/${driverId}/selfie-1.jpg`;
  const id = kycRoute.photoIdFor(JWT_SECRET, driverId, 'selfie', key);
  assert.equal(kycRoute.keyOfPhotoId(JWT_SECRET, driverId, 'selfie', id), key);
  assert.equal(kycRoute.keyOfPhotoId(JWT_SECRET, driverId, 'vehicle', id), null);
  assert.equal(kycRoute.keyOfPhotoId('another-secret-that-is-at-least-32-chars', driverId, 'selfie', id), null);
  assert.equal(kycRoute.keyOfPhotoId(JWT_SECRET, randomUUID(), 'selfie', id), null);
  for (const bad of [undefined, null, 42, '', 'no-dot', `${id}.extra`, `.${id}`, 'x'.repeat(601)]) {
    assert.equal(kycRoute.keyOfPhotoId(JWT_SECRET, driverId, 'selfie', bad), null);
  }
  // A key outside this driver's own folder is never accepted, even when signed.
  const elsewhere = kycRoute.photoIdFor(JWT_SECRET, driverId, 'selfie', 'kyc/someone-else/selfie.jpg');
  assert.equal(kycRoute.keyOfPhotoId(JWT_SECRET, driverId, 'selfie', elsewhere), null);
});

test('no sign-up without a proved phone number: refused before anything is stored, and nothing changes', async () => {
  const d = await newDriver();
  const ids = await sentOneByOne(d, 2);
  await prisma.driver.update({ where: { id: d.driverId }, data: { verifiedPhone: null, phoneVerifiedAt: null } });
  const r = await call('POST', '/drivers/kyc/submit', { token: d.token, body: { ...ids, ...car, selfieCheck: 'passed', legalName: 'Ada Obi' } });
  assert.deepEqual([r.status, r.body.code], [400, 'PHONE_NOT_VERIFIED']);
  assert.equal(await kycOf(d.driverId), 'PENDING');
  assert.equal(await submission(d.driverId), null);
});
