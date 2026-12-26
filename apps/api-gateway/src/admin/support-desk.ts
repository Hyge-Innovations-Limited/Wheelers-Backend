/**
 * The support desk: what a SUPPORT login may use. Everything not listed here
 * is refused to it, so a page added to the dashboard later stays closed to
 * support until it is added on purpose.
 *
 * Support reads and answers the inbox, reads what people tried in the app
 * (the Activity page), looks people and trips up with their phone numbers and
 * emails to reach them, and messages them. It never sees money (wallets,
 * fares, fees, Stellar, deposit accounts), bank details or identity documents,
 * except one person's wallet balance, for an hour, once an owner says yes to
 * its asking (a money issue).
 */

/** Where a support login lands. */
export const SUPPORT_DESK_HOME = '/admin/dashboard/support';

const ALLOWED: Array<[string, RegExp]> = [
  ['GET', /^\/admin\/me$/],
  // Account: the authenticator app and the password (admin-authenticator.route).
  ['POST', /^\/admin\/me\/(authenticator\/(start|confirm)|password)$/],
  // Push for the Wheelers Admin app (admin/push.ts): its own phone and which alerts it gets.
  ['POST', /^\/admin\/me\/(push-device|notifications\/test)$/],
  ['DELETE', /^\/admin\/me\/push-device$/],
  ['GET', /^\/admin\/me\/notifications$/],
  ['PUT', /^\/admin\/me\/notifications$/],
  // Chats and recordings are locked areas: the password again to open them (admin/area-lock).
  ['POST', /^\/admin\/(unlock|unlock\/ping|lock)$/],
  ['POST', /^\/admin\/activity$/],
  ['GET', /^\/admin\/support\/conversations$/],
  ['GET', /^\/admin\/support\/conversations\/[^/]+$/],
  ['POST', /^\/admin\/support\/conversations\/[^/]+\/(messages|assign|resolve)$/],
  ['GET', /^\/admin\/analytics\/app-activity$/],
  ['GET', /^\/admin\/desk\/people$/],
  ['GET', /^\/admin\/desk\/people\/[^/]+$/],
  ['POST', /^\/admin\/support\/people\/[^/]+\/messages$/],
  ['GET', /^\/admin\/desk\/trips\/[^/]+$/],
  ['POST', /^\/admin\/desk\/people\/[^/]+\/balance-request$/],
  ['GET', /^\/admin\/desk\/people\/[^/]+\/balance$/],
  // A trip's voice recording, for a complaint: every listen is logged and flagged.
  ['GET', /^\/admin\/rides\/[^/]+\/recordings$/],
  ['GET', /^\/admin\/trip-recordings$/],
  // Chat history: a person's whole chat with Wheelers, and a trip's.
  ['GET', /^\/admin\/chats\/((people|trips)(\/[^/]+)?|sent)$/],
  // Asking an owner for an area switched off (admin/access-requests).
  ['POST', /^\/admin\/access-requests$/],
];

export function supportDeskAllows(method: string | undefined, path: string): boolean {
  const m = (method ?? 'GET').toUpperCase();
  return ALLOWED.some(([allowed, pattern]) => allowed === m && pattern.test(path));
}
