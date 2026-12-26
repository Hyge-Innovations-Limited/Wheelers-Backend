// The Users page download (Timi, 27 Dec 2026): GET /admin/insights/users-export gives owners one .zip of three CSV
// files (users, drivers, riders; CSV since "csv instead of excel format") with everyone on the Users page and their phone numbers; nobody else gets it, and
// every try is written to Activity.
//   node scripts/run-with-env.cjs node --test --test-force-exit test/admin-users-export.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { inflateRawSync } = require('node:zlib');
const { prisma, adminClient } = require('@wheleers/db');
const local = require('../apps/api-gateway/dist/auth/local.js');
const { handleAdminInsightsRoute } = require('../apps/api-gateway/dist/http/admin-insights.route.js');
const { csvPhone, csvText } = require('../apps/api-gateway/dist/analytics/users-export.js');

const SECRET = 'users-export-test-secret-long-enough-for-jwt';
const DEPS = { adminApiKey: 'users-export-test-key', jwtSecret: SECRET };
const PLATFORM_USER_ID = '00000000-0000-0000-0000-000000000001';
const TAG = `x${randomUUID().replace(/-/g, '').slice(0, 10)}`;
const made = { admins: [], users: [], drivers: [], rides: [] };
const phone = () => `+23470${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let rider, driverUser, driver, hidden;

async function person(name, extra = {}) {
  const u = await prisma.user.create({ data: { privyDid: `test:users-export:${randomUUID()}`, name: `${name} ${TAG}`, phone: phone(), ...extra } });
  made.users.push(u.id);
  return u;
}

async function ride(status, fare, createdAt) {
  const r = await prisma.ride.create({
    data: {
      id: randomUUID(), riderId: rider.id, driverId: status === 'COMPLETED' ? driver.id : null, status,
      pickupLat: 6.5158, pickupLng: 3.3898, pickupAddress: 'Pickup street', destLat: 6.452, destLng: 3.438, destAddress: 'Destination street',
      channel: 'WHATSAPP', fareEstimateNgn: fare, riderOfferNgn: fare, agreedFareNgn: fare, fareFinalNgn: status === 'COMPLETED' ? fare : null,
      distanceKm: 5, createdAt, completedAt: status === 'COMPLETED' ? createdAt : null, cancelledAt: status === 'CANCELLED' ? createdAt : null,
    },
  });
  made.rides.push(r.id);
}

async function admin(role, accessSet) {
  const row = await adminClient.create({ username: `t${randomUUID().replace(/-/g, '').slice(0, 12)}`, passwordHash: 'x', name: `Test ${role} ${TAG}`, role });
  if (accessSet) await adminClient.setAccess(row.id, accessSet);
  made.admins.push(row.id);
  return { id: row.id, token: local.createLocalAccessToken(row.id, SECRET, 3600) };
}

/** Call the route the way the gateway does. */
async function get(headers) {
  const path = '/admin/insights/users-export';
  const out = { status: 0, headers: {}, body: undefined };
  const res = { get statusCode() { return out.status; }, set statusCode(v) { out.status = v; }, setHeader(k, v) { out.headers[k.toLowerCase()] = v; }, end(chunk) { out.body = chunk; } };
  const handled = await handleAdminInsightsRoute({ method: 'GET', url: path, headers }, res, DEPS, new URL(path, 'http://localhost'));
  assert.equal(handled, true);
  return out;
}

/** The files of a .zip, read from its central directory as any unzip does. */
function unzip(zip) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'a zip ends with its directory');
  const files = new Map();
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < zip.readUInt16LE(end + 10); i += 1) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50);
    const packed = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    files.set(name, inflateRawSync(zip.subarray(start, start + packed)));
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return files;
}

/** A CSV file as { headers, rows }: each row an object by header. Reads quotes as any spreadsheet does. */
function sheetOf(data) {
  let text = data.toString('utf8');
  assert.equal(text.charCodeAt(0), 0xfeff, 'starts with the byte-order mark Excel needs for ₦ and names');
  text = text.slice(1);
  assert.ok(text.endsWith('\r\n'), 'Windows line ends');
  const records = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 1; } else if (ch === '"') inQuotes = false; else cell += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\r' && text[i + 1] === '\n') { row.push(cell); records.push(row); row = []; cell = ''; i += 1; } else cell += ch;
  }
  const [headers, ...rest] = records;
  for (const r of rest) assert.equal(r.length, headers.length, 'every row has every column');
  return { headers, rows: rest.map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i]]))) };
}
const byPhone = (sheet, number) => sheet.rows.filter((r) => r.Phone === csvPhone(number));

test.before(async () => {
  rider = await person('Rider', { email: `rider-${TAG}@example.com` });
  await prisma.wallet.create({ data: { userId: rider.id, balanceNgn: 1500 } });
  await prisma.referralCode.create({ data: { userId: rider.id, code: `R${TAG}`.toUpperCase() } });
  driverUser = await person('Driver', { role: 'DRIVER' });
  driver = await prisma.driver.create({
    data: { userId: driverUser.id, kycStatus: 'APPROVED', legalName: `Legal ${TAG}`, vehicleMake: 'Toyota', vehicleModel: 'Corolla', vehicleYear: 2012, vehiclePlate: 'LSD123XY', licenceNumber: 'LIC-SECRET-1', totalRides: 7, totalEarningsNgn: 21000, rating: 4.5, ratingCount: 4 },
  });
  made.drivers.push(driver.id);
  hidden = await person('Hidden', { hiddenFromAdmin: true });
  await ride('COMPLETED', 2500, new Date('2026-12-20T10:00:00Z'));
  await ride('CANCELLED', 3000, new Date('2026-12-21T19:30:00Z'));
});

test.after(async () => {
  await prisma.adminActivity.deleteMany({ where: { adminId: { in: made.admins } } }).catch(() => {});
  await prisma.adminUser.deleteMany({ where: { id: { in: made.admins } } }).catch(() => {});
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } }).catch(() => {});
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } }).catch(() => {});
  await prisma.referralCode.deleteMany({ where: { userId: { in: made.users } } }).catch(() => {});
  await prisma.wallet.deleteMany({ where: { userId: { in: made.users } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch(() => {});
  await prisma.$disconnect();
});

test('an owner gets one zip: users, drivers and riders, each person in the right files with their whole number', async () => {
  const owner = await admin('OWNER');
  const got = await get({ authorization: `Bearer ${owner.token}` });
  assert.equal(got.status, 200);
  assert.equal(got.headers['content-type'], 'application/zip');
  assert.match(got.headers['content-disposition'], /^attachment; filename="wheelers-users-\d{4}-\d\d-\d\d\.zip"$/);
  assert.equal(got.headers['cache-control'], 'no-store');

  const files = unzip(got.body);
  assert.deepEqual([...files.keys()], ['users.csv', 'drivers.csv', 'riders.csv']);
  const users = sheetOf(files.get('users.csv'));
  const drivers = sheetOf(files.get('drivers.csv'));
  const riders = sheetOf(files.get('riders.csv'));

  // Everyone is in users; a driver only in drivers, a rider only in riders; the two add up to everyone.
  assert.equal(users.rows.length, drivers.rows.length + riders.rows.length);
  assert.equal(byPhone(users, rider.phone).length, 1);
  assert.equal(byPhone(riders, rider.phone).length, 1);
  assert.equal(byPhone(drivers, rider.phone).length, 0);
  assert.equal(byPhone(users, driverUser.phone).length, 1);
  assert.equal(byPhone(drivers, driverUser.phone).length, 1);
  assert.equal(byPhone(riders, driverUser.phone).length, 0);
  // The hidden test account and the fees account are in none.
  for (const sheet of [users, drivers, riders]) {
    assert.equal(byPhone(sheet, hidden.phone).length, 0);
    assert.equal(sheet.rows.some((r) => r['User ID'] === PLATFORM_USER_ID), false);
  }

  // The rider: who they are, when they joined (Lagos), their rides, money and code.
  const r = byPhone(riders, rider.phone)[0];
  assert.deepEqual(
    [r.Name, r.Email, r['Rides requested'], r['Rides completed'], r['Rides cancelled'], r['Spent (₦)'], r['Last ride'], r['Wallet (₦)'], r['Referral code'], r['Verified rider'], r.Rating, r['User ID']],
    [`Rider ${TAG}`, `rider-${TAG}@example.com`, '2', '1', '1', '2500', '2026-12-21 20:30', '1500', `R${TAG}`.toUpperCase(), 'No', '', rider.id],
  );
  assert.match(r['Joined (day)'], /^\d{4}-\d\d-\d\d$/);
  assert.match(r['Joined (time)'], /^\d\d:\d\d$/);
  assert.equal(byPhone(users, rider.phone)[0].Type, 'Rider');

  // The driver: the car, the papers and what they earned.
  const d = byPhone(drivers, driverUser.phone)[0];
  assert.deepEqual(
    [d.Name, d['Legal name'], d.Papers, d.Status, d['Car make'], d['Car model'], d['Car year'], d.Plate, d.Rating, d.Ratings, d['Rides driven'], d['Earned (₦)'], d['User ID'], d['Driver ID']],
    [`Driver ${TAG}`, `Legal ${TAG}`, 'Verified', 'Offline', 'Toyota', 'Corolla', '2012', 'LSD123XY', '4.5', '4', '7', '21000', driverUser.id, driver.id],
  );
  const inUsers = byPhone(users, driverUser.phone)[0];
  assert.deepEqual([inUsers.Type, inUsers['Rides driven'], inUsers['Earned (₦)']], ['Driver', '7', '21000']);
  assert.deepEqual([byPhone(users, rider.phone)[0]['Rides driven'], byPhone(users, rider.phone)[0]['Earned (₦)']], ['', '']);

  // Never in any file: identity numbers and the licence number.
  for (const sheet of [users, drivers, riders]) {
    assert.equal(sheet.headers.some((h) => /nin|bvn|licence number|password|account number/i.test(h)), false);
    assert.equal(JSON.stringify(sheet.rows).includes('LIC-SECRET-1'), false);
  }

  // Written to Activity, with how many people left the building.
  let logged;
  for (let i = 0; i < 40 && !logged; i += 1) {
    logged = await prisma.adminActivity.findFirst({ where: { adminId: owner.id, kind: 'export' } });
    if (!logged) await wait(50);
  }
  assert.ok(logged, 'the download is in Activity');
  assert.deepEqual([logged.page, logged.flagged, logged.detail.scope, logged.detail.users, logged.detail.drivers + logged.detail.riders], ['/admin/insights/users-export', false, 'users', users.rows.length, users.rows.length]);
});

test('no sign-in gets nothing', async () => {
  const none = await get({});
  assert.equal(none.status, 401);
  assert.equal(String(none.body).includes('PK'), false);
});

test('staff are refused, even with the downloads tick, and the try is flagged', async () => {
  for (const staff of [await admin('STAFF'), await admin('STAFF', { downloads: true, studio: true }), await admin('SUPPORT', { downloads: true })]) {
    const got = await get({ authorization: `Bearer ${staff.token}` });
    assert.ok(got.status === 403 || got.status === 401, `refused (${got.status})`);
    assert.equal(got.headers['content-type'] === 'application/zip', false);
  }
  const ticked = made.admins[made.admins.length - 2];
  let blocked;
  for (let i = 0; i < 40 && !blocked; i += 1) {
    blocked = await prisma.adminActivity.findFirst({ where: { adminId: ticked, kind: 'export-blocked' } });
    if (!blocked) await wait(50);
  }
  assert.ok(blocked, 'the refused try is in Activity');
  assert.deepEqual([blocked.flagged, blocked.detail.scope], [true, 'users']);
});

test('clean: a new sign-up is first, odd names and emails come out plain, nothing runs as a formula', async () => {
  const fresh = await person('=HYPERLINK("http://x")', { email: `  NEW-${TAG}@Example.COM `, phone: '+2348031234567' });
  await prisma.user.update({ where: { id: fresh.id }, data: { name: `ade\n  "Bayo"\u200b🌸 ${TAG}` } });
  const owner = await admin('OWNER');
  const got = await get({ authorization: `Bearer ${owner.token}` });
  const users = sheetOf(unzip(got.body).get('users.csv'));
  // Made at the moment of the download: the person who joined a second ago is there, first.
  assert.equal(users.rows[0]['User ID'], fresh.id);
  const row = users.rows[0];
  assert.equal(row.Phone, '0803 123 4567');
  assert.equal(row.Email, `new-${TAG}@example.com`);
  assert.equal(/[\n\r\u200b🌸]/u.test(row.Name), false);
  assert.match(row.Name, /^ade "Bayo" x/i);
  await prisma.user.update({ where: { id: fresh.id }, data: { name: '=HYPERLINK("http://x")' } });
  const again = sheetOf(unzip((await get({ authorization: `Bearer ${owner.token}` })).body).get('users.csv'));
  assert.equal(again.rows[0].Name.startsWith('='), false);
});

test('phones and cells: written so a spreadsheet keeps them as text', () => {
  assert.equal(csvPhone('+2348031234567'), '0803 123 4567');
  assert.equal(csvPhone('08031234567'), '0803 123 4567');
  assert.equal(csvPhone('+447911123456'), '0044 7911 1234 56');
  assert.equal(csvPhone(null), '');
  assert.equal(csvText('=1+1'), "'=1+1");
  assert.equal(csvText('-5'), "'-5");
  assert.equal(csvText('  two\nlines  '), 'two lines');
});
