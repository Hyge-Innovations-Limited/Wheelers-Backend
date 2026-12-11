// REGRESSION: a DRIVER/BOTH socket with no Driver row (auth.driverId unset) can act as ANY driver by
// putting driverId in the message payload (driver.handler.ts resolveDriverId).
// Expected after the fix: the victim's location/trail/presence is untouched and no DRIVER_OFFLINE is published for them.
//
//   npm run build && node scripts/run-with-env.cjs node --test --test-force-exit --test-concurrency=1 test/driver-payload-id.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { handleDriverMessage } = require('../apps/api-gateway/dist/websocket/handlers/driver.handler.js');

const prisma = new PrismaClient();
const made = { users: [], drivers: [] };
const HOME = { lat: 6.5158, lng: 3.3896 };
const FAR = { lat: 6.6018, lng: 3.3515 };
const realConsole = { ...console };
test.beforeEach(() => { console.log = console.info = console.warn = console.error = () => {}; });
test.afterEach(() => { Object.assign(console, realConsole); });
test.after(async () => {
  await prisma.driverLocationPoint?.deleteMany({ where: { driverId: { in: made.drivers } } }).catch(() => {});
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

async function user(role) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:repro:${id}`, role, name: 'Repro' } });
  made.users.push(id);
  return id;
}

async function setup() {
  const victimUser = await user('DRIVER');
  const victim = await prisma.driver.create({ data: { userId: victimUser, kycStatus: 'APPROVED', status: 'ONLINE', lat: HOME.lat, lng: HOME.lng, vehicleModel: 'Corolla', vehiclePlate: 'KJA9' } });
  made.drivers.push(victim.id);
  const attackerUser = await user('DRIVER'); // role DRIVER, but no Driver row: auth.driverId is undefined
  return { victim, attackerAuth: { userId: attackerUser, role: 'DRIVER' } };
}

test('driver:gps with a payload driverId and no auth.driverId must not move another driver', async () => {
  const { victim, attackerAuth } = await setup();
  const pub = { publishDriverEvent: async () => {}, publishGpsEvent: async () => {} };
  let threw = false;
  await handleDriverMessage('driver:gps', { driverId: victim.id, lat: FAR.lat, lng: FAR.lng }, attackerAuth, pub).catch(() => { threw = true; });
  const after = await prisma.driver.findUnique({ where: { id: victim.id } });
  const trail = await prisma.driverLocationPoint.count({ where: { driverId: victim.id } });
  assert.equal(after.lat, HOME.lat, 'victim row lat moved');
  assert.equal(after.lng, HOME.lng, 'victim row lng moved');
  assert.equal(trail, 0, 'a trail point was written for the victim');
  assert.ok(threw, 'the message should be refused');
});

test('driver:offline with a payload driverId and no auth.driverId must not take another driver offline', async () => {
  const { victim, attackerAuth } = await setup();
  const events = [];
  const pub = { publishDriverEvent: async (e) => { events.push(e); }, publishGpsEvent: async () => {} };
  let threw = false;
  await handleDriverMessage('driver:offline', { driverId: victim.id, reason: 'manual' }, attackerAuth, pub).catch(() => { threw = true; });
  assert.deepEqual(events.filter((e) => e.driverId === victim.id), [], 'DRIVER_OFFLINE published for the victim');
  assert.ok(threw, 'the message should be refused');
});

test('role BOTH behaves the same (no Driver row)', async () => {
  const { victim } = await setup();
  const both = { userId: await user('BOTH'), role: 'BOTH' };
  const pub = { publishDriverEvent: async () => {}, publishGpsEvent: async () => {} };
  let threw = false;
  await handleDriverMessage('driver:gps', { driverId: victim.id, lat: FAR.lat, lng: FAR.lng }, both, pub).catch(() => { threw = true; });
  const after = await prisma.driver.findUnique({ where: { id: victim.id } });
  assert.equal(after.lat, HOME.lat);
  assert.ok(threw, 'the message should be refused');
});

test('a real driver sending someone else\'s driverId still acts only as themselves', async () => {
  const { victim } = await setup();
  const meUser = await user('DRIVER');
  const me = await prisma.driver.create({ data: { userId: meUser, kycStatus: 'APPROVED', status: 'ONLINE', lat: HOME.lat, lng: HOME.lng, vehicleModel: 'Corolla', vehiclePlate: 'KJA8' } });
  made.drivers.push(me.id);
  const auth = { userId: meUser, role: 'DRIVER', driverId: me.id };
  const events = [];
  const pub = { publishDriverEvent: async (e) => { events.push(e); }, publishGpsEvent: async () => {} };
  await handleDriverMessage('driver:gps', { driverId: victim.id, lat: FAR.lat, lng: FAR.lng }, auth, pub);
  await handleDriverMessage('driver:offline', { driverId: victim.id, reason: 'manual' }, auth, pub);
  const v = await prisma.driver.findUnique({ where: { id: victim.id } });
  const m = await prisma.driver.findUnique({ where: { id: me.id } });
  assert.equal(v.lat, HOME.lat, 'victim moved');
  assert.equal(m.lat, FAR.lat, 'own row should move');
  assert.deepEqual(events.filter((e) => e.driverId === victim.id), [], 'event published for the victim');
  assert.ok(events.some((e) => e.driverId === me.id && e.eventType === 'DRIVER_OFFLINE'), 'own offline event missing');
});
