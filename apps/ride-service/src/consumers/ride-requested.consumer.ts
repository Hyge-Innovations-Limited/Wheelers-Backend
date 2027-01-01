import { driverClient, groupRideClient, rideClient, scheduledRideClient, SEARCH_TIMED_OUT_REASON, studioCaptureClient, walletClient } from '@wheleers/db';
import { RIDE, owesPastLimit, calculateSuggestedFare, offerLimitsNgn, zoneFor, tripDetailsColumns, tripDetailsFromRow, scheduledBookAheadOn, lagosWhen, bookAheadApplies, scheduledRetryAt, isListed, listedUntil } from '@wheleers/config';
import type { RideEnv } from '@wheleers/config';
import type { MessageContext } from '@wheleers/kafka-client';
import {
  safeParseKafkaEvent,
  TOPICS,
  type RideCancelledEvent,
  type RideCounterOfferEvent,
  type RideRiderCounterOfferEvent,
  type RideDispatchDirectedEvent,
  type RideDriverAssignedEvent,
  type RideDriverRejectedEvent,
  type RideOfferAcceptedEvent,
  type RideRouteUpdateRequestedEvent,
  type RideRequestedEvent,
  type RideBookedEvent,
  type GroupTripEndedEvent,
  type GroupTripFormedEvent,
} from '@wheleers/kafka-schemas';

import { whoCanTake } from '../index';
import type { PendingRideMatch, RideServiceState } from '../index';
import type { RideEventsProducer } from '../producers/ride-events.producer';
import { matchDriver } from '../handlers/match-driver.handler';
import { haversineKm } from '../utils/geo';
import { createOfflineRequestAlerts } from '../handlers/offline-request-alerts';

/** How long one offer card rings on a driver's phone. */
const OFFER_TTL_MS = RIDE.OFFER_TTL_SECONDS * 1000;
/** How long the whole search runs before it gives up. A driver's bid does not shorten it: the rider reads offers in the form when they like. */
const BID_TIMEOUT_MS = RIDE.BID_TIMEOUT_SECONDS * 1000;
/** A rebuilt auction (after a restart) gets at least this long, whatever is left of its window. */
const REBUILT_MIN_WINDOW_MS = 60_000;
/** Every offer of a ride shows when ITS search closes — the same instant on a first send and on any re-send. */
function searchClock(pending: PendingRideMatch | undefined): Date {
  return new Date(pending?.closesAt ?? Date.now() + OFFER_TTL_MS);
}

/** A rider has one search at a time: a new request ends the older one, wherever it came from. */
const SUPERSEDED_REASON = 'Replaced by a newer request';
/**
 * A WhatsApp ride for later replaced by a request the rider made this soon after
 * its search began was caught in a race: they asked before they could have seen
 * it start (it is put back to wait). Later than this, they replaced it on purpose.
 */
const SCHEDULED_RACE_MS = 20_000;

export function createRideRequestedConsumer(params: {
  state: RideServiceState;
  rideEnv: RideEnv;
  /** Waits between the retries of the assignment write (tests make them short). */
  assignRetryDelaysMs?: number[];
  rideEventsProducer: RideEventsProducer;
  /** Requests for offline Always online drivers (tests pass their own). */
  offlineAlerts?: ReturnType<typeof createOfflineRequestAlerts>;
}): { handle: (value: unknown, ctx: MessageContext) => Promise<void>; rehydrate: () => Promise<number>; handleGroupTrip: (event: GroupTripFormedEvent | GroupTripEndedEvent) => Promise<void>; rescanEmptySearches: () => Promise<number>; wakeDueListedRides: () => Promise<number> } {
  const { state, rideEnv, rideEventsProducer } = params;
  const assignRetryDelaysMs = params.assignRetryDelaysMs ?? [250, 1_000, 3_000];
  const offlineAlerts = params.offlineAlerts ?? createOfflineRequestAlerts({ pushUsers: (p) => rideEventsProducer.pushUsers(p) });

  /**
   * Group trips (Timi, 17 Nov 2026), from the group-ride events: formed, the seats' own searches stop (the trip
   * searches for them); ended, the trip's driver goes back to the pool and its search, if any, is gone.
   */
  async function handleGroupTrip(event: GroupTripFormedEvent | GroupTripEndedEvent): Promise<void> {
    if (event.eventType === 'GROUP_TRIP_FORMED') {
      // Only seats still in this group (a redelivered "formed" after the group ended never stops their own searches).
      const rows = await rideClient.groupLinksOf(event.seatRideIds).catch(() => null);
      for (const seat of event.seatRideIds) {
        const row = rows?.find((r) => r.id === seat);
        if (rows && (!row || row.groupTripId !== event.groupId)) continue;
        clearPendingMatch(seat);
      }
      return;
    }
    clearPendingMatch(event.groupId);
    state.routeByRideId.delete(event.groupId);
    returnAssignedDriverToPool(event.groupId);
  }

  /**
   * "Keep looking" (Timi, 21 Nov 2026): a search that has reached nobody yet looks again, for drivers who drove into
   * range or came online since (a driver going online is sent it at once too, onDriverOnline). Every 30 s from
   * index.ts; only searches with no driver sent, never one booked, never a group's. Returns how many were sent.
   */
  async function rescanEmptySearches(): Promise<number> {
    let sent = 0;
    for (const [rideId, pending] of state.pendingMatchesByRideId) {
      // A driver who owes past the cash limit only looks: a search that has reached only such drivers has reached nobody.
      if (whoCanTake(pending.candidates).length > 0 || state.assignedDriversByRideId.has(rideId) || pending.group) continue;
      if (pending.closesAt && pending.closesAt <= Date.now()) continue;
      const result = await matchDriver({ rideEnv, onlineDrivers: state.onlineDrivers, rideRequested: pending.rideRequested }).catch(() => null);
      if (!result?.ok) continue;
      // New to this search, or one who owed when it reached them and has topped up since (sent again, as a driver who can take it).
      const had = new Map(pending.candidates.map((c) => [c.driverId, c]));
      const fresh = result.drivers.filter((d) => !pending.attemptedDriverIds.has(d.driverId) && (!had.has(d.driverId) || (had.get(d.driverId)!.owing && !d.owing)));
      if (fresh.length === 0) continue;
      const sentAgain = new Set(fresh.map((d) => d.driverId));
      pending.candidates = [...pending.candidates.filter((c) => !sentAgain.has(c.driverId)), ...fresh];
      await rideEventsProducer.broadcastRideOffer({ drivers: fresh, rideRequested: pending.rideRequested, expiresAt: searchClock(pending) });
      const takers = whoCanTake(fresh);
      if (takers.length === 0) continue;
      void studioCaptureClient.notePings(rideId, takers.map((d) => d.driverId), 1);
      console.log(`[ride-service] search ${rideId} had reached nobody; sent now to ${takers.length} driver(s)`);
      sent += 1;
    }
    return sent;
  }

  /**
   * Listed rides for later reaching go-live (Timi, 25 Dec 2026): each is woken into a last normal 5-min search
   * (nearby drivers get the card again; a driver chosen now is a normal match). Its end, 10 min before pickup, ends
   * it as any search. One indexed read every 30 s, whatever the number of rides booked.
   */
  async function wakeDueListedRides(): Promise<number> {
    if (!scheduledBookAheadOn()) return 0;
    const due = await rideClient.findListedDue(new Date()).catch(() => []);
    let woken = 0;
    for (const { id } of due) {
      if (state.pendingMatchesByRideId.has(id)) continue;
      if (await rebuildPending(id).catch(() => null)) {
        woken += 1;
        console.info('[ride-service] ride for later at go-live: searching now', { rideId: id });
      }
    }
    return woken;
  }

  return {
    rehydrate: rehydrateOpenSearches,
    handleGroupTrip,
    rescanEmptySearches,
    wakeDueListedRides,
    async handle(value, ctx) {
      if (ctx.topic !== TOPICS.RIDE_EVENTS) return;
      const event = safeParseKafkaEvent(TOPICS.RIDE_EVENTS, value);
      if (!event) return;

      if (event.eventType === 'RIDE_REQUESTED') {
        await handleRideRequested(event);
        return;
      }

      if (event.eventType === 'RIDE_COUNTER_OFFER') {
        await handleCounterOffer(event);
        return;
      }

      if (event.eventType === 'RIDE_RIDER_COUNTER_OFFER') {
        await handleRiderCounterOffer(event);
        return;
      }

      if (event.eventType === 'RIDE_DISPATCH_DIRECTED') {
        await handleDispatchDirected(event);
        return;
      }

      if (event.eventType === 'RIDE_OFFER_ACCEPTED') {
        await handleOfferAccepted(event);
        return;
      }

      if (event.eventType === 'RIDE_DRIVER_REJECTED') {
        handleDriverRejected(event);
        return;
      }

      if (event.eventType === 'RIDE_ROUTE_UPDATE_REQUESTED') {
        handleRouteUpdateRequested(event);
        return;
      }

      if (event.eventType === 'RIDE_DRIVER_ASSIGNED' && event.groupSeat) {
        // A seat of a group trip: its own search is over, but the driver is the TRIP's (taken from the pool, and
        // given back, with the trip only). Nothing here touches the pool.
        clearPendingMatch(event.rideId);
        state.rideParticipantsByRideId.set(event.rideId, {
          ...state.rideParticipantsByRideId.get(event.rideId),
          riderId: event.riderId,
          driverId: event.driverId,
        });
        return;
      }

      if (event.eventType === 'RIDE_DRIVER_ASSIGNED') {
        clearPendingMatch(event.rideId);
        // Keep the full rider list. A blind overwrite here dropped every
        // non-anchor member of a group the instant a driver accepted, so from
        // that point on only the anchor got GPS relay and stale-movement
        // warnings — the other riders' apps went silent for the whole trip.
        state.rideParticipantsByRideId.set(event.rideId, {
          ...state.rideParticipantsByRideId.get(event.rideId),
          riderId: event.riderId,
          driverId: event.driverId,
        });

        const assignedDriver = state.onlineDrivers.get(event.driverId);
        if (assignedDriver) {
          state.assignedDriversByRideId.set(event.rideId, assignedDriver);
          state.onlineDrivers.delete(event.driverId);
        }
        return;
      }

      if (event.eventType === 'RIDE_CANCELLED') {
        clearPendingMatch(event.rideId);
        state.routeByRideId.delete(event.rideId);
        returnAssignedDriverToPool(event.rideId);

        // A driver bailing after they accepted is not the end of the ride —
        // the rider is still standing there waiting. Previously the ride just
        // died here and the rider was left with nothing. Put it back into
        // matching and offer it to every nearby driver except the one who left.
        if (event.cancelledBy === 'driver') {
          await redispatchAfterDriverCancel(event);
        }
        return;
      }

      if (event.eventType === 'RIDE_COMPLETED') {
        state.routeByRideId.delete(event.rideId);
        returnAssignedDriverToPool(event.rideId);
        return;
      }

      if (event.eventType === 'RIDE_BID_TIMEOUT') {
        // The pending entry used to survive the timeout forever — one leaked
        // Map entry per abandoned ride, for the life of the process. Dropping
        // it is safe now: a late accept rebuilds what it needs from the DB.
        clearPendingMatch(event.rideId);
        state.routeByRideId.delete(event.rideId);

        // Persist it. Rides used to stay MATCHING in the DB forever after a
        // timeout, so every unmatched request ever made counted as "active"
        // and blocked the rider's next booking. Guarded: a driver who was
        // assigned in the meantime keeps the trip.
        await rideClient
          .cancelIfUnmatched(event.rideId)
          .then(async (result) => {
            if (result.count > 0) {
              console.info('[ride-service] unmatched ride expired', { rideId: event.rideId });
              await retryRideForLater(event.rideId);
            }
          })
          .catch((err) => {
            console.warn('[ride-service] could not persist bid timeout', {
              rideId: event.rideId,
              error: (err as any)?.message ?? err,
            });
          });
        return;
      }
    },
  };

  /**
   * A ride for later whose early search (booked ahead) ended with nobody chosen is searched again 15 min before
   * pickup, as a ride for now. Too close for that: it ends like any search.
   */
  async function retryRideForLater(rideId: string): Promise<void> {
    if (!scheduledBookAheadOn()) return;
    const row = await rideClient.findById(rideId).catch(() => null);
    // The app and the WhatsApp page alike (the chat says "we look again at 9:15 AM").
    const retryAt = scheduledRetryAt(row?.scheduledFor ?? null);
    if (!retryAt) return;
    const requeued = await scheduledRideClient.requeueForRetry(rideId, retryAt).catch(() => false);
    if (requeued) console.info('[ride-service] ride for later searched again at go-live', { rideId, retryAt: retryAt.toISOString() });
  }

  async function supersedeOlderSearches(event: RideRequestedEvent): Promise<void> {
    const older = await rideClient.findOpenSearches(BID_TIMEOUT_MS + 5 * 60_000, event.riderId, event.rideId).catch(() => []);
    for (const ride of older) {
      // A listed ride for later is not an older search (Timi, 25 Dec 2026): booking a ride now, or another ride for
      // later, leaves it listed.
      if (ride.scheduledFor && listedUntil(ride) !== null) continue;
      clearPendingMatch(ride.id);
      state.routeByRideId.delete(ride.id);
      // A driver may have been assigned between the lookup and this update; then the
      // trip is theirs and nothing is cancelled or announced.
      const cancelled = await rideClient.cancelIfUnmatched(ride.id, SUPERSEDED_REASON).catch(() => ({ count: 0 }));
      if (cancelled.count === 0) {
        console.info('[ride-service] older search already matched, left alone', { rideId: ride.id, by: event.rideId });
        continue;
      }
      // The gateway hears this: the fare hold goes back, drivers with bids are told, the
      // rider is not (they asked for the new search; this is housekeeping).
      await rideEventsProducer.rideCancelled({
        eventType: 'RIDE_CANCELLED',
        rideId: ride.id,
        riderId: ride.riderId,
        reason: SUPERSEDED_REASON,
        cancelledBy: 'system',
        timestamp: new Date().toISOString(),
      }).catch((err) => console.warn('[ride-service] could not cancel a superseded search', { rideId: ride.id, error: (err as any)?.message ?? err }));
      // A WhatsApp ride for later that started in the very seconds the rider started this
      // search: it was not theirs to lose. It waits for them, and starts after. One they
      // had time to see and replaced on purpose is not put back (only a ride for later
      // still DISPATCHED for this search is ever requeued).
      const askedAt = Date.parse(event.timestamp);
      const askedSoonAfter = (Number.isFinite(askedAt) ? askedAt : Date.now()) - ride.createdAt.getTime() < SCHEDULED_RACE_MS;
      if (ride.channel === 'WHATSAPP' && askedSoonAfter) {
        const requeued = await scheduledRideClient.requeueDispatched(ride.id).catch(() => false);
        if (requeued) console.info('[ride-service] superseded ride for later put back to wait', { rideId: ride.id, by: event.rideId });
      }
      console.info('[ride-service] older search superseded', { rideId: ride.id, by: event.rideId, riderId: event.riderId });
    }
  }

  /**
   * A WhatsApp ride for later reaching its search. Whether the rider is busy is
   * the gateway's decision alone (it sets up the WhatsApp search, or puts the
   * ride for later back and ends this search quietly): two services asking the
   * same question a moment apart could answer it differently and leave a search
   * nobody sees. Here only: is it still this ride for later's start? Delivered
   * again after it was put back (Kafka): nothing. True when it searches now.
   */
  async function scheduledWhatsappMayStart(event: RideRequestedEvent): Promise<boolean> {
    const scheduled = await scheduledRideClient.findByRequestedRideId(event.rideId).catch(() => undefined);
    // Unknown (the database did not answer): search, as before.
    if (scheduled === undefined) return true;
    if (!scheduled || scheduled.status !== 'DISPATCHED') {
      console.info('[ride-service] scheduled start no longer current, ignored', { rideId: event.rideId });
      return false;
    }
    return true;
  }

  async function handleRideRequested(event: RideRequestedEvent): Promise<void> {
    const scheduledWhatsapp = event.scheduled === true && event.channel === 'WHATSAPP';
    if (scheduledWhatsapp) {
      if (!(await scheduledWhatsappMayStart(event))) return;
    } else if (!event.groupTrip) {
      // A ride for later booked on WhatsApp never ends the rider's live search (it waits for them instead).
      // A group trip never ends another: every one is owned by the one group account.
      await supersedeOlderSearches(event);
    }
    state.routeByRideId.set(event.rideId, [
      ...event.stops.map((stop, index) => ({
        stopOrder: index,
        type: 'intermediate' as const,
        status: 'pending' as const,
        lat: stop.lat,
        lng: stop.lng,
        address: stop.address,
      })),
      {
        stopOrder: event.stops.length,
        type: 'final' as const,
        status: 'pending' as const,
        lat: event.destination.lat,
        lng: event.destination.lng,
        address: event.destination.address,
      },
    ]);

    // Persist ride (best-effort)
    try {
      await rideClient.create({
        id: event.rideId,
        riderId: event.riderId,
        pickupLat: event.pickup.lat,
        pickupLng: event.pickup.lng,
        pickupAddress: event.pickup.address,
        destLat: event.destination.lat,
        destLng: event.destination.lng,
        destAddress: event.destination.address,
        stops: event.stops,
        fareEstimateNgn: event.fareEstimateNgn,
        plannedDistanceKm: event.plannedDistanceKm,
        pricedPlannedKm: event.plannedDistanceKm,
        bookingSuggestedFareNgn: event.suggestedFareNgn,
        paymentMethod: event.paymentMethod,
        riderOfferNgn: event.riderOfferNgn,
        status: 'MATCHING',
        // Analytics facts, fixed at booking: how it was booked and which launch zones it touches.
        channel: event.channel ?? 'UNKNOWN',
        pickupZone: zoneFor(event.pickup.lat, event.pickup.lng),
        destZone: zoneFor(event.destination.lat, event.destination.lng),
        ...tripDetailsColumns(event.tripDetails),
        // A ride for later: its pickup time (the card, booking ahead, the reminders).
        ...(event.scheduled === true && event.scheduledFor ? { scheduledFor: new Date(event.scheduledFor) } : {}),
        // A group ride's TRIP: the ride the driver drives; its stops with each seat's ride id.
        ...(event.groupTrip ? { groupTripId: event.rideId, groupRole: 'TRIP' as const, groupStops: JSON.parse(JSON.stringify(event.groupTrip.stops)) } : {}),
      });
    } catch (err) {
      console.warn(`[ride-service] ride create skipped:`, (err as any)?.message ?? err);
      try {
        // Only the rider's own open search, and only if this is the same request again (a
        // redelivery): the same route. Never another rider's ride, nor one matched, under way or
        // finished, nor an open one asked for a different route (its bids are for the old one).
        const restarted = await rideClient.restartSearch(event.rideId, event.riderId);
        const row = restarted.count === 0 ? null : await rideClient.findById(event.rideId);
        const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
        const sameRoute = row != null
          && near(row.pickupLat, event.pickup.lat) && near(row.pickupLng, event.pickup.lng)
          && near(row.destLat, event.destination.lat) && near(row.destLng, event.destination.lng)
          && (() => {
            const rowStops = row.routeStops.filter((stop) => stop.type === 'INTERMEDIATE');
            return rowStops.length === event.stops.length
              && rowStops.every((stop, i) => near(stop.lat, event.stops[i]!.lat) && near(stop.lng, event.stops[i]!.lng));
          })();
        if (!sameRoute) {
          console.warn('[ride-service] ride request refused: ride id is not this rider\'s open search for this route', { rideId: event.rideId, userId: event.riderId });
          state.routeByRideId.delete(event.rideId);
          return;
        }
      } catch (markErr) {
        // Could not tell whose ride this is: no broadcast.
        console.warn(`[ride-service] ride matching persistence failed, request dropped:`, (markErr as any)?.message ?? markErr);
        state.routeByRideId.delete(event.rideId);
        return;
      }
    }

    // Find nearby drivers
    const result = await matchDriver({
      rideEnv,
      onlineDrivers: state.onlineDrivers,
      rideRequested: event,
    });
    // Analytics (not awaited, never fails the search): free drivers found at the start.
    void studioCaptureClient.noteDriversFound(event.rideId, result.ok ? whoCanTake(result.drivers).filter((d) => !d.afterCurrentTrip).length : 0);
    // …and the rider's device the request came from.
    void studioCaptureClient.noteRideDevice(event.rideId, event.riderId, event.channel);

    if (!result.ok) {
      console.log(`[ride-service] no matching drivers for ride ${event.rideId}: ${result.reason}`);
      // Don't cancel — start the bid timeout instead
      startBidTimeout(event);
      await alertOfflineDrivers(event);
      return;
    }

    // Clear any existing pending match
    const existing = state.pendingMatchesByRideId.get(event.rideId);
    if (existing?.timeout) clearTimeout(existing.timeout);

    state.pendingMatchesByRideId.set(event.rideId, {
      rideRequested: event,
      candidates: result.drivers,
      attemptedDriverIds: new Set(),
      offeredDriverId: null,
      timeout: null,
      counterOfferDrivers: new Map(),
    });

    // The search's clock first: every offer of this ride, now or re-sent later, shows it.
    startBidTimeout(event);

    // Broadcast to ALL nearby drivers simultaneously
    await rideEventsProducer.broadcastRideOffer({
      drivers: result.drivers,
      rideRequested: event,
      expiresAt: searchClock(state.pendingMatchesByRideId.get(event.rideId)),
    });

    console.log(`[ride-service] broadcasted ride ${event.rideId} to ${whoCanTake(result.drivers).length} drivers (${result.drivers.length - whoCanTake(result.drivers).length} more who owe and only look)`);
    // Analytics (not awaited): who it went to, round 1. Only drivers who could take it.
    void studioCaptureClient.notePings(event.rideId, whoCanTake(result.drivers).map((d) => d.driverId), 1);
    await alertOfflineDrivers(event);
  }

  /**
   * A ride for later (Timi, 23 Dec 2026: "anyone offline"): every approved driver who is offline gets a push on
   * their phone, wherever they are, and the request is held for them like an operator's Nudge: the moment they go
   * online their app gets the card (onDriverOnline). Never fails the search.
   */
  async function alertOfflineDrivers(event: RideRequestedEvent): Promise<void> {
    if (event.groupTrip) return;
    if (event.scheduled !== true) {
      // A ride for now: offline Always online drivers of the area, after 30 s with no bid (OFFLINE_REQUESTS).
      offlineAlerts.consider(
        event,
        () => {
          const pending = state.pendingMatchesByRideId.get(event.rideId);
          return Boolean(pending) && !state.assignedDriversByRideId.has(event.rideId) && pending!.counterOfferDrivers.size === 0;
        },
        (driverId) => state.onlineDrivers.has(driverId),
        (driverIds) => {
          const pending = state.pendingMatchesByRideId.get(event.rideId);
          if (pending) for (const id of driverIds) (pending.directedDriverIds ??= new Set()).add(id);
        },
      );
      return;
    }
    try {
      const offline = await driverClient.findApprovedOffline();
      if (offline.length === 0) return;
      const pending = state.pendingMatchesByRideId.get(event.rideId);
      if (pending) for (const driver of offline) (pending.directedDriverIds ??= new Set()).add(driver.id);
      const when = event.scheduledFor ? lagosWhen(event.scheduledFor) : 'later';
      await rideEventsProducer.pushUsers({
        userIds: offline.map((driver) => driver.userId),
        title: `Scheduled ride · ${when}`,
        body: `${event.pickup.address} to ${event.destination.address}. Go online to bid.`,
        data: {
          type: 'ride:request',
          rideId: event.rideId,
          scheduled: 'true',
          ...(event.scheduledFor ? { scheduledFor: event.scheduledFor } : {}),
          pickupAddress: event.pickup.address,
          destinationAddress: event.destination.address,
        },
      });
      console.log(`[ride-service] ride for later ${event.rideId}: ${offline.length} offline drivers alerted`);
    } catch (err) {
      console.warn('[ride-service] offline drivers not alerted for a ride for later', { rideId: event.rideId, error: (err as any)?.message ?? err });
    }
  }

  /**
   * A seat bid arrives on the MEMBER's ride id, but the group's pending match
   * lives under the anchor id — resolve it so driver details and timeout
   * resets land where assignment reads them.
   */
  function findPendingForRideId(rideId: string): PendingRideMatch | undefined {
    const direct = state.pendingMatchesByRideId.get(rideId);
    if (direct) return direct;
    for (const pending of state.pendingMatchesByRideId.values()) {
      if (pending.group?.members?.some((member) => member.rideId === rideId)) {
        return pending;
      }
    }
    return undefined;
  }

  async function handleCounterOffer(event: RideCounterOfferEvent): Promise<void> {
    const pending = findPendingForRideId(event.rideId) ?? await rebuildPending(event.rideId);
    if (!pending) return;

    // The auction's clock is untouched by a bid. It used to shrink to a ten-minute
    // "decision window" here — fine when the rider sat watching the chat, wrong now
    // that offers wait in a form the rider opens when they like: a bid at minute 5
    // closed the search at minute 15, and a rider looking at minute 20 was told no
    // driver had come. The search runs its full window; a bid is simply on the table.

    // Store driver info so we can use it when the rider accepts
    pending.counterOfferDrivers.set(event.driverId, {
      driverName: event.driverName,
      driverRating: event.driverRating,
      vehiclePlate: event.vehiclePlate,
      vehicleModel: event.vehicleModel,
      etaSeconds: event.etaSeconds,
    });

    // Group rides negotiate like solo rides: bids are forwarded to the
    // anchor rider, who picks the driver for the group. The gateway sets up
    // the anchor's WhatsApp bid state at dispatch time so this works even
    // when the anchor booked over WhatsApp.
    // Counter-offer is forwarded to rider via gateway Kafka consumer → WebSocket
    console.log(`[ride-service] counter-offer on ride ${event.rideId} from driver ${event.driverId}: ₦${event.counterOfferNgn}`);
  }

  /**
   * An operator sent this ride to one driver (admin live map, "Nudge"). They
   * join the ride's drivers however far away they are, so they also get price
   * changes. Online now: the offer goes to them at once. Offline: it is held,
   * and sent the moment they go online (onDriverOnline).
   */
  async function handleDispatchDirected(event: RideDispatchDirectedEvent): Promise<void> {
    const pending = findPendingForRideId(event.rideId) ?? await rebuildPending(event.rideId);
    if (!pending || state.assignedDriversByRideId.has(event.rideId)) return;
    (pending.directedDriverIds ??= new Set()).add(event.driverId);
    // Sent on purpose by a person: a driver who passed on it earlier may still take it now.
    pending.attemptedDriverIds.delete(event.driverId);

    const row = await driverClient.findById(event.driverId).catch(() => null);
    if (!row || row.status !== 'ONLINE' || row.lat === null || row.lng === null) {
      console.log(`[ride-service] ride ${event.rideId} held for driver ${event.driverId} until they go online`);
      return;
    }
    const driver = state.onlineDrivers.get(event.driverId) ?? {
      driverId: row.id,
      userId: row.userId,
      lat: row.lat,
      lng: row.lng,
      vehiclePlate: row.vehiclePlate ?? '',
      vehicleModel: row.vehicleModel ?? '',
    };
    // One who owes past the cash limit is sent it to look at, like any request (the rider's side leaves them out).
    const wallet = await walletClient.findByUserId(row.userId).catch(() => null);
    const owing = wallet && owesPastLimit(Number(wallet.balanceNgn)) ? true : undefined;
    const withDistance = { ...driver, owing, distanceKm: haversineKm(pending.rideRequested.pickup.lat, pending.rideRequested.pickup.lng, driver.lat, driver.lng) };
    // A new list, never a push into one an offer already went out with. In as they are now (owing or not).
    pending.candidates = [...pending.candidates.filter((c) => c.driverId !== event.driverId), withDistance];
    await rideEventsProducer.broadcastRideOffer({
      drivers: [withDistance],
      rideRequested: pending.rideRequested,
      expiresAt: searchClock(pending),
      group: pending.group,
    });
    console.log(`[ride-service] ride ${event.rideId} sent by an operator to driver ${event.driverId} (${withDistance.distanceKm.toFixed(1)}km away)`);
  }

  async function handleRiderCounterOffer(event: RideRiderCounterOfferEvent): Promise<void> {
    // No auction in memory for a live ride means the service restarted mid-search.
    // Rebuild it from the database — silently dropping the new price left drivers
    // on the old one while the rider's form said "Bid updated".
    const pending = findPendingForRideId(event.rideId) ?? await rebuildPending(event.rideId);
    if (!pending) return;
    // Only the ride's own rider (or, in a group, one of its members) moves its price.
    const owners = new Set<string>([pending.rideRequested.riderId, ...(pending.group?.riderIds ?? [])]);
    if (!owners.has(event.riderId)) {
      console.warn('[ride-service] price change by someone who is not the ride\'s rider — ignored', { rideId: event.rideId, userId: event.riderId });
      return;
    }

    // Analytics (not awaited): the change and the open offers at this moment (before anything moves).
    const seatChange = pending.group?.members?.some((m) => m.rideId === event.rideId) ?? false;
    if (!seatChange) void studioCaptureClient.notePriceChange(event.rideId, pending.rideRequested.riderOfferNgn, event.counterOfferNgn);

    // The ride keeps the price the rider is offering NOW: the gateway checks a
    // driver's acceptance against it, and a search rebuilt after a restart
    // re-offers it. It used to stay at the first price.
    await rideClient.updateRiderOffer(event.rideId, event.counterOfferNgn, event.riderId).catch((err) => {
      console.warn('[ride-service] could not save the rider\'s new price', { rideId: event.rideId, error: (err as any)?.message ?? err });
    });

    // A group member countering on THEIR seat: update that seat's offer and
    // re-broadcast so every driver's card shows the new per-seat price. The
    // headline total becomes the sum of current seat offers.
    const seatMember = pending.group?.members?.find((m) => m.rideId === event.rideId);
    if (seatMember && pending.group?.members) {
      seatMember.offerNgn = event.counterOfferNgn;
      const seatTotal = pending.group.members.reduce((sum, m) => sum + m.offerNgn, 0);
      pending.rideRequested = {
        ...pending.rideRequested,
        riderOfferNgn: seatTotal,
      };
    } else {
      // Update the rider's offer amount for this ride
      pending.rideRequested = {
        ...pending.rideRequested,
        riderOfferNgn: event.counterOfferNgn,
      };
    }

    // Reset bid timeout since there's activity
    if (pending.timeout) {
      clearTimeout(pending.timeout);
      pending.timeout = null;
    }
    startBidTimeout(pending.rideRequested);

    // The rider's new price restarted the search window: that is the clock now.
    const expiresAt = searchClock(pending);
    // For a seat counter, the card's headline number is the updated TOTAL —
    // the per-seat change itself travels in group.members.
    const broadcastOfferNgn = seatMember
      ? pending.rideRequested.riderOfferNgn
      : event.counterOfferNgn;

    if (event.driverId) {
      // Targeted counter-offer to a specific driver
      const driver = pending.candidates.find((d) => d.driverId === event.driverId)
        ?? state.onlineDrivers.get(event.driverId);

      if (!driver) {
        console.warn(`[ride-service] rider counter-offer: driver ${event.driverId} not found for ride ${event.rideId}`);
        return;
      }

      await rideEventsProducer.sendUpdatedOfferToDriver({
        driver,
        rideRequested: pending.rideRequested,
        updatedOfferNgn: broadcastOfferNgn,
        expiresAt,
        group: pending.group,
      });

      console.log(`[ride-service] rider counter-offer on ride ${event.rideId} to driver ${event.driverId}: ₦${event.counterOfferNgn}`);
    } else {
      // Send updated offer to ALL candidate drivers (WhatsApp flow — no specific driver targeted)
      if (pending.candidates.length > 0) {
        await Promise.all(
          pending.candidates.map((driver) =>
            rideEventsProducer.sendUpdatedOfferToDriver({
              driver,
              rideRequested: pending.rideRequested,
              updatedOfferNgn: broadcastOfferNgn,
              expiresAt,
              group: pending.group,
            }),
          ),
        );
        console.log(`[ride-service] rider counter-offer on ride ${event.rideId} sent to ${pending.candidates.length} drivers: ₦${event.counterOfferNgn}`);
        // Analytics (not awaited): the search went out again, one round more.
        const candidates = whoCanTake(pending.candidates).map((d) => d.driverId);
        void studioCaptureClient.lastRound(event.rideId).then((round) => studioCaptureClient.notePings(event.rideId, candidates, Math.max(1, round) + 1));
      }
    }
  }

  async function handleOfferAccepted(event: RideOfferAcceptedEvent): Promise<void> {
    const pending = state.pendingMatchesByRideId.get(event.rideId);

    // The rider on the event must be the ride's own. Anyone else's accept does nothing.
    const owned = await rideClient.findStanding(event.rideId).catch(() => undefined);
    if (owned && owned.riderId !== event.riderId) {
      console.warn('[ride-service] offer accepted by someone who is not the ride\'s rider — ignored', { rideId: event.rideId, userId: event.riderId });
      return;
    }

    // The ride may have ended (the rider cancelled while the accept was in
    // flight) or gone to another driver: no assignment then. Assigning anyway
    // re-armed the rider's released hold on a cancelled ride.
    const ride = await rideClient.findById(event.rideId).catch(() => null);
    // A search that only timed out is not closed: assignDriver revives it (a rider
    // adding money for a driver they chose, or a late bid accepted).
    const timedOutOnly = ride?.status === 'CANCELLED' && ride.cancelStage === 'BEFORE_MATCH' && ride.cancelReason === SEARCH_TIMED_OUT_REASON;
    const closed = ride && !timedOutOnly && (
      ride.status === 'CANCELLED' || ride.status === 'COMPLETED' || ride.status === 'DISPUTED'
      || (ride.driverId !== null && ride.driverId !== event.driverId)
    );
    if (closed) {
      console.warn('[ride-service] offer accepted for a ride that is closed or taken — not assigned', {
        rideId: event.rideId,
        driverId: event.driverId,
        status: ride.status,
        actualDriverId: ride.driverId,
      });
      if (pending?.timeout && ride.status === 'CANCELLED') clearTimeout(pending.timeout);
      await rideEventsProducer.rideAssignmentFailed({
        eventType: 'RIDE_ASSIGNMENT_FAILED',
        rideId: event.rideId,
        riderId: event.riderId,
        driverId: event.driverId,
        driverUserId: event.driverUserId,
        reason: 'ride_closed',
        timestamp: new Date().toISOString(),
      }).catch((err) => {
        console.error('[ride-service] could not report a failed assignment', {
          rideId: event.rideId,
          error: (err as any)?.message ?? err,
        });
      });
      return;
    }

    // One driver, one trip, decided here and before anyone is told. The assignment is written now,
    // under a lock on the driver (rideClient.assignDriver), so two riders who picked the same driver
    // inside the Kafka lag cannot both get "Driver found": the second is refused before RIDE_DRIVER_ASSIGNED
    // is published and its search goes on. The same driver already on THIS ride (a redelivery of the
    // accept, after a write whose announcement did not go out) is not a refusal: it goes on to announce.
    const failAssignment = async (reason: 'driver_busy' | 'ride_closed') => {
      await rideEventsProducer.rideAssignmentFailed({
        eventType: 'RIDE_ASSIGNMENT_FAILED',
        rideId: event.rideId,
        riderId: event.riderId,
        driverId: event.driverId,
        driverUserId: event.driverUserId,
        reason,
        timestamp: new Date().toISOString(),
      }).catch((err) => {
        console.error('[ride-service] could not report a failed assignment', {
          rideId: event.rideId,
          error: (err as any)?.message ?? err,
        });
      });
    };
    // A database error is retried (this service never sees the event again: a throw ends in the dead-letter
    // queue). Still failing, nothing is announced and the rider is told the driver is no longer available.
    // Only a database that is briefly unreachable or busy is worth retrying (connection, timeout, pool, deadlock),
    // and never past a total of about 8 seconds.
    const TRANSIENT = new Set(['P1001', 'P1008', 'P1017', 'P2024', 'P2028', 'P2034']);
    const startedAt = Date.now();
    const withRetries = async <T>(work: () => Promise<T>): Promise<T> => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await work();
        } catch (err) {
          const wait = assignRetryDelaysMs[attempt];
          if (!TRANSIENT.has((err as { code?: string })?.code ?? '') || wait === undefined || Date.now() - startedAt + wait > 8_000) throw err;
          console.warn('[ride-service] driver assignment write failed, retrying', { rideId: event.rideId, driverId: event.driverId, attempt: attempt + 1, error: (err as any)?.message ?? err });
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
      }
    };
    // A ride for later sealed more than 15 min before pickup (SCHEDULED_BOOK_AHEAD, Timi 23 Dec 2026): booked, not
    // live. The money is held (the accept held it), the driver stays free, and it goes live 15 min before.
    const bookAheadFor = ride?.scheduledFor && !pending?.group && bookAheadApplies(ride) ? ride.scheduledFor : null;
    if (bookAheadFor) {
      await bookAhead(event, bookAheadFor, pending, withRetries, failAssignment);
      return;
    }

    try {
      const assigned = await withRetries(() => rideClient.assignDriver(event.rideId, event.driverId, {
        agreedFareNgn: event.agreedFareNgn,
        paymentMethod: event.paymentMethod,
        riderId: event.riderId,
      }));
      if (assigned.busy) {
        // The rider's search goes on: they pick another offer. Cancelling the whole ride here threw
        // away every other driver's offer for one who had just been taken.
        console.warn('[ride-service] offer accepted for a driver already on a trip — back to choosing', {
          rideId: event.rideId,
          driverId: event.driverId,
        });
        await failAssignment('driver_busy');
        return;
      }
      if (assigned.count === 0) {
        // A failed read is retried like a failed write; a ride with no row at all (a group anchor) announces.
        // findById throws P2025 for a ride with no row: that is an answer (null), not a failure.
        const now = await withRetries(() => rideClient.findById(event.rideId).catch((err) => {
          if ((err as { code?: string })?.code === 'P2025') return null;
          throw err;
        }));
        // A group's last seat after a restart (the group is only in memory): its match request says it is grouped.
        const groupedRequest = !now && !pending?.group
          ? await withRetries(() => groupRideClient.findMatchRequestById(event.rideId))
          : null;
        if (!now && !pending?.group && !(groupedRequest?.status === 'GROUPED' && groupedRequest.groupId)) {
          // No ride row and no group anchor held here: nothing to assign this driver to.
          console.warn('[ride-service] offer accepted for a ride this service does not know — not assigned', { rideId: event.rideId, driverId: event.driverId });
          await failAssignment('ride_closed');
          return;
        }
        if (now && now.driverId !== event.driverId) {
          console.warn('[ride-service] offer accepted for a ride that is closed or taken — not assigned', {
            rideId: event.rideId,
            driverId: event.driverId,
            status: now.status,
            actualDriverId: now.driverId,
          });
          if (pending?.timeout && now.status === 'CANCELLED') clearTimeout(pending.timeout);
          await failAssignment('ride_closed');
          return;
        }
      }
    } catch (err) {
      // The database could not say, even after the retries: nothing is announced (an announcement
      // here is what the lock exists to prevent). The rider is told the driver is no longer available
      // and their search and other offers go on.
      console.error('[ride-service] driver assignment could not be written — not announced', {
        rideId: event.rideId,
        driverId: event.driverId,
        error: (err as any)?.message ?? err,
      });
      await failAssignment('driver_busy');
      return;
    }
    // Pending match state is in-memory only, so a restart or a consumer-group
    // rebalance between RIDE_REQUESTED and the rider accepting wipes it. This
    // used to `return` silently — and on the WhatsApp path the rider's fare is
    // already held by then, so the money sat locked with no driver assigned and
    // nothing logged. Rebuild what we can from the database and go on: the
    // accept has to survive, everything below it is presentation detail.
    if (!pending) {
      console.warn('[ride-service] offer accepted with no pending match — rebuilding from DB', {
        rideId: event.rideId,
        riderId: event.riderId,
        driverId: event.driverId,
      });
    }

    // Look up stored counter-offer driver info, fallback to in-memory pool for vehicle details
    const counterOfferInfo = pending?.counterOfferDrivers.get(event.driverId);
    const poolDriver = pending?.candidates.find((d) => d.driverId === event.driverId)
      ?? state.onlineDrivers.get(event.driverId);

    // The driver's name, rating and car come from the database, never from a bid's own words.
    const dbDriver = await driverClient.findById(event.driverId).catch((err) => {
      console.warn('[ride-service] driver lookup failed while rebuilding assignment', {
        rideId: event.rideId,
        driverId: event.driverId,
        error: (err as any)?.message ?? err,
      });
      return null;
    });

    // Publish RIDE_DRIVER_ASSIGNED. The write above is already saved: if this fails and nothing undoes
    // it, the ride stays DRIVER_ASSIGNED with nobody told (the driver then refuses every bid, the rider
    // every new ride). So it is put back to matching, the search ends by its own rules, and the error goes on.
    const assignedEvent: RideDriverAssignedEvent = {
      eventType: 'RIDE_DRIVER_ASSIGNED',
      rideId: event.rideId,
      riderId: event.riderId,
      driverId: event.driverId,
      driverUserId: event.driverUserId,
      driverName: dbDriver?.user?.name ?? counterOfferInfo?.driverName ?? 'Driver',
      driverRating: dbDriver?.rating != null ? Number(dbDriver.rating) : counterOfferInfo?.driverRating ?? 5.0,
      vehiclePlate: dbDriver?.vehiclePlate ?? poolDriver?.vehiclePlate ?? counterOfferInfo?.vehiclePlate ?? '',
      vehicleModel: dbDriver?.vehicleModel ?? poolDriver?.vehicleModel ?? counterOfferInfo?.vehicleModel ?? '',
      etaSeconds: counterOfferInfo?.etaSeconds ?? 0,
      agreedFareNgn: event.agreedFareNgn,
      lockedFareNgn: event.agreedFareNgn,
      paymentMethod: event.paymentMethod,
      // Everyone who got this request hears it is taken, not only those who bid.
      offeredDriverUserIds: [...new Set((pending?.candidates ?? []).map((driver) => driver.userId))]
        .filter((userId) => userId !== event.driverUserId),
      timestamp: new Date().toISOString(),
    };
    try {
      await rideEventsProducer.rideDriverAssigned(assignedEvent);
      // Announced: the search's clock is over. (Not before: a failed announcement leaves the clock to end the search.)
      if (pending?.timeout) clearTimeout(pending.timeout);
    } catch (err) {
      console.error('[ride-service] RIDE_DRIVER_ASSIGNED could not be published — ride put back to matching', {
        rideId: event.rideId,
        driverId: event.driverId,
        error: (err as any)?.message ?? err,
      });
      await rideClient.reopenForMatching(event.rideId, event.driverId).catch((reopenErr) => {
        console.error('[ride-service] CRITICAL: could not put the ride back to matching', { rideId: event.rideId, error: (reopenErr as any)?.message ?? reopenErr });
      });
      // The publish may have reached Kafka although it threw: the lifecycle handler would then book the
      // ride again, while the failure below releases the hold. Marked, it skips that event, so the outcome
      // is always "not booked, hold released".
      // Keyed on this announcement's own timestamp, so a later, legitimate booking of the same driver on the same
      // ride is never skipped; and forgotten after ten minutes if that announcement never arrives.
      const marker = `${event.rideId}:${event.driverId}:${assignedEvent.timestamp}`;
      const reopenedSet = (state.reopenedAssignments ??= new Set());
      reopenedSet.add(marker);
      setTimeout(() => reopenedSet.delete(marker), 10 * 60_000).unref();
      // So the gateway lets go of this driver's hold and acceptance mark; the search's clock (still running) ends it.
      await failAssignment('driver_busy');
      throw err;
    }

    // Group rides: the solo RIDE_DRIVER_ASSIGNED above is keyed to the anchor
    // rideId only, so the other members would never hear a driver was found.
    // Tell the whole group.
    if (pending?.group) {
      await rideEventsProducer.groupRideDriverAssigned({
        eventType: 'GROUP_RIDE_DRIVER_ASSIGNED',
        groupId: pending.group.groupId,
        rideIds: pending.group.rideIds,
        riderIds: pending.group.riderIds,
        driverId: event.driverId,
        driverUserId: event.driverUserId,
        driverName: dbDriver?.user?.name ?? counterOfferInfo?.driverName ?? 'Driver',
        driverRating: dbDriver?.rating != null ? Number(dbDriver.rating) : counterOfferInfo?.driverRating ?? 5.0,
        vehiclePlate: dbDriver?.vehiclePlate ?? poolDriver?.vehiclePlate ?? counterOfferInfo?.vehiclePlate ?? '',
        vehicleModel: dbDriver?.vehicleModel ?? poolDriver?.vehicleModel ?? counterOfferInfo?.vehicleModel ?? '',
        etaSeconds: counterOfferInfo?.etaSeconds ?? 0,
        timestamp: new Date().toISOString(),
      }).catch((err) => {
        console.warn('[ride-service] failed to publish GROUP_RIDE_DRIVER_ASSIGNED', {
          groupId: pending.group?.groupId,
          error: (err as any)?.message ?? err,
        });
      });
    }

    // Clean up pending state
    state.pendingMatchesByRideId.delete(event.rideId);
  }

  /**
   * The rider chose this driver for a ride for later well ahead: written as BOOKED under the lock on the driver (two
   * riders cannot book one driver for the same hour), then announced as RIDE_BOOKED. Nothing goes live: no trip
   * code, no "driver on the way", the driver's other bids stay. A failed announcement puts it back to the search.
   */
  async function bookAhead(
    event: RideOfferAcceptedEvent,
    scheduledFor: Date,
    pending: PendingRideMatch | undefined,
    withRetries: <T>(work: () => Promise<T>) => Promise<T>,
    failAssignment: (reason: 'driver_busy' | 'ride_closed') => Promise<void>,
  ): Promise<void> {
    try {
      const booked = await withRetries(() => rideClient.bookDriver(event.rideId, event.driverId, {
        agreedFareNgn: event.agreedFareNgn,
        paymentMethod: event.paymentMethod,
        riderId: event.riderId,
        scheduledFor,
      }));
      if (booked.clash) {
        console.warn('[ride-service] driver already booked near that time — back to choosing', { rideId: event.rideId, driverId: event.driverId });
        await failAssignment('driver_busy');
        return;
      }
      if (booked.count === 0) {
        // The same booking again (a redelivery) is announced again; anything else is closed or taken.
        const now = await rideClient.findById(event.rideId).catch(() => null);
        if (!now || now.status !== 'BOOKED' || now.driverId !== event.driverId) {
          await failAssignment('ride_closed');
          return;
        }
      }
    } catch (err) {
      console.error('[ride-service] booking ahead could not be written — not announced', { rideId: event.rideId, driverId: event.driverId, error: (err as any)?.message ?? err });
      await failAssignment('driver_busy');
      return;
    }

    const counterOfferInfo = pending?.counterOfferDrivers.get(event.driverId);
    const poolDriver = pending?.candidates.find((d) => d.driverId === event.driverId) ?? state.onlineDrivers.get(event.driverId);
    const dbDriver = await driverClient.findById(event.driverId).catch(() => null);
    const bookedEvent: RideBookedEvent = {
      eventType: 'RIDE_BOOKED',
      rideId: event.rideId,
      riderId: event.riderId,
      driverId: event.driverId,
      driverUserId: event.driverUserId,
      driverName: dbDriver?.user?.name ?? counterOfferInfo?.driverName ?? 'Driver',
      driverRating: dbDriver?.rating != null ? Number(dbDriver.rating) : counterOfferInfo?.driverRating ?? 5.0,
      vehiclePlate: dbDriver?.vehiclePlate ?? poolDriver?.vehiclePlate ?? counterOfferInfo?.vehiclePlate ?? '',
      vehicleModel: dbDriver?.vehicleModel ?? poolDriver?.vehicleModel ?? counterOfferInfo?.vehicleModel ?? '',
      agreedFareNgn: event.agreedFareNgn,
      paymentMethod: event.paymentMethod,
      scheduledFor: scheduledFor.toISOString(),
      offeredDriverUserIds: [...new Set((pending?.candidates ?? []).map((driver) => driver.userId))].filter((userId) => userId !== event.driverUserId),
      timestamp: new Date().toISOString(),
    };
    try {
      await rideEventsProducer.rideBooked(bookedEvent);
    } catch (err) {
      console.error('[ride-service] RIDE_BOOKED could not be published — ride put back to matching', { rideId: event.rideId, error: (err as any)?.message ?? err });
      await rideClient.reopenForMatching(event.rideId, event.driverId).catch(() => undefined);
      await failAssignment('driver_busy');
      throw err;
    }
    // Booked: this search is over (its clock and its place in memory).
    clearPendingMatch(event.rideId);
    console.info('[ride-service] ride for later booked ahead', { rideId: event.rideId, driverId: event.driverId, scheduledFor: scheduledFor.toISOString() });
  }

  function handleDriverRejected(event: RideDriverRejectedEvent): void {
    const pending = state.pendingMatchesByRideId.get(event.rideId);
    if (!pending) return;

    // Remove driver from candidates
    pending.candidates = pending.candidates.filter((d) => d.driverId !== event.driverId);
    pending.attemptedDriverIds.add(event.driverId);
  }

  function handleRouteUpdateRequested(event: RideRouteUpdateRequestedEvent): void {
    const pending = state.pendingMatchesByRideId.get(event.rideId);
    if (!pending) return;

    pending.rideRequested = {
      ...pending.rideRequested,
      destination: event.destination,
      stops: event.stops,
      plannedDistanceKm: event.plannedDistanceKm ?? pending.rideRequested.plannedDistanceKm,
      plannedDurationSeconds:
        event.plannedDurationSeconds ?? pending.rideRequested.plannedDurationSeconds,
      fareEstimateNgn: event.fareEstimateNgn ?? pending.rideRequested.fareEstimateNgn,
      timestamp: event.timestamp,
    };
  }

  function startBidTimeout(event: RideRequestedEvent, windowMs: number = BID_TIMEOUT_MS): void {
    const pending = state.pendingMatchesByRideId.get(event.rideId);

    const timeout: NodeJS.Timeout = setTimeout(() => {
      void (async () => {
        // A listed ride for later gone quiet (Timi, 25 Dec 2026): back to the list, not ended. Its row stays open in
        // the database (drivers find it in their feed and bid); nothing of it is kept here. Read from the row: a
        // rebuilt event does not name its channel.
        if (event.scheduled === true && !event.groupTrip) {
          const row = await rideClient.findById(event.rideId).catch(() => null);
          if (row && (row.status === 'REQUESTED' || row.status === 'MATCHING') && isListed(row)) {
            if (state.pendingMatchesByRideId.get(event.rideId)?.timeout === timeout) {
              clearPendingMatch(event.rideId);
              state.routeByRideId.delete(event.rideId);
            }
            console.info('[ride-service] ride for later listed again', { rideId: event.rideId });
            return;
          }
          // Past go-live with its last search ending early (booked 16-21 min ahead, or woken late): searched once more,
          // drivers given the card again, so it is not ended with 10 min or more still to go before pickup.
          const leftMs = row?.scheduledFor ? row.scheduledFor.getTime() - 10 * 60_000 - Date.now() : 0;
          if (row && (row.status === 'REQUESTED' || row.status === 'MATCHING') && listedUntil(row) !== null && leftMs >= 2 * 60_000
            && state.pendingMatchesByRideId.get(event.rideId)?.timeout === timeout) {
            const again = await rebuildPending(event.rideId).catch(() => null);
            if (again) {
              console.info('[ride-service] ride for later: last search runs on', { rideId: event.rideId });
              return;
            }
          }
        }
        await rideEventsProducer.rideBidTimeout({
          eventType: 'RIDE_BID_TIMEOUT',
          rideId: event.rideId,
          riderId: event.riderId,
          timestamp: new Date().toISOString(),
        });
      })().catch((err) => {
        console.warn(`[ride-service] bid timeout publish failed:`, (err as any)?.message ?? err);
      });
    }, windowMs);
    timeout.unref();
    const closesAt = Date.now() + windowMs;

    if (pending) {
      pending.timeout = timeout;
      pending.closesAt = closesAt;
    } else {
      // No drivers found — create a minimal pending entry for the timeout
      state.pendingMatchesByRideId.set(event.rideId, {
        rideRequested: event,
        candidates: [],
        attemptedDriverIds: new Set(),
        offeredDriverId: null,
        timeout,
        closesAt,
        counterOfferDrivers: new Map(),
      });
    }
  }

  /** The ride row as the event that started it — for auctions the service has to rebuild. */
  function rideRequestedFromRow(
    ride: NonNullable<Awaited<ReturnType<typeof rideClient.findById>>>,
    /** The planned trip time when known (a ride for later keeps it on its booking; the ride row has none yet). */
    plannedDurationSeconds?: number,
  ): RideRequestedEvent {
    const stops = ride.routeStops
      .filter((stop) => stop.type === 'INTERMEDIATE' && stop.status !== 'COMPLETED')
      .map((stop) => ({ lat: stop.lat, lng: stop.lng, address: stop.address }));
    // The planned trip: `distanceKm` is only the driven one, empty before the trip, so a rebuilt or woken search's
    // cards read "--" for Distance (Timi, 27 Dec 2026).
    const plannedKm = ride.plannedDistanceKm ?? ride.distanceKm ?? undefined;
    const distanceKm = plannedKm ?? 0;
    const pricing = calculateSuggestedFare(distanceKm, {
      origin: { lat: ride.pickupLat, lng: ride.pickupLng },
      destination: { lat: ride.destLat, lng: ride.destLng },
    });
    const quotedFareNgn = ride.fareEstimateNgn !== null && ride.fareEstimateNgn !== undefined
      ? Number(ride.fareEstimateNgn)
      : pricing.suggestedFareNgn;
    const riderOfferNgn =
      ride.riderOfferNgn !== null && ride.riderOfferNgn !== undefined
        ? Number(ride.riderOfferNgn)
        : pricing.suggestedFareNgn;
    return {
      eventType: 'RIDE_REQUESTED',
      rideId: ride.id,
      riderId: ride.riderId,
      pickup: { lat: ride.pickupLat, lng: ride.pickupLng, address: ride.pickupAddress },
      destination: { lat: ride.destLat, lng: ride.destLng, address: ride.destAddress },
      stops: stops.slice(0, 5),
      fareEstimateNgn:
        ride.fareEstimateNgn !== null && ride.fareEstimateNgn !== undefined
          ? Number(ride.fareEstimateNgn)
          : pricing.suggestedFareNgn,
      paymentMethod: ride.paymentMethod === 'CASH' ? 'CASH' : 'WALLET',
      riderOfferNgn,
      // The fare the ride was quoted at, not one rebuilt from distance: a quote
      // also follows the trip's time and how busy the area was.
      suggestedFareNgn: quotedFareNgn,
      minOfferNgn: offerLimitsNgn(quotedFareNgn).minOfferNgn,
      ratePerKmNgn: pricing.ratePerKmNgn,
      plannedDistanceKm: plannedKm,
      plannedDurationSeconds: plannedDurationSeconds ?? ride.durationSeconds ?? undefined,
      ...(tripDetailsFromRow(ride) ? { tripDetails: tripDetailsFromRow(ride) } : {}),
      // A ride for later stays one when its search is rebuilt: the card still says so.
      ...(ride.scheduledFor ? { scheduled: true, scheduledFor: ride.scheduledFor.toISOString() } : {}),
      // A group trip keeps its riders' stops when its search is rebuilt (a restart).
      ...(ride.groupRole === 'TRIP' && Array.isArray(ride.groupStops) ? { groupTrip: { stops: ride.groupStops as Array<{ rideId: string; kind: 'pickup' | 'dropoff'; lat: number; lng: number; address: string }> } } : {}),
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Put a live search back into memory from its ride row: re-run matching, offer
   * it to every nearby driver (their apps replace cards by ride id, so a driver
   * who already has it sees nothing new), and arm what is left of its window.
   * Null when the ride is not open any more. `excludeDriverId` keeps a driver
   * who just walked away from being offered the same job again.
   */
  async function rebuildPending(
    rideId: string,
    options: { excludeDriverId?: string; resetStatus?: boolean } = {},
  ): Promise<PendingRideMatch | null> {
    const ride = await rideClient.findById(rideId).catch((err) => {
      console.error('[ride-service] cannot rebuild search — ride lookup failed', {
        rideId,
        error: (err as any)?.message ?? err,
      });
      return null;
    });
    if (!ride) return null;
    if (ride.status === 'COMPLETED' || ride.status === 'CANCELLED') return null;
    // A rider in a group: searched for only as the group (a price change or a late bid never revives their own search).
    if (ride.groupRole === 'SEAT') return null;
    if (options.resetStatus) {
      // Only after the assigned driver cancelled, and only while the ride is still
      // theirs: a redelivered cancel finds it reopened (or another driver's) and
      // changes nothing — no reset, no second broadcast.
      if (options.excludeDriverId && ride.driverId !== options.excludeDriverId) return null;
      const reopened = await rideClient.reopenForMatching(rideId, options.excludeDriverId).catch((err) => {
        console.warn('[ride-service] could not reset ride to MATCHING', { rideId, error: (err as any)?.message ?? err });
        return null;
      });
      if (options.excludeDriverId && reopened?.count === 0) return null;
    } else if (ride.status !== 'REQUESTED' && ride.status !== 'MATCHING') {
      return null;
    }

    const booked = ride.scheduledFor ? await scheduledRideClient.findByRequestedRideId(ride.id).catch(() => null) : null;
    const rideRequested = rideRequestedFromRow(ride, booked?.plannedDurationSeconds ?? undefined);
    state.routeByRideId.set(ride.id, [
      ...rideRequested.stops.map((stop, index) => ({ stopOrder: index, type: 'intermediate' as const, status: 'pending' as const, lat: stop.lat, lng: stop.lng, address: stop.address })),
      { stopOrder: rideRequested.stops.length, type: 'final' as const, status: 'pending' as const, lat: ride.destLat, lng: ride.destLng, address: ride.destAddress },
    ]);

    const result = await matchDriver({ rideEnv, onlineDrivers: state.onlineDrivers, rideRequested });
    const drivers = result.ok
      ? result.drivers.filter((driver) => driver.driverId !== options.excludeDriverId)
      : [];

    const attemptedDriverIds = new Set<string>();
    if (options.excludeDriverId) attemptedDriverIds.add(options.excludeDriverId);

    const existing = state.pendingMatchesByRideId.get(ride.id);
    if (existing?.timeout) clearTimeout(existing.timeout);
    const pending: PendingRideMatch = {
      rideRequested,
      candidates: drivers,
      attemptedDriverIds,
      offeredDriverId: null,
      timeout: null,
      counterOfferDrivers: new Map(),
    };
    state.pendingMatchesByRideId.set(ride.id, pending);

    // What is left of the window, never less than a minute: the rider is told either
    // way, and a re-match with no drivers left must not strand them in a silent search.
    const elapsedMs = Date.now() - (ride.reopenedAt ?? ride.createdAt).getTime();
    // A ride for later woken from the list (a bid, a new price, go-live) searches a full window: it was not running.
    const fromList = listedUntil(ride) !== null;
    startBidTimeout(rideRequested, options.resetStatus || fromList ? BID_TIMEOUT_MS : Math.max(REBUILT_MIN_WINDOW_MS, BID_TIMEOUT_MS - elapsedMs));

    if (drivers.length > 0) {
      await rideEventsProducer.broadcastRideOffer({
        drivers,
        rideRequested,
        expiresAt: searchClock(pending),
      });
    }
    console.info('[ride-service] search rebuilt from the database', {
      rideId: ride.id,
      drivers: drivers.length,
      ageSeconds: Math.round(elapsedMs / 1000),
      reason: options.excludeDriverId ? 'driver cancelled' : 'not in memory',
    });
    return pending;
  }

  /**
   * On start: every solo search still inside its window goes back into memory.
   * The auction used to live in this process only, so a deploy mid-search left
   * riders changing their price into the void and late drivers offered nothing,
   * until the stale sweep closed the ride. Group seats are the group dispatcher's.
   */
  async function rehydrateOpenSearches(): Promise<number> {
    const open = await rideClient.findOpenSearches(BID_TIMEOUT_MS).catch((err) => {
      console.error('[ride-service] could not load open searches on start', { error: (err as any)?.message ?? err });
      return [];
    });
    let rebuilt = 0;
    for (const ride of open) {
      if (state.pendingMatchesByRideId.has(ride.id)) continue;
      // A seat of a group trip is not searching on its own (the trip is): rebuilding it would restart its clock.
      if (ride.groupRole === 'SEAT') continue;
      if (await rebuildPending(ride.id)) rebuilt += 1;
    }
    if (open.length > 0) console.info('[ride-service] open searches on start', { found: open.length, rebuilt });
    return rebuilt;
  }

  /**
   * A driver bailing after they accepted is not the end of the ride — the rider
   * is still standing there. Put it back into matching and offer it to every
   * nearby driver except the one who left.
   */
  async function redispatchAfterDriverCancel(event: RideCancelledEvent): Promise<void> {
    const pending = await rebuildPending(event.rideId, { excludeDriverId: event.driverId ?? undefined, resetStatus: true });
    if (!pending) return;
    if (whoCanTake(pending.candidates).length === 0) {
      console.log(`[ride-service] driver ${event.driverId} cancelled ride ${event.rideId}; no other drivers available`);
      return;
    }
    console.log(`[ride-service] driver ${event.driverId} cancelled ride ${event.rideId} — re-broadcast to ${whoCanTake(pending.candidates).length} drivers`);
  }

  function clearPendingMatch(rideId: string): void {
    const pending = state.pendingMatchesByRideId.get(rideId);
    if (pending?.timeout) clearTimeout(pending.timeout);
    state.pendingMatchesByRideId.delete(rideId);
  }

  function returnAssignedDriverToPool(rideId: string): void {
    const assignedDriver = state.assignedDriversByRideId.get(rideId);
    state.rideParticipantsByRideId.delete(rideId);
    if (!assignedDriver) return;

    const gps = state.gpsByRideId.get(rideId);
    state.onlineDrivers.set(assignedDriver.driverId, {
      ...assignedDriver,
      lat: gps?.lastLat ?? assignedDriver.lat,
      lng: gps?.lastLng ?? assignedDriver.lng,
    });
    state.assignedDriversByRideId.delete(rideId);
  }
}
