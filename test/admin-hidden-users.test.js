// Test and staff accounts out of the admin Users list (Timi, 23 Dec 2026: "don't wanna see these people, they're fake
// users"). User.hiddenFromAdmin drops them from the list, its total and the four driver counts; nothing else changes.
// npm run users:hide finds them by phone (any shape), email or name:"Exact Name", and changes nothing without --save.
//
//   node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/admin-hidden-users.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { prisma, adminMetricsClient } = require('@wheleers/db');

const tag = `hide${randomUUID().slice(0, 6)}`;
const made = [];
async function driver(name, data = {}) {
  const user = await prisma.user.create({
    data: { privyDid: `did:test:${randomUUID()}`, role: 'DRIVER', name: `${name} ${tag}`, ...data },
  });
  made.push(user.id);
  await prisma.driver.create({ data: { userId: user.id, kycStatus: 'APPROVED' } });
  return user;
}
const hide = (...args) =>
  execFileSync('node', ['scripts/users-hide.mjs', ...args], { encoding: 'utf8', env: process.env });

test.after(async () => {
  await prisma.driver.deleteMany({ where: { userId: { in: made } } });
  await prisma.user.deleteMany({ where: { id: { in: made } } });
  await prisma.$disconnect();
});

test('hidden accounts leave the Users list, its total and the driver counts', async () => {
  const real = await driver('Real Driver');
  const fake = await driver('Fake Driver', { hiddenFromAdmin: true });
  const list = await adminMetricsClient.listUsers({ role: 'driver', q: tag, limit: 100 });
  assert.deepEqual(list.items.map((u) => u.id), [real.id]);
  assert.equal(list.total, 1);
  assert.equal(list.papers.verified, 1);
  const all = await adminMetricsClient.listUsers({ q: tag, limit: 100 });
  assert.ok(!all.items.some((u) => u.id === fake.id));
  // Their own account is untouched: still a verified driver.
  const row = await prisma.driver.findUnique({ where: { userId: fake.id } });
  assert.equal(row.kycStatus, 'APPROVED');
});

test('users:hide matches by phone shape, email and name, and writes only with --save', async () => {
  const digits = String(Date.now()).slice(-9);
  const a = await driver('Phone Test', { phone: `+2348${digits}` });
  const b = await driver('Email Test', { email: `${tag}@example.test` });
  const c = await driver('Deleted Test');

  const dry = hide(`08${digits}`, `${tag.toUpperCase()}@example.test`, `name:Deleted Test ${tag}`);
  assert.match(dry, /3 account\(s\) to hide/);
  assert.match(dry, /Nothing changed/);
  assert.equal(await prisma.user.count({ where: { id: { in: [a.id, b.id, c.id] }, hiddenFromAdmin: true } }), 0);

  assert.match(hide(`08${digits}`, `${tag}@example.test`, `name:Deleted Test ${tag}`, '--save'), /Done: 3 hidden/);
  assert.equal(await prisma.user.count({ where: { id: { in: [a.id, b.id, c.id] }, hiddenFromAdmin: true } }), 3);

  assert.match(hide(`+234 8${digits}`, '--unhide', '--save'), /Done: 1 back in/);
  assert.equal((await prisma.user.findUnique({ where: { id: a.id } })).hiddenFromAdmin, false);
  assert.match(hide('nobody-here@example.test'), /No account for nobody-here@example.test/);
});

test('Overview people counts and the Live map skip hidden accounts', async () => {
  const { driverLocationClient } = require('@wheleers/db');
  const before = await adminMetricsClient.overview();
  const shown = await driver('Map Real', { phone: '+2348000000001' });
  const hidden = await driver('Map Fake', { hiddenFromAdmin: true });
  await prisma.driver.updateMany({ where: { userId: { in: [shown.id, hidden.id] } }, data: { lat: 6.5, lng: 3.38, lastSeenAt: new Date() } });
  await prisma.driverKycSubmission.create({ data: { driver: { connect: { userId: hidden.id } }, status: 'SUBMITTED' } });

  const after = await adminMetricsClient.overview();
  assert.equal(after.users.total - before.users.total, 1);
  assert.equal(after.drivers.total - before.drivers.total, 1);
  assert.equal(after.drivers.approved - before.drivers.approved, 1);
  assert.equal(after.drivers.pendingKyc, before.drivers.pendingKyc);

  const map = (await driverLocationClient.listForMap()).map((row) => row.userId);
  assert.ok(map.includes(shown.id));
  assert.ok(!map.includes(hidden.id));
  await prisma.driverKycSubmission.deleteMany({ where: { driver: { userId: hidden.id } } });
});
