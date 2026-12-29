import { randomUUID } from 'node:crypto';
import IORedis from 'ioredis';
import { ScheduledRideStatus, driverClient, rideClient, scheduledRideClient } from '@wheleers/db';
import { TOPICS } from '@wheleers/kafka-schemas';
import {
  calculateSuggestedFare,
  dueReminderStep,
  driverOnlyReminder,
  SCHEDULED_REMINDER_STEPS,
  dueDayReminder,
  lagosTime,
  readTripDetails,
  SCHEDULED_BUSY_GIVE_UP_MS,
  SCHEDULED_CANCEL_REASONS,
  SCHEDULED_GO_LIVE_MS,
  scheduledStartMs,
  type RideEnv,
} from '@wheleers/config';
import type { RideRequestedEvent } from '@wheleers/kafka-schemas';
import type { RideEventsProducer } from '../producers/ride-events.producer';
import {
  createDispatcherQueue,
  createDispatcherWorker,
  SCHEDULED_RIDE_QUEUE,
  type ScheduledRideJobData,
} from '../queue/dispatcher.queue';

export type ScheduledRideDispatcher = {
  shutdown(): Promise<void>;
};

/** What a dispatch needs besides the ride: Kafka, and Redis (the gateway's keys, read only, and the hold's once-mark). */
type DispatchContext = {
  rideEventsProducer: RideEventsProducer;
  redis: Pick<IORedis, 'get' | 'set' | 'ttl' | 'del'>;
};

/** Meta's customer-service window: plain messages reach a rider this long after their last message to us. */
const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;
/**
 * A WhatsApp ride for later that still has not started this long after its
 * pickup time (it waited for a busy rider, or its start kept failing) is given
 * up on: a ride hours late is no use to anyone.
 */
export const SCHEDULED_GIVE_UP_AFTER_MS = 60 * 60 * 1000;

/**
 * Gives up on a WhatsApp ride for later: the rider is told once (the gateway:
 * in the chat when it can reach them, else on the ride page's Home and the app),
 * then it is cancelled and any cashback on it goes back. The notice goes out
 * first: when it cannot be sent, the ride is put back and the next scan tries
 * again, so it is never cancelled unsaid.
 */
async function giveUp(
  claimed: NonNullable<Awaited<ReturnType<typeof scheduledRideClient.claimForDispatch>>>,
  ctx: DispatchContext,
  reason: 'window_closed' | 'waited_too_long',
): Promise<void> {
  const onceKey = `scheduled-ride:${claimed.id}:gave-up-told`;
  const first = await ctx.redis.set(onceKey, '1', 'EX', 3 * 24 * 60 * 60, 'NX').then((ok) => ok === 'OK').catch(() => true);
  if (first) {
    try {
      await ctx.rideEventsProducer.scheduledRideGaveUp({
        eventType: 'SCHEDULED_RIDE_GAVE_UP',
        rideId: claimed.id,
        riderId: claimed.riderId,
        scheduledFor: claimed.scheduledFor.toISOString(),
        pickupAddress: claimed.pickupAddress,
        reason,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      await ctx.redis.del(onceKey).catch(() => undefined);
      await scheduledRideClient.releaseClaim(claimed.id).catch(() => undefined);
      console.warn('[ride-service:dispatcher] give-up notice not published, tried again next scan', { scheduledRideId: claimed.id, error: error instanceof Error ? error.message : String(error) });
      return;
    }
  }
  await scheduledRideClient.cancel(claimed.id, claimed.riderId, reason === 'window_closed' ? 'whatsapp_window_closed' : 'waited_too_long');
  console.info('[ride-service:dispatcher] ride for later given up', { scheduledRideId: claimed.id, reason });
}

/**
 * Can a WhatsApp ride for later start now? Its start message must reach the
 * rider: inside their 24 h window (the gateway keeps their last message's time),
 * or as the approved template when one is set (WHATSAPP_SCHEDULED_TEMPLATE).
 * Before the gateway kept that time, the phone lookup it renews on every message
 * (24 h) says the same.
 */
async function whatsappStartCanReachRider(redis: DispatchContext['redis'], riderId: string): Promise<boolean> {
  if (process.env['WHATSAPP_SCHEDULED_TEMPLATE']?.trim()) return true;
  const lastIn = await redis.get(`whatsapp:user:${riderId}:last_in`).catch(() => null);
  const at = lastIn ? Date.parse(lastIn) : NaN;
  if (Number.isFinite(at)) return Date.now() < at + WHATSAPP_WINDOW_MS;
  const ttl = await redis.ttl(`whatsapp:phone_by_user:${riderId}`).catch(() => -2);
  return ttl > 0;
}

/**
 * A WhatsApp ride for later due while its rider is busy (searching, a driver
 * being confirmed, on a trip) waits: back to SCHEDULED, tried again by the next
 * scan, and the rider is told once. Their current search is never replaced.
 * True when it was held.
 */
async function holdWhileBusy(
  claimed: NonNullable<Awaited<ReturnType<typeof scheduledRideClient.claimForDispatch>>>,
  ctx: DispatchContext,
): Promise<boolean> {
  const busy = await rideClient.findOtherLiveRide(claimed.riderId).catch(() => null);
  if (!busy) return false;
  await scheduledRideClient.releaseClaim(claimed.id);
  // Once per ride for later, however many scans find it still waiting.
  const onceKey = `scheduled-ride:${claimed.id}:held-told`;
  const first = await ctx.redis.set(onceKey, '1', 'EX', 3 * 24 * 60 * 60, 'NX').then((ok) => ok === 'OK').catch(() => false);
  if (first) {
    await ctx.rideEventsProducer.scheduledRideHeld({
      eventType: 'SCHEDULED_RIDE_HELD',
      rideId: claimed.id,
      riderId: claimed.riderId,
      scheduledFor: claimed.scheduledFor.toISOString(),
      pickupAddress: claimed.pickupAddress,
      timestamp: new Date().toISOString(),
    }).catch(async (error) => {
      // Not said: the next scan says it.
      await ctx.redis.del(onceKey).catch(() => undefined);
      console.warn('[ride-service:dispatcher] held notice not published', { scheduledRideId: claimed.id, error: error instanceof Error ? error.message : String(error) });
    });
  }
  console.info('[ride-service:dispatcher] rider busy, ride for later waits', { scheduledRideId: claimed.id, busyWith: busy.id });
  return true;
}

/**
 * Starts the BullMQ-backed scheduled ride dispatcher.
 *
 * Architecture:
 *   - DB is the single source of truth (ScheduledRide.status state machine).
 *   - BullMQ fires a job at ~leadTime before the ride — it is a hint, not a guarantee.
 *   - doDispatch writes the RIDE_REQUESTED event to the outbox table in the same
 *     DB transaction that marks the ride DISPATCHED. The outbox publisher delivers
 *     it to Kafka independently.
 *   - A recovery scanner runs every `fallbackIntervalMs` to catch rides whose
 *     BullMQ job was lost (Redis restart, worker downtime, etc.).
 *   - Stuck DISPATCHING rides (worker crash mid-flight) are reset to SCHEDULED
 *     by the scanner so they can be re-dispatched.
 */
export function startScheduledRideDispatcher(params: {
  rideEnv: RideEnv;
  rideEventsProducer: RideEventsProducer;
  redisUrl: string;
}): ScheduledRideDispatcher {
  const leadTimeMs =
    Number(params.rideEnv.SCHEDULED_RIDE_DISPATCH_LEAD_TIME_S) * 1_000;

  // Recovery scanner runs every 2× the lead time — well within acceptable drift.
  const fallbackIntervalMs =
    Number(params.rideEnv.SCHEDULED_RIDE_DISPATCH_INTERVAL_S) * 1_000 * 2;

  const { queue, connection: queueConn } = createDispatcherQueue(params.redisUrl);
  const ctx: DispatchContext = { rideEventsProducer: params.rideEventsProducer, redis: queueConn };
  const { worker, connection: workerConn } = createDispatcherWorker(
    params.redisUrl,
    async (job) => {
      await dispatchSingleRide(job.data.scheduledRideId, ctx);
    },
  );

  // Recovery + stuck-ride scanner.
  const fallbackTimer = setInterval(() => {
    void runRecoveryScanner(ctx, leadTimeMs).catch((err) =>
      console.warn('[ride-service:dispatcher] recovery scanner error:', err),
    );
  }, fallbackIntervalMs);
  fallbackTimer.unref();

  // Booked rides for later (Timi, 23 Dec 2026): going live 15 min before, and the reminders to both. Every 30 s:
  // a reminder lands within half a minute of its step.
  const bookedTimer = setInterval(() => {
    void runBookedTick(ctx.rideEventsProducer).catch((err) =>
      console.warn('[ride-service:dispatcher] booked rides tick error:', err),
    );
  }, 30_000);
  bookedTimer.unref();

  console.log(
    `[ride-service:dispatcher] started — queue=${SCHEDULED_RIDE_QUEUE}, ` +
      `leadTimeMs=${leadTimeMs}, fallbackEvery=${fallbackIntervalMs}ms`,
  );

  return {
    async shutdown() {
      clearInterval(fallbackTimer);
      clearInterval(bookedTimer);
      await worker.close();
      await queue.close();
      await workerConn.quit();
      await queueConn.quit();
    },
  };
}

// ─── Recovery scanner ─────────────────────────────────────────────────────────

/**
 * 1. Release rides that have been stuck in DISPATCHING for > 60 s (worker crash).
 * 2. Expire rides that were never dispatched and are now > 24 h past scheduledFor.
 * 3. Dispatch any rides that are due but still SCHEDULED (BullMQ job was lost).
 */
async function runRecoveryScanner(
  ctx: DispatchContext,
  leadTimeMs: number,
): Promise<void> {
  // Step 1 — release stuck DISPATCHING rides.
  await scheduledRideClient.releaseStuckDispatching(60_000);

  // Step 2 — expire very old SCHEDULED rides.
  await scheduledRideClient.expireMissed(
    new Date(Date.now() - 24 * 60 * 60 * 1_000),
  );

  // Step 3 — dispatch due-but-missed rides (BullMQ job was lost), and the ones
  // waiting for their rider to be free (they stay SCHEDULED, so they are here too).
  const dispatchBefore = new Date(Date.now() + leadTimeMs);
  // (Booked ahead, a ride's own dispatchAt says when: at once, or 15 min before after an early search nobody took.)
  const dueRides = await scheduledRideClient.findDueForDispatch(dispatchBefore, 50, new Date());

  for (const ride of dueRides) {
    await dispatchSingleRide(ride.id, ctx);
  }
}

// ─── Core dispatch logic ──────────────────────────────────────────────────────

/**
 * Claims a single scheduled ride and writes the outbox event.
 *
 * Idempotent: if the ride is already DISPATCHED (e.g. scanner + BullMQ race),
 * claimForDispatch returns null and we exit immediately.
 */
export async function dispatchSingleRide(
  scheduledRideId: string,
  ctx: DispatchContext,
): Promise<void> {
  // Atomic claim: SCHEDULED → DISPATCHING (only one worker wins).
  const claimed = await scheduledRideClient.claimForDispatch(scheduledRideId);
  if (!claimed || claimed.status !== ScheduledRideStatus.DISPATCHING) {
    // Already dispatched, cancelled, or expired.
    return;
  }

  if (claimed.channel === 'WHATSAPP') {
    // An hour past its time and still not started (it waited, or its start kept failing): given up.
    if (Date.now() > claimed.scheduledFor.getTime() + SCHEDULED_GIVE_UP_AFTER_MS) {
      await giveUp(claimed, ctx, 'waited_too_long');
      return;
    }
    // Busy now: it waits for them (never replacing what they are doing).
    if (await holdWhileBusy(claimed, ctx)) return;
    // Its start must reach them in the chat: outside their 24 h window, with no
    // approved template to say it, it does not start (drivers are not called to nobody).
    if (!(await whatsappStartCanReachRider(ctx.redis, claimed.riderId))) {
      await giveUp(claimed, ctx, 'window_closed');
      return;
    }
  }

  await doDispatch(claimed, ctx.rideEventsProducer);
}

async function doDispatch(
  claimed: NonNullable<Awaited<ReturnType<typeof scheduledRideClient.claimForDispatch>>>,
  rideEventsProducer: RideEventsProducer,
): Promise<void> {
  // Use a stable rideId: if this is a retry (previous run crashed before commit),
  // requestedRideId would still be null here because markDispatchedWithOutbox
  // never completed. Generate a fresh one.
  const rideId = randomUUID();
  const stops = scheduledRideClient.parseStops(claimed.stops);

  const fareEstimateNgn = Number(claimed.fareEstimateNgn ?? 0);
  const pricing = calculateSuggestedFare(claimed.plannedDistanceKm ?? 0, {
    durationSeconds: claimed.plannedDurationSeconds ?? undefined,
    origin: { lat: claimed.pickupLat, lng: claimed.pickupLng },
    destination: { lat: claimed.destLat, lng: claimed.destLng },
  });

  const event: RideRequestedEvent = {
    eventType: 'RIDE_REQUESTED',
    rideId,
    riderId: claimed.riderId,
    pickup: {
      lat: claimed.pickupLat,
      lng: claimed.pickupLng,
      address: claimed.pickupAddress,
    },
    destination: {
      lat: claimed.destLat,
      lng: claimed.destLng,
      address: claimed.destAddress,
    },
    stops,
    plannedDistanceKm: claimed.plannedDistanceKm ?? undefined,
    plannedDurationSeconds: claimed.plannedDurationSeconds ?? undefined,
    fareEstimateNgn: fareEstimateNgn || pricing.suggestedFareNgn,
    paymentMethod: 'WALLET',
    // The price shown when it was booked, unless today's minimum for the
    // trip is now above it: drivers are never offered less than the minimum.
    // The rider's own price when they set one (Timi, 25 Dec 2026), else the suggested one; never under the minimum.
    riderOfferNgn: Math.max(Number(claimed.riderOfferNgn ?? 0) || fareEstimateNgn || pricing.suggestedFareNgn, pricing.minOfferNgn),
    suggestedFareNgn: pricing.suggestedFareNgn,
    minOfferNgn: pricing.minOfferNgn,
    ratePerKmNgn: pricing.ratePerKmNgn,
    // Where it was booked: a ride for later from the WhatsApp ride page searches as a
    // WhatsApp search (offers on the page and in the chat); everything else is the app's.
    channel: claimed.channel === 'WHATSAPP' ? 'WHATSAPP' : 'APP',
    scheduled: true,
    scheduledFor: claimed.scheduledFor.toISOString(),
    ...(readTripDetails(claimed.tripDetails) ? { tripDetails: readTripDetails(claimed.tripDetails) } : {}),
    timestamp: new Date().toISOString(),
  };

  try {
    // ── Single atomic DB transaction ──────────────────────────────────────────
    // 1. ScheduledRide: DISPATCHING → DISPATCHED  (sets requestedRideId)
    // 2. OutboxEvent: insert RIDE_REQUESTED payload
    //
    // If this transaction fails, the ride stays DISPATCHING.
    // releaseStuckDispatching() will reset it to SCHEDULED within 60 s.
    await scheduledRideClient.markDispatchedWithOutbox({
      id: claimed.id,
      rideId,
      outbox: {
        topic: TOPICS.RIDE_EVENTS,
        key: rideId,
        payload: event,
      },
    });

    console.log(
      `[ride-service:dispatcher] dispatched ${claimed.id} → live ride ${rideId}`,
    );
  } catch (error) {
    // Transaction failed. Reset claim so the recovery scanner can retry.
    await scheduledRideClient.releaseClaim(claimed.id).catch((releaseErr) =>
      console.error(
        '[ride-service:dispatcher] releaseClaim failed after dispatch error:',
        releaseErr,
      ),
    );
    // Re-throw so BullMQ retries via its backoff config.
    throw error;
  }
}
// ─── Booked rides for later ───────────────────────────────────────────────────

/**
 * One pass over rides for later that have their driver (Timi, 23 Dec 2026).
 *   1. Go live: a BOOKED ride an hour or less before pickup (scheduledStartMs) becomes a normal match
 *      (RIDE_DRIVER_ASSIGNED: the driver's app opens the trip, the rider gets their code). Its driver offline: it
 *      waits for them until 15 min before (SCHEDULED_GO_LIVE_MS), then cancelled, money back. Still on another
 *      trip: it waits for them, until 10 min before, then the same.
 *   2. Reminders: the driver at 2 h and 90 min ("come online"), then both from an hour out every 10 min, then 5
 *      and 2 (SCHEDULED_REMINDER_STEPS), once a step. The day reminders (8 PM, 7 AM) go first in a pass, so a 7 AM
 *      reminder for a 9 AM pickup still reaches the rider when the driver's 2 h step falls on the same minute.
 * Every write is conditional (BOOKED, the step not yet sent), so two passes at once never say anything twice.
 */
export async function runBookedTick(rideEventsProducer: RideEventsProducer, now: Date = new Date()): Promise<void> {
  const due = await rideClient.findBookedDue(new Date(now.getTime() + scheduledStartMs()));
  for (const ride of due) {
    await goLive(ride, rideEventsProducer, now).catch((error) =>
      console.warn('[ride-service:dispatcher] booked ride did not go live this pass', { rideId: ride.id, error: error instanceof Error ? error.message : String(error) }),
    );
  }
  await runDayReminders(rideEventsProducer, now);
  const soon = await rideClient.findForReminders(new Date(now.getTime() + (SCHEDULED_REMINDER_STEPS[0] + 1) * 60_000));
  for (const ride of soon) {
    if (!ride.scheduledFor || !ride.driverId || !ride.driver) continue;
    const minutesLeft = (ride.scheduledFor.getTime() - now.getTime()) / 60_000;
    const step = dueReminderStep(minutesLeft, ride.remindedAtMin);
    if (step === null) continue;
    if (!(await rideClient.markReminded(ride.id, step).catch(() => false))) continue;
    await rideEventsProducer.scheduledRideReminder({
      eventType: 'SCHEDULED_RIDE_REMINDER',
      rideId: ride.id,
      riderId: ride.riderId,
      driverId: ride.driverId,
      driverUserId: ride.driver.userId,
      scheduledFor: ride.scheduledFor.toISOString(),
      minutesLeft: Math.max(1, Math.round(minutesLeft)),
      live: ride.status !== 'BOOKED',
      ...(ride.status === 'BOOKED' && ride.driver.status === 'OFFLINE' ? { driverOffline: true } : {}),
      ...(driverOnlyReminder(step) ? { driverOnly: true } : {}),
      timestamp: now.toISOString(),
    }).catch((error) => console.warn('[ride-service:dispatcher] reminder not published', { rideId: ride.id, step, error: error instanceof Error ? error.message : String(error) }));
  }
}

/** 8 PM the evening before and 7 AM on the day, for rides booked ahead (dueDayReminder). Once each, as the hour's steps. */
async function runDayReminders(rideEventsProducer: RideEventsProducer, now: Date): Promise<void> {
  // The evening one is at most 28 h before pickup (8 PM to a pickup just before midnight the next day).
  const rides = await rideClient.findForDayReminders(new Date(now.getTime() + 90 * 60_000), new Date(now.getTime() + 29 * 3_600_000)).catch(() => []);
  for (const ride of rides) {
    if (!ride.scheduledFor || !ride.driverId || !ride.driver) continue;
    const due = dueDayReminder(ride.scheduledFor, ride.bookedAt, now, ride.remindedAtMin);
    if (!due) continue;
    if (!(await rideClient.markReminded(ride.id, due.step).catch(() => false))) continue;
    await rideEventsProducer.scheduledRideReminder({
      eventType: 'SCHEDULED_RIDE_REMINDER',
      rideId: ride.id,
      riderId: ride.riderId,
      driverId: ride.driverId,
      driverUserId: ride.driver.userId,
      scheduledFor: ride.scheduledFor.toISOString(),
      minutesLeft: Math.max(1, Math.round((ride.scheduledFor.getTime() - now.getTime()) / 60_000)),
      live: false,
      kind: due.kind,
      timestamp: now.toISOString(),
    }).catch((error) => console.warn('[ride-service:dispatcher] day reminder not published', { rideId: ride.id, kind: due.kind, error: error instanceof Error ? error.message : String(error) }));
  }
}

async function goLive(
  ride: Awaited<ReturnType<typeof rideClient.findBookedDue>>[number],
  rideEventsProducer: RideEventsProducer,
  now: Date,
): Promise<void> {
  if (!ride.driverId || !ride.scheduledFor) return;
  const driver = await driverClient.findById(ride.driverId).catch(() => null);
  if (!driver || driver.status === 'OFFLINE') {
    // Started early (an hour out): an offline driver has until go-live to come online; the next pass after they do starts it.
    if (driver && ride.scheduledFor.getTime() - now.getTime() > SCHEDULED_GO_LIVE_MS) return;
    await cancelBookedRide(ride, rideEventsProducer, SCHEDULED_CANCEL_REASONS.driverOffline, driver?.userId ?? null);
    return;
  }
  const agreedFareNgn = Number(ride.agreedFareNgn ?? 0);
  const assigned = await rideClient.assignDriver(ride.id, ride.driverId, {
    agreedFareNgn,
    paymentMethod: ride.paymentMethod,
    riderId: ride.riderId,
  });
  if (assigned.busy) {
    // Finishing another trip: theirs a little longer, never into the last 10 minutes.
    if (ride.scheduledFor.getTime() - now.getTime() <= SCHEDULED_BUSY_GIVE_UP_MS) {
      await cancelBookedRide(ride, rideEventsProducer, SCHEDULED_CANCEL_REASONS.driverBusy, driver.userId);
    }
    return;
  }
  if (assigned.count === 0) return; // no longer BOOKED (cancelled, or another pass took it live)
  try {
    await rideEventsProducer.rideDriverAssigned({
      eventType: 'RIDE_DRIVER_ASSIGNED',
      rideId: ride.id,
      riderId: ride.riderId,
      driverId: ride.driverId,
      driverUserId: driver.userId,
      driverName: driver.user?.name ?? 'Driver',
      driverRating: driver.rating != null ? Number(driver.rating) : 5,
      vehiclePlate: driver.vehiclePlate ?? '',
      vehicleModel: driver.vehicleModel ?? '',
      etaSeconds: 0,
      agreedFareNgn,
      lockedFareNgn: agreedFareNgn,
      paymentMethod: ride.paymentMethod === 'CASH' ? 'CASH' : ride.paymentMethod === 'XLM' ? 'XLM' : 'WALLET',
      offeredDriverUserIds: [],
      timestamp: now.toISOString(),
    });
    console.info('[ride-service:dispatcher] ride for later is live', { rideId: ride.id, driverId: ride.driverId, scheduledFor: ride.scheduledFor.toISOString() });
  } catch (error) {
    // Not announced: back to BOOKED, the next pass tries again.
    await restoreBooked(ride.id, ride.driverId);
    throw error;
  }
}

/** The go-live announcement did not go out: the ride is put back as booked (only while it is still this driver's). */
async function restoreBooked(rideId: string, driverId: string): Promise<void> {
  await rideClient.backToBooked(rideId, driverId).catch(() => undefined);
}

/**
 * A booked ride for later whose driver is not coming: cancelled (only while BOOKED), its ride for later closed,
 * RIDE_CANCELLED with no driver named (so nobody puts them back online or re-matches it; the wallet gives the
 * rider their money back), and the driver told why by push.
 */
async function cancelBookedRide(
  ride: { id: string; riderId: string; scheduledFor: Date | null },
  rideEventsProducer: RideEventsProducer,
  reason: string,
  driverUserId: string | null,
): Promise<void> {
  const before = await rideClient.cancelBooked(ride.id, { cancelledBy: 'system', cancelReason: reason });
  if (!before) return;
  await scheduledRideClient.closeForRide(ride.id, reason).catch(() => undefined);
  await rideEventsProducer.rideCancelled({
    eventType: 'RIDE_CANCELLED',
    rideId: ride.id,
    riderId: ride.riderId,
    reason,
    cancelledBy: 'system',
    timestamp: new Date().toISOString(),
  });
  if (driverUserId && ride.scheduledFor) {
    const offline = reason === SCHEDULED_CANCEL_REASONS.driverOffline;
    await rideEventsProducer.pushUsers({
      userIds: [driverUserId],
      title: 'Scheduled ride cancelled',
      body: offline
        ? `You were offline when your ${lagosTime(ride.scheduledFor)} ride started.`
        : `You were still on another trip for your ${lagosTime(ride.scheduledFor)} ride.`,
      data: { type: 'ride:cancelled', rideId: ride.id },
    }).catch(() => undefined);
  }
  console.info('[ride-service:dispatcher] booked ride for later cancelled', { rideId: ride.id, reason });
}
