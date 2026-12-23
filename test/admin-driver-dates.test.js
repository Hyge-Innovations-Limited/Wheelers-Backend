// When each step of a driver's sign-up happened, on the admin driver page (Timi, 23 Dec 2026): joined, started sending
// documents, each document sent (the time is in the stored file's name), first and last sent for review, decided,
// and every review round. Users list: when a driver's papers were sent.
//
//   node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/admin-driver-dates.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { prisma, adminMetricsClient } = require('@wheleers/db');
const adminRoute = require('../apps/api-gateway/dist/http/admin.route.js');
const { kycFileSentAt } = require('../apps/api-gateway/dist/storage/driver-kyc-storage.js');

const ADMIN_KEY = 'test-admin-key-dates';
const made = [];
let server;
let base;

const key = (driverId, type, at) => `driver-kyc/${driverId}/${type}-${at.getTime()}-${randomUUID()}.jpg`;
const storage = {
  async getSignedUrl(k) { return `https://signed.test/${k}`; },
  async fileTypeOf() { return 'image/jpeg'; },
};

test.before(async () => {
  console.info = () => {};
  const deps = { jwtSecret: 'x'.repeat(40), adminApiKey: ADMIN_KEY, kycStorage: storage, publisher: { publishNotificationEvent: async () => {} } };
  server = http.createServer((req, res) => {
    const id = new URL(req.url, 'http://x').pathname.split('/').pop();
    void adminRoute.handleAdminGetDriverRoute(req, res, deps, id);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server?.close();
  const driverIds = made.map((d) => d.driverId);
  await prisma.driverKycReview.deleteMany({ where: { driverId: { in: driverIds } } });
  await prisma.driverKycSubmission.deleteMany({ where: { driverId: { in: driverIds } } });
  await prisma.driver.deleteMany({ where: { id: { in: driverIds } } });
  await prisma.user.deleteMany({ where: { id: { in: made.map((d) => d.userId) } } });
  await prisma.$disconnect();
});

test('a stored file name gives the time it was sent; anything else gives nothing', () => {
  const at = new Date('2026-12-20T09:15:00Z');
  assert.equal(kycFileSentAt(`driver-kyc/abc/licence-${at.getTime()}-${randomUUID()}.pdf`).toISOString(), at.toISOString());
  assert.equal(kycFileSentAt(`driver-kyc/abc/vehicle-3-${at.getTime()}-${randomUUID()}.jpg`).toISOString(), at.toISOString());
  assert.equal(kycFileSentAt('test/abc/licence-0.jpg'), null);
  assert.equal(kycFileSentAt(null), null);
  assert.equal(kycFileSentAt(`x/licence-0000000001000-${randomUUID()}.jpg`), null); // 1970: not an upload time
  assert.equal(kycFileSentAt(`x/licence-${Date.now() + 5 * 86_400_000}-${randomUUID()}.jpg`), null); // the future
});

test('the driver page carries every date, each document its own sent time, and every review round', async () => {
  const joined = new Date('2026-12-01T08:00:00Z');
  const licenceAt = new Date('2026-12-02T10:00:00Z');
  const selfieAt = new Date('2026-12-02T10:05:00Z');
  const carAt = [new Date('2026-12-02T10:09:00Z'), new Date('2026-12-04T16:30:00Z')];
  const firstSent = new Date('2026-12-02T10:12:00Z');
  const sentBack = new Date('2026-12-03T09:00:00Z');
  const lastSent = new Date('2026-12-04T16:31:00Z');
  const approved = new Date('2026-12-05T11:00:00Z');

  const user = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'DRIVER', name: 'Dates Driver', createdAt: joined } });
  const driver = await prisma.driver.create({ data: { userId: user.id, kycStatus: 'APPROVED' } });
  made.push({ userId: user.id, driverId: driver.id });
  await prisma.driverKycSubmission.create({
    data: {
      driverId: driver.id, status: 'APPROVED', submittedAt: lastSent, reviewedAt: approved, reviewedBy: 'Juwon',
      licenceImageKey: key(driver.id, 'licence', licenceAt), selfieKey: key(driver.id, 'selfie', selfieAt),
      vehicleImageKeys: [key(driver.id, 'vehicle-0', carAt[0]), key(driver.id, 'vehicle-1', carAt[1])],
      createdAt: firstSent,
    },
  });
  await prisma.driverKycReview.createMany({
    data: [
      { driverId: driver.id, submittedAt: firstSent, reviewedAt: sentBack, outcome: 'REJECTED', reviewedBy: 'Juwon' },
      { driverId: driver.id, submittedAt: lastSent, reviewedAt: approved, outcome: 'APPROVED', reviewedBy: 'Juwon' },
    ],
  });

  const res = await fetch(`${base}/admin/drivers/${driver.id}`, { headers: { 'x-admin-key': ADMIN_KEY } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.dates.joinedAt, joined.toISOString());
  assert.equal(body.dates.startedAt, licenceAt.toISOString()); // the first file, before the record was made
  assert.equal(body.dates.firstSubmittedAt, firstSent.toISOString());
  assert.equal(body.dates.submittedAt, lastSent.toISOString());
  assert.equal(body.dates.approvedAt, approved.toISOString());
  assert.equal(body.submission.licenceSentAt, licenceAt.toISOString());
  assert.equal(body.submission.selfieSentAt, selfieAt.toISOString());
  assert.equal(body.submission.ninSentAt, null);
  assert.deepEqual(body.submission.vehicleImageSentAt, carAt.map((d) => d.toISOString()));
  assert.deepEqual(body.reviews.map((r) => r.outcome), ['APPROVED', 'REJECTED']); // newest first

  const list = await adminMetricsClient.listUsers({ role: 'driver', q: user.id });
  assert.equal(list.items[0].driverPapersSentAt.toISOString(), lastSent.toISOString());
});

test('a driver who never sent papers: no sent time in the list', async () => {
  const user = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'DRIVER', name: 'No Papers' } });
  const driver = await prisma.driver.create({ data: { userId: user.id } });
  made.push({ userId: user.id, driverId: driver.id });
  const list = await adminMetricsClient.listUsers({ role: 'driver', q: user.id });
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].driverPapersSentAt, null);
});
