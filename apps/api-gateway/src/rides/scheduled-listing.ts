/**
 * Rides for later in the driver's normal feed (Timi, 25 Dec 2026: "keep searching, like Bolt, in the normal feed").
 *
 * A ride for later booked in the app stays LISTED until go-live (15 min before pickup): its ride row stays open in
 * the database (config isListed). A driver's app asks for the listed rides (any distance until the last hour) and shows each as an ordinary
 * request card, with the Scheduled badge and the go-live time as its clock. Accept and a driver's own price go the
 * usual way (driver:accept): the ride is open, so the bid is taken, and the ride service wakes a 5-min search for it.
 * One indexed read per ask, whatever the number of rides booked.
 */
import {
  BOOKING_FEE_NGN,
  calculateSuggestedFare,
  isListed,
  listedUntil,
  offerLimitsNgn,
  rateLimitsPerKmNgn,
  SCHEDULED_ANY_DISTANCE_BEFORE_MS,
  seenFromAnyDistance,
  tripDetailsBoxOn,
  tripDetailsForOffer,
  tripDetailsFromRow,
} from '@wheleers/config';
import { prisma, rideClient } from '@wheleers/db';

/** How far from the driver a listed ride's pickup may be inside its last hour; before that, any distance. */
export const LISTED_RADIUS_KM = 20;

/** The most a driver may ask on a trip, as a fare and as rates per km. Empty when there is nothing to measure against. */
export function driverBidLimits(suggestedFareNgn: number | undefined, distanceKm: number | undefined) {
  if (!suggestedFareNgn || !(suggestedFareNgn > 0) || !distanceKm || !(distanceKm > 0)) return {};
  const rates = rateLimitsPerKmNgn(suggestedFareNgn, distanceKm);
  return {
    maxOfferNgn: offerLimitsNgn(suggestedFareNgn).maxOfferNgn,
    ...(rates ? { minRatePerKmNgn: rates.minRateNgn, maxRatePerKmNgn: rates.maxRateNgn } : {}),
  };
}

function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const num = (value: unknown): number | undefined => {
  if (value === null || value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
};

/**
 * The listed rides near a driver at (lat, lng), as the same card a live request is (the `ride:offer` payload),
 * soonest pickup first. `listed: true` marks them; their clock (expiresAt / bidsCloseAt) is go-live.
 */
export async function listedRidesNear(point: { lat: number; lng: number }, viewerUserId?: string, now = Date.now()) {
  const dLat = LISTED_RADIUS_KM / 111;
  const dLng = LISTED_RADIUS_KM / (111 * Math.max(0.2, Math.cos((point.lat * Math.PI) / 180)));
  const rows = await rideClient.findListedNear(
    { minLat: point.lat - dLat, maxLat: point.lat + dLat, minLng: point.lng - dLng, maxLng: point.lng + dLng },
    new Date(now),
    100,
    new Date(now + SCHEDULED_ANY_DISTANCE_BEFORE_MS),
  );
  const near = rows
    // Never a driver's own ride (one person with both a rider and a driver account).
    .filter((ride) => isListed(ride, now) && ride.riderId !== viewerUserId)
    .map((ride) => ({ ride, pickupKm: haversineKm(point, { lat: ride.pickupLat, lng: ride.pickupLng }) }))
    .filter(({ ride, pickupKm }) => pickupKm <= LISTED_RADIUS_KM || seenFromAnyDistance(ride.scheduledFor, now));
  if (near.length === 0) return [];

  // Who is asking: first name, rating and trips, one read for all of them.
  const riderIds = [...new Set(near.map(({ ride }) => ride.riderId))];
  const [users, trips] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: riderIds } }, select: { id: true, name: true, riderRating: true } }),
    prisma.ride.groupBy({ by: ['riderId'], where: { riderId: { in: riderIds }, status: 'COMPLETED' }, _count: { _all: true } }),
  ]);
  const userById = new Map(users.map((u) => [u.id, u]));
  const tripsBy = new Map(trips.map((t) => [t.riderId, t._count._all]));

  return near.map(({ ride, pickupKm }) => {
    const goLive = new Date(listedUntil(ride)!).toISOString();
    const distanceKm = ride.distanceKm ?? undefined;
    const quoted = num(ride.fareEstimateNgn);
    const pricing = calculateSuggestedFare(distanceKm ?? 0, {
      origin: { lat: ride.pickupLat, lng: ride.pickupLng },
      destination: { lat: ride.destLat, lng: ride.destLng },
    });
    const suggestedFareNgn = quoted ?? pricing.suggestedFareNgn;
    const details = tripDetailsFromRow(ride);
    const forOffer = details ? tripDetailsForOffer(details) : undefined;
    const user = userById.get(ride.riderId);
    return {
      rideId: ride.id,
      riderId: ride.riderId,
      riderName: user?.name?.split(' ')[0] ?? undefined,
      riderRating: user?.riderRating ?? 5,
      riderTripCount: tripsBy.get(ride.riderId) ?? 0,
      bidsCloseAt: goLive,
      expiresAt: goLive,
      pickup: { lat: ride.pickupLat, lng: ride.pickupLng, address: ride.pickupAddress },
      destination: { lat: ride.destLat, lng: ride.destLng, address: ride.destAddress },
      stops: ride.routeStops
        .filter((stop) => stop.type === 'INTERMEDIATE')
        .map((stop) => ({ lat: stop.lat, lng: stop.lng, address: stop.address })),
      fareEstimateNgn: suggestedFareNgn,
      paymentMethod: 'WALLET' as const,
      riderOfferNgn: num(ride.riderOfferNgn) ?? suggestedFareNgn,
      suggestedFareNgn,
      minOfferNgn: offerLimitsNgn(suggestedFareNgn).minOfferNgn,
      ratePerKmNgn: pricing.ratePerKmNgn,
      bookingFeeNgn: BOOKING_FEE_NGN,
      pricingVersion: ride.pricingVersion,
      ...driverBidLimits(suggestedFareNgn, distanceKm),
      plannedDistanceKm: distanceKm,
      plannedDurationSeconds: ride.durationSeconds ?? undefined,
      pickupDistanceKm: Math.round(pickupKm * 10) / 10,
      afterCurrentTrip: false,
      isGroupRide: false,
      riderCount: 1,
      stopKinds: [],
      groupMembers: [],
      ...(forOffer ? { tripDetails: tripDetailsBoxOn() ? forOffer : (({ note: _note, ...rest }) => rest)(forOffer) } : {}),
      scheduled: true,
      scheduledFor: ride.scheduledFor!.toISOString(),
      listed: true,
    };
  });
}
