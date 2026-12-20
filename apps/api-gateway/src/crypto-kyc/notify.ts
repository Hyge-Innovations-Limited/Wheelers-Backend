import { randomUUID } from 'node:crypto';
import { prisma } from '@wheleers/db';
import type { NotificationEvent } from '@wheleers/kafka-schemas';
import { sendEmail } from '../email/resend';
import { buildCryptoKycReviewEmail, buildCryptoVerifiedEmail } from '../email/templates';
import { maskPhone } from '../http/driver-phone.route';
import type { KycNotify } from './service';

/**
 * Telling people about a crypto check (plan s. "Approved in under 5 minutes, then told"). Every channel on its own:
 * one failing never stops the others, and never the decision itself.
 *
 *   Verified      push (opens Create your wallet), in-app, email, and a WhatsApp line when the chat is open
 *   Not passed    push and in-app, with the reason
 *   Needs review  email to CRYPTO_KYC_REVIEW_EMAILS (no action links in it, on purpose)
 */
export function createKycNotify(deps: {
  publisher?: { publishNotificationEvent(event: NotificationEvent): Promise<void> } | null;
  resendApiKey?: string | null;
  reviewEmails: string[];
  adminUrl: string;
  /** A WhatsApp line to the rider, when we have their chat (outside the 24-hour window Meta drops it: that is fine). */
  whatsapp?: ((userId: string, text: string) => Promise<void>) | null;
  /** The admin app's push (each admin turns "Crypto check to review" on). */
  adminPush?: ((note: { title: string; body: string; url: string }) => void) | null;
  email?: typeof sendEmail;
}): KycNotify {
  const send = deps.email ?? sendEmail;
  const warn = (what: string, error: unknown, extra: Record<string, unknown> = {}) =>
    console.warn(`[crypto-kyc] ${what} failed`, { ...extra, error: error instanceof Error ? error.message : String(error) });

  async function push(userId: string, title: string, body: string, type: string) {
    if (!deps.publisher) return;
    const timestamp = new Date().toISOString();
    const events: NotificationEvent[] = [
      { eventType: 'PUSH_SEND', notificationId: randomUUID(), userId, title, body, data: { type }, priority: 'high', timestamp },
      { eventType: 'IN_APP_SEND', notificationId: randomUUID(), userId, title, body, category: 'kyc', read: false, timestamp },
    ];
    for (const event of events) await deps.publisher.publishNotificationEvent(event).catch((e) => warn('notification', e, { userId, eventType: event.eventType }));
  }

  return {
    async rider(userId, outcome, reason) {
      try {
        if (outcome === 'VERIFIED') {
          const title = "You're verified";
          const body = 'Next, create your crypto wallet.';
          await push(userId, title, body, 'crypto_kyc_verified');
          if (deps.whatsapp) await deps.whatsapp(userId, `${title}. ${body} Open the Wheelers app to continue.`).catch((e) => warn('whatsapp', e, { userId }));
          const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, name: true } }).catch(() => null);
          if (deps.resendApiKey && user?.email) await send({ to: user.email, ...buildCryptoVerifiedEmail(user.name) }, deps.resendApiKey).catch((e) => warn('email', e, { userId }));
          return;
        }
        await push(userId, "We couldn't verify you", reason || 'Open the app to try again.', outcome === 'REJECTED' ? 'crypto_kyc_rejected' : 'crypto_kyc_failed');
      } catch (error) {
        warn('rider notify', error, { userId });
      }
    },
    async reviewers(userId, why, second) {
      try {
        if (deps.adminPush) {
          try {
            deps.adminPush({ title: second ? 'Crypto check still waiting' : 'Crypto check to review', body: why.slice(0, 160), url: '/admin/dashboard/crypto-kyc' });
          } catch (error) {
            warn('admin push', error, { userId });
          }
        }
        if (!deps.resendApiKey || !deps.reviewEmails.length) {
          console.warn('[crypto-kyc] review email not sent', { userId, reason: deps.resendApiKey ? 'CRYPTO_KYC_REVIEW_EMAILS not set' : 'RESEND_API_KEY not set' });
          return;
        }
        const [user, kyc] = await Promise.all([
          prisma.user.findUnique({ where: { id: userId }, select: { name: true, phone: true } }),
          prisma.cryptoKyc.findUnique({ where: { userId }, select: { legalName: true } }),
        ]);
        const who = kyc?.legalName || user?.name || 'A rider';
        const template = buildCryptoKycReviewEmail({ who, phone: user?.phone ? maskPhone(user.phone) : null, why, adminUrl: deps.adminUrl, second });
        for (const to of deps.reviewEmails) await send({ to, ...template }, deps.resendApiKey).catch((e) => warn('review email', e, { userId }));
      } catch (error) {
        warn('reviewer notify', error, { userId });
      }
    },
  };
}
