/**
 * Rides for later (Timi, 23 Dec 2026).
 *
 * SCHEDULED_BOOK_AHEAD=on: the search opens the moment a ride is scheduled, the same bids and accept as a ride for
 * now. A deal sealed more than SCHEDULED_GO_LIVE_MS before pickup waits as BOOKED (driver chosen, money held, the
 * driver free for other rides) and becomes a normal match SCHEDULED_GO_LIVE_MS before pickup. Off (the default):
 * the search opens SCHEDULED_RIDE_DISPATCH_LEAD_TIME_S before pickup, as before. Either way drivers see it is
 * scheduled, offline drivers are alerted, it is paid from the wallet only, and both sides get reminders.
 */
export function scheduledBookAheadOn(): boolean {
  const raw = typeof process !== 'undefined' ? process.env?.SCHEDULED_BOOK_AHEAD : undefined;
  return ['on', 'true', '1'].includes(String(raw ?? '').trim().toLowerCase());
}

/** A booked ride for later goes live for its driver this long before pickup. */
export const SCHEDULED_GO_LIVE_MS = 15 * 60_000;

/** The booked driver still on another trip this close to pickup: the ride is cancelled and the rider refunded. */
export const SCHEDULED_BUSY_GIVE_UP_MS = 10 * 60_000;

/** Reminders to both, in minutes before pickup: every 10 min from an hour out, then 5 and 2. */
export const SCHEDULED_REMINDER_STEPS = [60, 50, 40, 30, 20, 10, 5, 2] as const;

/** Nothing is said inside this many minutes of pickup (a missed step is never sent this late). */
export const SCHEDULED_REMINDER_LAST_MIN = 2;

/**
 * The reminder step due now, or null. `minutesLeft` is the time to pickup; `lastSent` the step sent before (null:
 * none). Every step whose time has passed counts as due; only the nearest one is said, once: a deal sealed 25 min
 * before pickup gets one reminder at once (the 30 min step, saying 25), then 20, 10, 5 and 2. Inside the last
 * minute and a half nothing is said (the 2 min step goes at 2 min, never later).
 */
export function dueReminderStep(minutesLeft: number, lastSent: number | null): number | null {
  if (!Number.isFinite(minutesLeft) || minutesLeft < SCHEDULED_REMINDER_LAST_MIN - 0.5) return null;
  let due: number | null = null;
  for (const step of SCHEDULED_REMINDER_STEPS) if (minutesLeft <= step) due = step;
  if (due === null) return null;
  if (lastSent !== null && lastSent <= due) return null;
  return due;
}

/** "9:30 AM" in Lagos time. */
export function lagosTime(at: Date | string): string {
  const date = typeof at === 'string' ? new Date(at) : at;
  return date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Africa/Lagos' });
}

/** "9:30 AM" today, "Tomorrow, 9:30 AM", or "Sat 27 Dec, 9:30 AM" (Lagos). */
export function lagosWhen(at: Date | string, now: Date = new Date()): string {
  const date = typeof at === 'string' ? new Date(at) : at;
  const day = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
  const clock = lagosTime(date);
  if (day(date) === day(now)) return clock;
  if (day(date) === day(new Date(now.getTime() + 86_400_000))) return `Tomorrow, ${clock}`;
  const label = date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' }).replace(',', '');
  return `${label}, ${clock}`;
}

/**
 * Why a booked ride for later ended before it went live. The gateway reads these to word the rider's message
 * ("Your driver can't make it. Your ₦8,500 is back in your wallet.") and to tell the admins.
 */
export const SCHEDULED_CANCEL_REASONS = {
  driverOffline: 'Booked driver was offline at go-live',
  driverBusy: 'Booked driver was still on another trip',
  driverCancelled: 'Booked driver cancelled',
  riderCancelled: 'Rider cancelled the ride for later',
} as const;

/** The booked driver is not coming (offline, busy, or they cancelled): the rider is refunded and told. */
export function bookedDriverGone(reason: string | null | undefined): boolean {
  return reason === SCHEDULED_CANCEL_REASONS.driverOffline
    || reason === SCHEDULED_CANCEL_REASONS.driverBusy
    || reason === SCHEDULED_CANCEL_REASONS.driverCancelled;
}

/**
 * Is this ride sealed ahead (BOOKED, not live) when its rider accepts now? The switch on, a ride for later (the app
 * or the WhatsApp ride page: Timi, 23 Dec 2026, "make it work the new way in WhatsApp"), not a group, and its pickup
 * more than 15 min away. The ride service and every accept (app, chat, page, form) ask this.
 */
export function bookAheadApplies(ride: { scheduledFor: Date | null; channel?: string | null; groupRole?: string | null }, now: number = Date.now()): boolean {
  if (!scheduledBookAheadOn() || !ride.scheduledFor || ride.groupRole) return false;
  return ride.scheduledFor.getTime() - now > SCHEDULED_GO_LIVE_MS;
}

/**
 * A ride for later booked in the app is LISTED (Timi, 25 Dec 2026: "keep searching, like Bolt, in the normal feed"):
 * from the moment it is scheduled until go-live (15 min before pickup) its ride stays open in the database. Drivers
 * near it find it in their feed and bid, the rider sees the offers and changes the price, as on any ride. Nothing is
 * kept in memory meanwhile: posting, a bid or a new price wakes a normal 5-min search, and when it goes quiet the
 * ride is listed again, not cancelled. At go-live a last normal search runs (it ends 10 min before pickup).
 * Not a WhatsApp ride for later (the chat holds one search at a time) and not a group. The last minute before
 * go-live is left out so a quiet search is never listed for a moment and then woken.
 */
export function listedUntil(
  ride: { scheduledFor?: Date | string | null; channel?: string | null; groupRole?: string | null },
): number | null {
  if (!scheduledBookAheadOn() || !ride.scheduledFor || ride.groupRole || ride.channel !== 'APP') return null;
  const goLive = new Date(ride.scheduledFor).getTime() - SCHEDULED_GO_LIVE_MS;
  return Number.isFinite(goLive) ? goLive : null;
}

/** Is this ride for later still listed now (its go-live more than a minute away)? */
export function isListed(
  ride: { scheduledFor?: Date | string | null; channel?: string | null; groupRole?: string | null },
  now: number = Date.now(),
): boolean {
  const until = listedUntil(ride);
  return until !== null && until - now > 60_000;
}

/**
 * An early search of a ride for later that ended with nobody chosen: when it is searched again (15 min before
 * pickup), or null when that is under 2 min away (it ends like any search). The ride service requeues it at this
 * time and the chat says it.
 */
export function scheduledRetryAt(scheduledFor: Date | null | undefined, now: number = Date.now()): Date | null {
  if (!scheduledBookAheadOn() || !scheduledFor) return null;
  const at = new Date(scheduledFor.getTime() - SCHEDULED_GO_LIVE_MS);
  return at.getTime() - now < 2 * 60_000 ? null : at;
}
