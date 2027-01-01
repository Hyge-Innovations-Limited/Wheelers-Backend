import { randomUUID } from 'node:crypto';
import { driverPresence, prisma } from '@wheleers/db';
import type { NotificationEvent } from '@wheleers/kafka-schemas';
import { autoOnlineMode } from './auto-online-mode';
import { driverGoOffline, type DriverEventPublisher } from './driver-online';
import type { RedisClient } from '../redis/client';

/**
 * "Online but not there" (plan 2027-01-01-always-online-drivers, step 5; accepted by Timi 1 Jan 2027).
 * An Always online driver who lets 5 requests in a row close with no answer is paused for 2 hours: taken off
 * requests (offline, reason inactivity, so it never counts as their own Go Offline), skipped by the wake job and
 * by app-open auto-online, and told why. A bid, a decline or their own Go online ends the run.
 *
 * A request counts as passed only when its bid window closed: one another driver took, or the rider cancelled,
 * before it closed went away by itself and is not counted. Requests for later, requests shown mid-trip and
 * requests a driver over the cash limit can only watch are not counted either.
 *
 * AUTO_ONLINE_PASS_PAUSE: how many in a row. Unset or 0 = off (Timi, 1 Jan 2027: no pause for now). Only while AUTO_ONLINE=on.
 */

export const PAUSE_MS = 2 * 60 * 60_000;
const KEEP_SECONDS = 6 * 60 * 60;
const shownKey = (driverId: string) => `autopause:shown:${driverId}`;
const passKey = (driverId: string) => `autopause:passes:${driverId}`;

export const PAUSED_PUSH = { title: 'We paused your requests', body: "Tap to go online when you're ready." };

export function passPauseLimit(env: Record<string, string | undefined> = process.env): number {
  const raw = (env['AUTO_ONLINE_PASS_PAUSE'] ?? '').trim();
  if (raw === '') return 0;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

type Send = (...args: string[]) => Promise<unknown>;
function sender(redis: RedisClient | undefined): Send | null {
  const s = (redis as { send?: Send } | undefined)?.send;
  return typeof s === 'function' ? s.bind(redis) : null;
}

/** The driver answered (bid, declined) or went online themselves: the run of passes starts again. */
export async function noteDriverThere(redis: RedisClient | undefined, driverId: string): Promise<void> {
  const send = sender(redis);
  if (!send) return;
  await send('DEL', shownKey(driverId), passKey(driverId)).catch(() => undefined);
}

export type OfferShown = {
  driverId: string;
  driverUserId: string;
  rideId: string;
  /** When its bids close (bidsCloseAt, else expiresAt). */
  closesAt?: string | null;
  watchOnly?: boolean;
  afterCurrentTrip?: boolean;
  scheduled?: boolean;
};

export type AutoPauseDeps = {
  redis?: RedisClient;
  publisher?: DriverEventPublisher & { publishNotificationEvent?(event: NotificationEvent): Promise<void> };
  /** Tells an open driver app (socket). */
  tell?: (userId: string, type: string, payload: Record<string, unknown>) => Promise<unknown> | unknown;
};

/**
 * Settle the requests this driver was shown whose window has closed: each one is claimed by exactly one process
 * (HDEL answers 1 once), then counted as a pass, as neutral, or as an answer that starts the run again.
 * Returns the run's length now.
 */
async function settleClosed(send: Send, driverId: string, now: Date): Promise<number> {
  const flat = await send('HGETALL', shownKey(driverId));
  const entries: Array<{ rideId: string; closesAt: number }> = [];
  if (Array.isArray(flat)) {
    for (let i = 0; i + 1 < flat.length; i += 2) {
      const closesAt = Number(flat[i + 1]);
      if (Number.isFinite(closesAt) && closesAt <= now.getTime()) entries.push({ rideId: String(flat[i]), closesAt });
    }
  }
  const mine: typeof entries = [];
  for (const e of entries) if (Number(await send('HDEL', shownKey(driverId), e.rideId)) === 1) mine.push(e);
  if (mine.length === 0) return Number((await send('GET', passKey(driverId))) ?? 0) || 0;

  const ids = mine.map((e) => e.rideId);
  const [rides, bids] = await Promise.all([
    prisma.ride.findMany({ where: { id: { in: ids } }, select: { id: true, matchedAt: true, cancelledAt: true } }),
    prisma.driverBid.findMany({ where: { driverId, rideId: { in: ids } }, select: { rideId: true } }),
  ]);
  const ride = new Map(rides.map((r) => [r.id, r] as const));
  const bid = new Set(bids.map((b) => b.rideId));
  mine.sort((a, b) => a.closesAt - b.closesAt);
  let answered = false;
  let passes = 0;
  for (const e of mine) {
    if (bid.has(e.rideId)) { answered = true; passes = 0; continue; }
    const r = ride.get(e.rideId);
    if (!r) continue;
    const goneFirst = (at: Date | null) => at !== null && at.getTime() < e.closesAt;
    if (goneFirst(r.matchedAt) || goneFirst(r.cancelledAt)) continue;
    passes += 1;
  }
  if (answered) {
    await send('SET', passKey(driverId), String(passes), 'EX', String(KEEP_SECONDS));
    return passes;
  }
  const total = Number(await send('INCRBY', passKey(driverId), String(passes))) || passes;
  await send('EXPIRE', passKey(driverId), String(KEEP_SECONDS));
  return total;
}

/** Pause one driver: recorded once (a second process finds it already paused), then offline, then told. */
async function pause(deps: AutoPauseDeps, offer: OfferShown, now: Date): Promise<boolean> {
  const until = new Date(now.getTime() + PAUSE_MS);
  const done = await prisma.driver.updateMany({
    where: { id: offer.driverId, OR: [{ autoOnlinePausedUntil: null }, { autoOnlinePausedUntil: { lte: now } }] },
    data: { autoOnlinePausedUntil: until },
  });
  await noteDriverThere(deps.redis, offer.driverId);
  if (done.count !== 1) return false;

  await driverGoOffline({ driverId: offer.driverId, rawReason: 'inactivity', publisher: deps.publisher, redis: deps.redis, now })
    .catch((error) => console.warn('[auto-pause] offline failed', { driverId: offer.driverId, error: error instanceof Error ? error.message : String(error) }));
  await driverPresence.remove(offer.driverId).catch(() => undefined);
  await Promise.resolve(deps.tell?.(offer.driverUserId, 'driver:auto_paused', { pausedUntil: until.toISOString() })).catch(() => undefined);
  if (deps.publisher?.publishNotificationEvent) {
    await deps.publisher.publishNotificationEvent({
      eventType: 'PUSH_SEND', notificationId: randomUUID(), userId: offer.driverUserId,
      title: PAUSED_PUSH.title, body: PAUSED_PUSH.body,
      data: { type: 'auto_online', open: 'driver_home', pausedUntil: until.toISOString() }, priority: 'high', timestamp: now.toISOString(),
    }).catch((error) => console.warn('[auto-pause] push failed', { driverId: offer.driverId, error: error instanceof Error ? error.message : String(error) }));
  }
  console.info('[auto-pause] paused', { driverId: offer.driverId, until: until.toISOString() });
  return true;
}

/**
 * A request reached a driver. Settles the ones that closed first: when that makes the run long enough, the driver
 * is paused and this request is not shown (returns paused: true). Never throws.
 */
export async function noteOfferShown(deps: AutoPauseDeps, offer: OfferShown, now = new Date()): Promise<{ paused: boolean }> {
  try {
    if (autoOnlineMode() !== 'on') return { paused: false };
    const limit = passPauseLimit();
    if (limit === 0 || offer.watchOnly || offer.afterCurrentTrip || offer.scheduled) return { paused: false };
    const send = sender(deps.redis);
    if (!send) return { paused: false };
    const driver = await prisma.driver.findUnique({ where: { id: offer.driverId }, select: { autoOnlineAt: true } });
    if (!driver?.autoOnlineAt) return { paused: false };

    const passes = await settleClosed(send, offer.driverId, now);
    if (passes >= limit) {
      // Paused here or by another process a moment ago: either way this request is not shown.
      await pause(deps, offer, now);
      return { paused: true };
    }

    const closesAt = Date.parse(offer.closesAt ?? '');
    if (Number.isFinite(closesAt)) {
      await send('HSET', shownKey(offer.driverId), offer.rideId, String(closesAt));
      await send('EXPIRE', shownKey(offer.driverId), String(KEEP_SECONDS));
    }
    return { paused: false };
  } catch (error) {
    console.warn('[auto-pause] could not note the request', { driverId: offer.driverId, error: error instanceof Error ? error.message : String(error) });
    return { paused: false };
  }
}
