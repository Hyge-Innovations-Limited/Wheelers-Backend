import {
  Prisma,
  ReferralCashbackStatus,
  ReferralCashbackType,
  ReferralCashbackUsageStatus,
  ReferralStatus,
} from '@prisma/client';
import { prisma } from '../prisma';
import { ensurePlatformWalletId, PLATFORM_USER_ID } from './platform-wallet';

import { createHash } from 'node:crypto';
import { bookReferralSpendIn, creditBalanceOf, FEE_CREDIT_ENDS_AT, payFeesWithFeeCreditIn, RIDE_CREDIT_DAYS } from './referral-credit';

/**
 * Referral rewards (Timi, 14 Dec 2026; the terms: "Wheelers Referral Programme: Terms and Conditions" v1.5).
 * ₦500 once per invited person, after their first ride (an invited driver: first trip) has ended and been paid:
 *  - a rider who invited a rider: ₦500 ride credit (wallet rides only, ends 40 days after it is added);
 *  - a driver who invited a driver: ₦500 cash in the wallet (withdrawable);
 *  - a driver who invited a rider: ₦500 fee credit (pays their Wheelers fees first, never ends);
 *  - a rider who invited a driver: nothing;
 *  - a code Wheelers owns (CampaignCode, e.g. GENZFEST on a poster; Timi, 26 Dec 2026): nothing, for anyone. The
 *    person is a referral of the Wheelers platform account, so they are counted (joined, rode), and that is all.
 * A driver is paid for at most 25 a Lagos calendar month, both kinds together; the rest are recorded, not paid.
 * REFERRAL_REWARDS=on turns the paying on; off, a friend who rides is still marked as having ridden.
 * The old scheme (₦1,000 / ₦500 cashback, freezing and unlocking) is gone.
 */
const rewardsOn = () => process.env['REFERRAL_REWARDS'] === 'on';

export const REFERRAL_REWARD_NGN = 500;
export const DRIVER_MONTHLY_REFERRAL_LIMIT = 25;
/** Ride credit: the rider is told this many days before it ends. */
/** The two short referral terms pages on the website (riders, drivers). */
export const REFERRAL_TERMS_URLS = {
  riders: 'https://www.wheelersng.com/referrals/riders',
  drivers: 'https://www.wheelersng.com/referrals/drivers',
} as const;

/** How far back the 5-minute safety net looks for ended rides (the trip-ended event pays at once). */
const SAFETY_NET_DAYS = 7;

export const RIDE_CREDIT_REMIND_DAYS = 3;
/** Kept on new referrals for the columns; nothing ends a referral any more (a friend may ride any time). */
const REFERRAL_REWARD_DAYS = 30;
const REFERRAL_CLOSE_DAYS = 60;

/** The rules above, as plain numbers, for the admin Referrals page and the apps. */
export const REFERRAL_RULES = {
  rewardNgn: REFERRAL_REWARD_NGN,
  rideCreditDays: RIDE_CREDIT_DAYS,
  driverMonthlyLimit: DRIVER_MONTHLY_REFERRAL_LIMIT,
} as const;

export type ReferralRewardKindName = 'RIDE_CREDIT' | 'DRIVER_CASH' | 'FEE_CREDIT' | 'OVER_LIMIT' | 'NONE';

/** A reward just given, for telling the person who invited. */
export interface GrantedReferralReward {
  referralId: string;
  referrerId: string;
  referredUserId: string;
  /** The invited person's first name, or null. */
  referredFirstName: string | null;
  role: 'RIDER' | 'DRIVER';
  kind: ReferralRewardKindName;
  amountNgn: number;
  /** Ride credit: when it ends. */
  endsAt: Date | null;
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

function decimalToNumber(value: Prisma.Decimal | null | undefined): number {
  if (!value) return 0;
  return Number(value.toString());
}

/** The Lagos calendar month a moment falls in, "2026-12" (Lagos is UTC+1 all year). */
export function lagosMonthKey(at: Date): string {
  const lagos = new Date(at.getTime() + 60 * 60 * 1000);
  return `${lagos.getUTCFullYear()}-${String(lagos.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** A phone number as one form whatever way it was written (+234…, 234…, 0…), hashed: what RetiredPhone keeps. */
export function phoneHashOf(phone: string | null | undefined): string | null {
  let digits = String(phone ?? '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('0')) digits = `234${digits.slice(1)}`;
  if (digits.length < 8) return null;
  return createHash('sha256').update(`wheelers-phone:${digits}`).digest('hex');
}

const firstNameOf = (name: string | null | undefined): string | null => name?.trim().split(/\s+/)[0] || null;

/**
 * One referral completes, inside its own transaction: marked as having ridden, and (rewards on) what it earned is
 * recorded and given. Answers the reward, or null when it had completed already or nothing is given.
 */
async function completeReferralIn(
  tx: Prisma.TransactionClient,
  input: { referralId: string; rideId: string; role: 'RIDER' | 'DRIVER'; endedAt: Date; now: Date },
): Promise<GrantedReferralReward | null> {
  const { now } = input;
  // The claim: only a PENDING referral moves on, once, however many events and sweeps race for it.
  const claimed = await tx.referral.updateMany({
    where: { id: input.referralId, status: ReferralStatus.PENDING },
    data: { status: ReferralStatus.QUALIFIED_RIDE, firstRideId: input.rideId, qualifiedAt: now, settledAt: now },
  });
  if (claimed.count === 0 || !rewardsOn()) return null;

  const referral = await tx.referral.findUniqueOrThrow({
    where: { id: input.referralId },
    select: { id: true, referrerId: true, referredUserId: true, referredUser: { select: { name: true } } },
  });
  // A code Wheelers owns (the platform account is the referrer): it earns nothing, whoever rode.
  const wheelersOwn = referral.referrerId === PLATFORM_USER_ID;
  // Someone who is both a rider and an approved driver is rewarded as a driver.
  const referrerIsDriver = !wheelersOwn && (await tx.driver.count({ where: { userId: referral.referrerId, kycStatus: 'APPROVED' } })) > 0;
  let kind: ReferralRewardKindName = wheelersOwn
    ? 'NONE'
    : referrerIsDriver
      ? (input.role === 'DRIVER' ? 'DRIVER_CASH' : 'FEE_CREDIT')
      : (input.role === 'RIDER' ? 'RIDE_CREDIT' : 'NONE');
  const monthKey = lagosMonthKey(input.endedAt);
  if (kind === 'DRIVER_CASH' || kind === 'FEE_CREDIT') {
    // One referrer at a time, so two first rides ending together can never both be the 25th.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`referral-limit:${referral.referrerId}`}))`;
    const paidThisMonth = await tx.referralReward.count({
      where: { referrerId: referral.referrerId, monthKey, status: 'PAID', kind: { in: ['DRIVER_CASH', 'FEE_CREDIT'] } },
    });
    if (paidThisMonth >= DRIVER_MONTHLY_REFERRAL_LIMIT) kind = 'OVER_LIMIT';
  }
  const amountNgn = kind === 'RIDE_CREDIT' || kind === 'DRIVER_CASH' || kind === 'FEE_CREDIT' ? REFERRAL_REWARD_NGN : 0;

  await tx.referralReward.create({
    data: {
      referralId: referral.id,
      referrerId: referral.referrerId,
      referredUserId: referral.referredUserId,
      kind,
      amountNgn,
      monthKey,
      qualifyingRideId: input.rideId,
      qualifyingRole: input.role,
    },
  });

  let endsAt: Date | null = null;
  if (kind === 'RIDE_CREDIT') {
    endsAt = addDays(now, RIDE_CREDIT_DAYS);
    await tx.referralCashback.create({
      data: {
        userId: referral.referrerId, sourceReferralId: referral.id, type: ReferralCashbackType.RIDE_CREDIT,
        amountNgn, remainingAmountNgn: amountNgn, status: ReferralCashbackStatus.AVAILABLE, freezesAt: endsAt,
      },
    });
  } else if (kind === 'FEE_CREDIT') {
    await tx.referralCashback.create({
      data: {
        userId: referral.referrerId, sourceReferralId: referral.id, type: ReferralCashbackType.FEE_CREDIT,
        amountNgn, remainingAmountNgn: amountNgn, status: ReferralCashbackStatus.AVAILABLE, freezesAt: FEE_CREDIT_ENDS_AT,
      },
    });
    // Owing Wheelers from cash trips? The new fee credit pays that first.
    const wallet = await tx.wallet.findUnique({ where: { userId: referral.referrerId }, select: { balanceNgn: true } });
    const owedNgn = wallet ? -decimalToNumber(wallet.balanceNgn) : 0;
    if (owedNgn > 0) {
      await payFeesWithFeeCreditIn(tx, { driverUserId: referral.referrerId, feesNgn: owedNgn, referenceId: `referral:${referral.id}`, now, metadata: { clearedOwed: true } });
    }
  } else if (kind === 'DRIVER_CASH') {
    const wallet = await tx.wallet.upsert({
      where: { userId: referral.referrerId },
      create: { userId: referral.referrerId, balanceNgn: amountNgn },
      update: { balanceNgn: { increment: amountNgn } },
    });
    await tx.transaction.create({
      data: {
        walletId: wallet.id, type: 'REFERRAL_CASH', direction: 'CREDIT', amountNgn,
        balanceAfterNgn: wallet.balanceNgn, referenceId: `referral:${referral.id}`,
        metadata: { referredUserId: referral.referredUserId } as Prisma.InputJsonValue,
      },
    });
    await bookReferralSpendIn(tx, { type: 'REFERRAL_CASH', amountNgn, referenceId: `referral:${referral.id}`, metadata: { driverUserId: referral.referrerId } });
  }

  return {
    referralId: referral.id,
    referrerId: referral.referrerId,
    referredUserId: referral.referredUserId,
    referredFirstName: firstNameOf(referral.referredUser.name),
    role: input.role,
    kind,
    amountNgn,
    endsAt,
  };
}

function normalizeReferralCode(code: string): string {
  return code.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export const CUSTOM_CODE_MIN = 4;
export const CUSTOM_CODE_MAX = 12;

export const referralClient = {
  normalizeCode: normalizeReferralCode,

  async findSummary(userId: string, now = new Date()) {
    const monthKey = lagosMonthKey(now);
    const [code, referrals, oldCashback, settledUsages, rideCredit, feeCreditNgn, rewardGroups, monthPaid, approvedDriver] =
      await Promise.all([
        prisma.referralCode.findUnique({ where: { userId } }),
        prisma.referral.groupBy({
          by: ['status'],
          where: { referrerId: userId },
          _count: { _all: true },
        }),
        // The old scheme's cashback (gone: closed at launch); old apps still read these two numbers.
        prisma.referralCashback.groupBy({
          by: ['status'],
          where: { userId, type: { in: [ReferralCashbackType.RIDE_QUALIFIED, ReferralCashbackType.NO_RIDE_EXPIRED] } },
          _sum: { remainingAmountNgn: true },
        }),
        prisma.referralCashbackUsage.aggregate({
          where: { status: ReferralCashbackUsageStatus.SETTLED, cashback: { userId } },
          _sum: { amountNgn: true },
        }),
        this.rideCreditsOf(userId, now),
        creditBalanceOf(prisma, userId, 'FEE_CREDIT', now),
        prisma.referralReward.groupBy({
          by: ['kind'],
          where: { referrerId: userId, status: 'PAID' },
          _sum: { amountNgn: true },
          _count: { _all: true },
        }),
        prisma.referralReward.count({
          where: { referrerId: userId, monthKey, status: 'PAID', kind: { in: ['DRIVER_CASH', 'FEE_CREDIT'] } },
        }),
        prisma.driver.count({ where: { userId, kycStatus: 'APPROVED' } }),
      ]);

    const referralCount = (status: ReferralStatus) =>
      referrals.find((group) => group.status === status)?._count._all ?? 0;
    const oldAmount = (status: ReferralCashbackStatus) =>
      decimalToNumber(oldCashback.find((group) => group.status === status)?._sum.remainingAmountNgn);
    const earned = (kind: ReferralRewardKindName) =>
      decimalToNumber(rewardGroups.find((group) => group.kind === kind)?._sum.amountNgn);

    return {
      // Null until the person has created their code: nobody is handed one.
      code: code?.code ?? null,
      availableCashbackNgn: oldAmount(ReferralCashbackStatus.AVAILABLE),
      frozenCashbackNgn: oldAmount(ReferralCashbackStatus.FROZEN),
      reservedCashbackNgn: 0,
      usedCashbackNgn: decimalToNumber(settledUsages._sum.amountNgn),
      pendingReferrals: referralCount(ReferralStatus.PENDING),
      qualifiedReferrals: referralCount(ReferralStatus.QUALIFIED_RIDE),
      expiredNoRideReferrals: referralCount(ReferralStatus.EXPIRED_NO_RIDE),
      closedReferrals: referralCount(ReferralStatus.CLOSED),
      // Referral rewards (14 Dec 2026).
      rewardsOn: rewardsOn(),
      rewardNgn: REFERRAL_REWARD_NGN,
      /** An approved driver: rewarded as a driver (cash for drivers, fee credit for riders, 25 a month). */
      asDriver: approvedDriver > 0,
      rideCreditNgn: rideCredit.totalNgn,
      /** Each ₦500 of ride credit left, soonest to end first. */
      rideCredits: rideCredit.credits,
      rideCreditEarnedNgn: earned('RIDE_CREDIT'),
      feeCreditNgn,
      feeCreditEarnedNgn: earned('FEE_CREDIT'),
      cashEarnedNgn: earned('DRIVER_CASH'),
      monthCount: monthPaid,
      monthLimit: DRIVER_MONTHLY_REFERRAL_LIMIT,
    };
  },

  /**
   * The referral code a person creates for themselves: "TIMI", "RIDEWITHADA".
   * Nobody is handed one. Four to twelve letters and digits, and nobody
   * else's. Created once and theirs for good: links, QR codes and messages
   * already shared keep working, so it cannot be changed. Asking for the same
   * code again is fine. Throws a sentence the person can read when refused.
   */
  async setCustomCode(userId: string, wanted: string) {
    const code = normalizeReferralCode(wanted);
    const existing = await prisma.referralCode.findUnique({ where: { userId } });
    if (existing) {
      if (existing.code === code) return existing;
      throw new Error(`Your referral code is ${existing.code}. A referral code can't be changed once it's created.`);
    }
    if (code.length < CUSTOM_CODE_MIN || code.length > CUSTOM_CODE_MAX) {
      throw new Error(`A referral code is ${CUSTOM_CODE_MIN} to ${CUSTOM_CODE_MAX} letters or numbers.`);
    }
    // A code Wheelers owns (GENZFEST), switched on or off, is nobody's to take.
    if ((await prisma.campaignCode.count({ where: { code } })) > 0) {
      throw new Error('That code is taken. Try another one.');
    }
    try {
      return await prisma.referralCode.create({ data: { userId, code } });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        // The same person asking twice at once lands here too, with their own code.
        const mine = await prisma.referralCode.findUnique({ where: { userId } });
        if (mine?.code === code) return mine;
        throw new Error('That code is taken. Try another one.');
      }
      throw error;
    }
  },

  /** The code this person created for themselves; null until they create one. */
  async findOwnCode(userId: string): Promise<string | null> {
    const row = await prisma.referralCode.findUnique({ where: { userId }, select: { code: true } });
    return row?.code ?? null;
  },

  /** Has this person already had a referral code added to their account? */
  async hasAppliedCode(userId: string): Promise<boolean> {
    return (await prisma.referral.count({ where: { referredUserId: userId } })) > 0;
  },

  async applyCode(input: { referredUserId: string; code: string; now?: Date }) {
    const now = input.now ?? new Date();
    const code = normalizeReferralCode(input.code);
    if (!code) {
      throw new Error('Referral code is required.');
    }

    return prisma.$transaction(async (tx) => {
      const personsCode = await tx.referralCode.findFirst({
        where: { code, isActive: true },
      });
      // Not a person's: one Wheelers owns (GENZFEST)? Its referrer is the Wheelers platform account.
      const wheelersCode = personsCode ? null : await tx.campaignCode.findFirst({ where: { code, isActive: true } });
      const referralCode = personsCode ?? (wheelersCode ? { userId: PLATFORM_USER_ID, code: wheelersCode.code } : null);

      if (!referralCode) {
        throw new Error('Referral code was not found.');
      }

      if (referralCode.userId === input.referredUserId) {
        throw new Error('You cannot use your own referral code.');
      }

      const existingReferral = await tx.referral.findUnique({
        where: { referredUserId: input.referredUserId },
      });

      if (existingReferral) {
        throw new Error('A referral code has already been applied.');
      }

      // A referral is for a person new to Wheelers (the terms): never after their first ride or trip, and never on a
      // number whose account was deleted before.
      const ridden = await tx.ride.count({
        where: {
          status: 'COMPLETED',
          OR: [{ riderId: input.referredUserId }, { driver: { userId: input.referredUserId } }],
        },
      });
      if (ridden > 0) {
        throw new Error('A referral code can only be added before your first ride.');
      }
      const person = await tx.user.findUnique({ where: { id: input.referredUserId }, select: { phone: true } });
      const phoneHash = phoneHashOf(person?.phone);
      if (phoneHash && (await tx.retiredPhone.count({ where: { phoneHash } })) > 0) {
        throw new Error('Referral codes are for numbers new to Wheelers.');
      }

      // The platform account is made on first use (as its wallet is): a referral needs its referrer to exist.
      if (wheelersCode) await ensurePlatformWalletId(tx);

      const referral = await tx.referral.create({
        data: {
          referrerId: referralCode.userId,
          referredUserId: input.referredUserId,
          code: referralCode.code,
          appliedAt: now,
          expiresAt: addDays(now, REFERRAL_REWARD_DAYS),
          closesAt: addDays(now, REFERRAL_CLOSE_DAYS),
        },
      });

      // Old apps read unlockedCashback: nothing unlocks any more.
      return { referral, unlockedCashback: null };
    });
  },

  listReferrals(userId: string, limit = 30) {
    return prisma.referral.findMany({
      where: { referrerId: userId },
      orderBy: { appliedAt: 'desc' },
      take: limit,
      include: {
        reward: { select: { kind: true, amountNgn: true, status: true } },
        referredUser: {
          select: {
            id: true,
            username: true,
            name: true,
            phone: true,
            email: true,
          },
        },
      },
    });
  },

  listCashback(userId: string, limit = 50) {
    return prisma.referralCashback.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: limit,
      include: {
        sourceReferral: {
          select: {
            id: true,
            status: true,
            referredUserId: true,
            appliedAt: true,
          },
        },
      },
    });
  },

  /** Ride credit this person has now, each ₦500 with what is left of it and when it ends (soonest first). */
  async rideCreditsOf(userId: string, now = new Date()) {
    const rows = await prisma.referralCashback.findMany({
      where: { userId, type: ReferralCashbackType.RIDE_CREDIT, status: ReferralCashbackStatus.AVAILABLE, remainingAmountNgn: { gt: 0 }, freezesAt: { gt: now } },
      orderBy: [{ freezesAt: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, amountNgn: true, remainingAmountNgn: true, freezesAt: true, createdAt: true },
    });
    const credits = rows.map((row) => ({
      id: row.id,
      amountNgn: decimalToNumber(row.amountNgn),
      remainingNgn: decimalToNumber(row.remainingAmountNgn),
      endsAt: row.freezesAt.toISOString(),
      addedAt: row.createdAt.toISOString(),
    }));
    const totalNgn = Math.round(credits.reduce((sum, c) => sum + c.remainingNgn, 0) * 100) / 100;
    return { totalNgn, credits };
  },

  /** A driver's fee credit now (it never ends). */
  feeCreditOf(userId: string, now = new Date()): Promise<number> {
    return creditBalanceOf(prisma, userId, 'FEE_CREDIT', now);
  },

  /**
   * A ride has ended: the referral of its rider (first ride as a rider) and of its driver (first trip as a driver)
   * complete, if they were waiting for one. A wallet ride counts once it is paid (its hold charged); a cash ride once
   * it has ended. Group rides do not count (the next ride does). Safe to call any number of times for any ride.
   */
  async rewardForRide(rideId: string, now = new Date()): Promise<GrantedReferralReward[]> {
    const ride = await prisma.ride.findUnique({
      where: { id: rideId },
      select: {
        id: true, status: true, riderId: true, paymentMethod: true, groupRole: true, groupTripId: true, completedAt: true,
        driver: { select: { userId: true } },
      },
    });
    if (!ride || ride.status !== 'COMPLETED' || ride.groupRole != null || ride.groupTripId != null) return [];
    if (ride.paymentMethod === 'WALLET') {
      const hold = await prisma.rideHold.findUnique({ where: { rideId }, select: { status: true } });
      if (hold?.status !== 'CHARGED') return [];
    }
    const endedAt = ride.completedAt ?? now;
    const people: Array<{ userId: string; role: 'RIDER' | 'DRIVER' }> = [{ userId: ride.riderId, role: 'RIDER' }];
    if (ride.driver?.userId && ride.driver.userId !== ride.riderId) people.push({ userId: ride.driver.userId, role: 'DRIVER' });

    const granted: GrantedReferralReward[] = [];
    for (const person of people) {
      const referral = await prisma.referral.findUnique({
        where: { referredUserId: person.userId },
        select: { id: true, status: true, appliedAt: true },
      });
      // Only a ride that ended after the code was added completes it.
      if (!referral || referral.status !== ReferralStatus.PENDING || endedAt < referral.appliedAt) continue;
      try {
        const reward = await prisma.$transaction((tx) =>
          completeReferralIn(tx, { referralId: referral.id, rideId: ride.id, role: person.role, endedAt, now }),
        );
        if (reward) granted.push(reward);
      } catch (error) {
        // Paid already by a race we lost (the reward's referral is unique): nothing more to do.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') continue;
        throw error;
      }
    }
    return granted;
  },

  /**
   * The safety net, every few minutes: rides that ended in the last week (as rider, or as the driver) of people whose
   * referral is still waiting, each person's earliest such ride, oldest referral first. It starts from recent rides
   * (indexed by when they ended), so it costs the same however many invitations never ride. The trip-ended event
   * pays almost every reward at once; this catches what a missed or early event left.
   */
  async rewardWaitingReferrals(now = new Date(), limit = 100): Promise<GrantedReferralReward[]> {
    const since = new Date(now.getTime() - SAFETY_NET_DAYS * 86_400_000);
    const rows = await prisma.$queryRaw<Array<{ rideId: string }>>`
      SELECT waiting."rideId" FROM (
        SELECT DISTINCT ON (r.id) r.id AS "referralId", r."appliedAt", ride.id AS "rideId"
        FROM "Ride" ride
        LEFT JOIN "Driver" d ON d.id = ride."driverId"
        JOIN "Referral" r ON r.status = 'PENDING'
          AND (r."referredUserId" = ride."riderId" OR r."referredUserId" = d."userId")
        WHERE ride.status = 'COMPLETED'
          AND ride."completedAt" >= ${since} AND ride."completedAt" <= ${now}
          AND ride."completedAt" >= r."appliedAt"
          AND ride."groupRole" IS NULL AND ride."groupTripId" IS NULL
          AND (ride."paymentMethod" <> 'WALLET'
               OR EXISTS (SELECT 1 FROM "RideHold" h WHERE h."rideId" = ride.id AND h.status = 'CHARGED'))
        ORDER BY r.id, ride."completedAt" ASC
      ) waiting
      ORDER BY waiting."appliedAt" ASC
      LIMIT ${limit}`;
    const granted: GrantedReferralReward[] = [];
    for (const row of rows) {
      granted.push(...(await this.rewardForRide(row.rideId, now)));
    }
    return granted;
  },

  /**
   * Ride credit past its 40 days ends: what is left is removed for good (Timi: no hold, no unlock). The row keeps
   * what it had left (remainingAmountNgn) so history can say "Ride credit ended"; nothing spends an ended row.
   */
  async expireRideCredits(now = new Date()): Promise<number> {
    const result = await prisma.referralCashback.updateMany({
      where: { type: ReferralCashbackType.RIDE_CREDIT, status: ReferralCashbackStatus.AVAILABLE, freezesAt: { lte: now } },
      data: { status: ReferralCashbackStatus.EXPIRED },
    });
    return result.count;
  },

  /**
   * Ride credit ending within 3 days that the rider has not been told about: each is marked told (once) and answered,
   * for the notice "₦500 ride credit ends on 14 Jan".
   */
  async claimRideCreditReminders(now = new Date(), limit = 200) {
    const due = await prisma.referralCashback.findMany({
      where: {
        type: ReferralCashbackType.RIDE_CREDIT, status: ReferralCashbackStatus.AVAILABLE, remainingAmountNgn: { gt: 0 },
        remindedAt: null, freezesAt: { gt: now, lte: addDays(now, RIDE_CREDIT_REMIND_DAYS) },
      },
      orderBy: { freezesAt: 'asc' },
      take: limit,
      select: { id: true, userId: true, remainingAmountNgn: true, freezesAt: true },
    });
    const claimed: Array<{ userId: string; remainingNgn: number; endsAt: Date }> = [];
    for (const row of due) {
      const mine = await prisma.referralCashback.updateMany({ where: { id: row.id, remindedAt: null }, data: { remindedAt: now } });
      if (mine.count === 1) claimed.push({ userId: row.userId, remainingNgn: decimalToNumber(row.remainingAmountNgn), endsAt: row.freezesAt });
    }
    return claimed;
  },

  /**
   * Ride credit and fee credit as history lines, newest first: added (with the friend's first name), used (on which
   * ride, or what it cleared), ended (ride credit past its 40 days, or taken back). Never wallet transactions: credit
   * sits beside the wallet, never in it.
   */
  async creditHistory(userId: string, limit = 50, now = new Date()) {
    const rows = await prisma.referralCashback.findMany({
      where: { userId, type: { in: [ReferralCashbackType.RIDE_CREDIT, ReferralCashbackType.FEE_CREDIT] } },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true, type: true, amountNgn: true, remainingAmountNgn: true, status: true, freezesAt: true, createdAt: true,
        sourceReferral: { select: { referredUser: { select: { name: true } } } },
        usages: { where: { status: ReferralCashbackUsageStatus.SETTLED }, select: { amountNgn: true, rideId: true, settledAt: true, createdAt: true } },
      },
    });
    const items: Array<{ kind: 'RIDE_CREDIT' | 'FEE_CREDIT'; event: 'added' | 'used' | 'ended'; amountNgn: number; at: string; friend: string | null; rideId: string | null }> = [];
    for (const row of rows) {
      const kind = row.type === ReferralCashbackType.FEE_CREDIT ? 'FEE_CREDIT' : 'RIDE_CREDIT';
      const friend = firstNameOf(row.sourceReferral?.referredUser?.name);
      items.push({ kind, event: 'added', amountNgn: decimalToNumber(row.amountNgn), at: row.createdAt.toISOString(), friend, rideId: null });
      for (const usage of row.usages) {
        const ref = usage.rideId ?? null;
        items.push({ kind, event: 'used', amountNgn: decimalToNumber(usage.amountNgn), at: (usage.settledAt ?? usage.createdAt).toISOString(), friend: null, rideId: ref && !ref.startsWith('referral:') ? ref : null });
      }
      const left = decimalToNumber(row.remainingAmountNgn);
      if (row.status === ReferralCashbackStatus.EXPIRED && left > 0) {
        items.push({ kind, event: 'ended', amountNgn: left, at: (row.freezesAt < now ? row.freezesAt : now).toISOString(), friend: null, rideId: null });
      }
    }
    return items.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
  },

  /** Referral credit this person spent on one ride: ride credit (as its rider) and fee credit (as its driver). */
  async creditUsedOnRide(userId: string, rideId: string) {
    const rows = await prisma.referralCashbackUsage.groupBy({
      by: ['cashbackId'],
      where: { rideId, status: ReferralCashbackUsageStatus.SETTLED, cashback: { userId } },
      _sum: { amountNgn: true },
    });
    if (!rows.length) return { rideCreditNgn: 0, feeCreditNgn: 0 };
    const kinds = await prisma.referralCashback.findMany({ where: { id: { in: rows.map((r) => r.cashbackId) } }, select: { id: true, type: true } });
    let rideCreditNgn = 0;
    let feeCreditNgn = 0;
    for (const row of rows) {
      const amount = decimalToNumber(row._sum.amountNgn);
      if (kinds.find((k) => k.id === row.cashbackId)?.type === ReferralCashbackType.FEE_CREDIT) feeCreditNgn += amount;
      else rideCreditNgn += amount;
    }
    return { rideCreditNgn: Math.round(rideCreditNgn * 100) / 100, feeCreditNgn: Math.round(feeCreditNgn * 100) / 100 };
  },

  /** What a person's invitations earned: one row per completed referral, newest first. */
  listRewards(referrerId: string, limit = 50) {
    return prisma.referralReward.findMany({ where: { referrerId }, orderBy: { createdAt: 'desc' }, take: limit });
  },

  /**
   * Take a reward back (admin; the first ride was refunded, charged back or fake). Ride credit and fee credit: what is
   * unused is removed (what was spent stays spent). Cash: taken from the driver's wallet, below zero if it has to.
   * Once: a reward already taken back answers false.
   */
  async reverseReward(input: { referralId: string; adminId: string; reason: string; now?: Date }): Promise<{ reversed: boolean; kind?: ReferralRewardKindName; takenNgn?: number }> {
    const now = input.now ?? new Date();
    return prisma.$transaction(async (tx) => {
      const claimed = await tx.referralReward.updateMany({
        where: { referralId: input.referralId, status: 'PAID' },
        data: { status: 'REVERSED', reversedAt: now, reversedBy: input.adminId, reverseReason: input.reason.slice(0, 300) },
      });
      if (claimed.count === 0) return { reversed: false };
      const reward = await tx.referralReward.findUniqueOrThrow({ where: { referralId: input.referralId } });
      const kind = reward.kind as ReferralRewardKindName;
      let takenNgn = 0;
      if (kind === 'RIDE_CREDIT' || kind === 'FEE_CREDIT') {
        const rows = await tx.$queryRaw<Array<{ id: string; remainingAmountNgn: Prisma.Decimal }>>`
          SELECT id, "remainingAmountNgn" FROM "ReferralCashback"
          WHERE "sourceReferralId" = ${input.referralId} AND status = 'AVAILABLE'
          FOR UPDATE`;
        for (const row of rows) {
          takenNgn += decimalToNumber(row.remainingAmountNgn);
          await tx.referralCashback.update({ where: { id: row.id }, data: { status: ReferralCashbackStatus.EXPIRED, freezesAt: now } });
        }
      } else if (kind === 'DRIVER_CASH') {
        takenNgn = decimalToNumber(reward.amountNgn);
        // The one other write allowed to take a wallet below zero (the cash was perhaps withdrawn already).
        const wallet = await tx.wallet.upsert({
          where: { userId: reward.referrerId },
          create: { userId: reward.referrerId, balanceNgn: -takenNgn, mayOwe: true },
          update: { balanceNgn: { decrement: takenNgn }, mayOwe: true },
        });
        await tx.transaction.create({
          data: {
            walletId: wallet.id, type: 'REFERRAL_CASH', direction: 'DEBIT', amountNgn: takenNgn,
            balanceAfterNgn: wallet.balanceNgn, referenceId: `referral:${input.referralId}`,
            metadata: { takenBack: true, adminId: input.adminId, reason: input.reason.slice(0, 300) } as Prisma.InputJsonValue,
          },
        });
        const platformWalletId = await ensurePlatformWalletId(tx);
        const platform = await tx.wallet.update({ where: { id: platformWalletId }, data: { balanceNgn: { increment: takenNgn } } });
        await tx.transaction.create({
          data: {
            walletId: platformWalletId, type: 'REFERRAL_CASH', direction: 'CREDIT', amountNgn: takenNgn,
            balanceAfterNgn: platform.balanceNgn, referenceId: `referral:${input.referralId}`,
            metadata: { takenBack: true } as Prisma.InputJsonValue,
          },
        });
      }
      return { reversed: true, kind, takenNgn: Math.round(takenNgn * 100) / 100 };
    });
  },

  /** On account deletion: the number is remembered (hashed), so an account on it again cannot be "new" for a code. */
  async retirePhone(phone: string | null | undefined): Promise<void> {
    const phoneHash = phoneHashOf(phone);
    if (!phoneHash) return;
    await prisma.retiredPhone.upsert({ where: { phoneHash }, create: { phoneHash }, update: {} });
  },
};
