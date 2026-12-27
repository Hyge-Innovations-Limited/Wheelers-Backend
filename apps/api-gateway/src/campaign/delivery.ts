import { randomUUID } from 'node:crypto';
import { campaignClient, userClient } from '@wheleers/db';
import type { NotificationEvent } from '@wheleers/kafka-schemas';
import type { GatewayPublisher } from '../websocket/publisher';
import { sendDriverSmsDetailed } from '../sms/driver-sms';

/**
 * Campaign notifications: SMS through the existing driver SMS provider stack,
 * push and in-app through the existing Kafka notification pipeline
 * (notification-worker). One durable row per driver carries each channel's
 * outcome and error for the admin page.
 */
export type CampaignDeliveryStore = Pick<
  typeof campaignClient,
  'pendingRecipients' | 'markLaunchSending' | 'updateRecipientResult' | 'finishLaunchIfDone'
>;

export type CampaignDeliveryDeps = {
  publisher?: Pick<GatewayPublisher, 'publishNotificationEvent'>;
  sendSms?: typeof sendDriverSmsDetailed;
  activeDevices?: (userId: string) => Promise<Array<{ expoPushToken: string }>>;
  /** Tests inject a fake store; production uses the database client. */
  store?: CampaignDeliveryStore;
};

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

/** Process one batch of pending recipients. Safe to call repeatedly; leader lock decides who runs it. */
export async function runCampaignDeliveryPass(deps: CampaignDeliveryDeps, limit = 25, now = new Date()): Promise<number> {
  const store = deps.store ?? campaignClient;
  const recipients = await store.pendingRecipients(limit);
  if (recipients.length === 0) return 0;
  const sendSms = deps.sendSms ?? sendDriverSmsDetailed;
  const activeDevices = deps.activeDevices ?? ((userId: string) => userClient.listActiveNotificationDevices(userId));
  const touchedCampaigns = new Set<string>();

  for (const recipient of recipients) {
    const campaign = recipient.campaign;
    touchedCampaigns.add(campaign.id);
    await store.markLaunchSending(campaign.id);

    // SMS
    let smsStatus: 'SENT' | 'FAILED' = 'FAILED';
    let smsError: string | null = null;
    let smsPhone: string | null = recipient.phone;
    try {
      const sms = await sendSms(recipient.phone, campaign.smsBody);
      smsPhone = sms.phone ?? recipient.phone;
      if (sms.ok) {
        smsStatus = 'SENT';
      } else {
        smsError = sms.error ?? 'SMS could not be sent';
      }
    } catch (error) {
      smsError = errorText(error);
    }

    // Push + in-app through Kafka (notification-worker owns Expo / Notification table writes).
    const timestamp = now.toISOString();
    let pushStatus: 'QUEUED' | 'FAILED' = 'QUEUED';
    let pushError: string | null = null;
    let pushNotificationId: string | null = null;
    let inAppStatus: 'QUEUED' | 'FAILED' = 'QUEUED';
    let inAppNotificationId: string | null = null;

    const devices = await activeDevices(recipient.userId).catch(() => []);
    if (devices.length === 0) {
      pushStatus = 'FAILED';
      pushError = 'No push device registered';
    } else {
      pushNotificationId = randomUUID();
      const event: NotificationEvent = {
        eventType: 'PUSH_SEND',
        notificationId: pushNotificationId,
        userId: recipient.userId,
        title: campaign.pushTitle.slice(0, 100),
        body: campaign.pushBody.slice(0, 300),
        data: { type: 'campaign', slug: campaign.slug, campaignId: campaign.id },
        priority: 'high',
        timestamp,
      };
      try {
        if (!deps.publisher) throw new Error('Notification publisher not configured');
        await deps.publisher.publishNotificationEvent(event);
      } catch (error) {
        pushStatus = 'FAILED';
        pushError = errorText(error);
      }
    }

    inAppNotificationId = randomUUID();
    const inAppEvent: NotificationEvent = {
      eventType: 'IN_APP_SEND',
      notificationId: inAppNotificationId,
      userId: recipient.userId,
      title: campaign.inAppTitle.slice(0, 100),
      body: campaign.inAppBody.slice(0, 500),
      category: 'system',
      read: false,
      timestamp,
    };
    try {
      if (!deps.publisher) throw new Error('Notification publisher not configured');
      await deps.publisher.publishNotificationEvent(inAppEvent);
    } catch (error) {
      inAppStatus = 'FAILED';
    }

    await store.updateRecipientResult(recipient.id, {
      phone: smsPhone,
      smsStatus,
      smsError,
      smsSentAt: smsStatus === 'SENT' ? now : null,
      pushStatus,
      pushError,
      pushNotificationId,
      inAppStatus,
      inAppNotificationId,
      processedAt: now,
    });
  }

  for (const campaignId of touchedCampaigns) {
    await store.finishLaunchIfDone(campaignId, now).catch((error) =>
      console.warn('[campaign] could not finish launch', { campaignId, error: errorText(error) }));
  }
  return recipients.length;
}
