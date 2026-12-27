import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { ensurePlatformWalletId } from './platform-wallet';
import { computeQuestProgress, lagosDayKey, lagosDayStart, lagosDayEnd, type QuestProgress } from './campaign-progress';

/**
 * Driver campaigns and their online quest (Gen-Z Fest, 27 Dec 2026).
 *
 * One campaign row carries the notification copy, popup copy and quest rules.
 * Launching is explicit and one-shot: launchedAt is claimed atomically, and
 * CampaignRecipient is unique per (campaign, driver), so a double click or two
 * admins racing can never send twice. Delivery status is kept per recipient.
 *
 * Quest progress is read from DriverShift every time; CampaignDayProgress is
 * only the reconciled snapshot the admin page and driver app read. Payout is
 * idempotent on the ledger reference quest:<campaignId>:<driverId>.
 */

export type CampaignStatusName = 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'ENDED';
export type CampaignChannelStatusName = 'PENDING' | 'QUEUED' | 'SENT' | 'FAILED' | 'SKIPPED';

export interface CampaignAudience {
  type: 'ALL_DRIVERS' | 'APPROVED_DRIVERS';
  requirePhone?: boolean;
}

export interface CampaignInput {
  slug?: string;
  name?: string;
  pushTitle?: string;
  pushBody?: string;
  smsBody?: string;
  inAppTitle?: string;
  inAppBody?: string;
  popupEyebrow?: string;
  popupHeadline?: string;
  popupBody?: string;
  popupSubline?: string;
  popupRewardText?: string;
  popupQuestText?: string;
  popupCtaLabel?: string;
  popupDismissLabel?: string;
  questTitle?: string;
  questDescription?: string;
  rewardAmountNgn?: number;
  requiredHours?: number;
  requiredDays?: number;
  startsAt?: Date;
  endsAt?: Date;
  audience?: CampaignAudience;
}

export const GEN_Z_FEST_CAMPAIGN = {
  slug: 'gen-z-fest',
  name: 'Gen-Z Fest',
  pushTitle: 'Lekki Is Hot Today! 🔥',
  pushBody: 'Massive ride requests expected around Lekki for Gen-Z Fest from 3 PM till dawn. Go online now, accept rides and maximise your earnings!',
  smsBody: 'Massive ride requests expected around Lekki for Gen-Z Fest from 3 PM till dawn. Go online now, accept rides and maximise your earnings!',
  inAppTitle: 'Lekki Is Hot Today! 🔥',
  inAppBody: 'Massive ride requests expected around Lekki for Gen-Z Fest from 3 PM till dawn. Go online now, accept rides and maximise your earnings!',
  popupEyebrow: 'GEN-Z FEST IS HERE! 🔥',
  popupHeadline: 'Lekki is heating up!',
  popupBody: 'Massive ride requests are expected today from 3 PM through dawn.',
  popupSubline: 'Go online, accept rides and maximise your earnings.',
  popupRewardText: 'EARN AN EXTRA ₦3,000',
  popupQuestText: 'Stay online for 6 hours daily for 7 days and unlock your bonus.',
  popupCtaLabel: 'VIEW MY QUEST',
  popupDismissLabel: 'Maybe Later',
  questTitle: 'Grab Your ₦3,000 Bonus!',
  questDescription: 'Stay online for 6 hours daily for 7 days and earn an extra ₦3,000.',
  rewardAmountNgn: 3000,
  requiredHours: 6,
  requiredDays: 7,
  audience: { type: 'APPROVED_DRIVERS' as const },
} as const;

const toNumber = (value: Prisma.Decimal | number | string | null | undefined): number =>
  value == null ? 0 : Number(value.toString());

/** A Nigerian number as +234…, or any number already written with its country code; else null. */
export function normalizeNgPhone(value: string | null | undefined): string | null {
  const v = (value ?? '').replace(/[\s()-]/g, '');
  if (/^\+[1-9]\d{7,14}$/.test(v)) return v;
  if (/^0[789][01]\d{8}$/.test(v)) return `+234${v.slice(1)}`;
  if (/^234[789][01]\d{8}$/.test(v)) return `+${v}`;
  return null;
}

/** Seven Lagos days starting today (or on `startDay`), used when the admin leaves dates blank. */
export function defaultCampaignWindow(now = new Date()): { startsAt: Date; endsAt: Date } {
  const today = lagosDayKey(now);
  const start = lagosDayStart(today);
  const endDay = lagosDayKey(new Date(start.getTime() + 6 * 86_400_000 + 3_600_000));
  return { startsAt: start, endsAt: lagosDayEnd(endDay) };
}

function cleanAudience(value: unknown): CampaignAudience {
  if (!value || typeof value !== 'object') return { type: 'APPROVED_DRIVERS' };
  const raw = value as Record<string, unknown>;
  return {
    type: raw.type === 'ALL_DRIVERS' ? 'ALL_DRIVERS' : 'APPROVED_DRIVERS',
    ...(raw.requirePhone === true ? { requirePhone: true } : {}),
  };
}

function audienceOf(campaign: { audience?: unknown }): CampaignAudience {
  return cleanAudience(campaign.audience);
}

interface CampaignRow {
  id: string;
  slug: string;
  questTitle: string;
  rewardAmountNgn: number | Prisma.Decimal | string;
  requiredHours: number;
  requiredDays: number;
  startsAt: Date;
  endsAt: Date;
  audience?: unknown;
}

export const campaignClient = {
  GEN_Z_FEST_CAMPAIGN,
  normalizeNgPhone,
  defaultCampaignWindow,

  async list() {
    const rows = await prisma.campaign.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        _count: { select: { recipients: true, enrollments: true, dismissals: true } },
      },
    });
    return rows.map((row) => ({
      ...row,
      rewardAmountNgn: toNumber(row.rewardAmountNgn),
      audience: audienceOf(row),
      recipientCount: row._count.recipients,
      enrollmentCount: row._count.enrollments,
      dismissalCount: row._count.dismissals,
    }));
  },

  async findById(id: string) {
    const row = await prisma.campaign.findUnique({ where: { id } });
    if (!row) return null;
    return { ...row, rewardAmountNgn: toNumber(row.rewardAmountNgn), audience: audienceOf(row) };
  },

  async findBySlug(slug: string) {
    const row = await prisma.campaign.findUnique({ where: { slug } });
    if (!row) return null;
    return { ...row, rewardAmountNgn: toNumber(row.rewardAmountNgn), audience: audienceOf(row) };
  },

  async create(input: CampaignInput, now = new Date()) {
    const preset = GEN_Z_FEST_CAMPAIGN;
    const window = defaultCampaignWindow(now);
    const startsAt = input.startsAt ?? window.startsAt;
    const endsAt = input.endsAt ?? (input.startsAt ? new Date(startsAt.getTime() + 7 * 86_400_000 - 1) : window.endsAt);
    const slug = (input.slug ?? preset.slug).trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || `campaign-${Date.now()}`;
    const existing = await prisma.campaign.findUnique({ where: { slug } });
    if (existing) {
      const error = new Error('A campaign with that slug already exists.');
      (error as Error & { code?: string }).code = 'SLUG_TAKEN';
      throw error;
    }
    const row = await prisma.campaign.create({
      data: {
        slug,
        name: input.name?.trim() || preset.name,
        pushTitle: input.pushTitle?.trim() || preset.pushTitle,
        pushBody: input.pushBody?.trim() || preset.pushBody,
        smsBody: input.smsBody?.trim() || preset.smsBody,
        inAppTitle: input.inAppTitle?.trim() || preset.inAppTitle,
        inAppBody: input.inAppBody?.trim() || preset.inAppBody,
        popupEyebrow: input.popupEyebrow?.trim() || preset.popupEyebrow,
        popupHeadline: input.popupHeadline?.trim() || preset.popupHeadline,
        popupBody: input.popupBody?.trim() || preset.popupBody,
        popupSubline: input.popupSubline?.trim() || preset.popupSubline,
        popupRewardText: input.popupRewardText?.trim() || preset.popupRewardText,
        popupQuestText: input.popupQuestText?.trim() || preset.popupQuestText,
        popupCtaLabel: input.popupCtaLabel?.trim() || preset.popupCtaLabel,
        popupDismissLabel: input.popupDismissLabel?.trim() || preset.popupDismissLabel,
        questTitle: input.questTitle?.trim() || preset.questTitle,
        questDescription: input.questDescription?.trim() || preset.questDescription,
        rewardAmountNgn: input.rewardAmountNgn ?? preset.rewardAmountNgn,
        requiredHours: input.requiredHours ?? preset.requiredHours,
        requiredDays: input.requiredDays ?? preset.requiredDays,
        startsAt,
        endsAt,
        audience: cleanAudience(input.audience ?? preset.audience) as unknown as Prisma.InputJsonValue,
      },
    });
    return { ...row, rewardAmountNgn: toNumber(row.rewardAmountNgn), audience: audienceOf(row) };
  },

  async update(id: string, input: CampaignInput) {
    const existing = await prisma.campaign.findUnique({ where: { id } });
    if (!existing) return null;
    if (existing.launchedAt) {
      const error = new Error('A launched campaign cannot be edited.');
      (error as Error & { code?: string }).code = 'ALREADY_LAUNCHED';
      throw error;
    }
    const data: Prisma.CampaignUpdateInput = {};
    const fields = [
      'name', 'pushTitle', 'pushBody', 'smsBody', 'inAppTitle', 'inAppBody',
      'popupEyebrow', 'popupHeadline', 'popupBody', 'popupSubline', 'popupRewardText',
      'popupQuestText', 'popupCtaLabel', 'popupDismissLabel', 'questTitle', 'questDescription',
    ] as const;
    for (const field of fields) {
      const value = input[field];
      if (typeof value === 'string' && value.trim()) data[field] = value.trim();
    }
    if (typeof input.rewardAmountNgn === 'number' && input.rewardAmountNgn > 0) data.rewardAmountNgn = input.rewardAmountNgn;
    if (typeof input.requiredHours === 'number' && input.requiredHours > 0) data.requiredHours = Math.min(24, Math.round(input.requiredHours));
    if (typeof input.requiredDays === 'number' && input.requiredDays > 0) data.requiredDays = Math.min(60, Math.round(input.requiredDays));
    if (input.startsAt) data.startsAt = input.startsAt;
    if (input.endsAt) data.endsAt = input.endsAt;
    if (input.audience) data.audience = cleanAudience(input.audience) as unknown as Prisma.InputJsonValue;
    const effectiveStartsAt = (data.startsAt as Date | undefined) ?? existing.startsAt;
    const effectiveEndsAt = (data.endsAt as Date | undefined) ?? existing.endsAt;
    if (effectiveEndsAt.getTime() <= effectiveStartsAt.getTime()) {
      const error = new Error('endsAt must be after startsAt.');
      (error as Error & { code?: string }).code = 'BAD_DATES';
      throw error;
    }
    const row = await prisma.campaign.update({ where: { id }, data });
    return { ...row, rewardAmountNgn: toNumber(row.rewardAmountNgn), audience: audienceOf(row) };
  },

  async setStatus(id: string, status: CampaignStatusName) {
    const existing = await prisma.campaign.findUnique({ where: { id } });
    if (!existing) return null;
    const row = await prisma.campaign.update({ where: { id }, data: { status } });
    return { ...row, rewardAmountNgn: toNumber(row.rewardAmountNgn), audience: audienceOf(row) };
  },

  /** The drivers a campaign would notify: real accounts only, hidden test/staff accounts excluded. */
  async audienceDrivers(campaign: CampaignRow) {
    const audience = audienceOf(campaign);
    const rows = await prisma.driver.findMany({
      where: {
        ...(audience.type === 'APPROVED_DRIVERS' ? { kycStatus: 'APPROVED' as const } : {}),
        user: { hiddenFromAdmin: false },
      },
      select: {
        id: true,
        userId: true,
        verifiedPhone: true,
        user: { select: { id: true, name: true, phone: true } },
      },
      orderBy: { id: 'asc' },
    });
    const mapped = rows.map((row) => {
      const phone = normalizeNgPhone(row.verifiedPhone) ?? normalizeNgPhone(row.user.phone);
      return {
        driverId: row.id,
        userId: row.userId,
        name: row.user.name ?? null,
        phone,
      };
    });
    return audience.requirePhone ? mapped.filter((row) => row.phone) : mapped;
  },

  async audienceCount(id: string): Promise<number> {
    const campaign = await this.findById(id);
    if (!campaign) return 0;
    return (await this.audienceDrivers(campaign)).length;
  },

  /**
   * Explicit one-shot launch. The conditional updateMany on launchedAt is the
   * lock: only one caller ever sees count=1. Recipients are created in the same
   * transaction, unique per driver, so nothing can be queued twice.
   */
  async launch(id: string, adminName: string, now = new Date()): Promise<
    | { ok: true; recipientCount: number; launchStatus: string }
    | { ok: false; reason: 'NOT_FOUND' | 'ALREADY_LAUNCHED'; recipientCount?: number }
  > {
    const existing = await prisma.campaign.findUnique({ where: { id }, select: { id: true, launchedAt: true } });
    if (!existing) return { ok: false, reason: 'NOT_FOUND' };
    if (existing.launchedAt) return { ok: false, reason: 'ALREADY_LAUNCHED' };
    const result = await prisma.$transaction(async (tx) => {
      const claimed = await tx.campaign.updateMany({
        where: { id, launchedAt: null },
        data: {
          launchedAt: now,
          launchedByName: adminName,
          launchStatus: 'QUEUED',
          launchStartedAt: now,
          status: 'ACTIVE',
        },
      });
      if (claimed.count === 0) return { ok: false as const, reason: 'ALREADY_LAUNCHED' as const };
      const campaign = await tx.campaign.findUniqueOrThrow({ where: { id } });
      const audience = audienceOf(campaign);
      const drivers = await tx.driver.findMany({
        where: {
          ...(audience.type === 'APPROVED_DRIVERS' ? { kycStatus: 'APPROVED' as const } : {}),
          user: { hiddenFromAdmin: false },
        },
        select: {
          id: true,
          userId: true,
          verifiedPhone: true,
          user: { select: { name: true, phone: true } },
        },
        orderBy: { id: 'asc' },
      });
      const recipients = drivers
        .map((driver) => ({
          campaignId: id,
          driverId: driver.id,
          userId: driver.userId,
          name: driver.user.name ?? null,
          phone: normalizeNgPhone(driver.verifiedPhone) ?? normalizeNgPhone(driver.user.phone),
        }))
        .filter((recipient) => !audience.requirePhone || recipient.phone);
      const created = recipients.length === 0
        ? { count: 0 }
        : await tx.campaignRecipient.createMany({ data: recipients, skipDuplicates: true });
      const launchStatus = created.count === 0 ? 'DONE' : 'QUEUED';
      await tx.campaign.update({
        where: { id },
        data: created.count === 0
          ? { launchStatus, launchFinishedAt: now }
          : { launchStatus },
      });
      return { ok: true as const, recipientCount: created.count, launchStatus };
    });
    return result;
  },

  /** Pending recipients of launched, sending campaigns, oldest first. */
  pendingRecipients(limit = 25, campaignId?: string) {
    return prisma.campaignRecipient.findMany({
      where: {
        processedAt: null,
        campaign: { launchedAt: { not: null }, launchStatus: { in: ['QUEUED', 'SENDING'] } },
        ...(campaignId ? { campaignId } : {}),
      },
      include: { campaign: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
  },

  async hasPendingRecipients(campaignId: string): Promise<boolean> {
    const count = await prisma.campaignRecipient.count({ where: { campaignId, processedAt: null } });
    return count > 0;
  },

  async finishLaunchIfDone(campaignId: string, now = new Date()): Promise<'DONE' | 'PARTIAL' | null> {
    const pending = await prisma.campaignRecipient.count({ where: { campaignId, processedAt: null } });
    if (pending > 0) return null;
    const failed = await prisma.campaignRecipient.count({
      where: {
        campaignId,
        OR: [{ smsStatus: 'FAILED' }, { pushStatus: 'FAILED' }, { inAppStatus: 'FAILED' }],
      },
    });
    const launchStatus = failed > 0 ? 'PARTIAL' : 'DONE';
    await prisma.campaign.updateMany({
      where: { id: campaignId, launchedAt: { not: null } },
      data: { launchStatus, launchFinishedAt: now },
    });
    return launchStatus;
  },

  async markLaunchSending(campaignId: string): Promise<void> {
    await prisma.campaign.updateMany({
      where: { id: campaignId, launchStatus: 'QUEUED' },
      data: { launchStatus: 'SENDING' },
    });
  },

  async updateRecipientResult(
    recipientId: string,
    data: Prisma.CampaignRecipientUpdateInput,
  ) {
    return prisma.campaignRecipient.update({ where: { id: recipientId }, data });
  },

  async dismissPopup(campaignId: string, driverId: string) {
    return prisma.campaignPopupDismissal.upsert({
      where: { campaignId_driverId: { campaignId, driverId } },
      create: { campaignId, driverId },
      update: {},
    });
  },

  /** Campaigns the driver app may show right now (active, started and not finished). */
  async activeCampaigns(now = new Date()) {
    const rows = await prisma.campaign.findMany({
      where: { status: 'ACTIVE', startsAt: { lte: now }, endsAt: { gte: now } },
      orderBy: { startsAt: 'asc' },
    });
    return rows.map((row) => ({ ...row, rewardAmountNgn: toNumber(row.rewardAmountNgn), audience: audienceOf(row) }));
  },

  /**
   * Campaigns the background job reconciles: active ones, plus any that ended
   * in the last two days so the final day's online time is still paid out.
   */
  async reconcileCampaigns(now = new Date()) {
    const rows = await prisma.campaign.findMany({
      where: { status: 'ACTIVE', startsAt: { lte: now }, endsAt: { gte: new Date(now.getTime() - 2 * 86_400_000) } },
      orderBy: { startsAt: 'asc' },
    });
    return rows.map((row) => ({ ...row, rewardAmountNgn: toNumber(row.rewardAmountNgn), audience: audienceOf(row) }));
  },

  /** Ensure a row exists for this driver's quest and return its progress. */
  async syncEnrollment(campaign: CampaignRow, driver: { id: string; userId: string }, now = new Date()) {
    const shifts = await prisma.driverShift.findMany({
      where: {
        driverId: driver.id,
        startedAt: { lte: campaign.endsAt },
        OR: [{ endedAt: null }, { endedAt: { gte: campaign.startsAt } }],
      },
      select: { startedAt: true, endedAt: true },
      orderBy: { startedAt: 'asc' },
    });
    const progress = computeQuestProgress({
      shifts,
      startsAt: campaign.startsAt,
      endsAt: campaign.endsAt,
      requiredHours: campaign.requiredHours,
      requiredDays: campaign.requiredDays,
      now,
    });
    const enrollment = await prisma.campaignEnrollment.upsert({
      where: { campaignId_driverId: { campaignId: campaign.id, driverId: driver.id } },
      create: { campaignId: campaign.id, driverId: driver.id, userId: driver.userId },
      update: {},
    });

    await prisma.$transaction(
      progress.days.map((day) =>
        prisma.campaignDayProgress.upsert({
          where: { enrollmentId_day: { enrollmentId: enrollment.id, day: day.day } },
          create: {
            enrollmentId: enrollment.id,
            day: day.day,
            onlineSeconds: day.onlineSeconds,
            qualifyingSeconds: day.qualifyingSeconds,
          },
          update: {
            onlineSeconds: day.onlineSeconds,
            qualifyingSeconds: day.qualifyingSeconds,
          },
        }),
      ),
    );

    let updated = enrollment;
    if (progress.qualified && !enrollment.qualifiedAt) {
      updated = await prisma.campaignEnrollment.update({
        where: { id: enrollment.id },
        data: { qualifiedAt: now },
      });
    }
    if (progress.qualified && updated.rewardStatus !== 'PAID') {
      updated = await this.payReward(campaign, updated, now);
    }
    return { enrollment: updated, progress };
  },

  /**
   * Credit the quest bonus exactly once. Ledger rows are paired: driver
   * CREDIT and platform DEBIT under quest:<campaignId>:<driverId>. The unique
   * index on Transaction (walletId, type, direction, referenceId) is the
   * final guard against a double payout.
   */
  async payReward(campaign: CampaignRow, enrollment: { id: string; driverId: string; userId: string; qualifiedAt?: Date | null }, now = new Date()) {
    const amountNgn = toNumber(campaign.rewardAmountNgn);
    const reference = `quest:${campaign.id}:${enrollment.driverId}`;
    try {
      const paid = await prisma.$transaction(async (tx) => {
        const wallet = await tx.wallet.upsert({
          where: { userId: enrollment.userId },
          create: { userId: enrollment.userId, balanceNgn: amountNgn },
          update: { balanceNgn: { increment: amountNgn } },
        });
        await tx.transaction.create({
          data: {
            walletId: wallet.id,
            type: 'CAMPAIGN_REWARD',
            direction: 'CREDIT',
            amountNgn,
            balanceAfterNgn: wallet.balanceNgn,
            referenceId: reference,
            metadata: { campaignId: campaign.id, campaignSlug: campaign.slug, driverId: enrollment.driverId, questTitle: campaign.questTitle } as Prisma.InputJsonValue,
          },
        });
        const platformWalletId = await ensurePlatformWalletId(tx);
        const platform = await tx.wallet.update({
          where: { id: platformWalletId },
          data: { balanceNgn: { decrement: amountNgn } },
        });
        await tx.transaction.create({
          data: {
            walletId: platformWalletId,
            type: 'CAMPAIGN_REWARD',
            direction: 'DEBIT',
            amountNgn,
            balanceAfterNgn: platform.balanceNgn,
            referenceId: reference,
            metadata: { campaignId: campaign.id, driverUserId: enrollment.userId, driverId: enrollment.driverId } as Prisma.InputJsonValue,
          },
        });
        return tx.campaignEnrollment.update({
          where: { id: enrollment.id },
          data: {
            rewardStatus: 'PAID',
            rewardPaidAt: now,
            rewardError: null,
            rewardReference: reference,
            qualifiedAt: enrollment.qualifiedAt ?? now,
          },
        });
      });
      return paid;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        // Already credited under this reference (another worker or an earlier crash).
        return prisma.campaignEnrollment.update({
          where: { id: enrollment.id },
          data: { rewardStatus: 'PAID', rewardPaidAt: now, rewardError: null, rewardReference: reference, qualifiedAt: enrollment.qualifiedAt ?? now },
        });
      }
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[campaign] reward payout failed', { campaignId: campaign.id, driverId: enrollment.driverId, error: message });
      return prisma.campaignEnrollment.update({
        where: { id: enrollment.id },
        data: { rewardStatus: 'FAILED', rewardError: message.slice(0, 300) },
      });
    }
  },

  /** Driver-facing quest rows: config, days, progress, reward and popup gate. */
  async driverQuests(driver: { id: string; userId: string }, now = new Date()) {
    const campaigns = await this.activeCampaigns(now);
    const out = [];
    for (const campaign of campaigns) {
      const { enrollment, progress } = await this.syncEnrollment(campaign, driver, now);
      const dismissed = await prisma.campaignPopupDismissal.findUnique({
        where: { campaignId_driverId: { campaignId: campaign.id, driverId: driver.id } },
        select: { dismissedAt: true },
      });
      const inWindow = now >= campaign.startsAt && now <= campaign.endsAt;
      out.push({
        campaign: {
          id: campaign.id,
          slug: campaign.slug,
          name: campaign.name,
          startsAt: campaign.startsAt.toISOString(),
          endsAt: campaign.endsAt.toISOString(),
          questTitle: campaign.questTitle,
          questDescription: campaign.questDescription,
          rewardAmountNgn: campaign.rewardAmountNgn,
          requiredHours: campaign.requiredHours,
          requiredDays: campaign.requiredDays,
          popup: {
            eyebrow: campaign.popupEyebrow,
            headline: campaign.popupHeadline,
            body: campaign.popupBody,
            subline: campaign.popupSubline,
            rewardText: campaign.popupRewardText,
            questText: campaign.popupQuestText,
            ctaLabel: campaign.popupCtaLabel,
            dismissLabel: campaign.popupDismissLabel,
          },
        },
        progress: {
          days: progress.days,
          daysQualified: progress.daysQualified,
          qualified: progress.qualified,
          totalOnlineSeconds: progress.totalOnlineSeconds,
          totalQualifyingSeconds: progress.totalQualifyingSeconds,
          requiredHours: campaign.requiredHours,
          requiredDays: campaign.requiredDays,
          today: lagosDayKey(now),
          targetSeconds: campaign.requiredHours * 3600,
        },
        reward: {
          status: enrollment.rewardStatus,
          amountNgn: campaign.rewardAmountNgn,
          paidAt: enrollment.rewardPaidAt?.toISOString() ?? null,
          qualifiedAt: enrollment.qualifiedAt?.toISOString() ?? null,
          error: enrollment.rewardStatus === 'FAILED' ? enrollment.rewardError : null,
        },
        popup: {
          shouldShow: inWindow && !dismissed,
          dismissedAt: dismissed?.dismissedAt.toISOString() ?? null,
        },
      });
    }
    return out;
  },

  /**
   * Reconcile every active campaign's online drivers (leader job). Never
   * touches dispatch or driver status. Returns drivers whose bonus was just
   * paid in this pass so the caller can tell them.
   */
  async syncActiveCampaigns(now = new Date()): Promise<{
    campaigns: number;
    synced: number;
    paid: number;
    newlyPaid: Array<{ userId: string; driverId: string; campaignId: string; campaignSlug: string; campaignName: string; questTitle: string; rewardAmountNgn: number }>;
  }> {
    const campaigns = await this.reconcileCampaigns(now);
    let synced = 0;
    let paid = 0;
    const newlyPaid: Array<{ userId: string; driverId: string; campaignId: string; campaignSlug: string; campaignName: string; questTitle: string; rewardAmountNgn: number }> = [];
    for (const campaign of campaigns) {
      const shiftDrivers = await prisma.driverShift.findMany({
        where: {
          startedAt: { lte: campaign.endsAt },
          OR: [{ endedAt: null }, { endedAt: { gte: campaign.startsAt } }],
        },
        select: { driverId: true },
        distinct: ['driverId'],
        take: 5000,
      });
      if (shiftDrivers.length === 0) continue;
      const drivers = await prisma.driver.findMany({
        where: { id: { in: shiftDrivers.map((s) => s.driverId) } },
        select: { id: true, userId: true },
      });
      for (const driver of drivers) {
        const result = await this.syncEnrollment(campaign, driver, now);
        synced += 1;
        if (result.enrollment.rewardStatus === 'PAID' && result.enrollment.rewardPaidAt?.getTime() === now.getTime()) {
          paid += 1;
          newlyPaid.push({
            userId: driver.userId,
            driverId: driver.id,
            campaignId: campaign.id,
            campaignSlug: campaign.slug,
            campaignName: campaign.name,
            questTitle: campaign.questTitle,
            rewardAmountNgn: campaign.rewardAmountNgn,
          });
        }
      }
    }
    return { campaigns: campaigns.length, synced, paid, newlyPaid };
  },

  /** The admin overview: campaign, stats, failures and notification preview. */
  async adminOverview(id: string) {
    const campaign = await this.findById(id);
    if (!campaign) return null;
    const [smsGroups, pushGroups, inAppGroups, dismissals, enrolledCount, qualifiedCount, paidCount, failedCount, total, activeToday] = await Promise.all([
      prisma.campaignRecipient.groupBy({ by: ['smsStatus'], where: { campaignId: id }, _count: { _all: true } }),
      prisma.campaignRecipient.groupBy({ by: ['pushStatus'], where: { campaignId: id }, _count: { _all: true } }),
      prisma.campaignRecipient.groupBy({ by: ['inAppStatus'], where: { campaignId: id }, _count: { _all: true } }),
      prisma.campaignPopupDismissal.count({ where: { campaignId: id } }),
      prisma.campaignEnrollment.count({ where: { campaignId: id } }),
      prisma.campaignEnrollment.count({ where: { campaignId: id, qualifiedAt: { not: null } } }),
      prisma.campaignEnrollment.count({ where: { campaignId: id, rewardStatus: 'PAID' } }),
      prisma.campaignRecipient.count({ where: { campaignId: id, OR: [{ smsStatus: 'FAILED' }, { pushStatus: 'FAILED' }, { inAppStatus: 'FAILED' }] } }),
      prisma.campaignRecipient.count({ where: { campaignId: id } }),
      prisma.campaignDayProgress.count({ where: { day: lagosDayKey(new Date()), onlineSeconds: { gt: 0 }, enrollment: { campaignId: id } } }),
    ]);
    const countBy = (groups: Array<{ _count: { _all: number }; smsStatus?: string; pushStatus?: string; inAppStatus?: string }>, key: string) =>
      Object.fromEntries(groups.map((g) => [(g as unknown as Record<string, string>)[key], g._count._all]));
    const sms = countBy(smsGroups, 'smsStatus');
    const push = countBy(pushGroups, 'pushStatus');
    const inApp = countBy(inAppGroups, 'inAppStatus');
    const audienceSize = campaign.launchedAt ? total : await this.audienceCount(id);
    return {
      campaign,
      stats: {
        totalRecipients: total,
        audienceSize,
        sms: { sent: sms.SENT ?? 0, failed: sms.FAILED ?? 0, pending: (sms.PENDING ?? 0) + (sms.QUEUED ?? 0), skipped: sms.SKIPPED ?? 0 },
        push: { queued: (push.QUEUED ?? 0) + (push.SENT ?? 0), failed: push.FAILED ?? 0, pending: push.PENDING ?? 0, skipped: push.SKIPPED ?? 0 },
        inApp: { queued: (inApp.QUEUED ?? 0) + (inApp.SENT ?? 0), failed: inApp.FAILED ?? 0, pending: inApp.PENDING ?? 0, skipped: inApp.SKIPPED ?? 0 },
        failures: failedCount,
        enrolled: enrolledCount,
        qualified: qualifiedCount,
        rewardsPaid: paidCount,
        rewardsPaidNgn: paidCount * campaign.rewardAmountNgn,
        popupDismissed: dismissals,
        onlineToday: activeToday,
      },
      preview: {
        push: { title: campaign.pushTitle, body: campaign.pushBody, data: { type: 'campaign', slug: campaign.slug, campaignId: campaign.id } },
        sms: { body: campaign.smsBody, senderPrefix: 'Wheelers: ' },
        inApp: { title: campaign.inAppTitle, body: campaign.inAppBody, category: 'system' },
        popup: {
          eyebrow: campaign.popupEyebrow,
          headline: campaign.popupHeadline,
          body: campaign.popupBody,
          subline: campaign.popupSubline,
          rewardText: campaign.popupRewardText,
          questText: campaign.popupQuestText,
          ctaLabel: campaign.popupCtaLabel,
          dismissLabel: campaign.popupDismissLabel,
        },
      },
    };
  },

  /** Driver-level tracking for the admin page, with filters and search. */
  async adminDrivers(id: string, opts: { q?: string | null; filter?: string | null; limit?: number; offset?: number } = {}) {
    const campaign = await this.findById(id);
    if (!campaign) return null;
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const offset = Math.max(opts.offset ?? 0, 0);
    const filter = opts.filter ?? 'all';
    const and: Prisma.CampaignRecipientWhereInput[] = [];
    if (opts.q) {
      and.push({
        OR: [
          { name: { contains: opts.q, mode: 'insensitive' } },
          { phone: { contains: opts.q } },
          { driverId: { contains: opts.q, mode: 'insensitive' } },
        ],
      });
    }
    if (filter === 'failed') {
      and.push({ OR: [{ smsStatus: 'FAILED' }, { pushStatus: 'FAILED' }, { inAppStatus: 'FAILED' }] });
    } else if (filter === 'sms_failed') {
      and.push({ smsStatus: 'FAILED' });
    } else if (filter === 'push_failed') {
      and.push({ pushStatus: 'FAILED' });
    } else if (filter === 'no_phone') {
      and.push({ smsStatus: 'FAILED', smsError: { contains: 'phone', mode: 'insensitive' } });
    } else if (filter === 'no_device') {
      and.push({ pushStatus: 'FAILED', pushError: { contains: 'device', mode: 'insensitive' } });
    } else if (filter === 'qualified' || filter === 'paid' || filter === 'enrolled') {
      const enrollments = await prisma.campaignEnrollment.findMany({
        where: {
          campaignId: id,
          ...(filter === 'qualified' ? { qualifiedAt: { not: null } } : filter === 'paid' ? { rewardStatus: 'PAID' } : {}),
        },
        select: { driverId: true },
      });
      and.push({ driverId: { in: enrollments.map((e) => e.driverId) } });
    }
    const where: Prisma.CampaignRecipientWhereInput = { campaignId: id, ...(and.length > 0 ? { AND: and } : {}) };
    const [total, recipients] = await Promise.all([
      prisma.campaignRecipient.count({ where }),
      prisma.campaignRecipient.findMany({ where, orderBy: [{ name: 'asc' }, { id: 'asc' }], skip: offset, take: limit }),
    ]);
    const enrollments = recipients.length === 0 ? [] : await prisma.campaignEnrollment.findMany({
      where: { campaignId: id, driverId: { in: recipients.map((r) => r.driverId) } },
      include: { days: { orderBy: { day: 'asc' } } },
    });
    const enrollmentFull = new Map(enrollments.map((e) => [e.driverId, e] as const));
    const today = lagosDayKey(new Date());
    const rows = recipients.map((r) => {
      const e = enrollmentFull.get(r.driverId);
      const todayRow = e?.days.find((d) => d.day === today);
      return {
        id: r.id,
        driverId: r.driverId,
        userId: r.userId,
        name: r.name,
        phone: r.phone,
        sms: { status: r.smsStatus, error: r.smsError, sentAt: r.smsSentAt?.toISOString() ?? null },
        push: { status: r.pushStatus, error: r.pushError, notificationId: r.pushNotificationId },
        inApp: { status: r.inAppStatus, notificationId: r.inAppNotificationId },
        processedAt: r.processedAt?.toISOString() ?? null,
        quest: e ? {
          enrolled: true,
          daysQualified: e.days.filter((d) => d.qualifyingSeconds >= campaign.requiredHours * 3600).length,
          requiredDays: campaign.requiredDays,
          requiredHours: campaign.requiredHours,
          onlineTodaySeconds: todayRow?.onlineSeconds ?? 0,
          qualified: e.qualifiedAt !== null,
          rewardStatus: e.rewardStatus,
          rewardPaidAt: e.rewardPaidAt?.toISOString() ?? null,
          rewardError: e.rewardError,
          days: e.days.map((d) => ({ day: d.day, onlineSeconds: d.onlineSeconds, qualifyingSeconds: d.qualifyingSeconds })),
        } : null,
      };
    });
    const [all, smsFailed, pushFailed, noPhone, noDevice, failed, qualified, paid] = await Promise.all([
      prisma.campaignRecipient.count({ where: { campaignId: id } }),
      prisma.campaignRecipient.count({ where: { campaignId: id, smsStatus: 'FAILED' } }),
      prisma.campaignRecipient.count({ where: { campaignId: id, pushStatus: 'FAILED' } }),
      prisma.campaignRecipient.count({ where: { campaignId: id, smsStatus: 'FAILED', smsError: { contains: 'phone', mode: 'insensitive' } } }),
      prisma.campaignRecipient.count({ where: { campaignId: id, pushStatus: 'FAILED', pushError: { contains: 'device', mode: 'insensitive' } } }),
      prisma.campaignRecipient.count({ where: { campaignId: id, OR: [{ smsStatus: 'FAILED' }, { pushStatus: 'FAILED' }, { inAppStatus: 'FAILED' }] } }),
      prisma.campaignEnrollment.count({ where: { campaignId: id, qualifiedAt: { not: null } } }),
      prisma.campaignEnrollment.count({ where: { campaignId: id, rewardStatus: 'PAID' } }),
    ]);
    return {
      campaign,
      total,
      limit,
      offset,
      rows,
      filters: { all, failed, sms_failed: smsFailed, push_failed: pushFailed, no_phone: noPhone, no_device: noDevice, qualified, paid },
    };
  },
};
