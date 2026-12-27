import { driverClient } from '@wheleers/db';
import { deliverOtp, smsChannels, type OtpChannelConfig } from '../otp/channels';

/**
 * Text messages to drivers about their verification (Timi, 21 Dec 2026: drivers barely read email; SMS only).
 * The same SMS providers as sign-in codes (Termii's DND route first when SMS_PROVIDER=termii, Twilio behind it).
 * Set once at start; not set (a laptop, a test) means nothing is sent. Never throws: a failed text never stops
 * the decision it reports.
 */
let config: OtpChannelConfig | null = null;
let customSender = false;
let sender: (phone: string, body: string) => Promise<void> = async (phone, body) => {
  if (!config) throw new Error('SMS provider not configured');
  await deliverOtp(config, { phone, code: '', body, order: smsChannels(config) });
};

export function setDriverSms(c: OtpChannelConfig | null): void {
  config = c;
}

/** Tests: where texts go instead of a provider. */
export function setDriverSmsSender(send: (phone: string, body: string) => Promise<void>): void {
  customSender = true;
  sender = send;
}

/** Campaign SMS: same provider stack, with the exact outcome for the admin's failure list. */
export async function sendDriverSmsDetailed(phoneValue: string | null | undefined, body: string): Promise<{ ok: boolean; phone: string | null; error?: string }> {
  const phone = smsPhone(phoneValue);
  if (!phone) return { ok: false, phone: null, error: 'No valid phone number' };
  if (!customSender && !config) return { ok: false, phone, error: 'SMS provider not configured' };
  try {
    await sender(phone, smsText(body));
    return { ok: true, phone };
  } catch (error) {
    return { ok: false, phone, error: error instanceof Error ? error.message : String(error) };
  }
}

/** A Nigerian number as +234…, or any number already written with its country code; else null. */
export function smsPhone(value: string | null | undefined): string | null {
  const v = (value ?? '').replace(/[\s()-]/g, '');
  if (/^\+[1-9]\d{7,14}$/.test(v)) return v;
  if (/^0[789][01]\d{8}$/.test(v)) return `+234${v.slice(1)}`;
  if (/^234[789][01]\d{8}$/.test(v)) return `+${v}`;
  return null;
}

/** One SMS line: the shop name first, one space between words, at most 160 characters (one text). */
export function smsText(body: string): string {
  const one = `Wheelers: ${body.replace(/\s+/g, ' ').trim()}`;
  return one.length <= 160 ? one : `${one.slice(0, 157).trimEnd()}...`;
}

/** Texts a driver (by driver id): the number they proved is theirs, else the one on their account. */
export function textDriver(driverId: string, body: string, why: string): Promise<boolean> {
  return textOne(() => driverClient.findById(driverId), driverId, body, why);
}

/** The same, found by the driver's user id. */
export function textDriverUser(userId: string, body: string, why: string): Promise<boolean> {
  return textOne(() => driverClient.findByUserId(userId), userId, body, why);
}

type Found = { verifiedPhone?: string | null; user?: { phone?: string | null } | null } | null;

async function textOne(find: () => Promise<Found>, driverId: string, body: string, why: string): Promise<boolean> {
  try {
    const driver = await find();
    const phone = smsPhone(driver?.verifiedPhone) ?? smsPhone(driver?.user?.phone);
    if (!phone) {
      console.warn('[driver-sms] not sent: no phone', { driverId, why });
      return false;
    }
    await sender(phone, smsText(body));
    console.info('[driver-sms] sent', { driverId, why });
    return true;
  } catch (error) {
    console.warn('[driver-sms] failed', { driverId, why, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}
