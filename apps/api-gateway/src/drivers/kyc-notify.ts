import { randomUUID } from 'node:crypto';
import { driverClient } from '@wheleers/db';
import type { NotificationEvent } from '@wheleers/kafka-schemas';
import { textDriver } from '../sms/driver-sms';
import { KYC_FIELD_LABELS, type KycField } from './kyc-fields';
import { APPROVED_MESSAGE } from '../lifecycle/messages';
import { inviteOnApproval } from './auto-online-notify';

export type KycNotifyDeps = {
  publisher?: { publishNotificationEvent(event: NotificationEvent): Promise<void> };
  resendApiKey?: string;
};

type Decision =
  | { outcome: 'APPROVED' }
  | { outcome: 'REJECTED'; fields: KycField[]; reasons: Partial<Record<KycField, string>> };

/**
 * Tells the driver what the admin decided: a push (tapping it opens the right
 * screen), the in-app notification, and a text message (Timi, 21 Dec 2026:
 * drivers barely read email, so SMS only, no email). Every channel on its own:
 * one failing never stops the others, and never the decision itself.
 */
export async function notifyKycDecision(deps: KycNotifyDeps, driverId: string, decision: Decision): Promise<void> {
  const driver = await driverClient.findById(driverId).catch(() => null);
  if (!driver) return;
  const timestamp = new Date().toISOString();

  // The approval words are Mr James's (lifecycle/messages.ts, 26 Dec 2026).
  const title = decision.outcome === 'APPROVED' ? APPROVED_MESSAGE.title : 'Your verification needs a fix';
  const body = decision.outcome === 'APPROVED'
    ? APPROVED_MESSAGE.body
    : decision.fields.length === 1
      ? `Please send your ${KYC_FIELD_LABELS[decision.fields[0]!].toLowerCase()} again. Everything else is approved.`
      : `Please fix ${decision.fields.length} items. Open the app to see what to send again.`;

  if (deps.publisher) {
    const pushes: NotificationEvent[] = [
      {
        eventType: 'PUSH_SEND',
        notificationId: randomUUID(),
        userId: driver.userId,
        title,
        body,
        data: { type: decision.outcome === 'APPROVED' ? 'kyc_approved' : 'kyc_rejected' },
        priority: 'high',
        timestamp,
      },
      {
        eventType: 'IN_APP_SEND',
        notificationId: randomUUID(),
        userId: driver.userId,
        title,
        body,
        category: 'kyc',
        read: false,
        timestamp,
      },
    ];
    for (const event of pushes) {
      await deps.publisher.publishNotificationEvent(event).catch((error) =>
        console.warn('[kyc] decision notification failed', {
          driverId, eventType: event.eventType, error: error instanceof Error ? error.message : String(error),
        }));
    }
  }

  const sms = decision.outcome === 'APPROVED'
    ? "You're approved. Open the Wheelers app and go online to start taking rides."
    : decision.fields.length === 1
      ? `Your sign-up needs a fix: ${KYC_FIELD_LABELS[decision.fields[0]!].toLowerCase()}. Open the Wheelers app to send it again.`
      : decision.fields.length > 1
        ? `Your sign-up needs ${decision.fields.length} fixes. Open the Wheelers app to see what to send again.`
        : 'Your sign-up needs a fix. Open the Wheelers app to see what to send again.';
  await textDriver(driverId, sms, decision.outcome === 'APPROVED' ? 'kyc_approved' : 'kyc_rejected');
  // Always online (AUTO_ONLINE=on): an approved driver who has not said Yes is invited once now (never throws).
  if (decision.outcome === 'APPROVED') await inviteOnApproval(deps, driverId);
}
