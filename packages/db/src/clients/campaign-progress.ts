/**
 * Pure online-quest progress maths (Gen-Z Fest, 27 Dec 2026).
 *
 * DriverShift is the server's own record of when a driver was online. Nothing
 * here writes or reads a phone: progress is clipped to the campaign window,
 * split into Lagos calendar days (UTC+1, no DST) and merged so overlapping or
 * repeated shifts can never count the same second twice.
 */
export const LAGOS_OFFSET_MS = 60 * 60_000;
export const DAY_MS = 24 * 60 * 60_000;

export interface ShiftInterval {
  startedAt: Date;
  endedAt: Date | null;
}

export interface QuestDayProgress {
  /** Lagos calendar day, YYYY-MM-DD. */
  day: string;
  onlineSeconds: number;
  /** Capped at the daily target; this is what counts toward the quest. */
  qualifyingSeconds: number;
  /** Whether this day reached the required hours. */
  qualified: boolean;
}

export interface QuestProgress {
  days: QuestDayProgress[];
  daysQualified: number;
  qualified: boolean;
  totalOnlineSeconds: number;
  totalQualifyingSeconds: number;
}

/** YYYY-MM-DD in Africa/Lagos. */
export function lagosDayKey(date: Date): string {
  return new Date(date.getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}

/** The UTC instant of 00:00 on a Lagos day. */
export function lagosDayStart(day: string): Date {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) - LAGOS_OFFSET_MS);
}

/** The UTC instant of the last millisecond of a Lagos day (next day 00:00 minus 1ms). */
export function lagosDayEnd(day: string): Date {
  return new Date(lagosDayStart(day).getTime() + DAY_MS - 1);
}

/** Every Lagos day touched by [startsAt, endsAt], oldest first. */
export function campaignDays(startsAt: Date, endsAt: Date): string[] {
  if (!(endsAt.getTime() > startsAt.getTime())) return [];
  const out: string[] = [];
  let cursor = lagosDayStart(lagosDayKey(startsAt));
  const last = lagosDayKey(endsAt);
  // Bounded so a bad config can never loop for ever.
  for (let i = 0; i < 400; i += 1) {
    const day = lagosDayKey(cursor);
    out.push(day);
    if (day >= last) break;
    cursor = new Date(cursor.getTime() + DAY_MS);
  }
  return out;
}

/** Merge overlapping or touching intervals, dropping empty ones. */
export function mergeIntervals(intervals: ShiftInterval[]): Array<{ start: number; end: number }> {
  const sorted = intervals
    .map((i) => ({ start: i.startedAt.getTime(), end: (i.endedAt ?? i.startedAt).getTime() }))
    .filter((i) => Number.isFinite(i.start) && Number.isFinite(i.end) && i.end > i.start)
    .sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const next of sorted) {
    const last = merged[merged.length - 1];
    if (last && next.start <= last.end) {
      if (next.end > last.end) last.end = next.end;
    } else {
      merged.push({ ...next });
    }
  }
  return merged;
}

/**
 * Online seconds per Lagos day, from server shifts clipped to the campaign
 * window. An open shift counts until `now`, never past the campaign end.
 */
export function dailyOnlineSeconds(
  shifts: ShiftInterval[],
  startsAt: Date,
  endsAt: Date,
  now: Date,
): Map<string, number> {
  const windowStart = startsAt.getTime();
  const windowEnd = Math.min(endsAt.getTime(), Math.max(now.getTime(), startsAt.getTime()));
  const clipped: ShiftInterval[] = shifts.map((s) => {
    const start = Math.max(s.startedAt.getTime(), windowStart);
    const rawEnd = (s.endedAt ?? now).getTime();
    const end = Math.min(rawEnd, windowEnd);
    return { startedAt: new Date(start), endedAt: new Date(end) };
  });
  const merged = mergeIntervals(clipped);
  const seconds = new Map<string, number>();
  for (const interval of merged) {
    let cursor = interval.start;
    while (cursor < interval.end) {
      const day = lagosDayKey(new Date(cursor));
      const dayEnd = lagosDayStart(day).getTime() + DAY_MS;
      const sliceEnd = Math.min(interval.end, dayEnd);
      const ms = Math.max(0, sliceEnd - cursor);
      seconds.set(day, (seconds.get(day) ?? 0) + Math.round(ms / 1000));
      cursor = sliceEnd;
    }
  }
  return seconds;
}

/** Progress for one driver's quest, day by day. */
export function computeQuestProgress(params: {
  shifts: ShiftInterval[];
  startsAt: Date;
  endsAt: Date;
  requiredHours: number;
  requiredDays: number;
  now?: Date;
}): QuestProgress {
  const now = params.now ?? new Date();
  const targetSeconds = Math.max(1, Math.floor(params.requiredHours * 3600));
  const raw = dailyOnlineSeconds(params.shifts, params.startsAt, params.endsAt, now);
  const days = campaignDays(params.startsAt, params.endsAt).map((day) => {
    const onlineSeconds = Math.max(0, raw.get(day) ?? 0);
    const qualifyingSeconds = Math.min(onlineSeconds, targetSeconds);
    return {
      day,
      onlineSeconds,
      qualifyingSeconds,
      qualified: onlineSeconds >= targetSeconds,
    };
  });
  const daysQualified = days.filter((d) => d.qualified).length;
  return {
    days,
    daysQualified,
    qualified: daysQualified >= Math.max(1, params.requiredDays),
    totalOnlineSeconds: days.reduce((sum, d) => sum + d.onlineSeconds, 0),
    totalQualifyingSeconds: days.reduce((sum, d) => sum + d.qualifyingSeconds, 0),
  };
}
