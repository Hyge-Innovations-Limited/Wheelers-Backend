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
 *    bonuses every minute.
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
  winner: { userId: string; campaignId: string; campaignSlug: string; campaignName: string; rewardAmountNgn: number },
): Promise<void> {
  if (!deps.publisher) return;
  const amount = `₦${Math.round(winner.rewardAmountNgn).toLocaleString('en-NG')}`;
  const title = `You earned ${amount}! 🎉`;
  const body = `Your ${winner.campaignName} quest bonus has been credited to your Wheelers wallet. Keep accepting rides to earn more.`;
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
