import { randomUUID } from 'node:crypto';
import { prisma } from '@wheleers/db';
import type { NotificationEvent } from '@wheleers/kafka-schemas';
import { LIFECYCLE_MESSAGES, type LifecycleKey } from './messages';
import { driverMessageDue, riderMessageDue, type DriverFacts, type RiderFacts, type Sent } from './rules';
import { previouslyOnlineForDrivers } from '../drivers/driver-online-history';

/**
 * Mr James's in-app messages, sent by one process every 5 minutes (Timi, 26 Dec 2026: "do mr james msg").
 * Each goes as a push and into the app's notifications, and is recorded in LifecycleMessage.
 *
 * LIFECYCLE_MESSAGES: off (default), preview (work out who is due and log the counts, send nothing), on.
 * Only people with the app (a notification token) are looked at: a WhatsApp-only rider has nowhere to see them.
 */
export type LifecycleMode = 'off' | 'preview' | 'on';

export function lifecycleMode(env: Record<string, string | undefined> = process.env): LifecycleMode {
  const raw = (env['LIFECYCLE_MESSAGES'] ?? '').trim().toLowerCase();
  return raw === 'on' || raw === 'preview' ? raw : 'off';
}

export type LifecycleDeps = {
  publisher?: { publishNotificationEvent(event: NotificationEvent): Promise<void> };
};

const D = 24 * 60 * 60_000;

export type Due = { userId: string; key: LifecycleKey };

/** Who is due what now. Reads only. */
export async function lifecycleDue(now: Date): Promise<Due[]> {
  const devices = await prisma.notificationDevice.groupBy({
    by: ['userId'],
    where: { enabled: true },
    _min: { createdAt: true },
  });
  if (devices.length === 0) return [];
  const appSince = new Map(devices.map((d) => [d.userId, d._min.createdAt ?? now] as const));
  const userIds = [...appSince.keys()];

  const sentRows = await prisma.lifecycleMessage.findMany({
    where: { userId: { in: userIds } },
    select: { userId: true, key: true, sentAt: true },
  });
  const sentBy = new Map<string, Sent>();
  for (const row of sentRows) {
    const sent = sentBy.get(row.userId) ?? { last: {}, lastAny: null };
    const key = row.key as LifecycleKey;
    if (!sent.last[key] || sent.last[key]! < row.sentAt) sent.last[key] = row.sentAt;
    if (!sent.lastAny || sent.lastAny < row.sentAt) sent.lastAny = row.sentAt;
    sentBy.set(row.userId, sent);
  }
  const sentFor = (userId: string): Sent => sentBy.get(userId) ?? { last: {}, lastAny: null };

  const drivers = await prisma.driver.findMany({
    where: { userId: { in: userIds } },
    select: {
      id: true, userId: true, status: true, kycStatus: true, lastSeenAt: true,
      kycSubmission: { select: { status: true, reviewedAt: true } },
    },
  });
  const driverUserIds = new Set(drivers.map((d) => d.userId));
  const due: Due[] = [];

  // Drivers: approved ones only.
  const approved = drivers.filter((d) => d.kycStatus === 'APPROVED');
  if (approved.length > 0) {
    const ids = approved.map((d) => d.id);
    const since15 = new Date(now.getTime() - 15 * D);
    const [shiftCounts, lastShifts, recentShifts, allShifts, tripStats, recentTrips, onlineHistory] = await Promise.all([
      prisma.driverShift.groupBy({ by: ['driverId'], where: { driverId: { in: ids } }, _count: { _all: true } }),
      prisma.driverShift.groupBy({ by: ['driverId'], where: { driverId: { in: ids } }, _max: { startedAt: true, endedAt: true } }),
      prisma.driverShift.findMany({ where: { driverId: { in: ids }, OR: [{ endedAt: null }, { endedAt: { gte: since15 } }] }, select: { driverId: true, startedAt: true, endedAt: true } }),
      prisma.driverShift.findMany({ where: { driverId: { in: ids } }, select: { driverId: true, startedAt: true, endedAt: true } }),
      prisma.ride.groupBy({ by: ['driverId'], where: { driverId: { in: ids }, status: 'COMPLETED' }, _count: { _all: true }, _min: { completedAt: true }, _max: { completedAt: true } }),
      prisma.ride.findMany({ where: { driverId: { in: ids }, status: 'COMPLETED', completedAt: { gte: since15 } }, select: { driverId: true, completedAt: true } }),
      previouslyOnlineForDrivers(approved),
    ]);
    const count = new Map(shiftCounts.map((s) => [s.driverId, s._count._all] as const));
    const last = new Map(lastShifts.map((s) => [s.driverId, s._max] as const));
    const hoursEver = new Map<string, number>();
    for (const s of allShifts) hoursEver.set(s.driverId, (hoursEver.get(s.driverId) ?? 0) + ((s.endedAt ?? now).getTime() - s.startedAt.getTime()) / 3_600_000);
    const trips = new Map(tripStats.map((t) => [t.driverId ?? '', t] as const));
    for (const d of approved) {
      const stat = trips.get(d.id);
      const shifts = count.get(d.id) ?? 0;
      const lastShift = last.get(d.id);
      const shiftOpen = recentShifts.some((s) => s.driverId === d.id && s.endedAt === null);
      // Shared rule with the Always online API and wake job (shifts, lastSeenAt, any ride, online point, online now).
      const beenOnline = onlineHistory.get(d.id) ?? false;
      const lastOnlineAt = shiftOpen ? now : (lastShift?.endedAt ?? lastShift?.startedAt ?? d.lastSeenAt ?? null);
      const facts: DriverFacts = {
        userId: d.userId,
        online: d.status !== 'OFFLINE' || shiftOpen,
        approvedAt: d.kycSubmission?.status === 'APPROVED' ? d.kycSubmission.reviewedAt ?? null : null,
        shiftsEver: beenOnline ? Math.max(shifts, 1) : 0,
        lastOnlineAt,
        recentShifts: recentShifts.filter((s) => s.driverId === d.id),
        onlineHoursEver: hoursEver.get(d.id) ?? 0,
        completedTrips: stat?._count._all ?? 0,
        firstCompletedAt: stat?._min.completedAt ?? null,
        lastCompletedAt: stat?._max.completedAt ?? null,
        recentCompletedAt: recentTrips.filter((t) => t.driverId === d.id && t.completedAt).map((t) => t.completedAt!),
      };
      const key = driverMessageDue(facts, sentFor(d.userId), now);
      if (key) due.push({ userId: d.userId, key });
    }
  }

  // Riders: everyone else with the app.
  const riderIds = userIds.filter((id) => !driverUserIds.has(id));
  if (riderIds.length > 0) {
    const [users, rideStats, completedStats, firstRides, estimates] = await Promise.all([
      prisma.user.findMany({ where: { id: { in: riderIds } }, select: { id: true, createdAt: true } }),
      prisma.ride.groupBy({ by: ['riderId'], where: { riderId: { in: riderIds } }, _count: { _all: true }, _max: { createdAt: true } }),
      prisma.ride.groupBy({ by: ['riderId'], where: { riderId: { in: riderIds }, status: 'COMPLETED' }, _count: { _all: true }, _min: { completedAt: true }, _max: { completedAt: true } }),
      prisma.ride.findMany({ where: { riderId: { in: riderIds }, createdAt: { gte: new Date(now.getTime() - 60 * 60_000) } }, select: { riderId: true, createdAt: true, channel: true, status: true } }),
      prisma.userActivityEvent.groupBy({ by: ['userId'], where: { userId: { in: riderIds }, eventType: 'ride_estimate_requested', occurredAt: { gte: new Date(now.getTime() - 2 * 60 * 60_000) } }, _max: { occurredAt: true } }),
    ]);
    const rides = new Map(rideStats.map((r) => [r.riderId, r] as const));
    const done = new Map(completedStats.map((r) => [r.riderId, r] as const));
    const estimateAt = new Map(estimates.map((e) => [e.userId, e._max.occurredAt] as const));
    for (const u of users) {
      const r = rides.get(u.id);
      const c = done.get(u.id);
      const ridesEver = r?._count._all ?? 0;
      // The first ride is only needed while it is new (the first booking message); an older one is just "a ride".
      const recent = firstRides.filter((x) => x.riderId === u.id).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
      const facts: RiderFacts = {
        userId: u.id,
        signedUpAt: u.createdAt,
        appSince: appSince.get(u.id) ?? now,
        ridesEver,
        firstRide: ridesEver === 1 && recent ? { createdAt: recent.createdAt, channel: recent.channel, status: recent.status } : null,
        lastRideCreatedAt: r?._max.createdAt ?? null,
        completedRides: c?._count._all ?? 0,
        firstCompletedAt: c?._min.completedAt ?? null,
        lastCompletedAt: c?._max.completedAt ?? null,
        lastEstimateAt: estimateAt.get(u.id) ?? null,
      };
      const key = riderMessageDue(facts, sentFor(u.id), now);
      if (key) due.push({ userId: u.id, key });
    }
  }
  return due;
}

/** Sends one: recorded first, so a crash never sends it twice. Never throws. */
async function send(deps: LifecycleDeps, item: Due): Promise<boolean> {
  if (!deps.publisher) return false;
  const text = LIFECYCLE_MESSAGES[item.key];
  try {
    await prisma.lifecycleMessage.create({ data: { userId: item.userId, key: item.key } });
  } catch (error) {
    console.warn('[lifecycle] could not record', { key: item.key, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
  const timestamp = new Date().toISOString();
  const events: NotificationEvent[] = [
    { eventType: 'PUSH_SEND', notificationId: randomUUID(), userId: item.userId, title: text.title, body: text.body, data: { type: 'lifecycle', key: item.key, open: text.open }, priority: 'normal', timestamp },
    { eventType: 'IN_APP_SEND', notificationId: randomUUID(), userId: item.userId, title: text.title, body: text.body, category: 'system', read: false, timestamp },
  ];
  for (const event of events) {
    await deps.publisher.publishNotificationEvent(event).catch((error) =>
      console.warn('[lifecycle] notification failed', { key: item.key, eventType: event.eventType, error: error instanceof Error ? error.message : String(error) }));
  }
  return true;
}

/** Counts by message, for the logs and the preview. */
export function countByKey(due: Due[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const d of due) out[d.key] = (out[d.key] ?? 0) + 1;
  return out;
}

/** One pass: in preview, log who is due; on, send. Returns how many went. */
export async function runLifecyclePass(deps: LifecycleDeps, now: Date, mode: LifecycleMode = lifecycleMode()): Promise<number> {
  if (mode === 'off') return 0;
  const due = await lifecycleDue(now);
  if (mode === 'preview') {
    if (due.length > 0) console.info('[lifecycle] preview: would send', countByKey(due));
    return 0;
  }
  let sent = 0;
  for (const item of due) if (await send(deps, item)) sent += 1;
  if (sent > 0) console.info('[lifecycle] sent', countByKey(due));
  return sent;
}

/** Every 5 minutes, on the one process that runs jobs. */
export function startLifecycleJob(deps: LifecycleDeps, shouldRun: () => Promise<boolean>, everyMs = 5 * 60_000): () => void {
  const pass = () => {
    void (async () => {
      if (lifecycleMode() === 'off') return;
      if (!(await shouldRun().catch(() => false))) return;
      await runLifecyclePass(deps, new Date()).catch((error) =>
        console.warn('[lifecycle] pass failed', { error: error instanceof Error ? error.message : String(error) }));
    })();
  };
  const first = setTimeout(pass, 3 * 60_000);
  const timer = setInterval(pass, everyMs);
  first.unref?.(); timer.unref?.();
  return () => { clearTimeout(first); clearInterval(timer); };
}
