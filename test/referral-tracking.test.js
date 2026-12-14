// Referrals, recorded and followed: a friend who joins with a code is counted,
// and marked when their first ride ends. With REFERRAL_REWARDS off nothing is
// given; on, ₦500 (test/referral-rewards.test.js has every kind). There is no
// deadline to ride, and old cashback stays as it was. The friend who rode is
// found however many others are still waiting (the 5-minute safety net).
// Against the local Postgres, with a built tree.
//
//   node scripts/run-with-env.cjs node --test --test-force-exit test/referral-tracking.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma, referralClient } = require('@wheleers/db');

const users = [];
const rides = [];

async function person(name = 'Ada Okafor') {
  const user = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'RIDER', name } });
  users.push(user.id);
  return user;
}

const code = () => `T${randomUUID().replace(/-/g, '').slice(0, 9).toUpperCase()}`;

async function completedRide(riderId, at) {
  const ride = await prisma.ride.create({
    data: {
      riderId, status: 'COMPLETED', channel: 'APP', paymentMethod: 'CASH',
      pickupLat: 6.5, pickupLng: 3.38, pickupAddress: 'Yaba', destLat: 6.45, destLng: 3.43, destAddress: 'Ikoyi',
      fareEstimateNgn: 5000, riderOfferNgn: 5000, agreedFareNgn: 5000, fareFinalNgn: 5000,
      createdAt: at, completedAt: at,
    },
  });
  rides.push(ride.id);
  return ride;
}

/** A referrer with a code, and a friend who joined with it at `at`. */
async function referred(at = new Date()) {
  const owner = await person();
  const friend = await person('Bola');
  const own = await referralClient.setCustomCode(owner.id, code());
  const { referral } = await referralClient.applyCode({ referredUserId: friend.id, code: own.code, now: at });
  return { owner, friend, referral, code: own.code };
}

const cashbackOf = (userId) => prisma.referralCashback.findMany({ where: { userId } });

test.afterEach(() => { delete process.env.REFERRAL_REWARDS; });

test.after(async () => {
  await prisma.referralCashbackUnlock.deleteMany({ where: { referral: { referredUserId: { in: users } } } });
  await prisma.referralReward.deleteMany({ where: { OR: [{ referrerId: { in: users } }, { referredUserId: { in: users } }] } });
  await prisma.referralCashback.deleteMany({ where: { userId: { in: users } } });
  await prisma.referral.deleteMany({ where: { OR: [{ referrerId: { in: users } }, { referredUserId: { in: users } }] } });
  await prisma.ride.deleteMany({ where: { id: { in: rides } } });
  await prisma.referralCode.deleteMany({ where: { userId: { in: users } } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  await prisma.$disconnect();
});

test('a friend who rides is marked as having ridden; switched off, nobody is paid', async () => {
  const at = new Date(Date.now() - 2 * 86_400_000);
  const { owner, friend, referral } = await referred(at);
  const ride = await completedRide(friend.id, new Date(Date.now() - 86_400_000));
  await referralClient.rewardWaitingReferrals(new Date());
  const after = await prisma.referral.findUnique({ where: { id: referral.id } });
  assert.equal(after.status, 'QUALIFIED_RIDE');
  assert.equal(after.firstRideId, ride.id);
  assert.deepEqual(await cashbackOf(owner.id), [], 'nothing given while switched off');
  const summary = await referralClient.findSummary(owner.id);
  assert.equal(summary.qualifiedReferrals, 1);
  assert.equal(summary.rideCreditNgn, 0);
});

test('a ride that ended more than a week ago is left to the trip-ended event (the safety net looks back 7 days)', async () => {
  const { referral, friend } = await referred(new Date(Date.now() - 20 * 86_400_000));
  await completedRide(friend.id, new Date(Date.now() - 10 * 86_400_000));
  await referralClient.rewardWaitingReferrals(new Date());
  assert.equal((await prisma.referral.findUnique({ where: { id: referral.id } })).status, 'PENDING');
});

test('a friend who has not ridden keeps waiting: there is no deadline', async () => {
  const { owner, referral } = await referred(new Date(Date.now() - 90 * 86_400_000));
  await referralClient.rewardWaitingReferrals(new Date());
  assert.equal((await prisma.referral.findUnique({ where: { id: referral.id } })).status, 'PENDING');
  assert.deepEqual(await cashbackOf(owner.id), []);
});

test('a new friend does not unfreeze old cashback, which stays the person\'s, frozen as it was', async () => {
  const owner = await person();
  const own = await referralClient.setCustomCode(owner.id, code());
  const frozen = await prisma.referralCashback.create({
    data: { userId: owner.id, type: 'RIDE_QUALIFIED', amountNgn: 1000, remainingAmountNgn: 1000, status: 'FROZEN', frozenAt: new Date(), freezesAt: new Date() },
  });
  const friend = await person('Chidi');
  const result = await referralClient.applyCode({ referredUserId: friend.id, code: own.code });
  assert.equal(result.unlockedCashback, null);
  const still = await prisma.referralCashback.findUnique({ where: { id: frozen.id } });
  assert.equal(still.status, 'FROZEN');
  assert.equal(Number(still.remainingAmountNgn), 1000);
});

test('REFERRAL_REWARDS=on: the safety net gives ₦500 ride credit for a first ride it finds', async () => {
  process.env.REFERRAL_REWARDS = 'on';
  const { owner, friend } = await referred(new Date(Date.now() - 2 * 86_400_000));
  await completedRide(friend.id, new Date(Date.now() - 86_400_000));
  const granted = await referralClient.rewardWaitingReferrals(new Date());
  assert.ok(granted.some((g) => g.referrerId === owner.id && g.kind === 'RIDE_CREDIT'));
  const given = await cashbackOf(owner.id);
  assert.equal(given.length, 1);
  assert.equal(given[0].type, 'RIDE_CREDIT');
  assert.equal(Number(given[0].amountNgn), 500);
});

test('a friend who rode is found however many others are still waiting (it read only the oldest)', async () => {
  // Five friends yet to ride, all older than the one who rode, and room for five.
  for (let i = 0; i < 5; i += 1) await referred(new Date(Date.UTC(2001, 0, 1 + i)));
  const { friend, referral } = await referred(new Date(Date.now() - 3 * 86_400_000));
  await completedRide(friend.id, new Date(Date.now() - 86_400_000));
  await referralClient.rewardWaitingReferrals(new Date(), 5);
  assert.equal((await prisma.referral.findUnique({ where: { id: referral.id } })).status, 'QUALIFIED_RIDE');
});
