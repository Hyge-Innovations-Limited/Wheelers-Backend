import {
  Prisma,
  ReferralCashbackUsageStatus,
  ScheduledRidePaymentMethod,
  ScheduledRideStatus,
} from '@prisma/client';
import { prisma } from '../prisma';
import type { TripDetails } from '@wheleers/config';

type ScheduledStopInput = {
  lat: number;
  lng: number;
  address: string;
};

function serializeStops(stops: ScheduledStopInput[]): Prisma.InputJsonValue {
  return stops as unknown as Prisma.InputJsonValue;
}

function parseStops(value: Prisma.JsonValue | null | undefined): ScheduledStopInput[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((item) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        return null;
      }

      const record = item as Record<string, unknown>;
      return {
        lat: typeof record.lat === 'number' ? record.lat : 0,
        lng: typeof record.lng === 'number' ? record.lng : 0,
        address: typeof record.address === 'string' ? record.address : '',
      };
    })
    .filter((item): item is ScheduledStopInput => item !== null)
    .filter((item) => Number.isFinite(item.lat) && Number.isFinite(item.lng) && item.address.length > 0);
}

export const scheduledRideClient = {
  create: (data: {
    id?: string;
    riderId: string;
    scheduledFor: Date;
    paymentMethod?: ScheduledRidePaymentMethod;
    pickupLat: number;
    pickupLng: number;
    pickupAddress: string;
    destLat: number;
    destLng: number;
    destAddress: string;
    stops?: ScheduledStopInput[];
    plannedDistanceKm?: number;
    plannedDurationSeconds?: number;
    fareEstimateNgn?: number;
    /** The rider's own price (checked against the minimum by the route). Absent: the suggested price. */
    riderOfferNgn?: number;
    /** "WHATSAPP" for a ride booked on the ride page: its search is a WhatsApp search. Absent: the app. */
    channel?: 'WHATSAPP';
    /** People, luggage, pet and a note, for its search. Absent: none given. */
    tripDetails?: TripDetails;
    /** When its search opens (booked ahead: now). Absent: the dispatch lead before scheduledFor. */
    dispatchAt?: Date;
  }) =>
    prisma.scheduledRide.create({
      data: {
        id: data.id,
        riderId: data.riderId,
        scheduledFor: data.scheduledFor,
        paymentMethod: data.paymentMethod ?? ScheduledRidePaymentMethod.WALLET_BALANCE,
        pickupLat: data.pickupLat,
        pickupLng: data.pickupLng,
        pickupAddress: data.pickupAddress,
        destLat: data.destLat,
        destLng: data.destLng,
        destAddress: data.destAddress,
        stops: serializeStops(data.stops ?? []),
        plannedDistanceKm: data.plannedDistanceKm,
        plannedDurationSeconds: data.plannedDurationSeconds,
        fareEstimateNgn: data.fareEstimateNgn,
        ...(data.riderOfferNgn !== undefined ? { riderOfferNgn: data.riderOfferNgn } : {}),
        ...(data.channel ? { channel: data.channel } : {}),
        ...(data.tripDetails ? { tripDetails: data.tripDetails as unknown as Prisma.InputJsonValue } : {}),
        ...(data.dispatchAt ? { dispatchAt: data.dispatchAt } : {}),
      },
    }),

  /** withStarted: also rides for later whose search began and whose pickup is still ahead (a BOOKED one waits there). */
  findByRider: (riderId: string, limit = 20, cursor?: string, options?: { withStarted?: boolean }) =>
    prisma.scheduledRide.findMany({
      where: {
        riderId,
        ...(options?.withStarted
          ? {
              OR: [
                { status: { in: [ScheduledRideStatus.SCHEDULED, ScheduledRideStatus.DISPATCHING] } },
                { status: ScheduledRideStatus.DISPATCHED, scheduledFor: { gt: new Date() } },
              ],
            }
          : { status: { in: [ScheduledRideStatus.SCHEDULED, ScheduledRideStatus.DISPATCHING] } }),
      },
      orderBy: { scheduledFor: 'asc' },
      take: limit,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }),

  cancel: (id: string, riderId: string, reason?: string) =>
    prisma.scheduledRide.updateMany({
      where: {
        id,
        riderId,
        status: { in: [ScheduledRideStatus.SCHEDULED, ScheduledRideStatus.DISPATCHING] },
      },
      data: {
        status: ScheduledRideStatus.CANCELLED,
        cancellationReason: reason,
        cancelledAt: new Date(),
      },
    }),

  claimForDispatch: async (id: string) => {
    const result = await prisma.scheduledRide.updateMany({
      where: {
        id,
        status: ScheduledRideStatus.SCHEDULED,
      },
      data: {
        status: ScheduledRideStatus.DISPATCHING,
      },
    });

    if (result.count === 0) {
      return null;
    }

    return prisma.scheduledRide.findUniqueOrThrow({ where: { id } });
  },

  markDispatched: (id: string, rideId: string) =>
    prisma.scheduledRide.update({
      where: { id },
      data: {
        status: ScheduledRideStatus.DISPATCHED,
        requestedRideId: rideId,
        dispatchedAt: new Date(),
      },
    }),

  releaseClaim: (id: string) =>
    prisma.scheduledRide.updateMany({
      where: {
        id,
        status: ScheduledRideStatus.DISPATCHING,
      },
      data: {
        status: ScheduledRideStatus.SCHEDULED,
      },
    }),

  expireMissed: (before: Date) =>
    prisma.scheduledRide.updateMany({
      where: {
        status: ScheduledRideStatus.SCHEDULED,
        scheduledFor: { lt: before },
      },
      data: {
        status: ScheduledRideStatus.EXPIRED,
      },
    }),

  /**
   * Atomically:
   *   1. Transitions ride DISPATCHING → DISPATCHED and records requestedRideId.
   *   2. Inserts an OutboxEvent with the RIDE_REQUESTED payload.
   *
   * If Kafka is down, the ride is still marked DISPATCHED in the DB.
   * The outbox publisher will deliver the event when Kafka recovers.
   *
   * Safe to call only after claimForDispatch has returned a non-null result.
   */
  markDispatchedWithOutbox: async (params: {
    id: string;
    rideId: string;
    outbox: { topic: string; key: string; payload: unknown };
  }) => {
    const [ride] = await prisma.$transaction(async (tx) => {
      // Only a ride still being dispatched: one cancelled in the instant between
      // the claim and this update stays cancelled, and no search goes out
      // (the update finds nothing, throws, and the whole transaction is undone).
      const dispatchedRide = await tx.scheduledRide.update({
        where: { id: params.id, status: ScheduledRideStatus.DISPATCHING },
        data: {
          status: ScheduledRideStatus.DISPATCHED,
          requestedRideId: params.rideId,
          dispatchedAt: new Date(),
        },
      });
      await tx.referralCashbackUsage.updateMany({
        where: {
          rideId: params.id,
          status: ReferralCashbackUsageStatus.RESERVED,
        },
        data: {
          rideId: params.rideId,
        },
      });
      await tx.outboxEvent.create({
        data: {
          topic: params.outbox.topic,
          key: params.outbox.key,
          payload: params.outbox.payload as Prisma.InputJsonValue,
        },
      });
      return [dispatchedRide] as const;
    });
    return ride;
  },

  /**
   * Returns scheduled rides that are past their dispatch window but still
   * have status = SCHEDULED (i.e. the BullMQ job was lost or never created).
   *
   * `dispatchBefore` should be `now + leadTimeMs`.
   */
  // Due: its own search time has come (dispatchAt), or, with none set, its pickup is inside the dispatch lead.
  findDueForDispatch: (dispatchBefore: Date, limit = 10, now = new Date()) =>
    prisma.scheduledRide.findMany({
      where: {
        status: ScheduledRideStatus.SCHEDULED,
        OR: [
          { dispatchAt: { lte: now } },
          { dispatchAt: null, scheduledFor: { lte: dispatchBefore } },
        ],
      },
      orderBy: { scheduledFor: 'asc' },
      take: limit,
    }),

  /**
   * Find rides stuck in DISPATCHING for more than `stuckAfterMs` ms.
   * These are rides where claimForDispatch ran but markDispatchedWithOutbox
   * never completed (worker crash). Reset them to SCHEDULED for re-dispatch.
   */
  releaseStuckDispatching: (stuckAfterMs = 60_000) =>
    prisma.scheduledRide.updateMany({
      where: {
        status: ScheduledRideStatus.DISPATCHING,
        // Prisma doesn't have updatedAt by default — use scheduledFor as proxy,
        // or add an `updatedAt` field. If updatedAt exists:
        updatedAt: { lt: new Date(Date.now() - stuckAfterMs) },
      },
      data: { status: ScheduledRideStatus.SCHEDULED },
    }),

  findById: (id: string) => prisma.scheduledRide.findUnique({ where: { id } }),

  /** The ride for later whose search is this live ride (null: the ride was not started by the scheduler). */
  findByRequestedRideId: (rideId: string) => prisma.scheduledRide.findUnique({ where: { requestedRideId: rideId } }),

  /**
   * Its search did not go ahead (the rider was busy when it reached them): back
   * to waiting, so the scheduler starts it again once they are free. Only one
   * still DISPATCHED for this ride; true when it was put back.
   */
  requeueDispatched: async (rideId: string) => {
    const result = await prisma.scheduledRide.updateMany({
      where: { requestedRideId: rideId, status: ScheduledRideStatus.DISPATCHED },
      // Back to the usual start (a few minutes before pickup): a search at booking put back would start again at once.
      data: { status: ScheduledRideStatus.SCHEDULED, requestedRideId: null, dispatchedAt: null, dispatchAt: null },
    });
    return result.count > 0;
  },

  /**
   * Its early search ended with nobody booked (Timi, 23 Dec 2026): back to waiting, searched again at `dispatchAt`
   * (15 min before pickup). Only one still DISPATCHED for this ride; true when it was put back.
   */
  requeueForRetry: async (rideId: string, dispatchAt: Date) => {
    const result = await prisma.scheduledRide.updateMany({
      where: { requestedRideId: rideId, status: ScheduledRideStatus.DISPATCHED },
      data: { status: ScheduledRideStatus.SCHEDULED, requestedRideId: null, dispatchedAt: null, dispatchAt },
    });
    return result.count > 0;
  },

  /** The ride for later whose live ride ended (cancelled while booked, or at go-live): closed with it. */
  closeForRide: (rideId: string, reason: string) =>
    prisma.scheduledRide.updateMany({
      where: { requestedRideId: rideId, status: { in: [ScheduledRideStatus.DISPATCHED, ScheduledRideStatus.DISPATCHING] } },
      data: { status: ScheduledRideStatus.CANCELLED, cancellationReason: reason, cancelledAt: new Date() },
    }),

  /** Cancelled by its rider after its search started: closed, and its live ride (to end too) returned. */
  cancelDispatched: async (id: string, riderId: string, reason?: string): Promise<{ count: number; rideId: string | null }> => {
    const row = await prisma.scheduledRide.findFirst({ where: { id, riderId, status: ScheduledRideStatus.DISPATCHED }, select: { requestedRideId: true } });
    if (!row) return { count: 0, rideId: null };
    const result = await prisma.scheduledRide.updateMany({
      where: { id, riderId, status: ScheduledRideStatus.DISPATCHED },
      data: { status: ScheduledRideStatus.CANCELLED, cancellationReason: reason, cancelledAt: new Date() },
    });
    return { count: result.count, rideId: result.count > 0 ? row.requestedRideId : null };
  },

  parseStops,
};
