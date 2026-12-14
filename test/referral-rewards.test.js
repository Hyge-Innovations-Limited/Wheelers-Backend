// Referral rewards (Timi, 14 Dec 2026): ₦500 once per invited person, after their first ride ends and is paid.
// A rider who invites a rider: ride credit (wallet rides only, ends after 40 days). A driver who invites a driver:
// cash, withdrawable. A driver who invites a rider: fee credit (pays Wheelers' fees first, never ends). A rider who
// invites a driver: nothing. Drivers: 25 a month. Credit is spent when the trip is paid, not when it is held.
// Real Postgres, built tree.
//
//   npm -w @wheleers/db run build
//   node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/referral-rewards.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma, referralClient, walletClient, lagosMonthKey } = require('../packages/db/dist/index.js');

const PLATFORM_USER_ID = '00000000-0000-0000-0000-000000000001';
const made = { users: [], rides: [], drivers: [] };
const realConsole = { ...console };

test.beforeEach(() => {
  process.env.REFERRAL_REWARDS = 'on';
  console.log = console.info = console.warn = () => {};
});
test.afterEach(() => {
  delete process.env.REFERRAL_REWARDS;
  Object.assign(console, realConsole);
});
test.after(async () => {
  const users = made.users;
  await prisma.referralCashbackUsage.deleteMany({ where: { cashback: { userId: { in: users } } } });
  await prisma.referralCashback.deleteMany({ where: { userId: { in: users } } });
  await prisma.referralReward.deleteMany({ where: { OR: [{ referrerId: { in: users } }, { referredUserId: { in: users } }] } });
  await prisma.referral.deleteMany({ where: { OR: [{ referrerId: { in: users } }, { referredUserId: { in: users } }] } });
  await prisma.rideHold.deleteMany({ where: { rideId: { in: made.rides } } });
  await prisma.transaction.deleteMany({
    where: { OR: [{ wallet: { userId: { in: users } } }, { referenceId: { in: made.rides } }, { referenceId: { startsWith: 'referral:' }, wallet: { userId: PLATFORM_USER_ID }, metadata: { path: ['test'], equals: true } }] },
  });
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.wallet.deleteMany({ where: { userId: { in: users } } });
  await prisma.referralCode.deleteMany({ where: { userId: { in: users } } });
  await prisma.retiredPhone.deleteMany({ where: { phoneHash: { in: made.phoneHashes ?? [] } } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  await prisma.$disconnect();
});

const code = () => `T${randomUUID().replace(/-/g, '').slice(0, 9).toUpperCase()}`;
const money = (value) => Math.round(Number(value ?? 0) * 100) / 100;

async function person(role = 'RIDER', extra = {}) {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:refrew:${id}`, role, name: `Ada ${role}`, ...extra } });
  made.users.push(id);
  return id;
}
async function rider(balanceNgn = 0) {
  const id = await person('RIDER');
  await prisma.wallet.create({ data: { userId: id, balanceNgn } });
  return id;
}
async function driver(balanceNgn = 0) {
  const userId = await person('DRIVER');
  const d = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status: 'ONLINE', vehicleModel: 'Corolla', vehiclePlate: 'KJA1' } });
  made.drivers.push(d.id);
  await prisma.wallet.create({ data: { userId, balanceNgn, mayOwe: balanceNgn < 0 } });
  return { id: d.id, userId };
}
async function invite(referrerId, referredUserId, now = new Date()) {
  const own = await prisma.referralCode.findFirst({ where: { userId: referrerId } }) ?? (await referralClient.setCustomCode(referrerId, code()));
  const { referral } = await referralClient.applyCode({ referredUserId, code: own.code, now });
  return referral;
}
async function ride(riderId, driverId, { method = 'WALLET', fareNgn = 5000, status = 'COMPLETED', completedAt = new Date() } = {}) {
  const r = await prisma.ride.create({
    data: {
      riderId, driverId, status, paymentMethod: method, channel: 'APP',
      pickupLat: 6.5, pickupLng: 3.38, pickupAddress: 'Yaba', destLat: 6.45, destLng: 3.43, destAddress: 'Ikoyi',
      fareEstimateNgn: fareNgn, riderOfferNgn: fareNgn, agreedFareNgn: fareNgn, fareFinalNgn: fareNgn,
      completedAt: status === 'COMPLETED' ? completedAt : null,
    },
  });
  made.rides.push(r.id);
  return r;
}
/** A wallet ride held and paid through the real payout. */
async function paidWalletRide(riderId, d, fareNgn = 5000) {
  const r = await ride(riderId, d.id, { fareNgn, status: 'IN_PROGRESS' });
  const wallet = await prisma.wallet.findUniqueOrThrow({ where: { userId: riderId } });
  await walletClient.createRideHold({ rideId: r.id, walletId: wallet.id, riderId, driverUserId: d.userId, amountNgn: fareNgn });
  const paid = await walletClient.completeRideHoldWithDriverPayout({ rideId: r.id, fareNgn, driverUserId: d.userId });
  await prisma.ride.update({ where: { id: r.id }, data: { status: 'COMPLETED', completedAt: new Date() } });
  return { ride: r, paid };
}
const balanceOf = async (userId) => money((await prisma.wallet.findUnique({ where: { userId } }))?.balanceNgn);
const credits = (userId, type) => prisma.referralCashback.findMany({ where: { userId, type }, orderBy: { freezesAt: 'asc' } });
async function giveCredit(userId, type, amountNgn, endsInDays) {
  return prisma.referralCashback.create({
    data: {
      userId, type, amountNgn, remainingAmountNgn: amountNgn, status: 'AVAILABLE',
      freezesAt: type === 'FEE_CREDIT' ? new Date('9999-12-31T00:00:00Z') : new Date(Date.now() + endsInDays * 86_400_000),
    },
  });
}

// ── the engine ───────────────────────────────────────────────────────────

test('a rider who invites a rider gets ₦500 ride credit that ends 40 days later, once however often it is asked', async () => {
  const inviter = await rider();
  const friend = await rider(10_000);
  await invite(inviter, friend);
  const d = await driver();
  const { ride: r } = await paidWalletRide(friend, d);

  const first = await referralClient.rewardForRide(r.id);
  assert.equal(first.length, 1);
  assert.equal(first[0].kind, 'RIDE_CREDIT');
  const again = await referralClient.rewardForRide(r.id);
  assert.equal(again.length, 0, 'a redelivered event pays nothing more');

  const rows = await credits(inviter, 'RIDE_CREDIT');
  assert.equal(rows.length, 1);
  assert.equal(money(rows[0].remainingAmountNgn), 500);
  const days = (rows[0].freezesAt.getTime() - Date.now()) / 86_400_000;
  assert.ok(days > 39.9 && days <= 40.01, `ends in 40 days, got ${days}`);
  assert.equal(await balanceOf(inviter), 0, 'ride credit is never in the wallet balance');
});

test('a wallet ride not yet charged does not count; a cash ride counts once it has ended', async () => {
  const inviter = await rider();
  const friend = await rider(10_000);
  await invite(inviter, friend);
  const d = await driver();
  const held = await ride(friend, d.id, { status: 'COMPLETED' });
  const wallet = await prisma.wallet.findUniqueOrThrow({ where: { userId: friend } });
  await walletClient.createRideHold({ rideId: held.id, walletId: wallet.id, riderId: friend, driverUserId: d.userId, amountNgn: 5000 });
  assert.equal((await referralClient.rewardForRide(held.id)).length, 0, 'held, not paid');

  const inviter2 = await rider();
  const friend2 = await rider();
  await invite(inviter2, friend2);
  const cash = await ride(friend2, d.id, { method: 'CASH' });
  const granted = await referralClient.rewardForRide(cash.id);
  assert.equal(granted.length, 1);
  assert.equal(granted[0].kind, 'RIDE_CREDIT');
});

test('a driver who invites a driver gets ₦500 cash in the wallet, which can be withdrawn; Wheelers books the cost', async () => {
  const inviter = await driver(0);
  const newDriver = await driver(0);
  await invite(inviter.userId, newDriver.userId);
  const someRider = await rider();
  const trip = await ride(someRider, newDriver.id, { method: 'CASH' });

  const [reward] = await referralClient.rewardForRide(trip.id);
  assert.equal(reward.kind, 'DRIVER_CASH');
  assert.equal(await balanceOf(inviter.userId), 500);
  const lines = await prisma.transaction.findMany({ where: { referenceId: `referral:${reward.referralId}` }, include: { wallet: true } });
  assert.ok(lines.some((t) => t.wallet.userId === inviter.userId && t.type === 'REFERRAL_CASH' && t.direction === 'CREDIT'));
  assert.ok(lines.some((t) => t.wallet.userId === PLATFORM_USER_ID && t.type === 'REFERRAL_CASH' && t.direction === 'DEBIT'));
});

test('a driver who invites a rider gets ₦500 fee credit, which first clears what they owe from cash trips', async () => {
  const inviter = await driver(-300);
  const friend = await rider();
  await invite(inviter.userId, friend);
  const d = await driver();
  const trip = await ride(friend, d.id, { method: 'CASH' });

  const [reward] = await referralClient.rewardForRide(trip.id);
  assert.equal(reward.kind, 'FEE_CREDIT');
  assert.equal(await balanceOf(inviter.userId), 0, 'the ₦300 owed is paid by the fee credit');
  const [row] = await credits(inviter.userId, 'FEE_CREDIT');
  assert.equal(money(row.remainingAmountNgn), 200);
  assert.ok(row.freezesAt.getUTCFullYear() >= 9999, 'fee credit never ends');
});

test('a rider who invites a driver gets nothing (the referral still counts as ridden)', async () => {
  const inviter = await rider();
  const newDriver = await driver();
  await invite(inviter, newDriver.userId);
  const someRider = await rider();
  const trip = await ride(someRider, newDriver.id, { method: 'CASH' });
  const [reward] = await referralClient.rewardForRide(trip.id);
  assert.equal(reward.kind, 'NONE');
  assert.equal(reward.amountNgn, 0);
  assert.equal((await prisma.referralCashback.count({ where: { userId: inviter } })), 0);
  assert.equal(await balanceOf(inviter), 0);
});

test('switched off: the referral is marked as ridden and nothing is given', async () => {
  process.env.REFERRAL_REWARDS = 'off';
  const inviter = await rider();
  const friend = await rider();
  const referral = await invite(inviter, friend);
  const d = await driver();
  const trip = await ride(friend, d.id, { method: 'CASH' });
  assert.equal((await referralClient.rewardForRide(trip.id)).length, 0);
  assert.equal((await prisma.referral.findUniqueOrThrow({ where: { id: referral.id } })).status, 'QUALIFIED_RIDE');
  assert.equal(await prisma.referralReward.count({ where: { referralId: referral.id } }), 0);
});

// ── the 25 a month ───────────────────────────────────────────────────────

/** `count` paid driver rewards this month for a referrer, as rows (their referrals are real). */
async function alreadyPaid(referrerId, count) {
  const monthKey = lagosMonthKey(new Date());
  for (let i = 0; i < count; i += 1) {
    const friend = await rider();
    const referral = await invite(referrerId, friend);
    await prisma.referral.update({ where: { id: referral.id }, data: { status: 'QUALIFIED_RIDE' } });
    await prisma.referralReward.create({
      data: { referralId: referral.id, referrerId, referredUserId: friend, kind: 'FEE_CREDIT', amountNgn: 500, monthKey, qualifyingRideId: randomUUID(), qualifyingRole: 'RIDER' },
    });
  }
}

test('the 26th this month is over the limit: counted, nothing given', async () => {
  const inviter = await driver();
  await alreadyPaid(inviter.userId, 25);
  const friend = await rider();
  await invite(inviter.userId, friend);
  const d = await driver();
  const trip = await ride(friend, d.id, { method: 'CASH' });
  const [reward] = await referralClient.rewardForRide(trip.id);
  assert.equal(reward.kind, 'OVER_LIMIT');
  assert.equal(await prisma.referralCashback.count({ where: { userId: inviter.userId } }), 0);
});

test('at 24, two first rides ending together give exactly one more (25), never 26', async () => {
  const inviter = await driver();
  await alreadyPaid(inviter.userId, 24);
  const a = await rider();
  const b = await rider();
  await invite(inviter.userId, a);
  await invite(inviter.userId, b);
  const d = await driver();
  const [ra, rb] = await Promise.all([ride(a, d.id, { method: 'CASH' }), ride(b, d.id, { method: 'CASH' })]);
  const results = (await Promise.all([referralClient.rewardForRide(ra.id), referralClient.rewardForRide(rb.id)])).flat();
  assert.deepEqual(results.map((r) => r.kind).sort(), ['FEE_CREDIT', 'OVER_LIMIT']);
  const paid = await prisma.referralReward.count({ where: { referrerId: inviter.userId, status: 'PAID', kind: { in: ['FEE_CREDIT', 'DRIVER_CASH'] } } });
  assert.equal(paid, 25);
});

test('the month is Lagos time: 23:30 UTC on 31 December is January', () => {
  assert.equal(lagosMonthKey(new Date('2026-12-31T23:30:00Z')), '2027-01');
  assert.equal(lagosMonthKey(new Date('2026-12-31T22:30:00Z')), '2026-12');
});

// ── ride credit at payout ────────────────────────────────────────────────

test('ride credit pays part of a wallet ride: the rider pays the rest, the driver is paid as always, Wheelers pays the credit', async () => {
  const someone = await rider(5000);
  await giveCredit(someone, 'RIDE_CREDIT', 500, 30);
  const d = await driver();
  const before = await balanceOf(d.userId);

  const { ride: r, paid } = await paidWalletRide(someone, d, 5000);
  assert.equal(paid.rideCreditNgn, 500);
  assert.equal(await balanceOf(someone), 500, 'held 5,000, charged 4,500');

  // The same payout a ride without credit gets.
  const plain = await rider(5000);
  const d2 = await driver();
  await paidWalletRide(plain, d2, 5000);
  assert.equal(money((await balanceOf(d.userId)) - before), await balanceOf(d2.userId));

  const [row] = await credits(someone, 'RIDE_CREDIT');
  assert.equal(money(row.remainingAmountNgn), 0);
  assert.equal(row.status, 'USED');
  const platformLine = await prisma.transaction.findFirst({ where: { referenceId: r.id, type: 'REFERRAL_RIDE_CREDIT', wallet: { userId: PLATFORM_USER_ID } } });
  assert.equal(money(platformLine?.amountNgn), 500);
  assert.equal(platformLine?.direction, 'DEBIT');
  assert.deepEqual(await referralClient.creditUsedOnRide(someone, r.id), { rideCreditNgn: 500, feeCreditNgn: 0 });
});

test('the oldest-ending credit goes first; a cash ride leaves credit alone; ended credit is not spent', async () => {
  const someone = await rider(5000);
  const later = await giveCredit(someone, 'RIDE_CREDIT', 500, 30);
  const sooner = await giveCredit(someone, 'RIDE_CREDIT', 500, 5);
  const d = await driver();
  await paidWalletRide(someone, d, 300);
  assert.equal(money((await prisma.referralCashback.findUniqueOrThrow({ where: { id: sooner.id } })).remainingAmountNgn), 200);
  assert.equal(money((await prisma.referralCashback.findUniqueOrThrow({ where: { id: later.id } })).remainingAmountNgn), 500);

  const cash = await ride(someone, d.id, { method: 'CASH', status: 'IN_PROGRESS' });
  await walletClient.takeCashRideFees({ rideId: cash.id, fareNgn: 3000 });
  assert.equal(money((await prisma.referralCashback.findUniqueOrThrow({ where: { id: sooner.id } })).remainingAmountNgn), 200, 'cash: untouched');

  const old = await rider(5000);
  const ended = await giveCredit(old, 'RIDE_CREDIT', 500, 30);
  await prisma.referralCashback.update({ where: { id: ended.id }, data: { freezesAt: new Date(Date.now() - 60_000) } });
  await referralClient.expireRideCredits(new Date());
  assert.equal((await prisma.referralCashback.findUniqueOrThrow({ where: { id: ended.id } })).status, 'EXPIRED');
  const { paid } = await paidWalletRide(old, d, 1000);
  assert.equal(paid.rideCreditNgn, 0);
  assert.equal(await balanceOf(old), 4000);
});

// ── fee credit ───────────────────────────────────────────────────────────

test('fee credit pays a wallet trip\'s Wheelers fees back to the driver, and is not in what can be withdrawn', async () => {
  const someone = await rider(5000);
  const d = await driver(0);
  await giveCredit(d.userId, 'FEE_CREDIT', 500, 0);
  const { paid } = await paidWalletRide(someone, d, 5000);
  assert.ok(paid.feeCreditNgn > 0 && paid.feeCreditNgn <= 500);

  const plain = await rider(5000);
  const d2 = await driver(0);
  await paidWalletRide(plain, d2, 5000);
  assert.equal(money((await balanceOf(d.userId)) - (await balanceOf(d2.userId))), money(paid.feeCreditNgn));
  const [row] = await credits(d.userId, 'FEE_CREDIT');
  assert.equal(money(row.remainingAmountNgn), money(500 - paid.feeCreditNgn));
});

test('fee credit stops a cash trip\'s fees from making the driver owe', async () => {
  const someone = await rider();
  const d = await driver(0);
  await giveCredit(d.userId, 'FEE_CREDIT', 5000, 0);
  const cash = await ride(someone, d.id, { method: 'CASH', status: 'IN_PROGRESS' });
  const result = await walletClient.takeCashRideFees({ rideId: cash.id, fareNgn: 5000 });
  assert.ok(result.applied);
  assert.ok(result.feeCreditNgn > 0);
  assert.equal(await balanceOf(d.userId), 0, 'owes nothing');
});

test('two trips at once cannot spend the same fee credit twice', async () => {
  const d = await driver(0);
  await giveCredit(d.userId, 'FEE_CREDIT', 100, 0);
  const [a, b] = [await rider(5000), await rider(5000)];
  const results = await Promise.all([paidWalletRide(a, d, 5000), paidWalletRide(b, d, 5000)]);
  const used = results.reduce((sum, r) => sum + Number(r.paid.feeCreditNgn), 0);
  assert.equal(money(used), 100);
});

// ── taking it back ───────────────────────────────────────────────────────

test('taking back: unused credit ends at once; cash comes out of the wallet, below zero if it was withdrawn; once only', async () => {
  const inviter = await rider();
  const friend = await rider();
  await invite(inviter, friend);
  const d = await driver();
  const [creditReward] = await referralClient.rewardForRide((await ride(friend, d.id, { method: 'CASH' })).id);
  const back = await referralClient.reverseReward({ referralId: creditReward.referralId, adminId: 'test', reason: 'fake ride' });
  assert.deepEqual([back.reversed, back.kind, back.takenNgn], [true, 'RIDE_CREDIT', 500]);
  assert.equal((await credits(inviter, 'RIDE_CREDIT'))[0].status, 'EXPIRED');
  assert.equal((await referralClient.reverseReward({ referralId: creditReward.referralId, adminId: 'test', reason: 'again' })).reversed, false);

  const driverInviter = await driver(0);
  const newDriver = await driver(0);
  await invite(driverInviter.userId, newDriver.userId);
  const [cashReward] = await referralClient.rewardForRide((await ride(await rider(), newDriver.id, { method: 'CASH' })).id);
  // Withdrawn already.
  await prisma.wallet.update({ where: { userId: driverInviter.userId }, data: { balanceNgn: 0 } });
  const taken = await referralClient.reverseReward({ referralId: cashReward.referralId, adminId: 'test', reason: 'same bank account' });
  assert.equal(taken.kind, 'DRIVER_CASH');
  assert.equal(await balanceOf(driverInviter.userId), -500);
  const reversed = await prisma.referralReward.findUniqueOrThrow({ where: { referralId: cashReward.referralId } });
  assert.equal(reversed.status, 'REVERSED');
  // A reversed reward does not count towards the 25.
  assert.equal(await prisma.referralReward.count({ where: { referrerId: driverInviter.userId, status: 'PAID' } }), 0);
});

// ── who may add a code ───────────────────────────────────────────────────

test('a code can only be added before the first ride, and not by a number that was on Wheelers before', async () => {
  const inviter = await rider();
  const own = await referralClient.setCustomCode(inviter, code());
  const rode = await rider();
  const d = await driver();
  await ride(rode, d.id, { method: 'CASH' });
  await assert.rejects(referralClient.applyCode({ referredUserId: rode, code: own.code }), /before your first ride/);

  const phone = `+23480${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
  await referralClient.retirePhone(phone);
  made.phoneHashes = [...(made.phoneHashes ?? []), require('../packages/db/dist/index.js').phoneHashOf(phone)];
  const back = await person('RIDER', { phone });
  await assert.rejects(referralClient.applyCode({ referredUserId: back, code: own.code }), /new to Wheelers/);
});
