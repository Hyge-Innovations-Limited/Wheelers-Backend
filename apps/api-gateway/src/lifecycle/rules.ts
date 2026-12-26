import type { DriverMessageKey, LifecycleKey, RiderMessageKey } from './messages';

/**
 * Who is due which of Mr James's messages, and when. Pure: the job (job.ts) gathers the facts, this picks at most
 * one message for a person on a pass. Timings are the library's, marked "Assumption" there; the limits are ours:
 *   - each message once (a few may come again after a long gap, below), never twice too soon;
 *   - at most one of these a day for a person;
 *   - none at night (21:00 to 08:00 Lagos), but the one that says a first booking is on.
 */
const H = 60 * 60_000;
const D = 24 * H;

/** How long before the same message may go to the same person again; null: once only. */
export const AGAIN_AFTER: Record<LifecycleKey, number | null> = {
  d_never_online_24h: null,
  d_never_online_72h: null,
  d_short_session: 14 * D,
  d_no_trip_yet: null,
  d_away_3d: 30 * D,
  d_away_7d: 30 * D,
  d_away_14d: 30 * D,
  d_away_30d: 60 * D,
  d_first_trip: null,
  d_routine: null,
  d_slowing: 30 * D,
  r_welcome: null,
  r_first_booking: null,
  r_left_booking: 7 * D,
  r_first_ride: null,
  r_second_ride: null,
  r_regular: null,
  r_away_14d: 30 * D,
  r_away_30d: 60 * D,
};

/** At most one of these a day for a person. */
export const ONE_A_DAY_MS = 20 * H;

export type Sent = { last: Partial<Record<LifecycleKey, Date>>; lastAny: Date | null };

export type Shift = { startedAt: Date; endedAt: Date | null };

export type DriverFacts = {
  userId: string;
  online: boolean;
  /** When an admin approved them; null when that is not on record (approved long ago). */
  approvedAt: Date | null;
  shiftsEver: number;
  /** When they were last online: the end of their last shift (now while a shift is open). */
  lastOnlineAt: Date | null;
  /** Every shift of the last 15 days. */
  recentShifts: Shift[];
  /** Hours online over all time. */
  onlineHoursEver: number;
  completedTrips: number;
  firstCompletedAt: Date | null;
  lastCompletedAt: Date | null;
  /** When each trip of the last 15 days ended. */
  recentCompletedAt: Date[];
};

export type RiderFacts = {
  userId: string;
  signedUpAt: Date;
  /** When this person's phone first gave us a notification token: they have the app. */
  appSince: Date;
  ridesEver: number;
  firstRide: { createdAt: Date; channel: string; status: string } | null;
  lastRideCreatedAt: Date | null;
  completedRides: number;
  firstCompletedAt: Date | null;
  lastCompletedAt: Date | null;
  /** The last price the app showed them. */
  lastEstimateAt: Date | null;
};

const LAGOS_MS = 1 * H;
/** The Lagos day a moment falls on, as a number (days since 1970). */
export const lagosDay = (at: Date): number => Math.floor((at.getTime() + LAGOS_MS) / D);
const lagosHour = (at: Date): number => new Date(at.getTime() + LAGOS_MS).getUTCHours();
export const isNight = (now: Date): boolean => lagosHour(now) >= 21 || lagosHour(now) < 8;

const ago = (now: Date, at: Date | null): number => (at ? now.getTime() - at.getTime() : Number.POSITIVE_INFINITY);

/** May this message go now, as far as its own last send goes? */
function free(key: LifecycleKey, sent: Sent, now: Date): boolean {
  const last = sent.last[key];
  if (!last) return true;
  const again = AGAIN_AFTER[key];
  return again !== null && ago(now, last) >= again;
}

/** Hours online on each Lagos day, from the shifts (an open shift counts up to now). */
export function hoursByDay(shifts: Shift[], now: Date): Map<number, number> {
  const out = new Map<number, number>();
  for (const s of shifts) {
    let from = s.startedAt.getTime();
    const to = (s.endedAt ?? now).getTime();
    while (from < to) {
      const day = Math.floor((from + LAGOS_MS) / D);
      const dayEnd = (day + 1) * D - LAGOS_MS;
      const until = Math.min(to, dayEnd);
      out.set(day, (out.get(day) ?? 0) + (until - from) / H);
      from = until;
    }
  }
  return out;
}

/** The driver message due now, or null. The order is what matters most first. */
export function driverMessageDue(f: DriverFacts, sent: Sent, now: Date): DriverMessageKey | null {
  if (isNight(now) || ago(now, sent.lastAny) < ONE_A_DAY_MS) return null;
  const pick = (key: DriverMessageKey, when: boolean) => (when && free(key, sent, now) ? key : null);

  // The first trip, just done.
  const firstTrip = pick('d_first_trip', f.completedTrips >= 1 && ago(now, f.firstCompletedAt) < D);
  if (firstTrip) return firstTrip;
  // Online now: nothing about going online.
  if (f.online) return null;

  if (f.shiftsEver === 0) {
    const since = ago(now, f.approvedAt);
    const at72 = pick('d_never_online_72h', since >= 72 * H && ago(now, sent.last.d_never_online_24h ?? null) >= 48 * H && Boolean(sent.last.d_never_online_24h));
    if (at72) return at72;
    return pick('d_never_online_24h', since >= 24 * H);
  }

  const away = ago(now, f.lastOnlineAt);
  const noTrip = pick('d_no_trip_yet', f.completedTrips === 0 && f.shiftsEver >= 2 && f.onlineHoursEver >= 3 && away < 3 * D);
  if (noTrip) return noTrip;

  // Online yesterday, but under two hours and one trip at most.
  const today = lagosDay(now);
  const yesterdayHours = hoursByDay(f.recentShifts, now).get(today - 1) ?? 0;
  const yesterdayTrips = f.recentCompletedAt.filter((at) => lagosDay(at) === today - 1).length;
  const short = pick('d_short_session', yesterdayHours > 0 && yesterdayHours < 2 && yesterdayTrips <= 1 && away >= 3 * H && away < 2 * D);
  if (short) return short;

  const routine = pick('d_routine', f.completedTrips >= 2 && f.completedTrips <= 4 && ago(now, f.lastCompletedAt) >= D && ago(now, f.lastCompletedAt) < 7 * D);
  if (routine) return routine;

  // Online on half as many days this week as last week (at least two days last week).
  const days = hoursByDay(f.recentShifts, now);
  let thisWeek = 0;
  let lastWeek = 0;
  for (const day of days.keys()) {
    if (day > today - 7) thisWeek += 1;
    else if (day > today - 14) lastWeek += 1;
  }
  const slowing = pick('d_slowing', f.completedTrips >= 5 && lastWeek >= 2 && thisWeek * 2 <= lastWeek && away < 3 * D);
  if (slowing) return slowing;

  if (away >= 30 * D) return pick('d_away_30d', true);
  if (away >= 14 * D) return pick('d_away_14d', f.completedTrips >= 1);
  if (away >= 7 * D) return pick('d_away_7d', true);
  if (away >= 3 * D) return pick('d_away_3d', true);
  return null;
}

/** The rider message due now, or null. */
export function riderMessageDue(f: RiderFacts, sent: Sent, now: Date): RiderMessageKey | null {
  const pick = (key: RiderMessageKey, when: boolean) => (when && free(key, sent, now) ? key : null);

  // A first booking from the app, still waiting for offers: said straight away, day or night.
  const first = f.firstRide;
  const firstBooking = pick('r_first_booking', f.ridesEver === 1 && first !== null && first.channel === 'APP'
    && ['REQUESTED', 'MATCHING'].includes(first.status) && ago(now, first.createdAt) < 15 * 60_000);
  if (firstBooking) return firstBooking;

  if (isNight(now) || ago(now, sent.lastAny) < ONE_A_DAY_MS) return null;

  // Shown a price 10 to 60 minutes ago and nothing booked since.
  const estimate = ago(now, f.lastEstimateAt);
  const bookedSince = f.lastEstimateAt !== null && f.lastRideCreatedAt !== null && f.lastRideCreatedAt >= f.lastEstimateAt;
  const left = pick('r_left_booking', estimate >= 10 * 60_000 && estimate < 60 * 60_000 && !bookedSince);
  if (left) return left;

  const firstRide = pick('r_first_ride', f.completedRides >= 1 && ago(now, f.firstCompletedAt) < D);
  if (firstRide) return firstRide;

  const sinceLastRide = ago(now, f.lastRideCreatedAt);
  // One ride done 3 to 14 days ago and nothing booked after it (a ride is always booked before it ends).
  const nothingAfter = f.lastCompletedAt !== null && f.lastRideCreatedAt !== null && f.lastRideCreatedAt <= f.lastCompletedAt;
  const second = pick('r_second_ride', f.completedRides === 1 && nothingAfter
    && ago(now, f.lastCompletedAt) >= 3 * D && ago(now, f.lastCompletedAt) < 14 * D);
  if (second) return second;

  const welcome = pick('r_welcome', f.ridesEver === 0 && ago(now, f.appSince) >= 30 * 60_000 && ago(now, f.signedUpAt) < 30 * D);
  if (welcome) return welcome;

  const regular = pick('r_regular', f.completedRides >= 2 && ago(now, f.lastCompletedAt) >= D && ago(now, f.lastCompletedAt) < 7 * D);
  if (regular) return regular;

  if (f.completedRides >= 1 && sinceLastRide >= 30 * D) return pick('r_away_30d', true);
  if (f.completedRides >= 1 && sinceLastRide >= 14 * D) return pick('r_away_14d', true);
  return null;
}
