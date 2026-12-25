import { GoogleMapsRoutePlanner, RIDE, owesPastLimit, VITALS_KEEP_MS, VITALS_KEY, createVitalsSampler, loadWorkspaceEnv, startAlerts, validateRideEnv, validateSharedEnv } from '@wheleers/config';
import { hostname } from 'node:os';
import { createConsumer, createProducer, onShutdown } from '@wheleers/kafka-client';
import { safeParseKafkaEvent, TOPICS } from '@wheleers/kafka-schemas';

import { createRideEventsProducer } from './producers/ride-events.producer';
import { createGpsProcessedProducer } from './producers/gps-processed.producer';

import { createDriverEventsConsumer } from './consumers/driver-events.consumer';
import { createRideRequestedConsumer } from './consumers/ride-requested.consumer';
import { createGpsUpdateConsumer } from './consumers/gps-update.consumer';
import { createGroupRideDispatchConsumer } from './consumers/group-ride-dispatch.consumer';

import { startGpsMonitor } from './handlers/gps-monitor.handler';
import { startStaleRideSweep } from './handlers/stale-rides.handler';
import { startScheduledRideDispatcher } from './handlers/scheduled-rides.handler';
import { createTripLifecycleHandler } from './handlers/trip-lifecycle.handler';
import type { RideRequestedEvent } from '@wheleers/kafka-schemas';
import IORedis from 'ioredis';
import { driverPresence, pricingClient, walletClient } from '@wheleers/db';

export type OnlineDriver = {
  driverId: string;
  userId: string;
  lat: number;
  lng: number;
  vehiclePlate: string;
  vehicleModel: string;
  /** Driver→pickup at match time, when the match query computed it. */
  distanceKm?: number;
  /**
   * They are still carrying a passenger, and were matched because this pickup
   * is near where they are dropping off. Their app labels the card so nobody
   * abandons a rider for it; distanceKm is measured from that drop-off.
   */
  afterCurrentTrip?: boolean;
  /**
   * Owes Wheelers past the cash limit (driverClient.findNearby): sent the request to look at, never to take. The
   * gateway refuses their bid and leaves them out of what the rider is told; here they do not count as a driver
   * the search has reached.
   */
  owing?: boolean;
};

/** The drivers of a list who can take the ride: not the ones who owe past the cash limit. */
export const whoCanTake = <T extends { owing?: boolean }>(drivers: T[]): T[] => drivers.filter((d) => !d.owing);

export type RideGpsState = {
  rideId: string;
  driverId: string;
  totalDistanceKm: number;
  lastLat: number;
  lastLng: number;
  lastUpdateAt: Date;
  lastMovementAt: Date;
  lastSnapshotAt: Date;
  lastStaleWarningAt: Date | null;
};

export type RideRouteStopState = {
  stopId?: string;
  stopOrder: number;
  type: 'intermediate' | 'final';
  status: 'pending' | 'completed' | 'skipped';
  lat: number;
  lng: number;
  address: string;
  completedAt?: string;
};

export type CounterOfferDriverInfo = {
  driverName: string;
  driverRating: number;
  vehiclePlate: string;
  vehicleModel: string;
  etaSeconds: number;
};

/**
 * Group badge + per-stop kinds for an offer. Held on the pending match because
 * a group ride is offered more than once: to newly-online drivers, and again
 * on every rider counter-offer. Rebuilding it from the event is impossible by
 * then, so a re-send without it showed a shared multi-pickup trip as a plain
 * solo ride.
 */
export type GroupRideMemberSeatInfo = {
  rideId: string;
  riderId: string;
  pickup: { lat: number; lng: number; address: string };
  dropoff: { lat: number; lng: number; address: string };
  offerNgn: number;
};

export type PendingRideGroupInfo = {
  groupId: string;
  riderCount: number;
  stopKinds: Array<'pickup' | 'dropoff'>;
  /** Per-seat legs and offers — drivers bid with each rider individually. */
  members?: GroupRideMemberSeatInfo[];
  /** Every member, so driver assignment can notify the whole group. */
  rideIds: string[];
  riderIds: string[];
};

export type PendingRideMatch = {
  rideRequested: RideRequestedEvent;
  candidates: OnlineDriver[];
  attemptedDriverIds: Set<string>;
  offeredDriverId: string | null;
  timeout: NodeJS.Timeout | null;
  counterOfferDrivers: Map<string, CounterOfferDriverInfo>;
  /** Only set for group rides. */
  group?: PendingRideGroupInfo;
  /**
   * When this search closes (epoch ms) — set with its bid timeout. Every offer
   * of this ride carries it, so a re-send (a reconnect, a nudge, a rebuild)
   * shows the same countdown instead of starting the clock over.
   */
  closesAt?: number;
  /**
   * Drivers an operator sent this ride to (admin nudge). They get it however
   * far away they are: at once when online, the moment they go online if not.
   */
  directedDriverIds?: Set<string>;
};

export type RideParticipantState = {
  /** Primary rider — the anchor rider on a group ride. */
  riderId: string;
  driverId: string;
  /**
   * Every rider on this ride, anchor included. Solo rides have exactly one.
   * Group rides used to keep only the anchor, so the other members received no
   * GPS relay and no stale-movement warnings.
   */
  riderIds?: string[];
};

/** All riders on a ride, tolerant of entries written before riderIds existed. */
export function participantRiderIds(participants: RideParticipantState): string[] {
  return participants.riderIds?.length ? participants.riderIds : [participants.riderId];
}

export type RideServiceState = {
  onlineDrivers: Map<string, OnlineDriver>;
  assignedDriversByRideId: Map<string, OnlineDriver>;
  rideParticipantsByRideId: Map<string, RideParticipantState>;
  gpsByRideId: Map<string, RideGpsState>;
  routeByRideId: Map<string, RideRouteStopState[]>;
  pendingMatchesByRideId: Map<string, PendingRideMatch>;
  /** `${rideId}:${driverId}` of an assignment announced half-way (the publish threw): the lifecycle handler must not book it. */
  reopenedAssignments?: Set<string>;
};

const SERVICE_ID = 'ride-service';

bootstrap().catch((err) => {
  console.error(`[${SERVICE_ID}] fatal`, err);
  process.exit(1);
});

async function bootstrap(): Promise<void> {
  loadWorkspaceEnv();
  startAlerts();
  process.env['NODE_ENV'] ??= 'development';
  process.env['KAFKA_CLIENT_ID'] ??= SERVICE_ID;
  // Default local Kafka broker for host-managed development.
  process.env['KAFKA_BROKERS'] ??= 'localhost:29092';
  process.env['DATABASE_URL'] ??= 'postgresql://postgres:postgres@localhost:5432/wheelers';
  process.env['REDIS_URL'] ??= 'redis://localhost:6379';

  // The pricing settings owners save in the admin: offer limits and fares here follow them, reloaded every minute.
  await pricingClient.startSync();

  validateSharedEnv();
  const rideEnv = validateRideEnv();

  // Matching asks Redis who is near a pickup and heard from lately (see
  // driver-presence in @wheleers/db). ioredis reconnects by itself; commands
  // fail fast while it is away, and matching falls back to Postgres.
  const presenceRedis = new IORedis(process.env['REDIS_URL']!, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    lazyConnect: false,
  });
  presenceRedis.on('error', (error) => {
    console.warn(`[${SERVICE_ID}] presence redis: ${error.message}`);
  });
  driverPresence.configure((command, ...args) => presenceRedis.call(command, ...args));

  // CPU, memory and event-loop delay every minute, for the Health page and its alert (same key as the gateway's).
  const vitals = createVitalsSampler(SERVICE_ID, `${hostname()}:${process.pid}`);
  const vitalsTimer = setInterval(() => {
    const v = vitals.sample();
    void presenceRedis.zadd(VITALS_KEY, v.at, JSON.stringify(v))
      .then(() => presenceRedis.zremrangebyscore(VITALS_KEY, '-inf', v.at - VITALS_KEEP_MS))
      .catch(() => undefined);
  }, 60_000);
  vitalsTimer.unref();

  const producer = await createProducer({ serviceId: SERVICE_ID });
  const consumer = await createConsumer({ groupId: SERVICE_ID, concurrency: 1 });
  const routePlanner = new GoogleMapsRoutePlanner(
    rideEnv.GOOGLE_MAPS_BASE_URL,
    rideEnv.GOOGLE_MAPS_API_KEY,
  );

  const state: RideServiceState = {
    onlineDrivers: new Map(),
    assignedDriversByRideId: new Map(),
    rideParticipantsByRideId: new Map(),
    gpsByRideId: new Map(),
    routeByRideId: new Map(),
    pendingMatchesByRideId: new Map(),
    reopenedAssignments: new Set(),
  };

  const rideEventsProducer = createRideEventsProducer(producer);
  const gpsProcessedProducer = createGpsProcessedProducer(producer);

  const tripLifecycle = createTripLifecycleHandler({
    state,
    rideEventsProducer,
    routePlanner,
  });

  const driverEventsConsumer = createDriverEventsConsumer({
    state,
    onDriverOnline: async (event) => {
      // Check pending ride searches and send offers to this newly-online driver
      const radiusKm = Number(rideEnv.MATCH_RADIUS_KM);
      const online = state.onlineDrivers.get(event.driverId);
      if (!online) return;
      if (state.pendingMatchesByRideId.size === 0) return;
      // Owes past the cash limit: they are sent the open searches to look at, marked so the rider's side leaves them out.
      // One read per driver coming online, and only while a search is open.
      const wallet = await walletClient.findByUserId(online.userId).catch(() => null);
      const driver: OnlineDriver = wallet && owesPastLimit(Number(wallet.balanceNgn)) ? { ...online, owing: true } : online;

      for (const [rideId, pending] of state.pendingMatchesByRideId) {
        // A group ride whose driver already accepted is not still "pending" —
        // re-offering it to a late joiner would put two drivers on one trip.
        if (state.assignedDriversByRideId.has(rideId)) continue;

        // Skip drivers who rejected this ride or were already assigned one.
        // Being in `candidates` is deliberately NOT a skip: a driver whose
        // socket blipped re-announces driver:online on reconnect, and the
        // offer they missed during the gap must be re-sent — the app replaces
        // offer cards by rideId, so a re-send is harmless when they saw it.
        if (pending.attemptedDriverIds.has(event.driverId)) continue;

        const dist = haversineKm(
          pending.rideRequested.pickup.lat,
          pending.rideRequested.pickup.lng,
          driver.lat,
          driver.lng,
        );
        // In range, or sent to this driver by an operator (however far).
        // A ride for later goes to anyone coming online (Timi, 23 Dec 2026), like the offline drivers it alerted.
        if (dist <= radiusKm || pending.directedDriverIds?.has(event.driverId) || pending.rideRequested.scheduled === true) {
          // In as they are now: one who owed the last time and has topped up is a driver who can take it.
          pending.candidates = [...pending.candidates.filter((c) => c.driverId !== event.driverId), driver];
          // The search's own clock: a driver coming back online sees the time
          // actually left, not a fresh half hour.
          const expiresAt = new Date(pending.closesAt ?? Date.now() + RIDE.OFFER_TTL_SECONDS * 1000);
          await rideEventsProducer.broadcastRideOffer({
            drivers: [driver],
            rideRequested: pending.rideRequested,
            expiresAt,
            // Without this the late joiner is the only driver who cannot see
            // that the job is a shared ride with someone else's stops on it.
            group: pending.group,
          });
          console.log(`[ride-service] sent pending ride ${pending.rideRequested.rideId} to newly online driver ${event.driverId} (${dist.toFixed(1)}km away)`);
        }
      }
    },
    onDriverOffline: async ({ driverId }) => {
      void driverId;
    },
  });

  const rideRequestedConsumer = createRideRequestedConsumer({
    state,
    rideEnv,
    rideEventsProducer,
  });
  // Searches that reached nobody look again every 30 s (drivers who drove into range since).
  // One at a time: a slow pass is never doubled by the next tick.
  let rescanning = false;
  const rescanTimer = setInterval(() => {
    if (rescanning) return;
    rescanning = true;
    void rideRequestedConsumer.rescanEmptySearches()
      .catch((error) => console.warn('[ride-service] rescan failed', { error: error instanceof Error ? error.message : String(error) }))
      // Listed rides for later reaching go-live search now (Timi, 25 Dec 2026).
      .then(() => rideRequestedConsumer.wakeDueListedRides())
      .catch((error) => console.warn('[ride-service] go-live wake failed', { error: error instanceof Error ? error.message : String(error) }))
      .finally(() => { rescanning = false; });
  }, 30_000);
  rescanTimer.unref();

  const gpsUpdateConsumer = createGpsUpdateConsumer({
    state,
    gpsProcessedProducer,
    rideEventsProducer,
  });

  const groupRideDispatchConsumer = createGroupRideDispatchConsumer({
    state,
    rideEnv,
    rideEventsProducer,
  });

  await consumer.subscribe(
    [TOPICS.DRIVER_EVENTS, TOPICS.RIDE_EVENTS, TOPICS.GPS_STREAM, TOPICS.GROUP_RIDE_EVENTS],
    async (value, ctx) => {
      if (ctx.topic === TOPICS.DRIVER_EVENTS) {
        await driverEventsConsumer.handle(value, ctx);
        return;
      }

      if (ctx.topic === TOPICS.RIDE_EVENTS) {
        await rideRequestedConsumer.handle(value, ctx);
        await tripLifecycle.handleRideEvent(value, ctx);
        return;
      }

      if (ctx.topic === TOPICS.GPS_STREAM) {
        await gpsUpdateConsumer.handle(value, ctx);
        return;
      }

      if (ctx.topic === TOPICS.GROUP_RIDE_EVENTS) {
        // Group trips (live group ride): formed and ended.
        const groupEvent = safeParseKafkaEvent(TOPICS.GROUP_RIDE_EVENTS, value);
        if (groupEvent && (groupEvent.eventType === 'GROUP_TRIP_FORMED' || groupEvent.eventType === 'GROUP_TRIP_ENDED')) {
          await rideRequestedConsumer.handleGroupTrip(groupEvent);
          return;
        }
        await groupRideDispatchConsumer.handle(value, ctx);
      }
    },
  );

  // A deploy mid-search must not lose the auction: rebuild every open one from the database.
  void rideRequestedConsumer.rehydrate().catch((err) => {
    console.error(`[${SERVICE_ID}] rehydrating open searches failed`, (err as any)?.message ?? err);
  });

  startGpsMonitor({
    state,
    rideEnv,
    rideEventsProducer,
  });

  const staleRideSweep = startStaleRideSweep({ rideEventsProducer });


   const dispatcher = startScheduledRideDispatcher({
   rideEnv,
    rideEventsProducer,
    redisUrl: process.env.REDIS_URL,       // add REDIS_URL to validateSharedEnv if not already there
  });

  onShutdown(async () => {
    presenceRedis.disconnect();
    staleRideSweep.stop();
    await dispatcher.shutdown();
    await consumer.disconnect();
    await producer.disconnect();
  });

  console.log(`[${SERVICE_ID}] consuming (matchRadiusKm=${rideEnv.MATCH_RADIUS_KM})`);
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (n: number) => (n * Math.PI) / 180;
  const r = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return r * c;
}
