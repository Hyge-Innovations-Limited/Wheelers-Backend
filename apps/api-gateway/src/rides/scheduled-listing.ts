/**
 * Rides for later in the driver's normal feed (Timi, 25 Dec 2026: "keep searching, like Bolt, in the normal feed").
 *
 * A ride for later booked in the app stays LISTED until go-live (15 min before pickup): its ride row stays open in
 * the database (config isListed). A driver's app asks for the listed rides (any distance) and shows each as an ordinary
 * request card, with the Scheduled badge and the go-live time as its clock. Accept and a driver's own price go the
 * usual way (driver:accept): the ride is open, so the bid is taken, and the ride service wakes a 5-min search for it.
 * One indexed read per ask, whatever the number of rides booked.
 */
import {
  BOOKING_FEE_NGN,
  RIDE,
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

/** The feed's box for a ride not seen from any distance (none now: SCHEDULED_ANY_DISTANCE_BEFORE_MS is 0). */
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
  return requestCards(near.map((item) => ({ ...item, listed: true })), now, await plannedDurations(near.map(({ ride }) => ride.id)));
}

/**
 * A ride for later's planned trip time, kept on its booking (the ride row has none until the trip is driven), by
 * ride id. Without it the card showed "--" for Duration (Timi, 27 Dec 2026).
 */
async function plannedDurations(rideIds: string[]): Promise<Map<string, number>> {
  if (rideIds.length === 0) return new Map();
  const rows = await prisma.scheduledRide
    .findMany({ where: { requestedRideId: { in: rideIds } }, select: { requestedRideId: true, plannedDurationSeconds: true } })
    .catch(() => []);
  const byRide = new Map<string, number>();
  for (const row of rows) if (row.requestedRideId && row.plannedDurationSeconds) byRide.set(row.requestedRideId, row.plannedDurationSeconds);
  return byRide;
}

type CardRow = Awaited<ReturnType<typeof rideClient.findListedNear>>[number];

/** Request cards (the ride:offer payload) for rides and their pickup distance: listed rides for later, or rides for now. */
async function requestCards(near: { ride: CardRow; pickupKm: number; listed: boolean }[], now: number, durations: Map<string, number> = new Map()) {
  if (near.length === 0) return [];

  // Who is asking: first name, rating and trips, one read for all of them.
  const riderIds = [...new Set(near.map(({ ride }) => ride.riderId))];
  const [users, trips] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: riderIds } }, select: { id: true, name: true, riderRating: true } }),
    prisma.ride.groupBy({ by: ['riderId'], where: { riderId: { in: riderIds }, status: 'COMPLETED' }, _count: { _all: true } }),
  ]);
  const userById = new Map(users.map((u) => [u.id, u]));
  const tripsBy = new Map(trips.map((t) => [t.riderId, t._count._all]));

  return near.map(({ ride, pickupKm, listed }) => {
    // A listed ride's clock is go-live; a ride for now's, its search (5 min from its last start).
    const closes = listed
      ? new Date(listedUntil(ride)!).toISOString()
      : new Date(Math.max(ride.updatedAt.getTime(), ride.createdAt.getTime()) + RIDE.BID_TIMEOUT_SECONDS * 1000).toISOString();
    // The planned trip: `distanceKm` is only the driven one, empty until the trip ends (the card read "--").
    const distanceKm = ride.plannedDistanceKm ?? ride.distanceKm ?? undefined;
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
      bidsCloseAt: closes,
      expiresAt: closes,
      pickup: { lat: ride.pickupLat, lng: ride.pickupLng, address: ride.pickupAddress },
      destination: { lat: ride.destLat, lng: ride.destLng, address: ride.destAddress },
      stops: ride.routeStops
        .filter((stop) => stop.type === 'INTERMEDIATE')
        .map((stop) => ({ lat: stop.lat, lng: stop.lng, address: stop.address })),
      fareEstimateNgn: suggestedFareNgn,
      // Rides for later are wallet only; a ride for now says what the live card says.
      paymentMethod: listed ? ('WALLET' as const) : ride.paymentMethod,
      riderOfferNgn: num(ride.riderOfferNgn) ?? suggestedFareNgn,
      suggestedFareNgn,
      minOfferNgn: offerLimitsNgn(suggestedFareNgn).minOfferNgn,
      ratePerKmNgn: pricing.ratePerKmNgn,
      bookingFeeNgn: BOOKING_FEE_NGN,
      pricingVersion: ride.pricingVersion,
      ...driverBidLimits(suggestedFareNgn, distanceKm),
      plannedDistanceKm: distanceKm,
      plannedDurationSeconds: durations.get(ride.id) ?? ride.durationSeconds ?? undefined,
      pickupDistanceKm: Math.round(pickupKm * 10) / 10,
      afterCurrentTrip: false,
      isGroupRide: false,
      riderCount: 1,
      stopKinds: [],
      groupMembers: [],
      ...(forOffer ? { tripDetails: tripDetailsBoxOn() ? forOffer : (({ note: _note, ...rest }) => rest)(forOffer) } : {}),
      ...(listed ? { scheduled: true, scheduledFor: ride.scheduledFor!.toISOString(), listed: true } : {}),
    };
  });
}

/**
 * What an offline driver at (lat, lng) sees, to look at only (Timi, 25 Dec 2026: "they should see it regardless if
 * offline, but not be able to act"): every listed ride for later (any distance) and the rides for now still
 * searching within the match radius, newest first. Each card is marked `viewOnly`; going online gives the real ones.
 */
export async function openRequestsForOffline(point: { lat: number; lng: number }, viewerUserId?: string, now = Date.now()) {
  const radiusKm = Number(process.env.MATCH_RADIUS_KM) > 0 ? Number(process.env.MATCH_RADIUS_KM) : RIDE.DEFAULT_MATCH_RADIUS_KM;
  const dLat = radiusKm / 111;
  const dLng = radiusKm / (111 * Math.max(0.2, Math.cos((point.lat * Math.PI) / 180)));
  const [rows, later] = await Promise.all([
    rideClient.findSearchingNowNear(
      { minLat: point.lat - dLat, maxLat: point.lat + dLat, minLng: point.lng - dLng, maxLng: point.lng + dLng },
      new Date(now - RIDE.BID_TIMEOUT_SECONDS * 1000),
    ),
    listedRidesNear(point, viewerUserId, now),
  ]);
  const nowRides = rows
    .filter((ride) => ride.riderId !== viewerUserId)
    .map((ride) => ({ ride, pickupKm: haversineKm(point, { lat: ride.pickupLat, lng: ride.pickupLng }), listed: false }))
    .filter(({ pickupKm }) => pickupKm <= radiusKm);
  const forNow = await requestCards(nowRides, now);
  const cards = [...forNow, ...later];
  // Their own offer still open on a ride, shown on its card (Timi, 27 Dec 2026: an offer on a ride for later stays
  // while they are offline, and they see it).
  const mine = viewerUserId && cards.length > 0
    ? await prisma.driverBid
        .findMany({ where: { driverUserId: viewerUserId, status: 'PENDING', rideId: { in: cards.map((card) => card.rideId) } }, select: { rideId: true, amountNgn: true } })
        .catch(() => [])
    : [];
  const offerOn = new Map(mine.map((bid) => [bid.rideId, Math.round(Number(bid.amountNgn))]));
  return cards.map((card) => ({
    ...card,
    viewOnly: true as const,
    ...(offerOn.has(card.rideId) ? { yourOfferNgn: offerOn.get(card.rideId)! } : {}),
  }));
}

/**
 * Drivers with an open offer on a ride for later still listed who are not online now (offline, or on another trip):
 * the search's own messages do not reach them, so the rider's new price is pushed to them (Timi, 27 Dec 2026:
 * "let them be notified if the rider sends an offer"). `driverId`: the rider answered that one driver only. Only the
 * ride's own rider's change counts. Empty for anything else.
 */
export async function awayBiddersOnListedRide(
  rideId: string,
  riderId: string,
  driverId?: string,
  now = Date.now(),
): Promise<Array<{ driverUserId: string; route: string }>> {
  const ride = await prisma.ride.findUnique({
    where: { id: rideId },
    select: { riderId: true, status: true, scheduledFor: true, channel: true, groupRole: true, pickupAddress: true, destAddress: true },
  });
  if (!ride || ride.riderId !== riderId || (ride.status !== 'REQUESTED' && ride.status !== 'MATCHING') || !isListed(ride, now)) return [];
  const bids = await prisma.driverBid.findMany({
    where: { rideId, status: 'PENDING', ...(driverId ? { driverId } : {}) },
    select: { driverUserId: true, driver: { select: { status: true } } },
  });
  const route = `${ride.pickupAddress} → ${ride.destAddress}`;
  return bids.filter((bid) => bid.driver.status !== 'ONLINE').map((bid) => ({ driverUserId: bid.driverUserId, route }));
}
