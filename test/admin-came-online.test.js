/**
 * Admin Users: did each driver ever come online (Timi, 1 Jan 2027: "if the people referred didn't come online"),
 * from their shifts: first time, latest time (now while online) and hours in all; null = never.
 *
 *   node scripts/run-with-env.cjs node --test --test-force-exit test/admin-came-online.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma, adminMetricsClient } = require('@wheleers/db');

const made = { users: [], drivers: [] };
test.after(async () => {
  await prisma.driverShift.deleteMany({ where: { driverId: { in: made.drivers } } }).catch(() => {});
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch(() => {});
  await prisma.$disconnect();
});

const tag = randomUUID().slice(0, 8);
async function driver(name) {
  const u = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'DRIVER', name: `${name} ${tag}` } });
  made.users.push(u.id);
  const d = await prisma.driver.create({ data: { userId: u.id, kycStatus: 'APPROVED' } });
  made.drivers.push(d.id);
  return d;
}
const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000);

test('a driver who came online has first, latest and hours; one who never did has nulls', async () => {
  const went = await driver('Came Online');
  await prisma.driverShift.create({ data: { driverId: went.id, startedAt: hoursAgo(30), endedAt: hoursAgo(28), endReason: 'manual' } });
  await prisma.driverShift.create({ data: { driverId: went.id, startedAt: hoursAgo(5), endedAt: hoursAgo(4.5), endReason: 'app_closed' } });
  const live = await driver('Online Now');
  await prisma.driverShift.create({ data: { driverId: live.id, startedAt: hoursAgo(1) } });
  const never = await driver('Never Online');

  const page = await adminMetricsClient.listUsers({ role: 'driver', q: tag, limit: 100 });
  const row = (d) => page.items.find((i) => i.driverId === d.id);

  assert.equal(row(went).driverOnlineHours, 2.5);
  assert.ok(Math.abs(row(went).driverFirstOnlineAt.getTime() - hoursAgo(30).getTime()) < 60_000);
  assert.ok(Math.abs(row(went).driverLastOnlineAt.getTime() - hoursAgo(4.5).getTime()) < 60_000);

  assert.ok(Date.now() - row(live).driverLastOnlineAt.getTime() < 60_000, 'online now: latest is now');
  assert.equal(row(live).driverOnlineHours, 1);

  assert.equal(row(never).driverFirstOnlineAt, null);
  assert.equal(row(never).driverLastOnlineAt, null);
  assert.equal(row(never).driverOnlineHours, null);
});

test('riders carry nulls too', async () => {
  const u = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'RIDER', name: `Rider ${tag}` } });
  made.users.push(u.id);
  const page = await adminMetricsClient.listUsers({ role: 'rider', q: tag, limit: 100 });
  const row = page.items.find((i) => i.id === u.id);
  assert.equal(row.driverFirstOnlineAt, null);
  assert.equal(row.driverOnlineHours, null);
});
