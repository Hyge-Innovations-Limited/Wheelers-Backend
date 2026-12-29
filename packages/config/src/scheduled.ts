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

/**
 * Rides for later reach every driver, however far (Timi, 25 Dec 2026: "no matter where it's from, they can always
 * come, it's scheduled"; then "regardless of any edge case they should see it"): the first search, every search
 * after, the last one at go-live and the feed, until pickup. 0: no last stretch with the normal radius.
 */
export const SCHEDULED_ANY_DISTANCE_BEFORE_MS = 0;
/** "Any distance" as a radius: all of Nigeria from anywhere in Lagos. */
export const SCHEDULED_ANY_DISTANCE_KM = 1_000;
/** How many drivers the first search of a ride for later goes to (a ride for now: MAX_MATCH_ATTEMPTS). */
export const SCHEDULED_ANY_DISTANCE_LIMIT = 500;

/** A ride for later whose pickup is still to come: drivers anywhere see it. */
export function seenFromAnyDistance(scheduledFor: Date | string | null | undefined, now: number = Date.now()): boolean {
  if (!scheduledFor) return false;
  const at = typeof scheduledFor === 'string' ? Date.parse(scheduledFor) : scheduledFor.getTime();
  return Number.isFinite(at) && at - now > SCHEDULED_ANY_DISTANCE_BEFORE_MS;
}

/** A booked ride for later goes live for its driver this long before pickup. */
export const SCHEDULED_GO_LIVE_MS = 15 * 60_000;

/**
 * A booked ride for later starts for both this long before pickup (Timi, 27 Dec 2026: "screen should change at least an
 * hour before, so he can come and pick up"): the driver's trip screen opens, the rider sees their driver on the way.
 * Its driver offline then: it waits for them and starts once they are online; still offline at go-live
 * (SCHEDULED_GO_LIVE_MS), cancelled and refunded as before. SCHEDULED_START_MINUTES in .env (15 to 120) changes it;
 * 15 is the old way.
 */
export function scheduledStartMs(): number {
  const raw = Number(process.env.SCHEDULED_START_MINUTES);
  const minutes = Number.isFinite(raw) && raw >= 15 && raw <= 120 ? raw : 60;
  return minutes * 60_000;
}

/** The booked driver still on another trip this close to pickup: the ride is cancelled and the rider refunded. */
export const SCHEDULED_BUSY_GIVE_UP_MS = 10 * 60_000;

/**
 * Reminders, in minutes before pickup: to both every 10 min from an hour out, then 5 and 2. Drivers also from two
 * hours out (Timi, 29 Dec 2026: "tell them to come online, drivers 2 hrs before, riders an hr before"): 120 and 90
 * go to the driver only (driverOnlyReminder).
 */
export const SCHEDULED_REMINDER_STEPS = [120, 90, 60, 50, 40, 30, 20, 10, 5, 2] as const;
/** Steps above this many minutes are the driver's alone; the rider's reminders start here. */
export const SCHEDULED_RIDER_REMINDER_FROM_MIN = 60;
/** A step only the driver hears (the two-hour "come online" ones). */
export function driverOnlyReminder(step: number): boolean {
  return step > SCHEDULED_RIDER_REMINDER_FROM_MIN;
}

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

/**
 * The day reminders for a ride booked ahead (Timi, 25 Dec 2026: "the evening before and morning reminders"):
 * 8 PM Lagos the evening before pickup, and 7 AM on the day. Each only for a ride booked before it, said until
 * midnight (the evening one) or until 90 min before pickup (the morning one, so a pickup before 8:30 AM has none:
 * the hour's reminders follow soon after). Its step is the minutes from its time to pickup, fixed for the ride, so it
 * goes once through the same `remindedAtMin` as the hour's steps (always above them, 90 min or more).
 */
export const SCHEDULED_EVENING_HOUR = 20;
export const SCHEDULED_MORNING_HOUR = 7;
const DAY_REMINDER_MIN_LEFT_MS = 90 * 60_000;
const LAGOS_OFFSET_MS = 60 * 60_000;
const DAY_MS = 86_400_000;

export type DayReminder = { kind: 'evening' | 'morning'; step: number };

export function dueDayReminder(scheduledFor: Date, bookedAt: Date, now: Date, lastSent: number | null): DayReminder | null {
  const pickup = scheduledFor.getTime();
  const at = now.getTime();
  if (!Number.isFinite(pickup) || pickup - at <= DAY_REMINDER_MIN_LEFT_MS) return null;
  const lagos = pickup + LAGOS_OFFSET_MS;
  const pickupDayStart = lagos - (((lagos % DAY_MS) + DAY_MS) % DAY_MS) - LAGOS_OFFSET_MS;
  const slots: { kind: DayReminder['kind']; at: number; until: number }[] = [
    { kind: 'morning', at: pickupDayStart + SCHEDULED_MORNING_HOUR * 3_600_000, until: pickup - DAY_REMINDER_MIN_LEFT_MS },
    { kind: 'evening', at: pickupDayStart - (24 - SCHEDULED_EVENING_HOUR) * 3_600_000, until: pickupDayStart },
  ];
  for (const slot of slots) {
    if (at < slot.at || at >= slot.until || bookedAt.getTime() >= slot.at) continue;
    const step = Math.round((pickup - slot.at) / 60_000);
    if (lastSent !== null && lastSent <= step) return null;
    return { kind: slot.kind, step };
  }
  return null;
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
