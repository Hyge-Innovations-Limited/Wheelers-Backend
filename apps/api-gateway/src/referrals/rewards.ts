import { randomUUID } from 'node:crypto';
import { lagosMonthKey, prisma, referralClient, type GrantedReferralReward } from '@wheleers/db';
import type { NotificationEvent } from '@wheleers/kafka-schemas';
import { sendMetaWhatsappMessage } from '../whatsapp-flows/whatsapp-notifier';

/**
 * Referral rewards, told (Timi, 14 Dec 2026): one short line each, as a push and in the app's notifications; a rider
 * with no app (WhatsApp only) gets the same line in the chat, never while they are on a ride of their own.
 */
export interface ReferralNoticeDeps {
  publisher?: { publishNotificationEvent(event: NotificationEvent): Promise<void> };
  whatsapp?: { metaAccessToken: string; metaPhoneNumberId: string };
}

let deps: ReferralNoticeDeps = {};

/** Set once at start (index.ts): where notices go. Until then nothing is sent (tests, scripts). */
export function configureReferralNotices(next: ReferralNoticeDeps): void {
  deps = next;
}

const ACTIVE_RIDE = ['REQUESTED', 'MATCHING', 'DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED', 'IN_PROGRESS'] as const;

/** "14 Jan", Lagos time. */
export function shortDay(at: Date): string {
  return at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' });
}

/** "January": the month after a Lagos month key "2026-12". */
function nextMonthName(at: Date): string {
  const lagos = new Date(at.getTime() + 60 * 60 * 1000);
  const next = new Date(Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth() + 1, 1));
  return next.toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' });
}

/** The words for a reward just given; null when there is nothing to tell. */
export function rewardNotice(reward: GrantedReferralReward, now = new Date()): { title: string; body: string } | null {
  const who = reward.referredFirstName ?? 'Your friend';
  switch (reward.kind) {
    case 'RIDE_CREDIT':
      return {
        title: '₦500 ride credit added',
        body: `${who} took their first ride. ₦500 ride credit added. Use it by ${shortDay(reward.endsAt ?? now)}.`,
      };
    case 'DRIVER_CASH':
      return { title: '₦500 added to your wallet', body: `₦500 added to your wallet. ${who} finished their first trip.` };
    case 'FEE_CREDIT':
      return { title: '₦500 fee credit added', body: `₦500 fee credit added. ${who} took their first ride.` };
    case 'OVER_LIMIT':
      return { title: 'Monthly limit reached', body: `You've reached 25 this month. New ones count from 1 ${nextMonthName(now)}.` };
    default:
      return null;
  }
}

/** The words for ride credit about to end. */
export function endingNotice(row: { remainingNgn: number; endsAt: Date }): { title: string; body: string } {
  const amount = `₦${Math.round(row.remainingNgn).toLocaleString('en-NG')}`;
  return { title: 'Ride credit ending', body: `${amount} ride credit ends on ${shortDay(row.endsAt)}. Use it on your next wallet ride.` };
}

/** Push + in-app always; the chat only for a person with no app and no ride going on. Never throws. */
export async function tellUser(userId: string, note: { title: string; body: string }, kind: string): Promise<void> {
  const timestamp = new Date().toISOString();
  if (deps.publisher) {
    const events: NotificationEvent[] = [
      { eventType: 'PUSH_SEND', notificationId: randomUUID(), userId, title: note.title, body: note.body, data: { type: kind }, priority: 'normal', timestamp },
      { eventType: 'IN_APP_SEND', notificationId: randomUUID(), userId, title: note.title, body: note.body, category: 'wallet', read: false, timestamp },
    ];
    for (const event of events) {
      await deps.publisher.publishNotificationEvent(event).catch((error) =>
        console.warn('[referrals] notice not sent', { userId, eventType: event.eventType, error: error instanceof Error ? error.message : String(error) }));
    }
  }
  if (!deps.whatsapp) return;
  try {
    const [user, devices, riding] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { phone: true } }),
      prisma.notificationDevice.count({ where: { userId, enabled: true } }),
      prisma.ride.count({ where: { riderId: userId, status: { in: [...ACTIVE_RIDE] } } }),
    ]);
    if (!user?.phone || devices > 0 || riding > 0) return;
    await sendMetaWhatsappMessage(deps.whatsapp, user.phone, note.body);
  } catch (error) {
    console.warn('[referrals] chat notice not sent', { userId, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Tell the people a ride just rewarded. Over the limit: said once a month (the first one over). */
export async function tellRewards(granted: GrantedReferralReward[], now = new Date()): Promise<void> {
  for (const reward of granted) {
    if (reward.kind === 'OVER_LIMIT') {
      const overThisMonth = await prisma.referralReward
        .count({ where: { referrerId: reward.referrerId, kind: 'OVER_LIMIT', monthKey: lagosMonthKey(now) } })
        .catch(() => 2);
      if (overThisMonth > 1) continue;
    }
    const note = rewardNotice(reward, now);
    if (note) await tellUser(reward.referrerId, note, `referral_${reward.kind.toLowerCase()}`);
  }
}

/** How long after a completion the reward is looked for again (a wallet ride is charged by wallet-service). */
const RETRY_AFTER_MS = 30_000;

/**
 * A ride ended: complete the invitations it completes, and tell the people who invited. Asked now and once more half a
 * minute later (a wallet ride counts once it is charged); the referral job catches anything later still. Never throws.
 */
export function rewardReferralsAfterRide(rideId: string): void {
  const run = async () => {
    try {
      const granted = await referralClient.rewardForRide(rideId);
      if (granted.length) await tellRewards(granted);
    } catch (error) {
      console.warn('[referrals] reward after ride failed (the job tries again)', { rideId, error: error instanceof Error ? error.message : String(error) });
    }
  };
  void run();
  const later = setTimeout(() => void run(), RETRY_AFTER_MS);
  later.unref?.();
}

/**
 * The ride credit a wallet ride used, for the WhatsApp receipt. wallet-service pays the trip at the same moment the
 * receipt is sent, so for a rider who has ever had ride credit this waits (up to 4 s) for the hold to be charged.
 * Everyone else answers 0 at once. Never throws.
 */
export async function rideCreditUsedFor(riderId: string, rideId: string): Promise<number> {
  try {
    const had = await prisma.referralCashback.count({ where: { userId: riderId, type: 'RIDE_CREDIT' } });
    if (!had) return 0;
    for (let tries = 0; tries < 8; tries += 1) {
      const hold = await prisma.rideHold.findUnique({ where: { rideId }, select: { status: true } });
      if (!hold || hold.status !== 'ACTIVE') break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return (await referralClient.creditUsedOnRide(riderId, rideId)).rideCreditNgn;
  } catch {
    return 0;
  }
}
