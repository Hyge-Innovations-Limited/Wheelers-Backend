import { randomUUID } from 'node:crypto';
import { driverPresence, PRESENCE_FRESH_MS, prisma } from '@wheleers/db';
import type { NotificationEvent } from '@wheleers/kafka-schemas';
import { autoOnlineMode, type AutoOnlineMode } from './auto-online-mode';
import { previouslyOnlineForDrivers } from './driver-online-history';
import { textDriver } from '../sms/driver-sms';
// Each file uses the other's functions only when called, never while loading, so the cycle is safe.
import { runInvitePass } from './auto-online-notify';

/**
 * The always-online wake job (plan 2027-01-01-always-online-drivers, step 4). Every 5 minutes, on the one
 * process that runs jobs: approved drivers who said Yes to Always online, did not tap Go Offline, are not in the
 * 2 h "not there" pause, are not on a trip and have not been seen for 90 s get a silent push that wakes the app
 * (it then goes online over HTTP). After 6 unanswered silent wakes: one visible "tap to go online" push and one
 * SMS, each at most once a Lagos day.
 *
 * Phones that cannot be woken (app 1.0.9 and older, no background wake handler): a plain "tap to go online" push
 * instead, at most every 2 hours and 4 a Lagos day (Timi, 1 Jan 2027). The tap opens the app, which goes online
 * itself. It stops by itself once the store build reports the phone wakeable.
 *
 * AUTO_ONLINE: off (default, nothing runs) | shadow (record would-wake rows, send nothing) | on.
 * AUTO_ONLINE_HOURS: Lagos hours the job wakes in, "6-23" (06:00 up to 23:00). AUTO_ONLINE_MAX_WAKES: per pass (200).
 */

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** Spacing between wakes for one driver, and the longer spacing once 6 went unanswered. */
export const WAKE_EVERY_MS = 15 * MIN;
export const WAKE_BACKOFF_MS = 60 * MIN;
export const UNANSWERED_BEFORE_FALLBACK = 6;
/** A wake counts as answered when the driver shows up within this long after it. */
export const ANSWER_WINDOW_MS = 2 * MIN;
export const WAKE_KEEP_DAYS = 30;
const BATCH = 500;

export const FALLBACK_PUSH = { title: 'Riders are searching', body: 'Tap to go online.' };
/** The push for a phone that cannot be woken: spacing and a daily cap, so drivers do not turn notifications off. */
export const NUDGE_PUSH = { title: 'Get ride requests', body: 'Tap to go online.' };
export const NUDGE_EVERY_MS = 2 * 60 * MIN;
export const NUDGES_PER_DAY = 4;
export const FALLBACK_SMS = 'Riders are searching near you. Open the Wheelers app to go online.';

export type WakeHours = { start: number; end: number };

/** "6-23" → 06:00 up to 23:00 Lagos. Junk → the default. start > end wraps midnight ("22-5"). */
export function wakeHours(env: Record<string, string | undefined> = process.env): WakeHours {
  const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(env['AUTO_ONLINE_HOURS'] ?? '');
  if (m) {
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (start <= 24 && end <= 24 && start !== end) return { start, end };
  }
  return { start: 6, end: 23 };
}

export function maxWakes(env: Record<string, string | undefined> = process.env): number {
  const n = Number((env['AUTO_ONLINE_MAX_WAKES'] ?? '').trim());
  return Number.isInteger(n) && n > 0 ? n : 200;
}

/** Lagos is UTC+1 all year (no daylight saving). */
export function lagosHour(now: Date): number {
  return (now.getUTCHours() + 1) % 24;
}

/** The Lagos calendar day a moment falls on, as the UTC instant it starts at. */
export function lagosDayStart(now: Date): Date {
  const shifted = new Date(now.getTime() + 60 * MIN);
  return new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - 60 * MIN);
}

export function inWakeHours(now: Date, hours: WakeHours): boolean {
  const h = lagosHour(now);
  return hours.start < hours.end ? h >= hours.start && h < hours.end : h >= hours.start || h < hours.end;
}

export type Readiness = { platform?: string; brand?: string; osVersion?: string; appVersion?: string; backgroundCapable?: boolean } | null;

export type Candidate = {
  id: string;
  userId: string;
  status: string;
  kycStatus: string;
  lat: number | null;
  lng: number | null;
  /** Brought forward from Redis presence (the row in Postgres lags up to 2 minutes). */
  lastSeenAt: Date | null;
  autoOnlineAt: Date | null;
  autoOnlineOffByDriverAt: Date | null;
  autoOnlinePausedUntil: Date | null;
  autoOnlineReadiness: unknown;
};

/** What the wake log says about one driver, for the kind this mode records (silent when on, shadow in shadow). */
export type WakeHistory = {
  lastWakeAt: Date | null;
  /** Wakes of the recorded kind in a row, newest first, with no answer. */
  unanswered: number;
  visibleToday: boolean;
  smsToday: boolean;
  /** Tap-to-go-online pushes for a phone that cannot be woken (kind nudge, or shadow_nudge in shadow). */
  nudgesToday?: number;
  lastNudgeAt?: Date | null;
};

export type SkipReason = 'not_approved' | 'not_consented' | 'off_by_driver' | 'paused' | 'on_ride' | 'fresh' | 'not_capable' | 'no_device' | 'spacing' | 'nudged_today';

export function readinessOf(value: unknown): Readiness {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Readiness) : null;
}

/** The rule for one driver: wake, or the reason not to. Pure, so every rule is tested on its own. */
export function wakeDecision(d: Candidate, facts: { hasDevice: boolean; history: WakeHistory }, now: Date): 'wake' | 'nudge' | SkipReason {
  if (d.kycStatus !== 'APPROVED') return 'not_approved';
  if (!d.autoOnlineAt) return 'not_consented';
  if (d.autoOnlineOffByDriverAt) return 'off_by_driver';
  if (d.autoOnlinePausedUntil && d.autoOnlinePausedUntil.getTime() > now.getTime()) return 'paused';
  if (d.status === 'ON_RIDE') return 'on_ride';
  if (d.lastSeenAt && now.getTime() - d.lastSeenAt.getTime() < PRESENCE_FRESH_MS) return 'fresh';
  if (readinessOf(d.autoOnlineReadiness)?.backgroundCapable !== true) {
    // Cannot be woken: a push they tap instead, spaced and capped.
    if (!facts.hasDevice) return 'no_device';
    if ((facts.history.nudgesToday ?? 0) >= NUDGES_PER_DAY) return 'nudged_today';
    const last = facts.history.lastNudgeAt;
    if (last && now.getTime() - last.getTime() < NUDGE_EVERY_MS) return 'spacing';
    return 'nudge';
  }
  if (!facts.hasDevice) return 'no_device';
  // The hour backoff starts once today's fallback went; the pass that sends the fallback keeps the 15 minutes.
  const backoff = facts.history.unanswered >= UNANSWERED_BEFORE_FALLBACK && facts.history.visibleToday;
  const every = backoff ? WAKE_BACKOFF_MS : WAKE_EVERY_MS;
  if (facts.history.lastWakeAt && now.getTime() - facts.history.lastWakeAt.getTime() < every) return 'spacing';
  return 'wake';
}

/** Mark wakes answered: the driver opened a shift, sent an online point, or was seen within 2 minutes of it. */
async function markAnswered(now: Date): Promise<number> {
  const since = new Date(now.getTime() - DAY);
  const windowMs = ANSWER_WINDOW_MS;
  return prisma.$executeRaw`
    UPDATE "DriverWake" w
    SET "answeredAt" = ans.at
    FROM (
      SELECT w2.id, LEAST(
        (SELECT MIN(s."startedAt") FROM "DriverShift" s
          WHERE s."driverId" = w2."driverId" AND s."startedAt" >= w2."sentAt" AND s."startedAt" <= w2."sentAt" + make_interval(secs => ${windowMs / 1000}::int)),
        (SELECT MIN(p."recordedAt") FROM "DriverLocationPoint" p
          WHERE p."driverId" = w2."driverId" AND p."source" = 'online' AND p."recordedAt" >= w2."sentAt" AND p."recordedAt" <= w2."sentAt" + make_interval(secs => ${windowMs / 1000}::int)),
        CASE WHEN d."lastSeenAt" >= w2."sentAt" AND d."lastSeenAt" <= w2."sentAt" + make_interval(secs => ${windowMs / 1000}::int) THEN d."lastSeenAt" END
      ) AS at
      FROM "DriverWake" w2
      JOIN "Driver" d ON d.id = w2."driverId"
      WHERE w2."answeredAt" IS NULL AND w2."sentAt" >= ${since} AND w2."kind" IN ('silent', 'visible', 'sms', 'shadow', 'nudge', 'shadow_nudge')
    ) ans
    WHERE w.id = ans.id AND ans.at IS NOT NULL`;
}

async function histories(driverIds: string[], kind: 'silent' | 'shadow', now: Date): Promise<Map<string, WakeHistory>> {
  const out = new Map<string, WakeHistory>();
  if (driverIds.length === 0) return out;
  const today = lagosDayStart(now);
  const rows = await prisma.driverWake.findMany({
    where: { driverId: { in: driverIds }, sentAt: { gte: new Date(now.getTime() - DAY) } },
    select: { driverId: true, kind: true, sentAt: true, answeredAt: true },
    orderBy: { sentAt: 'desc' },
  });
  const counting = new Set<string>();
  for (const id of driverIds) {
    out.set(id, { lastWakeAt: null, unanswered: 0, visibleToday: false, smsToday: false, nudgesToday: 0, lastNudgeAt: null });
    counting.add(id);
  }
  for (const row of rows) {
    const h = out.get(row.driverId);
    if (!h) continue;
    if (row.kind === 'visible' && row.sentAt >= today) h.visibleToday = true;
    if (row.kind === 'sms' && row.sentAt >= today) h.smsToday = true;
    if (row.kind === 'nudge' || row.kind === 'shadow_nudge') {
      if (row.sentAt >= today) h.nudgesToday = (h.nudgesToday ?? 0) + 1;
      if (!h.lastNudgeAt) h.lastNudgeAt = row.sentAt;
    }
    if (row.kind === 'silent' || row.kind === 'visible' || row.kind === 'shadow') {
      if (!h.lastWakeAt && (row.kind === kind || row.kind === 'visible')) h.lastWakeAt = row.sentAt;
    }
    // Any answer (of any kind) ends the unanswered run.
    if (row.answeredAt) counting.delete(row.driverId);
    else if (row.kind === kind && counting.has(row.driverId)) h.unanswered += 1;
  }
  return out;
}

export type PassResult = { mode: AutoOnlineMode; woken: number; visible: number; sms: number; nudged: number; skipped: Record<string, number>; answered: number };

export type AutoOnlineDeps = {
  publisher?: { publishNotificationEvent(event: NotificationEvent): Promise<void> };
  /** Tests: where SMS go. Defaults to the driver SMS providers. */
  text?: (driverId: string, body: string, why: string) => Promise<boolean>;
};

async function record(d: Candidate, kind: 'silent' | 'visible' | 'sms' | 'shadow' | 'nudge' | 'shadow_nudge', now: Date): Promise<string | null> {
  const r = readinessOf(d.autoOnlineReadiness);
  try {
    const row = await prisma.driverWake.create({
      data: {
        driverId: d.id, userId: d.userId, kind, sentAt: now,
        platform: r?.platform ?? null, brand: r?.brand ?? null, osVersion: r?.osVersion ?? null, appVersion: r?.appVersion ?? null,
      },
      select: { id: true },
    });
    return row.id;
  } catch (error) {
    console.warn('[auto-online] could not record wake', { driverId: d.id, kind, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

async function publish(deps: AutoOnlineDeps, event: NotificationEvent, driverId: string): Promise<boolean> {
  if (!deps.publisher) return false;
  try {
    await deps.publisher.publishNotificationEvent(event);
    return true;
  } catch (error) {
    console.warn('[auto-online] push failed', { driverId, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/** One pass. Never throws for one driver's failure; returns the counts it logged. */
export async function runAutoOnlinePass(
  deps: AutoOnlineDeps,
  now: Date,
  mode: AutoOnlineMode = autoOnlineMode(),
  options: { hours?: WakeHours; maxWakes?: number } = {},
): Promise<PassResult> {
  const result: PassResult = { mode, woken: 0, visible: 0, sms: 0, nudged: 0, skipped: {}, answered: 0 };
  if (mode === 'off') return result;

  result.answered = await markAnswered(now);
  await prisma.driverWake.deleteMany({ where: { sentAt: { lt: new Date(now.getTime() - WAKE_KEEP_DAYS * DAY) } } });
  if (!inWakeHours(now, options.hours ?? wakeHours())) return result;

  const cap = options.maxWakes ?? maxWakes();
  const kind = mode === 'on' ? 'silent' : 'shadow';
  const due: Array<{ d: Candidate; history: WakeHistory; before: boolean; nudge: boolean }> = [];
  let cursor: string | undefined;
  for (;;) {
    const page: Candidate[] = await prisma.driver.findMany({
      where: { kycStatus: 'APPROVED', autoOnlineAt: { not: null } },
      select: {
        id: true, userId: true, status: true, kycStatus: true, lat: true, lng: true, lastSeenAt: true, autoOnlineAt: true,
        autoOnlineOffByDriverAt: true, autoOnlinePausedUntil: true, autoOnlineReadiness: true,
      },
      orderBy: { id: 'asc' },
      take: BATCH,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (page.length === 0) break;
    cursor = page[page.length - 1]!.id;
    // Heartbeats land in Redis; the row is only flushed every 2 minutes, so "seen in 90 s" must read Redis.
    await driverPresence.overlayMany(page).catch(() => page);

    const userIds = page.map((d) => d.userId);
    const [devices, history, before] = await Promise.all([
      prisma.notificationDevice.groupBy({ by: ['userId'], where: { userId: { in: userIds }, enabled: true }, _count: { _all: true } }),
      histories(page.map((d) => d.id), kind, now),
      previouslyOnlineForDrivers(page),
    ]);
    const withDevice = new Set(devices.map((x) => x.userId));
    for (const d of page) {
      const h = history.get(d.id)!;
      const decision = wakeDecision(d, { hasDevice: withDevice.has(d.userId), history: h }, now);
      if (decision === 'wake' || decision === 'nudge') due.push({ d, history: h, before: before.get(d.id) ?? false, nudge: decision === 'nudge' });
      else result.skipped[decision] = (result.skipped[decision] ?? 0) + 1;
    }
    if (page.length < BATCH) break;
  }

  // Drivers who went online before fill the cap first; then the one seen most recently.
  due.sort((a, b) => Number(b.before) - Number(a.before) || (b.d.lastSeenAt?.getTime() ?? 0) - (a.d.lastSeenAt?.getTime() ?? 0));
  if (due.length > cap) result.skipped['cap'] = due.length - cap;
  const text = deps.text ?? textDriver;

  for (const { d, history, nudge } of due.slice(0, cap)) {
    if (nudge) {
      if (mode === 'shadow') {
        if (await record(d, 'shadow_nudge', now)) result.nudged += 1; // would send; logged only
        continue;
      }
      // Recorded first, as the wakes: a crash mid-send never sends twice inside the 2 hours.
      if (await record(d, 'nudge', now)) {
        const ok = await publish(deps, {
          eventType: 'PUSH_SEND', notificationId: randomUUID(), userId: d.userId,
          title: NUDGE_PUSH.title, body: NUDGE_PUSH.body,
          data: { type: 'auto_online', open: 'driver_home' }, priority: 'high', timestamp: now.toISOString(),
        }, d.id);
        if (ok) result.nudged += 1;
      }
      continue;
    }
    const fallback = history.unanswered >= UNANSWERED_BEFORE_FALLBACK;
    if (mode === 'shadow') {
      if (await record(d, 'shadow', now)) result.woken += 1;
      if (fallback && !history.visibleToday) result.visible += 1; // would send; logged only
      if (fallback && !history.smsToday) result.sms += 1;
      continue;
    }

    const timestamp = now.toISOString();
    // Recorded first, so a crash mid-send never wakes twice inside the spacing.
    if (await record(d, 'silent', now)) {
      const ok = await publish(deps, {
        eventType: 'PUSH_SEND', notificationId: randomUUID(), userId: d.userId, title: '', body: '',
        data: { type: 'auto_online' }, priority: 'high', silent: true, timestamp,
      }, d.id);
      if (ok) result.woken += 1;
    }
    if (fallback && !history.visibleToday && (await record(d, 'visible', now))) {
      const ok = await publish(deps, {
        eventType: 'PUSH_SEND', notificationId: randomUUID(), userId: d.userId,
        title: FALLBACK_PUSH.title, body: FALLBACK_PUSH.body,
        data: { type: 'auto_online', open: 'driver_home' }, priority: 'high', timestamp,
      }, d.id);
      if (ok) result.visible += 1;
    }
    if (fallback && !history.smsToday) {
      const id = await record(d, 'sms', now);
      if (id) {
        if (await text(d.id, FALLBACK_SMS, 'auto_online')) result.sms += 1;
        // Not sent: the row goes, so the next pass tries again.
        else await prisma.driverWake.delete({ where: { id } }).catch(() => undefined);
      }
    }
  }

  if (result.woken || result.visible || result.sms || result.nudged || Object.keys(result.skipped).length) {
    console.info(`[auto-online] ${mode === 'shadow' ? 'shadow (nothing sent)' : 'pass'}`, {
      woken: result.woken, visible: result.visible, sms: result.sms, nudged: result.nudged, answered: result.answered, skipped: result.skipped,
    });
  }
  return result;
}

/** Every 5 minutes, on the one process that runs jobs. AUTO_ONLINE=off: nothing at all. */
export function startAutoOnlineJob(deps: AutoOnlineDeps, shouldRun: () => Promise<boolean>, everyMs = 5 * MIN): () => void {
  let running = false;
  const pass = () => {
    void (async () => {
      if (running || autoOnlineMode() === 'off') return;
      if (!(await shouldRun().catch(() => false))) return;
      running = true;
      try {
        const now = new Date();
        await runAutoOnlinePass(deps, now);
        // 08:00 Lagos: the Always online invites (step 6).
        await runInvitePass(deps, now);
      } catch (error) {
        console.warn('[auto-online] pass failed', { error: error instanceof Error ? error.message : String(error) });
      } finally {
        running = false;
      }
    })();
  };
  const timer = setInterval(pass, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
