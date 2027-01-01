import { randomUUID } from 'node:crypto';
import { prisma } from '@wheleers/db';
import type { NotificationEvent } from '@wheleers/kafka-schemas';
import { autoOnlineMode, type AutoOnlineMode } from './auto-online-mode';
import { previouslyOnlineForDrivers } from './driver-online-history';
import { lagosDayStart, lagosHour, maxWakes } from './auto-online-job';

/**
 * The Always online notifications (plan 2027-01-01-always-online-drivers, step 6). Only while AUTO_ONLINE=on.
 *  - The first time a driver says Yes: a push and an in-app note saying what it does and that it can be turned off.
 *  - An approved driver who has not said Yes: an invite at approval, then one at 08:00 Lagos each day for 3 days,
 *    then weekly. Drivers who went online before get "tap Yes once" and go first. Only phones whose app has the
 *    Always online screen (it reports readiness) are invited: on an older app the tap would lead nowhere.
 * Each send is recorded in LifecycleMessage first (keys below), so a crash never sends one twice.
 */

export const ON_KEY = 'auto_online_on';
export const INVITE_KEY = 'auto_online_invite';
export const INVITE_HOUR = 8;
const DAY = 24 * 60 * 60_000;

export const ON_MESSAGE = { title: 'Always online is on', body: 'We put you online when riders near you are searching. Turn it off anytime in Settings.' };
export const INVITE_MESSAGE = { title: 'Turn on Always online', body: 'Turn on Always online so riders can find you.' };
export const INVITE_BEFORE_MESSAGE = { title: 'Turn on Always online', body: 'Turn on Always online so riders can find you — tap Yes once.' };

export type NotifyDeps = { publisher?: { publishNotificationEvent(event: NotificationEvent): Promise<void> } };

async function send(deps: NotifyDeps, userId: string, key: string, text: { title: string; body: string }, inApp: boolean, now: Date): Promise<boolean> {
  if (!deps.publisher) return false;
  try {
    await prisma.lifecycleMessage.create({ data: { userId, key, sentAt: now } });
  } catch (error) {
    console.warn('[auto-online] could not record message', { key, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
  const timestamp = now.toISOString();
  const events: NotificationEvent[] = [
    { eventType: 'PUSH_SEND', notificationId: randomUUID(), userId, title: text.title, body: text.body, data: { type: 'auto_online', open: 'always_online' }, priority: 'normal', timestamp },
  ];
  if (inApp) events.push({ eventType: 'IN_APP_SEND', notificationId: randomUUID(), userId, title: text.title, body: text.body, category: 'system', read: false, timestamp });
  for (const event of events) {
    await deps.publisher.publishNotificationEvent(event).catch((error) =>
      console.warn('[auto-online] notification failed', { key, eventType: event.eventType, error: error instanceof Error ? error.message : String(error) }));
  }
  return true;
}

/** The driver just said Yes. Told once ever (turning it off and on again is not news). Never throws. */
export async function notifyAlwaysOnlineOn(deps: NotifyDeps, userId: string, now = new Date(), mode: AutoOnlineMode = autoOnlineMode()): Promise<boolean> {
  try {
    if (mode !== 'on') return false;
    if (await prisma.lifecycleMessage.findFirst({ where: { userId, key: ON_KEY }, select: { id: true } })) return false;
    return await send(deps, userId, ON_KEY, ON_MESSAGE, true, now);
  } catch (error) {
    console.warn('[auto-online] on message failed', { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/** When an invite is due: the first at once; 3 on 3 different Lagos days; after that one a week. */
export function inviteDue(history: { count: number; last: Date | null }, now: Date): boolean {
  if (history.count === 0 || !history.last) return true;
  if (history.last >= lagosDayStart(now)) return false;
  if (history.count < 3) return true;
  return now.getTime() - history.last.getTime() >= 7 * DAY - 60 * 60_000; // an hour's slack so 08:00 each week still fits
}

type InviteDriver = { id: string; userId: string; kycStatus: string; status: string; lastSeenAt: Date | null; autoOnlineAt: Date | null; autoOnlineReadiness: unknown };

async function inviteHistory(userIds: string[]): Promise<Map<string, { count: number; last: Date | null }>> {
  const rows = userIds.length === 0 ? [] : await prisma.lifecycleMessage.groupBy({
    by: ['userId'], where: { userId: { in: userIds }, key: INVITE_KEY }, _count: { _all: true }, _max: { sentAt: true },
  });
  return new Map(rows.map((r) => [r.userId, { count: r._count._all, last: r._max.sentAt ?? null }] as const));
}

async function hasDevice(userIds: string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const rows = await prisma.notificationDevice.groupBy({ by: ['userId'], where: { userId: { in: userIds }, enabled: true }, _count: { _all: true } });
  return new Set(rows.map((r) => r.userId));
}

/** An admin just approved this driver: invite them if they have not said Yes. Never throws. */
export async function inviteOnApproval(deps: NotifyDeps, driverId: string, now = new Date(), mode: AutoOnlineMode = autoOnlineMode()): Promise<boolean> {
  try {
    if (mode !== 'on') return false;
    const d = await prisma.driver.findUnique({ where: { id: driverId }, select: { userId: true, kycStatus: true, autoOnlineAt: true, autoOnlineReadiness: true } });
    if (!d || d.kycStatus !== 'APPROVED' || d.autoOnlineAt || d.autoOnlineReadiness === null) return false;
    if (!(await hasDevice([d.userId])).has(d.userId)) return false;
    if (!inviteDue((await inviteHistory([d.userId])).get(d.userId) ?? { count: 0, last: null }, now)) return false;
    return await send(deps, d.userId, INVITE_KEY, INVITE_MESSAGE, false, now);
  } catch (error) {
    console.warn('[auto-online] approval invite failed', { driverId, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/**
 * The 08:00 Lagos invites. Runs on every job tick in that hour; the once-a-day rule keeps it to one each, and the
 * cap (AUTO_ONLINE_MAX_WAKES) spreads a long list over the hour's ticks. shadow: counts logged, nothing sent.
 */
export async function runInvitePass(deps: NotifyDeps, now: Date, mode: AutoOnlineMode = autoOnlineMode(), cap = maxWakes()): Promise<{ sent: number; due: number }> {
  if (mode === 'off' || lagosHour(now) !== INVITE_HOUR) return { sent: 0, due: 0 };
  const drivers: InviteDriver[] = await prisma.driver.findMany({
    where: { kycStatus: 'APPROVED', autoOnlineAt: null },
    select: { id: true, userId: true, kycStatus: true, status: true, lastSeenAt: true, autoOnlineAt: true, autoOnlineReadiness: true },
  });
  // Readiness is only reported by an app with the Always online screen (Json null filtered here, not in SQL).
  const withReadiness = drivers.filter((d) => d.autoOnlineReadiness !== null);
  const userIds = withReadiness.map((d) => d.userId);
  const [devices, history, before] = await Promise.all([hasDevice(userIds), inviteHistory(userIds), previouslyOnlineForDrivers(withReadiness)]);
  const due = withReadiness
    .filter((d) => devices.has(d.userId) && inviteDue(history.get(d.userId) ?? { count: 0, last: null }, now))
    .map((d) => ({ d, before: before.get(d.id) ?? false }))
    .sort((a, b) => Number(b.before) - Number(a.before));
  if (mode === 'shadow') {
    if (due.length) console.info('[auto-online] shadow: would invite', { due: due.length, wentOnlineBefore: due.filter((x) => x.before).length });
    return { sent: 0, due: due.length };
  }
  let sent = 0;
  for (const { d, before: wasOnline } of due.slice(0, cap)) {
    if (await send(deps, d.userId, INVITE_KEY, wasOnline ? INVITE_BEFORE_MESSAGE : INVITE_MESSAGE, false, now)) sent += 1;
  }
  if (sent) console.info('[auto-online] invites sent', { sent, due: due.length });
  return { sent, due: due.length };
}
