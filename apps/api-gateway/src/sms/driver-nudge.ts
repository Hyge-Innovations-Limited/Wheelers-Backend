import { KYC_FIELD_LABELS, rejectedFieldsFrom } from '../drivers/kyc-fields';

/**
 * The one text each driver gets from `npm run drivers:sms` (Timi, 21 Dec 2026: drivers never read the emails, so
 * an approved driver may not know it): by where they stand, with their first name and the link that opens the app
 * (or the store when it is not installed). Nothing about papers: the app tells them when they go online. One SMS
 * each: a greeting that does not fit is dropped, then the longer wording. No "Wheelers:" in front (Timi, 21 Dec 2026):
 * just "Hi Name," and the message; the sender already shows Wheelers.
 */
export const APP_LINK = 'wheelersng.com/download';

export type NudgeGroup = 'approved' | 'submitted' | 'needs-fix' | 'not-started';

export type NudgeDriver = {
  kycStatus: string;
  name: string | null;
  rejectedFields: string[];
  fieldStatuses: unknown;
};

/** "ADEBAYO tunde" → "Adebayo"; null for anything that is not a plain first name. */
export function firstName(name: string | null | undefined): string | null {
  const first = (name ?? '').trim().split(/\s+/)[0] ?? '';
  if (!/^[A-Za-z][A-Za-z'-]{1,19}$/.test(first)) return null;
  return first[0]!.toUpperCase() + first.slice(1).toLowerCase();
}

export function nudgeGroup(d: NudgeDriver): NudgeGroup {
  if (d.kycStatus === 'APPROVED') return 'approved';
  if (d.kycStatus === 'SUBMITTED') return 'submitted';
  if (d.kycStatus === 'REJECTED') return 'needs-fix';
  return 'not-started';
}

/** The words after "Hi Name, ", longest first: the first that fits one text with the greeting, else without. */
function bodies(d: NudgeDriver): string[] {
  switch (nudgeGroup(d)) {
    case 'approved':
      return [
        `you have been approved to drive with Wheelers. Open the app and go online to start taking rides: ${APP_LINK}`,
        `you are approved. Open the app and go online to start taking rides: ${APP_LINK}`,
      ];
    case 'submitted':
      return [
        'we are checking your sign-up and will text you once you are approved.',
      ];
    case 'needs-fix': {
      const fields = rejectedFieldsFrom(d.rejectedFields, d.fieldStatuses);
      const words = fields.map((f) => KYC_FIELD_LABELS[f].toLowerCase());
      const list = words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
      return [
        ...(fields.length > 0 && fields.length < 5
          ? [`your sign-up needs a fix: ${list}. Open the app to send ${fields.length === 1 ? 'it' : 'them'} again: ${APP_LINK}`]
          : []),
        `your sign-up needs a fix. Open the app to see what to send again: ${APP_LINK}`,
      ];
    }
    case 'not-started':
      return [
        `finish signing up to drive and earn. Open the app and send your documents: ${APP_LINK}`,
      ];
  }
}

const capital = (s: string) => s[0]!.toUpperCase() + s.slice(1);
/** One line, one space between words. */
const line = (s: string) => s.replace(/\s+/g, ' ').trim();
const fits = (s: string) => line(s).length <= 160;

/** The text for this driver, always one SMS. */
export function nudgeText(d: NudgeDriver): string {
  const name = firstName(d.name);
  const options = bodies(d);
  for (const body of options) {
    if (name && fits(`Hi ${name}, ${body}`)) return line(`Hi ${name}, ${body}`);
  }
  for (const body of options) {
    if (fits(capital(body))) return line(capital(body));
  }
  return line(capital(options[options.length - 1]!)).slice(0, 160);
}
