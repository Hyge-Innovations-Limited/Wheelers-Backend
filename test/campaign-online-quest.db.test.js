/**
 * The online quest (Timi, 29 Dec 2026): ₦3,000 fee credit once, popup on every open until paid, reminder pushes
 * only to drivers who can still make today and the quest, never twice in a slot, never on a trip.
 *
 * Needs a THROWAWAY database with every migration applied. It refuses to run without QUEST_TEST_DATABASE_URL,
 * so it can never touch a real one:
 *
 *   npm -w @wheleers/db run build && npm -w @wheleers/api-gateway run build
 *   QUEST_TEST_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:55432/wtest node --test test/campaign-online-quest.db.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

const url = process.env.QUEST_TEST_DATABASE_URL;
if (!url) {
  test('online quest database tests (skipped: set QUEST_TEST_DATABASE_URL to a throwaway database)', { skip: true }, () => {});
} else {
  process.env.DATABASE_URL = url;
  const db = require('../packages/db/dist/index.js');
  const { campaignClient, prisma } = db;
  const job = require('../apps/api-gateway/dist/campaign/job.js');

  const lagos = (day, hhmm) => new Date(`${day}T${hhmm}:00+01:00`);
  const HOUR = 3_600_000;

  async function driver({ approved = true, balance = null } = {}) {
    const user = await prisma.user.create({ data: { privyDid: `test:${randomUUID()}`, name: 'Quest Driver' } });
    const d = await prisma.driver.create({ data: { userId: user.id, kycStatus: approved ? 'APPROVED' : 'PENDING' } });
    if (balance !== null) await prisma.wallet.create({ data: { userId: user.id, balanceNgn: balance, mayOwe: balance < 0 } });
    return { id: d.id, userId: user.id };
  }

  async function shift(driverId, from, hours) {
    await prisma.driverShift.create({ data: { driverId, startedAt: from, endedAt: new Date(from.getTime() + hours * HOUR) } });
  }

  async function quest(startDay, slug = `oq-${randomUUID().slice(0, 8)}`) {
    const startsAt = lagos(startDay, '00:00');
    const c = await campaignClient.create({ preset: 'online-quest', slug, startsAt, endsAt: new Date(startsAt.getTime() + 14 * 86_400_000 - 1) });
    return campaignClient.setStatus(c.id, 'ACTIVE');
  }

  // A rerun on the same throwaway database: earlier runs' campaigns stop counting.
  test.before(async () => {
    await prisma.campaign.updateMany({ data: { status: 'ENDED' } });
  });

  test.after(async () => {
    await prisma.$disconnect();
  });

  test('online-quest preset: 14-day window, 7 days of 6 h, ₦3,000 fee credit, popup every open, reminders every 3 h', async () => {
    const c = await campaignClient.create({ preset: 'online-quest', slug: `oq-${randomUUID().slice(0, 8)}` }, lagos('2026-12-30', '10:00'));
    assert.equal(c.rewardKind, 'FEE_CREDIT');
    assert.equal(c.popupEveryOpen, true);
    assert.equal(c.reminderEveryHours, 3);
    assert.equal(c.requiredDays, 7);
    assert.equal(c.requiredHours, 6);
    assert.equal(Number(c.rewardAmountNgn), 3000);
    assert.equal(c.startsAt.toISOString(), lagos('2026-12-30', '00:00').toISOString());
    assert.equal(c.endsAt.toISOString(), new Date(lagos('2027-01-13', '00:00').getTime() - 1).toISOString());
    // The old preset is unchanged.
    const g = await campaignClient.create({ slug: `gz-${randomUUID().slice(0, 8)}` }, lagos('2026-12-30', '10:00'));
    assert.equal(g.rewardKind, 'WALLET');
    assert.equal(g.popupEveryOpen, false);
    assert.equal(g.reminderEveryHours, null);
    assert.equal(g.endsAt.toISOString(), new Date(lagos('2027-01-06', '00:00').getTime() - 1).toISOString());
  });

  test('any 7 days in 14 pays ₦3,000 fee credit once, never wallet cash; popup shows every open until then', async () => {
    const c = await quest('2027-02-01');
    const d = await driver({ balance: 1000 });
    // Days 1, 3, 5, 7, 9, 11: six days of 6 h, with gaps.
    for (const day of ['01', '03', '05', '07', '09', '11']) await shift(d.id, lagos(`2027-02-${day}`, '08:00'), 6.5);
    let now = lagos('2027-02-12', '07:00');

    const dismissed = await campaignClient.dismissPopup(c.id, d.id);
    assert.ok(dismissed);
    let [row] = (await campaignClient.driverQuests(d, now)).filter((q) => q.campaign.id === c.id);
    assert.equal(row.progress.daysQualified, 6);
    assert.equal(row.reward.status, 'PENDING');
    assert.equal(row.reward.kind, 'FEE_CREDIT');
    assert.equal(row.popup.everyOpen, true);
    assert.equal(row.popup.shouldShow, true, 'Maybe Later does not stop it on the next open');

    await shift(d.id, lagos('2027-02-13', '06:00'), 6);
    now = lagos('2027-02-13', '13:00');
    // Two payouts at once, both having read "not paid yet" (the job and the app's screen racing): one credit.
    const stale = await prisma.campaignEnrollment.upsert({
      where: { campaignId_driverId: { campaignId: c.id, driverId: d.id } },
      create: { campaignId: c.id, driverId: d.id, userId: d.userId },
      update: {},
    });
    assert.equal(stale.rewardStatus, 'PENDING');
    const [a, b, e] = await Promise.all([
      campaignClient.payReward(c, stale, now),
      campaignClient.payReward(c, stale, now),
      campaignClient.payReward(c, stale, now),
    ]);
    assert.deepEqual([a.rewardStatus, b.rewardStatus, e.rewardStatus], ['PAID', 'PAID', 'PAID']);
    await campaignClient.syncActiveCampaigns(now);
    await campaignClient.driverQuests(d, now);

    const credits = await prisma.referralCashback.findMany({ where: { userId: d.userId } });
    assert.equal(credits.length, 1);
    assert.equal(credits[0].type, 'FEE_CREDIT');
    assert.equal(Number(credits[0].amountNgn), 3000);
    assert.equal(Number(credits[0].remainingAmountNgn), 3000);
    const wallet = await prisma.wallet.findUnique({ where: { userId: d.userId } });
    assert.equal(Number(wallet.balanceNgn), 1000, 'no cash lands in the wallet');
    assert.equal(await prisma.transaction.count({ where: { walletId: wallet.id, type: 'CAMPAIGN_REWARD' } }), 0);

    [row] = (await campaignClient.driverQuests(d, now)).filter((q) => q.campaign.id === c.id);
    assert.equal(row.reward.status, 'PAID');
    assert.equal(row.popup.shouldShow, false, 'paid: the popup stops');
  });

  test('fee credit first clears what the driver owes from cash trips', async () => {
    const c = await quest('2027-03-01');
    const d = await driver({ balance: -700 });
    for (let i = 1; i <= 7; i += 1) await shift(d.id, lagos(`2027-03-0${i}`, '08:00'), 6);
    await campaignClient.syncEnrollment(c, d, lagos('2027-03-08', '09:00'));
    const wallet = await prisma.wallet.findUnique({ where: { userId: d.userId } });
    assert.equal(Number(wallet.balanceNgn), 0);
    const [credit] = await prisma.referralCashback.findMany({ where: { userId: d.userId } });
    assert.equal(Number(credit.remainingAmountNgn), 2300);
  });

  test('a once-only campaign (Gen-Z Fest) still hides the popup after Maybe Later and still pays the wallet', async () => {
    const startsAt = lagos('2027-04-01', '00:00');
    const g = await campaignClient.setStatus((await campaignClient.create({ slug: `gz-${randomUUID().slice(0, 8)}`, startsAt })).id, 'ACTIVE');
    const d = await driver({ balance: 0 });
    await campaignClient.dismissPopup(g.id, d.id);
    const [row] = (await campaignClient.driverQuests(d, lagos('2027-04-02', '10:00'))).filter((q) => q.campaign.id === g.id);
    assert.equal(row.popup.shouldShow, false);
    assert.equal(row.popup.everyOpen, false);
    assert.equal(row.reward.kind, 'WALLET');
    for (let i = 1; i <= 7; i += 1) await shift(d.id, lagos(`2027-04-0${i}`, '08:00'), 6);
    await campaignClient.syncEnrollment(g, d, lagos('2027-04-07', '20:00'));
    const wallet = await prisma.wallet.findUnique({ where: { userId: d.userId } });
    assert.equal(Number(wallet.balanceNgn), 3000);
    assert.equal(await prisma.referralCashback.count({ where: { userId: d.userId } }), 0);
  });

  test('reminders: only on the 3-hour beat, once a slot, never on a trip, never when today or the quest is out of reach', async () => {
    // A quiet window of its own so other tests' campaigns are not active.
    const c = await quest('2027-05-01');
    const fresh = await driver();
    const halfway = await driver();
    const doneToday = await driver();
    const onTrip = await driver();
    const notApproved = await driver({ approved: false });
    const day = '2027-05-03';
    await shift(halfway.id, lagos(day, '06:00'), 2);
    await shift(doneToday.id, lagos(day, '02:00'), 6);
    const rider = await prisma.user.create({ data: { privyDid: `test:${randomUUID()}` } });
    await prisma.ride.create({
      data: {
        riderId: rider.id, driverId: onTrip.id, status: 'IN_PROGRESS',
        pickupLat: 6.5, pickupLng: 3.3, pickupAddress: 'A', destLat: 6.6, destLng: 3.4, destAddress: 'B',
      },
    });

    // Off the beat: 10:00 and 11:45 Lagos send nothing.
    assert.deepEqual(await campaignClient.claimReminders(lagos(day, '10:00')), []);
    assert.deepEqual(await campaignClient.claimReminders(lagos(day, '11:45')), []);

    const at = lagos(day, '11:05');
    const mine = new Set([fresh, halfway, doneToday, onTrip, notApproved].map((x) => x.id));
    const due = (await campaignClient.claimReminders(at)).filter((r) => r.campaignId === c.id && mine.has(r.driverId));
    const ids = due.map((r) => r.driverId).sort();
    assert.deepEqual(ids, [fresh.id, halfway.id].sort());
    const half = due.find((r) => r.driverId === halfway.id);
    assert.equal(half.onlineTodaySeconds, 2 * 3600);
    assert.equal(half.daysQualified, 0);
    assert.ok(!ids.includes(notApproved.id));

    // Same slot again (next minute, or a second leader): nothing.
    assert.equal((await campaignClient.claimReminders(lagos(day, '11:06'))).filter((r) => r.campaignId === c.id).length, 0);

    // 20:00: 6 h no longer fits before midnight for a driver with nothing today; halfway's 4 h do not either.
    const late = (await campaignClient.claimReminders(lagos(day, '20:10'))).filter((r) => r.campaignId === c.id);
    assert.deepEqual(late, []);

    // The pushes themselves: one per claimed driver with a device, opening Quests.
    const events = [];
    const sent = await job.sendQuestReminders({
      publisher: { publishNotificationEvent: async (e) => { events.push(e); } },
      activeDevices: async (userId) => (userId === fresh.userId ? [{ expoPushToken: 'x' }] : []),
      claim: async () => due,
    }, at);
    assert.equal(sent, 1);
    assert.equal(events[0].eventType, 'PUSH_SEND');
    assert.equal(events[0].userId, fresh.userId);
    assert.equal(events[0].title, 'Earn ₦3,000 fee credit');
    assert.equal(events[0].body, 'Go online for 6h today. 0 of 7 days done.');
    assert.equal(events[0].data.screen, 'quests');
  });

  test('reminders stop once 7 days can no longer be reached in the window', async () => {
    const c = await quest('2027-06-01');
    const d = await driver();
    // Day 9 of 14 with nothing done: 6 days left, 7 needed.
    const due = (await campaignClient.claimReminders(lagos('2027-06-09', '08:10'))).filter((r) => r.campaignId === c.id);
    assert.ok(!due.some((r) => r.driverId === d.id));
    // Day 8: 7 days left, still possible.
    const c2 = await quest('2027-07-01');
    const d2 = await driver();
    const due2 = (await campaignClient.claimReminders(lagos('2027-07-08', '08:10'))).filter((r) => r.campaignId === c2.id);
    assert.ok(due2.some((r) => r.driverId === d2.id));
  });
}
