// Regression: the WhatsApp bare 1-5 rating (FEEDBACK_LOGGED from whatsapp.route.ts, reviewerRole 'rider', no comment)
// still lands after the no-self-rating guard, and the driver's average moves.
//   set +H && node scripts/run-with-env.cjs node --test --test-force-exit tests/regression/whatsapp-rating-lands.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { FeedbackLoggedEvent } = require('@wheleers/kafka-schemas');
const { complianceClient } = require('../../packages/db/dist/index.js');

const prisma = new PrismaClient();
const made = { users: [], drivers: [], rides: [] };
test.after(async () => {
  await prisma.feedback.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});
async function mkUser(role) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:wa-rating:${id}`, role, name: 'WR' } });
  made.users.push(id);
  return id;
}

test('WhatsApp 1-5 rating: two riders rate one driver, both land and the average moves', async () => {
  const driverUserId = await mkUser('DRIVER');
  const d = await prisma.driver.create({ data: { userId: driverUserId, kycStatus: 'APPROVED', status: 'ONLINE', vehicleModel: 'Corolla', vehiclePlate: 'WR1' } });
  made.drivers.push(d.id);
  const ratings = [5, 2];
  for (const rating of ratings) {
    const riderId = await mkUser('RIDER');
    const r = await prisma.ride.create({ data: { riderId, driverId: d.id, status: 'COMPLETED', pickupLat: 6.6, pickupLng: 3.35, pickupAddress: 'A', destLat: 6.5, destLng: 3.36, destAddress: 'B', fareEstimateNgn: 5000, riderOfferNgn: 5000, agreedFareNgn: 5000 } });
    made.rides.push(r.id);
    // Exactly the event whatsapp.route.ts publishes.
    const e = FeedbackLoggedEvent.parse({ eventType: 'FEEDBACK_LOGGED', feedbackId: randomUUID(), rideId: r.id, reviewerId: riderId, reviewerRole: 'rider', revieweeId: driverUserId, rating, timestamp: new Date().toISOString() });
    const res = await complianceClient.recordFeedbackAndAggregate({ id: e.feedbackId, rideId: e.rideId, reviewerId: e.reviewerId, reviewerRole: e.reviewerRole, revieweeId: e.revieweeId, rating: e.rating, comment: e.comment });
    assert.ok(res && res.applied === true);
  }
  const after = await prisma.driver.findUnique({ where: { id: d.id } });
  assert.equal(after.ratingCount, 2);
  assert.ok(Math.abs(Number(after.rating) - 3.5) < 0.01, `average ${after.rating}`);
});
