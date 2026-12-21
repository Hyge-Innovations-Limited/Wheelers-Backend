// The 21 Dec 2026 meeting (Timi): vehicle registration needed and roadworthiness optional; a roadworthiness or VIO
// paper issued over six months ago refused; car photos with their places and the open boot required; drivers told
// of their verification by SMS, not email; and a verified driver's new car, sent from Settings and approved by an
// admin. Real Postgres (local), fresh accounts, storage and SMS faked.
//
//   npm run build && node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/driver-new-car.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { prisma } = require('@wheleers/db');
const local = require('../apps/api-gateway/dist/auth/local.js');
const papersRoute = require('../apps/api-gateway/dist/http/driver-papers.route.js');
const kycRoute = require('../apps/api-gateway/dist/http/driver-kyc.route.js');
const adminRoute = require('../apps/api-gateway/dist/http/admin.route.js');
const adminPapers = require('../apps/api-gateway/dist/http/admin-driver-papers.route.js');
const carRoute = require('../apps/api-gateway/dist/http/driver-vehicle-change.route.js');
const sms = require('../apps/api-gateway/dist/sms/driver-sms.js');
const paperNotify = require('../apps/api-gateway/dist/drivers/paper-notify.js');
const { notifyKycDecision } = require('../apps/api-gateway/dist/drivers/kyc-notify.js');

const SECRET = 'test-secret-for-the-new-car-and-sms-tests';
const made = { users: [], admins: [] };
const texts = [];
const told = [];
const stored = [];
const storage = {
  upload: async ({ driverId, type, mimeType }) => { const key = `mem/${driverId}/${type}-${stored.length}`; stored.push({ key, mimeType }); return key; },
  getSignedUrl: async (key) => `https://files.test/${key}`,
  fileTypeOf: async () => 'image/jpeg',
};
const publisher = { publishNotificationEvent: async (event) => { told.push(event); } };
const jpeg = (size = 2000) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size, 7)]).toString('base64');
const pdf = () => Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(2000, 32)]).toString('base64');
const inDays = (n) => new Date(papersRoute.lagosToday().getTime() + n * 86_400_000).toISOString().slice(0, 10);
let server;
let base;

async function driver({ kycStatus = 'APPROVED', phone = '08031234567' } = {}) {
  const user = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'DRIVER', name: 'Car Driver', phone } });
  made.users.push(user.id);
  const row = await prisma.driver.create({ data: { userId: user.id, kycStatus, vehicleMake: 'Toyota', vehicleModel: 'Corolla', vehiclePlate: 'KJA-123-AB', vehicleYear: 2012 } });
  return { id: row.id, userId: user.id, token: local.createLocalAccessToken(user.id, SECRET, 3600) };
}

async function admin() {
  const row = await prisma.adminUser.create({ data: { username: `car-${randomUUID().slice(0, 8)}`, passwordHash: 'x', name: 'Oke Reviewer', role: 'STAFF' } });
  made.admins.push(row.id);
  return local.createLocalAccessToken(row.id, SECRET, 3600);
}

const call = async (token, method, path, body) => {
  const res = await fetch(base + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

test.before(async () => {
  console.info = () => {};
  console.warn = () => {};
  sms.setDriverSmsSender(async (phone, body) => { texts.push({ phone, body }); });
  const deps = { jwtSecret: SECRET, kycStorage: storage, adminApiKey: 'unused-key', publisher };
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    void (async () => {
      if (url.pathname === '/drivers/kyc/photo') return kycRoute.handleDriverKycPhotoRoute(req, res, deps);
      if (url.pathname === '/drivers/kyc/submit') return kycRoute.handleDriverKycSubmitRoute(req, res, deps);
      const one = /^\/admin\/drivers\/([^/]+)$/.exec(url.pathname);
      if (one) return adminRoute.handleAdminGetDriverRoute(req, res, deps, one[1]);
      if (await papersRoute.handleDriverPapersRoute(req, res, deps, url)) return;
      if (await adminPapers.handleAdminDriverPapersRoute(req, res, deps, url)) return;
      if (await carRoute.handleDriverVehicleChangeRoute(req, res, deps, url)) return;
      if (await carRoute.handleAdminVehicleChangeRoute(req, res, deps, url)) return;
      res.statusCode = 404; res.end('{}');
    })();
  });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  const drivers = await prisma.driver.findMany({ where: { userId: { in: made.users } }, select: { id: true } });
  const ids = drivers.map((d) => d.id);
  await prisma.driverVehicleChange.deleteMany({ where: { driverId: { in: ids } } });
  await prisma.driverDocument.deleteMany({ where: { driverId: { in: ids } } });
  await prisma.driverKycSubmission.deleteMany({ where: { driverId: { in: ids } } });
  await prisma.driverKycReview.deleteMany({ where: { driverId: { in: ids } } });
  await prisma.adminActivity.deleteMany({ where: { adminId: { in: made.admins } } });
  await prisma.adminUser.deleteMany({ where: { id: { in: made.admins } } });
  await prisma.userActivityEvent.deleteMany({ where: { userId: { in: made.users } } }).catch(() => {});
  await prisma.driver.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

// ── papers ──────────────────────────────────────────────────────────────────

test('roadworthiness and VIO: one issued over six months ago is refused; an older app that sends no issue date is still taken', async () => {
  assert.equal(papersRoute.monthsBefore(new Date('2026-08-31T00:00:00Z'), 6).toISOString().slice(0, 10), '2026-02-28', 'the last day of a shorter month');
  assert.equal(papersRoute.monthsBefore(new Date('2026-12-21T00:00:00Z'), 6).toISOString().slice(0, 10), '2026-06-21');
  const d = await driver();
  const send = (body) => call(d.token, 'POST', '/drivers/papers', { type: 'roadworthiness', file: jpeg(), expiresOn: inDays(200), ...body });
  const old = await send({});
  assert.equal(old.status, 200, 'no issue date (an app from before): taken');
  assert.equal(old.body.needs.flatMap((n) => n.papers).find((p) => p.type === 'roadworthiness').document.issuedOn, null);
  assert.equal((await send({ issuedOn: 'yesterday' })).body.code, 'BAD_ISSUE_DATE', 'not a date');
  assert.equal((await send({ issuedOn: inDays(2) })).body.code, 'BAD_ISSUE_DATE', 'a day not come yet');
  assert.equal((await send({ issuedOn: inDays(-200) })).body.code, 'TOO_OLD');
  assert.match((await send({ issuedOn: inDays(-200) })).body.error, /over 6 months old/);
  assert.equal((await send({ issuedOn: inDays(-30), expiresOn: inDays(-31) })).body.code, 'EXPIRED');
  const six = papersRoute.monthsBefore(papersRoute.lagosToday(), 6).toISOString().slice(0, 10);
  const ok = await send({ issuedOn: six });
  assert.equal(ok.status, 200, 'six months to the day is still taken');
  const doc = ok.body.needs.flatMap((n) => n.papers).find((p) => p.type === 'roadworthiness').document;
  assert.equal(doc.issuedOn, six);
  // A paper with no such rule is not asked for one.
  assert.equal((await call(d.token, 'POST', '/drivers/papers', { type: 'vehicleRegistration', file: pdf() })).status, 200);
  const staff = await admin();
  const opened = await call(staff, 'GET', `/admin/drivers/${d.id}/papers`);
  assert.equal(opened.body.needs.flatMap((n) => n.papers).find((p) => p.type === 'roadworthiness').document.issuedOn, six, 'the admin sees the issue date');
});

// ── sign-up car photos ──────────────────────────────────────────────────────

test('sign-up car photos: each with its place; front, back and the open boot needed; older apps unchanged', async () => {
  const d = await driver({ kycStatus: 'PENDING' });
  const photo = async (part) => (await call(d.token, 'POST', '/drivers/kyc/photo', { part, image: jpeg() })).body.photo;
  const [licencePhoto, selfiePhoto] = [await photo('licence'), await photo('selfie')];
  const car = [await photo('vehicle'), await photo('vehicle'), await photo('vehicle')];
  const application = { licencePhoto, selfiePhoto, legalName: 'Chidi Obi Nnamdi', vehicleMake: 'Toyota', vehicleModel: 'Sienna', vehiclePlate: 'LND-555-XY', vehicleYear: 2010 };
  const submit = (extra) => call(d.token, 'POST', '/drivers/kyc/submit', { ...application, ...extra });

  let r = await submit({ vehiclePhotos: car.slice(0, 2), vehiclePhotoPlaces: ['front', 'back'] });
  assert.deepEqual([r.status, r.body.code], [400, 'CAR_PHOTOS_NEEDED'], 'no boot photo');
  r = await submit({ vehiclePhotos: car, vehiclePhotoPlaces: ['front', 'back'] });
  assert.deepEqual([r.status, r.body.code], [400, 'BAD_PHOTO'], 'places that do not match the photos');
  r = await submit({ vehiclePhotos: car, vehiclePhotoPlaces: ['front', 'front', 'boot'] });
  assert.equal(r.body.code, 'BAD_PHOTO', 'a place twice');
  r = await submit({ vehiclePhotos: car, vehiclePhotoPlaces: ['front', 'boot', 'back'] });
  assert.equal(r.status, 200);
  const row = await prisma.driverKycSubmission.findUnique({ where: { driverId: d.id } });
  assert.deepEqual(row.vehicleImagePlaces, ['front', 'boot', 'back']);
  const staff = await admin();
  const seen = await call(staff, 'GET', `/admin/drivers/${d.id}`);
  assert.deepEqual(seen.body.submission.vehicleImagePlaces, ['front', 'boot', 'back'], 'the admin labels each photo by its place');

  // An older app: no places, two photos, as before.
  const old = await driver({ kycStatus: 'PENDING' });
  const oldPhoto = async (part) => (await call(old.token, 'POST', '/drivers/kyc/photo', { part, image: jpeg() })).body.photo;
  const o = await call(old.token, 'POST', '/drivers/kyc/submit', { ...application, licencePhoto: await oldPhoto('licence'), selfiePhoto: await oldPhoto('selfie'), vehiclePhotos: [await oldPhoto('vehicle'), await oldPhoto('vehicle')] });
  assert.equal(o.status, 200);
  assert.deepEqual((await call(staff, 'GET', `/admin/drivers/${old.id}`)).body.submission.vehicleImagePlaces, []);
});

// ── SMS ─────────────────────────────────────────────────────────────────────

test('sms: the number as Nigerian networks need it; one plain text of at most 160 characters', () => {
  assert.equal(sms.smsPhone('0803 123 4567'), '+2348031234567');
  assert.equal(sms.smsPhone('2348031234567'), '+2348031234567');
  assert.equal(sms.smsPhone('+447911123456'), '+447911123456');
  assert.equal(sms.smsPhone('12345'), null);
  assert.equal(sms.smsPhone(null), null);
  const long = sms.smsText(`Your hackney permit was not accepted: ${'blurry '.repeat(40)}`);
  assert.ok(long.length <= 160 && long.startsWith('Wheelers: ') && long.endsWith('...'));
  assert.doesNotMatch(long, /[^\x20-\x7e]/, 'plain characters only, so it stays one text');
});

test('the verification decision goes by SMS (no email); a paper sent back too; reminders only at 3 days and once expired', async () => {
  const d = await driver({ phone: '08091112222' });
  texts.length = 0;
  await notifyKycDecision({ publisher, resendApiKey: 'would-email' }, d.id, { outcome: 'APPROVED' });
  await notifyKycDecision({ publisher }, d.id, { outcome: 'REJECTED', fields: ['licence'], reasons: {} });
  await notifyKycDecision({ publisher }, d.id, { outcome: 'REJECTED', fields: ['licence', 'selfie'], reasons: {} });
  await notifyKycDecision({ publisher }, d.id, { outcome: 'REJECTED', fields: [], reasons: {} });
  assert.deepEqual(texts.map((t) => t.phone), Array(4).fill('+2348091112222'));
  assert.deepEqual(texts.map((t) => t.body), [
    "Wheelers: You're approved. Open the Wheelers app and go online to start taking rides.",
    "Wheelers: Your sign-up needs a fix: driver's licence. Open the Wheelers app to send it again.",
    'Wheelers: Your sign-up needs 2 fixes. Open the Wheelers app to see what to send again.',
    'Wheelers: Your sign-up needs a fix. Open the Wheelers app to see what to send again.',
  ]);

  // The number the driver proved is theirs wins over the one on the account.
  await prisma.driver.update({ where: { id: d.id }, data: { verifiedPhone: '+2348077770000' } });
  texts.length = 0;
  await paperNotify.notifyPaperDecision({ publisher }, d.userId, { type: 'insurance', outcome: 'REJECTED', reason: 'The date is cut off.' });
  await paperNotify.notifyPaperDecision({ publisher }, d.userId, { type: 'insurance', outcome: 'APPROVED', reason: null });
  await paperNotify.notifyPaperDecisions({ publisher }, d.userId, { approved: [], sentBack: [{ type: 'insurance', reason: 'x' }, { type: 'hackneyPermit', reason: 'y' }] });
  assert.deepEqual(texts.map((t) => [t.phone, t.body]), [
    ['+2348077770000', 'Wheelers: Your insurance was not accepted: The date is cut off. Open the Wheelers app to send a new one.'],
    ['+2348077770000', 'Wheelers: 2 of your papers were not accepted. Open the Wheelers app to see why and send new ones.'],
  ], 'an approval is a push only');

  // Reminders: the 30- and 14-day ones are a push only; 3 days and expired also a text.
  const today = papersRoute.lagosToday();
  const at = (n) => new Date(today.getTime() + n * 86_400_000);
  await prisma.driverDocument.createMany({ data: [
    { driverId: d.id, type: 'hackneyPermit', fileKey: 'r1', fileType: 'image/jpeg', expiresOn: at(20), status: 'APPROVED' },
    { driverId: d.id, type: 'vehicleLicence', fileKey: 'r2', fileType: 'image/jpeg', expiresOn: at(2), status: 'APPROVED' },
    { driverId: d.id, type: 'lagosVehicle', fileKey: 'r3', fileType: 'image/jpeg', expiresOn: at(-1), status: 'APPROVED' },
  ] });
  texts.length = 0;
  await paperNotify.sendPaperReminders({ publisher }, today);
  const mine = texts.filter((t) => t.phone === '+2348077770000').map((t) => t.body).sort();
  assert.deepEqual(mine, [
    'Wheelers: Your lagos state vehicle paper has expired. Open the Wheelers app to send the renewed one.',
    'Wheelers: Your vehicle licence expires in 2 days. Renew it, then send the new one in the Wheelers app.',
  ]);
  texts.length = 0;
  await paperNotify.sendPaperReminders({ publisher }, today);
  assert.equal(texts.filter((t) => t.phone === '+2348077770000').length, 0, 'each once');

  // No usable number: nothing sent, nothing thrown.
  const none = await driver({ phone: null });
  assert.equal(await sms.textDriver(none.id, 'hello', 'test'), false);
});

// ── a new car ───────────────────────────────────────────────────────────────

test('a new car: only a verified driver; camera photos with front, back and boot; vehicle registration and insurance; one at a time', async () => {
  const pending = await driver({ kycStatus: 'PENDING' });
  assert.equal((await call(pending.token, 'POST', '/drivers/vehicle-change/photo', { place: 'front', image: jpeg() })).body.code, 'NOT_VERIFIED');
  assert.equal((await call(null, 'GET', '/drivers/vehicle-change')).status, 401);

  const d = await driver();
  const first = await call(d.token, 'GET', '/drivers/vehicle-change');
  assert.equal(first.body.change, null);
  assert.deepEqual(first.body.current, { vehicleMake: 'Toyota', vehicleModel: 'Corolla', vehiclePlate: 'KJA-123-AB', vehicleYear: 2012 });
  assert.deepEqual(first.body.needs.filter((n) => n.required).map((n) => n.key), ['registration', 'insurance']);

  const photo = async (place, who = d) => (await call(who.token, 'POST', '/drivers/vehicle-change/photo', { place, image: jpeg() })).body.photo;
  const paper = async (type, file = jpeg(), who = d) => (await call(who.token, 'POST', '/drivers/vehicle-change/paper', { type, file })).body.paper;
  assert.equal((await call(d.token, 'POST', '/drivers/vehicle-change/photo', { place: 'roof', image: jpeg() })).body.code, 'BAD_UPLOAD');
  assert.equal((await call(d.token, 'POST', '/drivers/vehicle-change/photo', { place: 'front', image: pdf() })).body.code, 'BAD_UPLOAD', 'a photo, not a PDF');

  const photos = [{ place: 'front', photo: await photo('front') }, { place: 'back', photo: await photo('back') }, { place: 'boot', photo: await photo('boot') }];
  const reg = await paper('vehicleRegistration', pdf());
  const ins = await paper('insurance');
  const rw = await paper('roadworthiness');
  const car = { vehicleMake: 'Honda', vehicleModel: 'Accord', vehiclePlate: 'lsr 456 cd', vehicleYear: 2016 };
  const papers = [{ type: 'vehicleRegistration', paper: reg }, { type: 'insurance', paper: ins, expiresOn: inDays(300), number: 'POL-77' }];
  const send = (extra) => call(d.token, 'POST', '/drivers/vehicle-change', { ...car, photos, papers, ...extra });

  assert.equal((await send({ vehiclePlate: '!' })).body.code, 'BAD_CAR');
  assert.equal((await send({ vehicleYear: 1970 })).body.code, 'BAD_CAR');
  assert.equal((await send({ photos: photos.slice(0, 2) })).body.code, 'CAR_PHOTOS_NEEDED', 'no boot');
  assert.equal((await send({ photos: [...photos.slice(0, 2), { place: 'boot', photo: photos[0].photo }] })).body.code, 'BAD_PHOTO', 'a front photo sent again as the boot');
  assert.deepEqual((await send({ papers: papers.slice(1) })).body.missing, ['registration']);
  assert.equal((await send({ papers: [...papers, { type: 'roadworthiness', paper: rw, expiresOn: inDays(100), issuedOn: inDays(-300) }] })).body.code, 'TOO_OLD');
  assert.equal((await send({ papers: [papers[0], { type: 'insurance', paper: reg }] })).body.code, 'BAD_PAPER', 'a paper id is for its own type only');
  // Another driver's uploads cannot be used.
  const other = await driver();
  assert.equal((await send({ papers: [papers[0], { type: 'insurance', paper: await paper('insurance', jpeg(), other), expiresOn: inDays(300) }] })).body.code, 'BAD_PAPER');
  assert.equal((await send({ photos: [...photos.slice(0, 2), { place: 'boot', photo: await photo('boot', other) }] })).body.code, 'BAD_PHOTO');

  const sent = await send({ papers: [...papers, { type: 'roadworthiness', paper: rw, expiresOn: inDays(100), issuedOn: inDays(-20) }] });
  assert.equal(sent.status, 200);
  assert.deepEqual([sent.body.change.status, sent.body.change.vehiclePlate], ['PENDING', 'LSR 456 CD']);
  assert.equal((await send({})).body.code, 'ALREADY_WAITING', 'one at a time');
  const back = await call(d.token, 'GET', '/drivers/vehicle-change');
  assert.equal(back.body.change.status, 'PENDING');
  const still = await prisma.driver.findUnique({ where: { id: d.id } });
  assert.equal(still.vehiclePlate, 'KJA-123-AB', 'the car on file is unchanged until an admin approves');
});

test('the admin sees the old car and the new one with its photos and papers, sends it back with a reason, then approves the next', async () => {
  const d = await driver({ phone: '08055556666' });
  await prisma.driverKycSubmission.create({ data: { driverId: d.id, status: 'APPROVED', vehicleImageKeys: ['old-front', 'old-back'], vehicleMake: 'Toyota', vehicleModel: 'Corolla', vehiclePlate: 'KJA-123-AB', vehicleYear: 2012 } });
  await prisma.driverDocument.createMany({ data: [
    { driverId: d.id, type: 'insurance', fileKey: 'old-ins', fileType: 'image/jpeg', expiresOn: new Date(Date.now() + 90 * 86_400_000), status: 'APPROVED' },
    { driverId: d.id, type: 'hackneyPermit', fileKey: 'old-hackney', fileType: 'image/jpeg', expiresOn: new Date(Date.now() + 90 * 86_400_000), status: 'APPROVED' },
  ] });
  const photo = async (place) => (await call(d.token, 'POST', '/drivers/vehicle-change/photo', { place, image: jpeg() })).body.photo;
  const paper = async (type, file = jpeg()) => (await call(d.token, 'POST', '/drivers/vehicle-change/paper', { type, file })).body.paper;
  const request = async () => (await call(d.token, 'POST', '/drivers/vehicle-change', {
    vehicleMake: 'Kia', vehicleModel: 'Rio', vehiclePlate: 'EPE-901-KK', vehicleYear: 2019,
    photos: [{ place: 'boot', photo: await photo('boot') }, { place: 'front', photo: await photo('front') }, { place: 'back', photo: await photo('back') }, { place: 'side', photo: await photo('side') }],
    papers: [{ type: 'vehicleRegistration', paper: await paper('vehicleRegistration', pdf()) }, { type: 'insurance', paper: await paper('insurance'), expiresOn: inDays(365), number: 'NEW-1' }],
  })).body.change;

  const staff = await admin();
  const first = await request();
  assert.equal((await call(d.token, 'GET', '/admin/vehicle-changes')).status, 401, "a driver's login is not an admin's");
  const list = await call(staff, 'GET', '/admin/vehicle-changes');
  const row = list.body.changes.find((c) => c.id === first.id);
  assert.deepEqual([row.from.vehiclePlate, row.to.vehiclePlate], ['KJA-123-AB', 'EPE-901-KK']);
  assert.ok(list.body.pending >= 1);
  const one = await call(staff, 'GET', `/admin/vehicle-changes/${first.id}`);
  assert.deepEqual(one.body.photos.map((p) => p.place), ['boot', 'front', 'back', 'side']);
  assert.match(one.body.photos[0].url, /^https:\/\/files\.test\/mem\//);
  assert.deepEqual(one.body.papers.map((p) => [p.label, p.fileType, p.number, p.expiresOn]), [['Vehicle registration', 'application/pdf', null, null], ['Insurance', 'image/jpeg', 'NEW-1', inDays(365)]]);

  const decide = (id, body) => call(staff, 'POST', `/admin/vehicle-changes/${id}/decide`, body);
  assert.equal((await decide(first.id, { decision: 'reject' })).body.code, 'REASON_NEEDED');
  texts.length = 0;
  told.length = 0;
  assert.equal((await decide(first.id, { decision: 'reject', reason: 'The boot photo is too dark.' })).status, 200);
  assert.equal((await decide(first.id, { decision: 'approve' })).body.code, 'ALREADY_DECIDED');
  await settle();
  assert.deepEqual(texts.map((t) => [t.phone, t.body]), [['+2348055556666', 'Wheelers: Your new car was not accepted: The boot photo is too dark. Open the Wheelers app to send it again.']]);
  assert.equal(told.filter((e) => e.eventType === 'PUSH_SEND' && e.userId === d.userId)[0].title, 'Your new car needs a fix');
  const mine = (await call(d.token, 'GET', '/drivers/vehicle-change')).body.change;
  assert.deepEqual([mine.status, mine.reason], ['REJECTED', 'The boot photo is too dark.']);
  assert.equal((await prisma.driver.findUnique({ where: { id: d.id } })).vehiclePlate, 'KJA-123-AB', 'sent back: nothing changed');

  // Sent again, approved: the new car, its photos and its papers are the driver's; the old car's other papers go.
  const second = await request();
  texts.length = 0;
  assert.equal((await decide(second.id, { decision: 'approve' })).status, 200);
  await settle();
  const now = await prisma.driver.findUnique({ where: { id: d.id } });
  assert.deepEqual([now.vehicleMake, now.vehicleModel, now.vehiclePlate, now.vehicleYear], ['Kia', 'Rio', 'EPE-901-KK', 2019]);
  const sub = await prisma.driverKycSubmission.findUnique({ where: { driverId: d.id } });
  assert.deepEqual(sub.vehicleImagePlaces, ['boot', 'front', 'back', 'side']);
  assert.equal(sub.vehicleImageKeys.length, 4);
  assert.equal(sub.status, 'APPROVED', 'still verified');
  const docs = await prisma.driverDocument.findMany({ where: { driverId: d.id }, orderBy: { type: 'asc' } });
  assert.deepEqual(docs.map((x) => [x.type, x.status, x.number]), [['insurance', 'APPROVED', 'NEW-1'], ['vehicleRegistration', 'APPROVED', null]], "the old car's hackney permit is gone");
  assert.notEqual(docs[0].fileKey, 'old-ins');
  assert.deepEqual(texts.map((t) => t.body), ['Wheelers: Your new car is approved. Riders now see it when you drive.']);
  const log = await prisma.adminActivity.findMany({ where: { adminId: made.admins.at(-1) } });
  assert.deepEqual(log.map((l) => l.detail.what).sort(), ['approved a new car', 'sent back a new car']);
  // The next new car can be sent once this one is decided.
  assert.equal((await call(staff, 'GET', `/admin/vehicle-changes?status=APPROVED`)).body.changes.some((c) => c.id === second.id), true);
});
