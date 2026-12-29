import { randomUUID } from 'node:crypto';
import { campaignClient, userClient } from '@wheleers/db';
import type { NotificationEvent } from '@wheleers/kafka-schemas';
import { runCampaignDeliveryPass, type CampaignDeliveryDeps } from './delivery';

export type CampaignJobDeps = CampaignDeliveryDeps & {
  activeDevices?: (userId: string) => Promise<Array<{ expoPushToken: string }>>;
};

/**
 * Campaign background work, run by the elected gateway leader only:
 *  - delivery: a small batch of SMS/push/in-app recipients every 2 seconds;
 *  - quest: reconcile online shifts into daily progress and pay qualified
 *    bonuses every minute;
 *  - reminders: on a campaign's every-N-hours beat (Lagos 08:00-20:00), one
 *    push to each driver still short of today's hours.
 * Nothing here touches driver status, matching, bids or dispatch.
 */
export function startCampaignJob(deps: CampaignJobDeps, shouldRun: () => Promise<boolean>, opts: { deliveryMs?: number; questMs?: number } = {}): () => void {
  let delivering = false;
  let syncing = false;

  const deliveryPass = () => {
    if (delivering) return;
    delivering = true;
    void (async () => {
      try {
        if (!(await shouldRun().catch(() => false))) return;
        await runCampaignDeliveryPass(deps);
      } catch (error) {
        console.warn('[campaign] delivery pass failed', { error: error instanceof Error ? error.message : String(error) });
      } finally {
        delivering = false;
      }
    })();
  };

  const questPass = () => {
    if (syncing) return;
    syncing = true;
    void (async () => {
      try {
        if (!(await shouldRun().catch(() => false))) return;
        const result = await campaignClient.syncActiveCampaigns(new Date());
        if (result.synced > 0) console.info('[campaign] quest sync', { campaigns: result.campaigns, synced: result.synced, paid: result.paid });
        for (const winner of result.newlyPaid) {
          await notifyRewardPaid(deps, winner).catch((error) =>
            console.warn('[campaign] reward notification failed', { driverId: winner.driverId, error: error instanceof Error ? error.message : String(error) }));
        }
        const sent = await sendQuestReminders(deps, new Date());
        if (sent > 0) console.info('[campaign] quest reminders', { sent });
      } catch (error) {
        console.warn('[campaign] quest sync failed', { error: error instanceof Error ? error.message : String(error) });
      } finally {
        syncing = false;
      }
    })();
  };

  const deliveryTimer = setInterval(deliveryPass, opts.deliveryMs ?? 2_000);
  const questTimer = setInterval(questPass, opts.questMs ?? 60_000);
  deliveryTimer.unref();
  questTimer.unref();
  const firstDelivery = setTimeout(deliveryPass, 1_500);
  firstDelivery.unref();

  return () => {
    clearInterval(deliveryTimer);
    clearInterval(questTimer);
    clearTimeout(firstDelivery);
  };
}

/** Tell a driver their quest bonus landed: in-app always, push when they have a device. */
export async function notifyRewardPaid(
  deps: CampaignJobDeps,
  winner: { userId: string; campaignId: string; campaignSlug: string; campaignName: string; rewardAmountNgn: number; rewardKind?: string },
): Promise<void> {
  if (!deps.publisher) return;
  const amount = `₦${Math.round(winner.rewardAmountNgn).toLocaleString('en-NG')}`;
  const feeCredit = winner.rewardKind === 'FEE_CREDIT';
  const title = feeCredit ? `You earned ${amount} fee credit! 🎉` : `You earned ${amount}! 🎉`;
  const body = feeCredit
    ? `Quest done. Your ${amount} fee credit pays your Wheelers fees.`
    : `Your ${winner.campaignName} quest bonus has been credited to your Wheelers wallet. Keep accepting rides to earn more.`;
  const now = new Date().toISOString();
  const data = { type: 'campaign', slug: winner.campaignSlug, campaignId: winner.campaignId, screen: 'quests' };

  await deps.publisher.publishNotificationEvent({
    eventType: 'IN_APP_SEND',
    notificationId: randomUUID(),
    userId: winner.userId,
    title,
    body,
    category: 'system',
    read: false,
    timestamp: now,
  } satisfies NotificationEvent);

  const activeDevices = deps.activeDevices ?? ((userId: string) => userClient.listActiveNotificationDevices(userId));
  const devices = await activeDevices(winner.userId).catch(() => []);
  if (devices.length === 0) return;
  await deps.publisher.publishNotificationEvent({
    eventType: 'PUSH_SEND',
    notificationId: randomUUID(),
    userId: winner.userId,
    title,
    body: body.slice(0, 300),
    data,
    priority: 'high',
    timestamp: now,
  } satisfies NotificationEvent);
}

const naira = (amount: number) => `₦${Math.round(amount).toLocaleString('en-NG')}`;

function hoursText(seconds: number): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

/** The reminder push for one driver: what is left today and how many days are done. */
export function questReminderMessage(r: {
  rewardAmountNgn: number; rewardKind: string; onlineTodaySeconds: number; targetSeconds: number; daysQualified: number; requiredDays: number;
}): { title: string; body: string } {
  const title = r.rewardKind === 'FEE_CREDIT' ? `Earn ${naira(r.rewardAmountNgn)} fee credit` : `Earn ${naira(r.rewardAmountNgn)}`;
  const days = `${r.daysQualified} of ${r.requiredDays} days done.`;
  const body = r.onlineTodaySeconds <= 0
    ? `Go online for ${hoursText(r.targetSeconds)} today. ${days}`
    : `${hoursText(r.targetSeconds - r.onlineTodaySeconds)} more online today. ${days}`;
  return { title, body };
}

/** One reminder round: claims each driver's slot, then pushes (no in-app row: the list would fill up). */
export async function sendQuestReminders(
  deps: CampaignJobDeps & { claim?: (now: Date) => ReturnType<typeof campaignClient.claimReminders> },
  now = new Date(),
): Promise<number> {
  if (!deps.publisher) return 0;
  const claim = deps.claim ?? ((at: Date) => campaignClient.claimReminders(at));
  const due = await claim(now);
  const activeDevices = deps.activeDevices ?? ((userId: string) => userClient.listActiveNotificationDevices(userId));
  let sent = 0;
  for (const r of due) {
    const devices = await activeDevices(r.userId).catch(() => []);
    if (devices.length === 0) continue;
    const { title, body } = questReminderMessage(r);
    try {
      await deps.publisher.publishNotificationEvent({
        eventType: 'PUSH_SEND',
        notificationId: randomUUID(),
        userId: r.userId,
        title,
        body,
        data: { type: 'campaign', slug: r.campaignSlug, campaignId: r.campaignId, screen: 'quests' },
        priority: 'high',
        timestamp: now.toISOString(),
      } satisfies NotificationEvent);
      sent += 1;
    } catch (error) {
      console.warn('[campaign] reminder push failed', { driverId: r.driverId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return sent;
}
