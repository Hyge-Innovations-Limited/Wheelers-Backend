import { userClient } from '@wheleers/db';

/**
 * No booking without the Terms and Privacy Policy (Timi, 2 Jan 2027: "people that don't agree to it, don't want them
 * to book a ride"). Anyone whose account has not AGREED (declined, or never answered) may still see prices but not
 * book now, schedule, start a group ride or book interstate. WhatsApp already asks before anything (whatsapp/consent.ts),
 * and the ride page is only reached from there. BOOKING_NEEDS_CONSENT=off stops the check.
 */
export const CONSENT_REQUIRED = 'CONSENT_REQUIRED';
export const CONSENT_TO_BOOK_MESSAGE = 'Accept the Terms and Privacy Policy to book a ride.';

export function bookingNeedsConsent(): boolean {
  return (process.env.BOOKING_NEEDS_CONSENT ?? 'on').trim().toLowerCase() !== 'off';
}

export class BookingConsentError extends Error {
  readonly code = CONSENT_REQUIRED;
  readonly statusCode = 403;

  constructor() {
    super(CONSENT_TO_BOOK_MESSAGE);
    this.name = 'BookingConsentError';
  }
}

/** True when this account may book. A lookup that fails refuses (fails closed), with a retry message. */
export async function mayBook(userId: string): Promise<boolean> {
  if (!bookingNeedsConsent()) return true;
  return (await userClient.getPrivacyConsent(userId)) === 'AGREED';
}

/** Throws BookingConsentError (code CONSENT_REQUIRED) when the account has not agreed. */
export async function assertMayBook(userId: string): Promise<void> {
  let ok: boolean;
  try {
    ok = await mayBook(userId);
  } catch {
    throw new Error('Could not check your account. Try again in a moment.');
  }
  if (!ok) throw new BookingConsentError();
}

/** The HTTP answer for a refused booking. */
export const consentRequiredBody = { error: CONSENT_TO_BOOK_MESSAGE, code: CONSENT_REQUIRED } as const;
