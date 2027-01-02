import { drivesGroupTrips, GroupTripError, leaveTrip, mirrorTrip, skipSeat, tripOfSeat } from '../../rides/group-trip';
import { randomUUID } from 'crypto';
import { checkTripCodeAtStart } from '../../rides/trip-code';
import { TRIP_STARTED_MESSAGE, tripHasStarted } from '../../rides/trip-started';
import { settleWaitingAtStart } from '../../rides/waiting';
import type { RedisClient } from '../../redis/client';
import {
  GoogleMapsRoutePlanner,
  RIDE,
  calculateSuggestedFare,
  validateDriverOffer, fareFromRatePerKmNgn,
  validateRiderOffer,
  depositNeededFor,
  tripDetailsFromRequest,
} from '@wheleers/config';
import { PRICE_CHANGEABLE_STATUSES, cleanFreeText, driverClient, groupRideClient, prisma, rideClient, driverBidClient, studioCaptureClient, stellarMainnetClient } from '@wheleers/db';
import {
  DisputeOpenedEvent,
  FeedbackLoggedEvent,
  RideCancelledEvent,
  RideCompletionRequestedEvent,
  RideCounterOfferEvent,
  RideDriverRejectedEvent,
  RideRiderCounterOfferEvent,
  RideArrivedEvent,
  RideRouteUpdateRequestedEvent,
  RideRequestedEvent,
  RideStopConfirmedEvent,
  RideStartedEvent,
  WalletHoldAdjustedEvent,
} from '@wheleers/kafka-schemas';
import type { GatewayAuthContext } from '../../types';
import { getBoolean, getNumber, getRecord, getString } from '../../utils/object';
import { estimateEtaSeconds, haversineKm } from '../../utils/geo';
import { lateOpenRide } from '../../rides/late-bids';
import { noteCashNoShow } from '../../rides/cash-no-show';
import { noteGeoCheck } from '../../rides/geo-check';
import { findGroupRideSuggestion } from '../../group-ride/suggestion';
import type { GatewayPublisher } from '../publisher';
import type { HandlerResponse } from './types';
import { buildRideEstimatePricing } from '../../pricing/ride-estimate';
import { assertDriverApproved } from '../../rides/driver-kyc-gate';
import { declineOneOffer } from '../../rides/whatsapp-ride.service';
import { acceptOfferInApp } from '../../rides/app-accept';
import { assertNotOwingPastLimit } from '../../rides/cash-owed';
import { assertFaceCheckPassed, failedFaceCheckOn, faceCheckBidRefusal } from '../../face/face-check';
import { cancelBookedRide } from '../../rides/scheduled-booked';
import { autoAcceptOnAtStart, switchAutoAccept } from '../../rides/auto-accept';
import { RouteChangeRefused, forgetTripRouteQuote, quoteTripRoute, stampIsStale, stopFixedPriceEnabled, unpricedRouteChange } from '../../rides/trip-route-quote';
import { cancelPendingRoute, claimPublish, clearPendingRoute, fundRouteHold, releasePublish, readPendingRoute, restoreRouteHold, routeBaseOf, sameBase, savePendingRoute, takePendingRoute } from '../../rides/trip-route-pending';
import type { HoldFunding, PendingRouteChange, RouteBase } from '../../rides/trip-route-pending';
import { clearSearchEnded, markSearchEnded } from '../../rides/booking-lock';
import { closePayingUnlessBooking, openPaying, payingStatusEnabled, readPaying, withinPayingRate } from '../../rides/paying-status';
import { assertInServiceArea } from '../../utils/service-area';
import { LIVE_TRIP_STATUSES, MAX_ADDRESS_CHARS, TRIP_MAX_STOPS } from '../../rides/live-trip';
import { overLimit } from '../../trip-chat/limits';
import { approvalOf } from '../../stellar-mainnet/approvals';
import { noteDriverThere } from '../../drivers/auto-pause';
import { assertMayBook } from '../../rides/booking-consent';

interface LatLngAddress {
  lat: number;
  lng: number;
  address: string;
}

function requireString(payload: Record<string, unknown>, key: string): string {
  const value = getString(payload, key);
  if (!value) throw new Error(`Missing required field: ${key}`);
  return value;
}

/**
 * Counter-offers re-open the price after the initial offer was validated, so
 * they have to clear the same bar — otherwise either side can haggle a ride
 * below the minimum fare and the floor only applies to the first offer.
 *
 * A driver additionally has a CEILING (₦500/km): the rider names the price on
 * Wheelers, so a driver may haggle upward but not without limit.
 */
/**
 * The trip belongs to one driver. Without this any driver who ever saw the
 * request could start, arrive, or COMPLETE someone else's ride — and be paid
 * for it, because settlement trusted the driver id on the event.
 */
async function assertDriverOwnsRide(rideId: string, auth: { driverId?: string | null }) {
  const ride = await rideClient.findById(rideId).catch(() => null);
  if (!ride) throw new Error('This ride no longer exists.');
  if (!auth.driverId || ride.driverId !== auth.driverId) {
    throw new Error('This ride is not assigned to you.');
  }
  return ride;
}

/**
 * Arrived and Start on a ride that is already over (cancelled, completed or disputed): refused with an `error` the
 * app shows as an alert, and nothing is published, so the rider is never told "your driver is outside" after a cancel.
 * The code RIDE_ENDED and the rideId (in `details`, which the app ignores) say which. Every live state goes on as before.
 */
const ENDED_RIDE_STATUSES: readonly string[] = ['CANCELLED', 'COMPLETED', 'DISPUTED'];
function refuseEndedRide(ride: { id: string; status?: string | null }): void {
  if (!ride.status || !ENDED_RIDE_STATUSES.includes(ride.status)) return;
  throw Object.assign(new Error('This ride has already ended.'), { code: 'RIDE_ENDED', details: { rideId: ride.id } });
}

/**
 * A group trip moves seat by seat (each rider's own Arrived, code and drop-off; rides/group-trip.ts): never the TRIP
 * itself. An app older than group rides would otherwise start it with no code and end it as one ride.
 */
function refuseGroupTrip(ride: { groupRole?: string | null }): void {
  if (ride.groupRole === 'TRIP') throw new Error('This is a group ride. Update the app to drive it.');
}

/**
 * Who may change a live trip: the ride's own rider, or the driver assigned to it. Decided by the
 * RIDE's ids, never the payload and never by whether the sender also has a driver record (a user
 * who is both is the rider on their own ride). Returns the ride and the sender's role.
 */
async function assertPartyToLiveRide(
  rideId: string,
  auth: { userId: string; driverId?: string | null },
) {
  const ride = await rideClient.findById(rideId).catch(() => null);
  if (!ride) throw new Error('This ride is not yours.');
  const isRider = ride.riderId === auth.userId;
  const isDriver = !isRider && Boolean(auth.driverId) && ride.driverId === auth.driverId;
  if (!isRider && !isDriver) throw new Error('This ride is not yours.');
  // A group ride's stops are shared and its prices agreed for them: not changed by one rider.
  if (ride.groupRole) throw new RouteChangeRefused('Stops cannot be changed on a group ride.');
  if (!LIVE_TRIP_STATUSES.includes(String(ride.status))) {
    throw new RouteChangeRefused('This trip is not running, so its route cannot be changed.');
  }
  return { ride, role: isRider ? ('rider' as const) : ('driver' as const) };
}

/** A route asked for by the app: at most TRIP_MAX_STOPS stops, and addresses short enough to store and show. */
function assertRouteShape(destination: LatLngAddress, stops: LatLngAddress[]): void {
  if (stops.length > TRIP_MAX_STOPS) throw new RouteChangeRefused(`A trip can have at most ${TRIP_MAX_STOPS} stops.`);
  for (const place of [destination, ...stops]) {
    if (place.address.length > MAX_ADDRESS_CHARS) throw new RouteChangeRefused('An address is too long.');
  }
}

/** STOP_FIXED_PRICE_ENABLED: the driver is at the stop they confirm (latest GPS point under 60 s old, within 150 m). */
async function assertDriverAtNextStop(rideId: string): Promise<void> {
  const ride = await rideClient.findWithDriver(rideId);
  const next = (ride.routeStops ?? []).filter((st) => st.status === 'PENDING').sort((a, b) => a.stopOrder - b.stopOrder)[0];
  if (!next) return;
  const now = Date.now();
  let at: { lat: number; lng: number } | null = null;
  const d = ride.driver;
  if (d?.lat != null && d.lng != null && d.lastSeenAt && now - new Date(d.lastSeenAt).getTime() <= 60_000) at = { lat: d.lat, lng: d.lng };
  if (!at) {
    const last = await rideClient.lastGpsPoint(rideId).catch(() => null);
    if (last && now - new Date(last.timestamp).getTime() <= 60_000) at = { lat: last.lat, lng: last.lng };
  }
  if (!at) throw new RouteChangeRefused('We cannot see your location. Try again in a moment.');
  if (haversineKm(at.lat, at.lng, next.lat, next.lng) * 1000 > 150) throw new RouteChangeRefused('You are not at the stop yet.');
}

/** The ride the caller already read is used as it is (a bid reads it once); otherwise it is read here. */
type RideRow = Awaited<ReturnType<typeof rideClient.findById>>;

async function assertRideOpenForBids(rideId: string, preloaded?: RideRow, late = false) {
  const ride = preloaded ?? await rideClient.findById(rideId).catch(() => null);
  if (!ride) throw new Error('This request no longer exists.');
  if (ride.status !== 'REQUESTED' && ride.status !== 'MATCHING') {
    // Bid again on a search that ended (rides/late-bids.ts): only from an app that says so, and only while it is open.
    if (late && await lateOpenRide(rideId)) return ride;
    throw new Error('This request is no longer open.');
  }
  return ride;
}

export async function assertOfferWithinBand(
  rideId: string,
  offerNgn: number,
  who: 'rider' | 'driver',
  preloaded?: RideRow,
): Promise<void> {
  const context = await resolveFareContext(rideId, preloaded);

  // Unknown ride: bidding must not be blocked by a lookup we could not resolve.
  if (context === null) {
    console.warn('[api-gateway][ride] could not resolve a fare to validate the counter-offer against', {
      rideId,
      who,
      offerNgn,
    });
    return;
  }

  const { suggestedFareNgn, distanceKm, riderOfferNgn } = context;
  // A driver taking the rider's own price is never refused, however high: the
  // typo guard below is for a counter-bid the driver typed, not for yes.
  if (who === 'driver' && riderOfferNgn !== undefined && offerNgn === riderOfferNgn) return;
  // A driver is measured against what the rider is offering, never the suggested fare:
  // any amount is a bid, and accepting a rider's generous price must always go through.
  // The ceiling (the fare at 150% of the recommended rate) is for a trip with
  // a known distance. A group seat has none: only a typo is refused there.
  const validation =
    who === 'driver'
      ? validateDriverOffer(offerNgn, riderOfferNgn ?? suggestedFareNgn, distanceKm !== undefined ? suggestedFareNgn : undefined)
      : validateRiderOffer(offerNgn, suggestedFareNgn);

  if (!validation.valid) {
    console.warn('[api-gateway][ride] counter-offer rejected outside the fare band', {
      rideId,
      who,
      offerNgn,
      minOfferNgn: validation.minOfferNgn,
      maxOfferNgn: 'maxOfferNgn' in validation ? validation.maxOfferNgn : undefined,
      suggestedFareNgn,
      distanceKm,
    });
    throw new Error(validation.reason ?? `Offer must be at least ${validation.minOfferNgn} NGN.`);
  }
}

/**
 * A driver bids per km: the app sends `ratePerKmNgn`, and the fare the rider
 * would pay (trip fare + VAT + booking fee, rounded up to ₦50) is worked out
 * here from the ride's own distance, never trusted from the phone. An older
 * app that sends only a total keeps working. Returns the fare to use.
 */
async function resolveDriverBidFareNgn(rideId: string, payload: Record<string, unknown>, fareKey: string, preloaded?: RideRow): Promise<number> {
  const rate = getNumber(payload, 'ratePerKmNgn');
  if (rate !== undefined && Number.isFinite(rate) && rate > 0) {
    const context = await resolveFareContext(rideId, preloaded);
    if (context?.distanceKm && context.distanceKm > 0) {
      const fare = fareFromRatePerKmNgn(rate, context.distanceKm);
      payload[fareKey] = fare;
      return fare;
    }
  }
  return requireNumber(payload, fareKey);
}

/**
 * A group ride's rideId is a GroupRideMatchRequest id, not a Ride id — no Ride
 * row exists for it, so looking only in `Ride` throws and kills bidding on
 * every group ride. Check both, and return null when neither knows the ride.
 */
async function resolveFareContext(
  rideId: string,
  preloaded?: RideRow,
): Promise<{ suggestedFareNgn: number; distanceKm?: number; riderOfferNgn?: number } | null> {
  const ride = preloaded ?? await rideClient.findById(rideId).catch(() => null);
  if (ride) {
    return {
      riderOfferNgn: ride.riderOfferNgn !== null && ride.riderOfferNgn !== undefined ? Number(ride.riderOfferNgn) : undefined,
      suggestedFareNgn:
        ride.fareEstimateNgn !== null && ride.fareEstimateNgn !== undefined
          ? Number(ride.fareEstimateNgn)
          : 0,
      distanceKm:
        ride.distanceKm !== null && ride.distanceKm !== undefined
          ? Number(ride.distanceKm)
          : undefined,
    };
  }

  const groupRequest = await groupRideClient.findMatchRequestById(rideId).catch(() => null);
  if (groupRequest) {
    // fareEstimateNgn on a match request is the rider's OWN seat offer — the
    // price actually being negotiated. Validating a seat bid against the solo
    // fare for the same leg rejected every legitimately-cheap seat (a seat is
    // deliberately cheaper than riding alone).
    const seatOfferNgn =
      groupRequest.fareEstimateNgn !== null && groupRequest.fareEstimateNgn !== undefined
        ? Number(groupRequest.fareEstimateNgn)
        : 0;
    // A seat's share of one leg is not the leg itself, so the per-km ceiling
    // does not apply to seat bids — distance stays undefined here.
    if (seatOfferNgn > 0) return { suggestedFareNgn: seatOfferNgn };

    if (groupRequest.plannedDistanceKm) {
      return {
        suggestedFareNgn: calculateSuggestedFare(groupRequest.plannedDistanceKm).suggestedFareNgn,
      };
    }
    return { suggestedFareNgn: 0 };
  }

  return null;
}

/**
 * Driver apps used to hardcode etaSeconds on every bid, so riders saw the
 * same "5 min away" for every driver. Recompute distance and ETA from the
 * driver's last known position and the ride's pickup; fall back to the
 * client-supplied value only when either side is missing.
 */
async function computeBidProximity(
  driverUserId: string,
  rideId: string,
  fallbackEtaSeconds: number,
  preloaded?: { driver: Awaited<ReturnType<typeof driverClient.findByUserId>>; ride: RideRow },
): Promise<{ etaSeconds: number; distanceKm?: number }> {
  try {
    const [driver, ride] = preloaded
      ? [preloaded.driver, preloaded.ride]
      : await Promise.all([driverClient.findByUserId(driverUserId), rideClient.findById(rideId)]);
    if (driver && driver.lat != null && driver.lng != null && ride) {
      const distanceKm =
        Math.round(haversineKm(driver.lat, driver.lng, ride.pickupLat, ride.pickupLng) * 100) / 100;
      return { etaSeconds: estimateEtaSeconds(distanceKm), distanceKm };
    }
  } catch {
    // fall through to the client value
  }
  return { etaSeconds: fallbackEtaSeconds };
}

function requireNumber(payload: Record<string, unknown>, key: string): number {
  const value = getNumber(payload, key);
  if (value === undefined) throw new Error(`Missing required field: ${key}`);
  return value;
}

function parseLatLng(payload: Record<string, unknown>, key: string): LatLngAddress {
  const value = getRecord(payload, key);
  if (!value) {
    throw new Error(`Missing required field: ${key}`);
  }

  const lat = getNumber(value, 'lat');
  const lng = getNumber(value, 'lng');
  const address = getString(value, 'address');

  if (lat === undefined || lng === undefined || !address) {
    throw new Error(`Invalid ${key} payload`);
  }

  return { lat, lng, address };
}

function parseStopList(payload: Record<string, unknown>, key: string): LatLngAddress[] {
  const value = payload[key];
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw new Error(`Invalid ${key} payload`);
  }

  return value.map((item, index) => {
    if (!getRecord({ item }, 'item')) {
      throw new Error(`Invalid ${key}[${index}] payload`);
    }

    return parseLatLng({ [key]: item }, key);
  });
}

function parsePaymentMethod(value: unknown): 'CASH' | 'WALLET' {
  const upper = typeof value === 'string' ? value.toUpperCase() : value;
  if (upper === 'CASH') return 'CASH';
  return 'WALLET';
}

/** The accept's payment: the request's two, or 'stellar' (the rider's own Stellar wallet, 15 Dec 2026). */
function parseAcceptPaymentMethod(value: unknown): 'CASH' | 'WALLET' | 'STELLAR' {
  if (typeof value === 'string' && value.toUpperCase() === 'STELLAR') return 'STELLAR';
  return parsePaymentMethod(value);
}

function normalizeEndedBy(value: unknown): 'both_confirmed' | 'auto_gps' | 'admin' {
  if (value === 'auto_gps' || value === 'admin') return value;
  return 'both_confirmed';
}

function normalizeOpenedByRole(value: unknown): 'rider' | 'driver' {
  if (value === 'driver') return 'driver';
  return 'rider';
}

/** At most 200 code points (never half an emoji), with no lone surrogate left for the database to refuse. */
function capReason(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const whole = cleanFreeText(text.slice(0, 800));
  return Array.from(whole).slice(0, 200).join('');
}

export async function handleRideMessage(
  type: string,
  payload: Record<string, unknown>,
  auth: GatewayAuthContext,
  publisher: GatewayPublisher,
  routePlanner: GoogleMapsRoutePlanner,
  /** For the trip code's wrong-try limit, shared by every gateway process. */
  redis?: RedisClient,
): Promise<HandlerResponse | null> {
  const timestamp = new Date().toISOString();

  if (type === 'ride:request') {
    // Not agreed to the Terms and Privacy Policy: prices yes, booking no (code CONSENT_REQUIRED to the app).
    await assertMayBook(auth.userId);
    const rideId = getString(payload, 'rideId') ?? randomUUID();
    // A client-chosen id must be a new v4 UUID: no ride row and no group match request has it.
    // Real clients never reuse an id, so a reused one is only ever an attack on someone's ride.
    if (getString(payload, 'rideId')) {
      const refuse = (error: string): HandlerResponse => {
        console.warn('[ride:request] refused: bad or used ride id', { rideId, userId: auth.userId });
        return { type: 'ride:request:rejected', payload: { rideId, error } };
      };
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rideId)) {
        return refuse('Invalid ride id.');
      }
      try {
        const [standing, groupRequest] = await Promise.all([
          rideClient.findStanding(rideId),
          groupRideClient.findMatchRequestById(rideId),
        ]);
        if (standing || groupRequest) return refuse('This ride id is already in use.');
      } catch {
        return refuse('Could not start the search. Please try again.');
      }
    }
    // One trip at a time: a rider whose driver is booked, on the way or driving does not start another
    // (the app's ride page refuses the same way). A search still looking for a driver, or one that ended
    // or was cancelled, is not a trip: search again and a new search go through.
    // Fails closed: a lookup that errors refuses with a retry message instead of letting a second ride through.
    let trip: Awaited<ReturnType<typeof rideClient.findActiveByRider>>;
    try {
      trip = await rideClient.findActiveByRider(auth.userId);
    } catch {
      throw new Error('Could not check your rides. Try again in a moment.');
    }
    if (trip && trip.driverId && ['DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED', 'IN_PROGRESS'].includes(trip.status)) {
      console.warn('[ride:request] refused: the rider is on a trip', { rideId, userId: auth.userId, activeRideId: trip.id });
      // Thrown, not answered with ride:request:rejected: the app shows an error frame and has no handler for the rejection.
      throw new Error('You already have a ride in progress. To book a new one, cancel it first.');
    }
    const pickup = parseLatLng(payload, 'pickup');
    const destination = parseLatLng(payload, 'destination');
    const stops = parseStopList(payload, 'stops');
    const paymentMethod = parsePaymentMethod(payload['paymentMethod']);
    assertInServiceArea([pickup, destination, ...stops]);
    const plannedRoute = await routePlanner.planRoute({
      origin: pickup,
      stops,
      destination,
    });

    const suggestedFareNgn = plannedRoute.suggestedFareNgn;
    const minOfferNgn = plannedRoute.minOfferNgn;
    const ratePerKmNgn = plannedRoute.ratePerKmNgn;

    // Rider's offer — defaults to suggested fare if not provided
    let riderOfferNgn = getNumber(payload, 'offerNgn') ?? suggestedFareNgn;

    // Validate rider's offer
    const validation = validateRiderOffer(riderOfferNgn, suggestedFareNgn);
    if (!validation.valid) {
      return {
        type: 'ride:request:rejected',
        payload: {
          rideId,
          error: validation.reason,
          suggestedFareNgn,
          minOfferNgn: validation.minOfferNgn,
        },
      };
    }

    // Referral credit is no longer taken when a ride is requested (Timi, 14 Dec 2026): ride credit pays part of a
    // wallet ride when it is paid. useReferralCashback from an old app is read and ignored.
    const fareEstimateNgn = suggestedFareNgn;

    const event = RideRequestedEvent.parse({
      eventType: 'RIDE_REQUESTED',
      rideId,
      riderId: auth.userId,
      pickup,
      destination,
      stops,
      plannedDistanceKm: plannedRoute.distanceKm,
      plannedDurationSeconds: plannedRoute.durationSeconds,
      fareEstimateNgn,
      paymentMethod,
      riderOfferNgn,
      suggestedFareNgn,
      minOfferNgn,
      ratePerKmNgn,
      route: plannedRoute.geometry,
      channel: auth.client === 'mcp' ? 'MCP' : 'APP',
      tripDetails: tripDetailsFromRequest(payload['tripDetails']),
      timestamp,
    });

    await publisher.publishRideEvent(event);

    // Auto-accept only with the rider's yes (asked once, at Find): autoAccept: true. An app
    // that sends false, or nothing (an older app), never has a driver booked for it.
    let autoAccept = false;
    if (getBoolean(payload, 'autoAccept') === true && redis) {
      // The yes is for this price: nothing is booked above it.
      await autoAcceptOnAtStart(redis, rideId, auth.userId, riderOfferNgn);
      autoAccept = true;
    }

    // Every normal booking is a potential group ride — if open group requests
    // share this corridor, surface it. Never blocks or fails the booking.
    const groupSuggestion = await findGroupRideSuggestion(auth.userId, pickup, destination).catch(
      () => null,
    );

    return {
      type: 'ride:request:accepted',
      payload: {
        rideId: event.rideId,
        status: 'bidding',
        pickup,
        destination,
        stops,
        route: plannedRoute.geometry,
        groupSuggestion: groupSuggestion ?? undefined,
        plannedDistanceKm: event.plannedDistanceKm,
        plannedDurationSeconds: event.plannedDurationSeconds,
        paymentMethod,
        riderOfferNgn,
        suggestedFareNgn,
        minOfferNgn,
        ratePerKmNgn,
        // When bidding closes. Sent as an absolute instant so the rider's
        // countdown is right even if they leave the screen and come back —
        // a client-side timer started at mount would quietly reset.
        bidsCloseAt: new Date(Date.now() + RIDE.BID_TIMEOUT_SECONDS * 1000).toISOString(),
        fareEstimateNgn: event.fareEstimateNgn,
        referralCashbackAppliedNgn: 0,
        pricingCurrency: 'NGN',
        // Why the price is up, for the line under it (null: nothing notable).
        priceReason: plannedRoute.priceReason ?? null,
        // Auto-accept: on only when the request said autoAccept: true.
        autoAccept,
      },
    };
  }

  if (type === 'ride:auto_accept') {
    // The rider's switch for this search: on is their yes (at priceNgn, the price they
    // were asked about; absent: the search's price now), off keeps it off.
    const rideId = requireString(payload, 'rideId');
    const on = getBoolean(payload, 'on') === true;
    const priceNgn = getNumber(payload, 'priceNgn');
    if (!redis) {
      return { type: 'ride:auto_accept:rejected', payload: { rideId, reason: 'not_searching', message: 'Auto-accept is not available right now.' } };
    }
    const result = await switchAutoAccept({ redisClient: redis, publisher }, auth.userId, rideId, on, priceNgn);
    if (result.ok) {
      return { type: 'ride:auto_accept:done', payload: { rideId, on: result.on, ...(result.booked ? { reason: 'booked' } : {}) } };
    }
    return { type: 'ride:auto_accept:rejected', payload: { rideId, reason: result.reason, message: result.message } };
  }

  if (type === 'ride:counter_offer') {
    // Legacy and unguarded (identity and rider came from the payload). Drivers bid with driver:accept.
    return { type: 'ride:counter_offer:rejected', payload: { rideId: getString(payload, 'rideId'), error: 'Use driver:accept' } };
  }

  if (type === 'ride:accept_offer') {
    // The tap in the app and auto-accept book through the same function (rides/app-accept.ts).
    return acceptOfferInApp({ publisher, redis }, auth.userId, {
      rideId: requireString(payload, 'rideId'),
      driverId: requireString(payload, 'driverId'),
      driverUserId: requireString(payload, 'driverUserId'),
      bidId: getString(payload, 'bidId'),
      paymentMethod: parseAcceptPaymentMethod(payload['paymentMethod']),
      stellarQuoteId: getString(payload, 'stellarQuoteId'),
      stellarApproval: approvalOf(payload, 'stellarApproval'),
      agreedFareNgn: getNumber(payload, 'agreedFareNgn'),
    }, timestamp);
  }

  if (type === 'ride:decline_offer') {
    // One driver's offer, declined: they are told and can send a new price.
    const rideId = requireString(payload, 'rideId');
    const driverId = requireString(payload, 'driverId');
    const ride = await rideClient.findById(rideId).catch(() => null);
    if (ride && ride.riderId !== auth.userId) throw new Error('This ride is not yours.');
    const open = ride?.status === 'REQUESTED' || ride?.status === 'MATCHING';
    const { declined } = open && redis
      ? await declineOneOffer({ redisClient: redis, publisher }, auth.userId, rideId, driverId)
      : { declined: false };
    return { type: 'ride:decline_offer:done', payload: { rideId, driverId, declined } };
  }

  if (type === 'ride:pay_sheet') {
    // The rider opened or closed the pay sheet for one driver. Off, an unknown message as before.
    if (!payingStatusEnabled()) return null;
    const open = payload['open'];
    if (typeof open !== 'boolean') throw new Error('Missing required field: open');
    const rideId = requireString(payload, 'rideId');
    const driverId = requireString(payload, 'driverId');
    if (!redis) throw new Error('Not available right now.');
    const ride = await rideClient.findById(rideId).catch(() => null);
    if (!ride || ride.riderId !== auth.userId) throw new Error('This ride is not yours.');
    const bid = (await driverBidClient.findByRide(rideId).catch(() => [])).find((row) => row.driverId === driverId);
    if (open) {
      if (ride.status !== 'REQUESTED' && ride.status !== 'MATCHING') throw new Error('This search has ended.');
      if (!bid || bid.status !== 'PENDING') throw new Error('That offer is no longer open.');
      if (!(await withinPayingRate(redis, auth.userId))) throw new Error('Too many tries. Wait a minute.');
      const opened = await openPaying({ redisClient: redis, publisher }, rideId, auth.userId, bid.driverUserId);
      if (opened.result === 'refused') throw new Error('Too many tries for this driver.');
      return { type: 'ride:pay_sheet:ok', payload: { rideId, driverId, open, payingUntil: opened.payingUntil } };
    } else if (bid) {
      // Only a live offer, or one that is being paid for, can be closed.
      const holding = (await readPaying(redis, rideId))?.driverUserId === bid.driverUserId;
      if (bid.status === 'PENDING' || holding) {
        if (!(await withinPayingRate(redis, auth.userId))) throw new Error('Too many tries. Wait a minute.');
        await closePayingUnlessBooking({ redisClient: redis, publisher }, rideId, bid.driverUserId);
      }
    }
    return { type: 'ride:pay_sheet:ok', payload: { rideId, driverId, open } };
  }

  if (type === 'ride:rider_counter_offer') {
    // driverId is optional by design: with one, the rider is haggling with a
    // single driver; without one, they have moved their own price and every
    // candidate driver should see the new number. The schema has always
    // allowed both — this handler used to reject the second form.
    const event = RideRiderCounterOfferEvent.parse({
      eventType: 'RIDE_RIDER_COUNTER_OFFER',
      rideId: requireString(payload, 'rideId'),
      riderId: auth.userId,
      driverId: getString(payload, 'driverId'),
      counterOfferNgn: requireNumber(payload, 'counterOfferNgn'),
      timestamp,
    });

    // Only the ride's own rider changes its price (a driver or any other user is refused). A group seat
    // has no ride row of its own until it is booked: its owner is the member who made the match request.
    let owned: boolean;
    let row: Awaited<ReturnType<typeof rideClient.findStanding>> = null;
    try {
      row = await rideClient.findStanding(event.rideId);
      owned = row
        ? row.riderId === auth.userId
        : Boolean(await groupRideClient.findMatchRequestByIdForUser(event.rideId, auth.userId));
    } catch {
      throw new Error('Could not check this ride. Try again.');
    }
    if (!owned) throw new Error('This ride is not yours.');
    // A rider in a group: their price is the group's seat now, not changed alone.
    if (row?.groupRole === 'SEAT' || (redis && (await tripOfSeat(redis, event.rideId)))) throw new Error("You're riding in a group. We're finding your driver.");

    await assertOfferWithinBand(event.rideId, event.counterOfferNgn, 'rider');

    await publisher.publishRideEvent(event);

    return {
      type: 'ride:rider_counter_offer:accepted',
      payload: {
        rideId: event.rideId,
        driverId: event.driverId,
        counterOfferNgn: event.counterOfferNgn,
        // A rider's new price restarts the search's clock (ride-service
        // starts the bid timeout again): this is when it now closes.
        bidsCloseAt: new Date(Date.now() + RIDE.BID_TIMEOUT_SECONDS * 1000).toISOString(),
      },
    };
  }

  if (type === 'ride:route:quote') {
    // What a route change would cost, before it is made (nothing moves): the
    // trip's new price and how much more the wallet would hold for it.
    const rideId = requireString(payload, 'rideId');
    const destination = parseLatLng(payload, 'destination');
    const stops = parseStopList(payload, 'stops');
    assertRouteShape(destination, stops);
    assertInServiceArea([destination, ...stops]);
    if (!redis) throw new Error('Route prices are not available right now.');
    // Each quote is a Maps call: only the rider, only while the trip runs, and a few a minute.
    const { ride: quoted, role } = await assertPartyToLiveRide(rideId, auth);
    if (role !== 'rider') throw new Error('This ride is not yours.');
    await refuseStellarRoute(quoted);
    if (await overLimit(redis, `ride-route-quote:${auth.userId}`, 10, 60)) throw new RouteChangeRefused('Too many price checks. Try again in a minute.', true);
    let quote: Awaited<ReturnType<typeof quoteTripRoute>>;
    try {
      quote = await quoteTripRoute({ redis, routePlanner }, rideId, destination, stops);
    } catch (error) {
      if (error instanceof RouteChangeRefused) throw error;
      throw error;
    }
    return { type: 'ride:route:quote:result', payload: { rideId, fareNgn: quote.fareNgn, extraNgn: quote.extraNgn } };
  }

  if (type === 'ride:route:pending:cancel') {
    // The rider backs out of a route change that was waiting on money: the trip stays as it was.
    const rideId = requireString(payload, 'rideId');
    if (!redis) throw new Error('Not available right now.');
    const ride = await rideClient.findById(rideId).catch(() => null);
    if (!ride || ride.riderId !== auth.userId) throw new Error('This ride is not yours.');
    // Only the caller that takes the waiting change off may say it is cancelled; if a deposit already
    // made the change, `cancelled` is false and the trip has the new route.
    const withdrawn = await cancelPendingRoute(redis, rideId, auth.userId);
    return { type: 'ride:route:pending:cancelled', payload: { rideId, cancelled: withdrawn } };
  }

  if (type === 'ride:route:update') {
    const rideId = requireString(payload, 'rideId');
    // Whose ride this is comes from the ride itself. The payload's riderId / driverId never
    // decide it, and nothing in the payload can move money.
    const { ride, role } = await assertPartyToLiveRide(rideId, auth);
    await refuseStellarRoute(ride);
    const riderId = ride.riderId;
    const driverId = ride.driverId ?? undefined;
    // Only used to draw the road for navigation; the fare of an unpriced change is ignored downstream.
    const origin = getRecord(payload, 'origin') ? parseLatLng(payload, 'origin') : undefined;
    const destination = parseLatLng(payload, 'destination');
    const stops = parseStopList(payload, 'stops');
    assertRouteShape(destination, stops);
    // A new destination or stop mid-trip stays in Lagos too; where the car is now does not matter.
    assertInServiceArea([destination, ...stops]);
    if (stopFixedPriceEnabled()) {
      // Only the rider changes a route (the driver app never sends this), and each change is a Maps call.
      if (role !== 'rider') throw new RouteChangeRefused('Only the rider can change the route.');
      if (redis && await overLimit(redis, `ride-route-quote:${auth.userId}`, 10, 60)) throw new RouteChangeRefused('Too many price checks. Try again in a minute.', true);
    }
    // The price the rider was shown for this route (ride:route:quote): the change goes ahead only
    // at that price, and the wallet's hold moves to exactly it. Absent (an older app, or the
    // driver): the route moves but the money held does not (ride-service and wallet-service keep it).
    const acceptedFareNgn = getNumber(payload, 'acceptedFareNgn');
    let quotedRoute: Awaited<ReturnType<typeof quoteTripRoute>>['planned'] | null = null;
    // STOP_FIXED_PRICE_ENABLED: the fare the rider accepted becomes the trip's agreed fare (set only
    // when the server's own formula priced it), and a wallet that cannot hold it must add money first.
    let pricedFareNgn: number | undefined;
    let pricedTotalKm: number | undefined;
    let pricedBase: RouteBase = {};
    let funded: Extract<HoldFunding, { ok: true }> | null = null;
    let publishKey: string | null = null;
    if (acceptedFareNgn !== undefined && role === 'rider') {
      if (!redis) throw new Error('Route changes are not available right now.');
      const fixed = stopFixedPriceEnabled();
      if (fixed && ride.paymentMethod === 'XLM') throw new RouteChangeRefused('Route changes are not available for this payment.');
      const placeKey = [...stops, destination].map((q) => `${q.lat.toFixed(6)},${q.lng.toFixed(6)}`).join('|');
      // A retry of the change that was waiting on money: the same plan and fare, not priced again from a car
      // that has moved. Taking it is atomic, so a deposit and a retry together publish it once.
      let taken: PendingRouteChange | null = null;
      if (fixed) {
        const waiting = await readPendingRoute(redis, rideId);
        if (waiting && waiting.routeKey === placeKey && Math.round(acceptedFareNgn) === waiting.fareNgn) {
          if (!sameBase(waiting, routeBaseOf(ride))) {
            await clearPendingRoute(redis, rideId, auth.userId); // the trip moved on since: priced again below
          } else {
            taken = await takePendingRoute(redis, rideId, auth.userId);
            if (!taken) {
              // The deposit took it first. Only if the ride has visibly moved on (its base changed) is it known to be
              // made; until then the honest answer is "in progress".
              const now = await rideClient.findById(rideId).catch(() => null);
              const applied = !!now && !sameBase(waiting, routeBaseOf(now));
              return { type: 'ride:route:update:accepted', payload: { rideId, destination, stops, fareNgn: waiting.fareNgn, ...(applied ? { alreadyApplied: true } : { inProgress: true }) } };
            }
          }
        }
      }
      // A waiting price older than 2 minutes, or set for a car that has since moved on, is priced again.
      const stale = taken ? await stampIsStale(rideId, taken) : false;
      let quote: Awaited<ReturnType<typeof quoteTripRoute>>;
      try {
        quote = taken && !stale
          ? { fareNgn: taken.fareNgn, extraNgn: 0, planned: taken.planned, plannedTotalKm: taken.plannedTotalKm, formula: true }
          : await quoteTripRoute({ redis, routePlanner }, rideId, destination, stops, { fresh: stale, acceptedFareNgn, ...(stale && taken ? { shownStaleFareNgn: taken.fareNgn } : {}) });
      } catch (error) {
        if (error instanceof RouteChangeRefused) throw error;
        throw error;
      }
      if (Math.round(acceptedFareNgn) !== quote.fareNgn) {
        return {
          type: 'ride:route:update:rejected',
          payload: { rideId, reason: 'PRICE_CHANGED', fareNgn: quote.fareNgn, extraNgn: quote.extraNgn, message: `The price is now ₦${quote.fareNgn.toLocaleString('en-NG')}.` },
        };
      }
      quotedRoute = quote.planned;
      if (fixed && quote.formula) {
        pricedBase = taken && !stale
          ? { baseAgreedFareNgn: taken.baseAgreedFareNgn, basePlannedKm: taken.basePlannedKm, baseDoneStops: taken.baseDoneStops, pricedAt: taken.pricedAt, car: taken.car, kmDriven: taken.kmDriven }
          : (quote.base ?? routeBaseOf(ride));
        publishKey = await claimPublish(redis, { rideId, routeKey: placeKey, fareNgn: quote.fareNgn, ...pricedBase });
        if (!publishKey) {
          // The same change is going out from somewhere else. Only if the ride has visibly moved on (its base changed)
          // is it known to be made; until then the honest answer is "in progress".
          const now = await rideClient.findById(rideId).catch(() => null);
          const applied = !!now && !sameBase(pricedBase, routeBaseOf(now));
          return { type: 'ride:route:update:accepted', payload: { rideId, destination, stops, fareNgn: quote.fareNgn, ...(applied ? { alreadyApplied: true } : { inProgress: true }) } };
        }
        if (ride.paymentMethod === 'WALLET') {
          // Where the money moves: the hold goes to the new fare now, or the change does not go.
          const fundedNow = await fundRouteHold(rideId, auth.userId, quote.fareNgn);
          if (!fundedNow.ok) {
            await releasePublish(redis, publishKey);
            const pending = await savePendingRoute(redis, {
              rideId, riderId: auth.userId, driverId,
              destination, stops, fareNgn: quote.fareNgn, plannedTotalKm: quote.plannedTotalKm, planned: quote.planned, routeKey: placeKey, ...pricedBase,
            }, taken ? taken.expiresAt : undefined);
            if (!pending) return { type: 'ride:route:update:rejected', payload: { rideId, reason: 'CANCELLED', message: 'You backed out of that change.' } };
            return {
              type: 'ride:route:update:rejected',
              payload: {
                rideId, reason: 'WALLET_SHORT', sendNgn: depositNeededFor(fundedNow.neededNgn), fareNgn: quote.fareNgn, extraNgn: fundedNow.extraNgn, neededNgn: fundedNow.neededNgn,
                balanceNgn: fundedNow.balanceNgn, pendingUntil: pending.expiresAt,
                message: `Add ₦${fundedNow.neededNgn.toLocaleString('en-NG')} to your wallet to change the route.`,
              },
            };
          }
          funded = fundedNow;
        }
        pricedFareNgn = quote.fareNgn;
        pricedTotalKm = quote.plannedTotalKm;
      }
    }
    // An UNPRICED rider change (an older app, no accepted price) under the flag: it may not make the trip longer
    // (that would be an unpaid stop), and it keeps the distance already driven by moving the planned km with the road.
    let unpricedTotalKm: number | undefined;
    let unpricedBase: RouteBase = {};
    if (stopFixedPriceEnabled() && pricedFareNgn === undefined && acceptedFareNgn === undefined) {
      try {
        const changed = await unpricedRouteChange(routePlanner, rideId, destination, stops);
        // Not longer than before, and never stretched past the last PRICED plan by more than 0.5 km in total (the small ones cannot stack).
        if (changed.longerByKm > 0.5 || (changed.pricedBaselineKm != null && changed.plannedTotalKm > changed.pricedBaselineKm + 0.5)) throw new RouteChangeRefused('Update the app to add stops.');
        unpricedTotalKm = changed.plannedTotalKm;
        unpricedBase = changed.base;
      } catch (error) {
        if (error instanceof RouteChangeRefused) throw error;
        throw error;
      }
    }
    const plannedRoute = quotedRoute ?? (origin
      ? await routePlanner.planRoute({
          origin,
          stops,
          destination,
        })
      : null);
    const event = RideRouteUpdateRequestedEvent.parse({
      eventType: 'RIDE_ROUTE_UPDATE_REQUESTED',
      rideId,
      riderId,
      driverId,
      destination,
      stops,
      plannedDistanceKm: plannedRoute?.distanceKm,
      plannedDurationSeconds: plannedRoute?.durationSeconds,
      // An unpriced change cannot lower money: ride-service and wallet-service never go below the agreed fare.
      // With STOP_FIXED_PRICE_ENABLED it cannot raise it either (only the rider's accepted price moves the bargain).
      // A formula-priced change carries the whole trip's fare, which becomes the agreed fare.
      fareEstimateNgn: pricedFareNgn ?? (stopFixedPriceEnabled() && Number(ride.agreedFareNgn) > 0
        ? (plannedRoute ? Math.min(plannedRoute.suggestedFareNgn, Number(ride.agreedFareNgn)) : Number(ride.agreedFareNgn))
        : plannedRoute?.suggestedFareNgn),
      // The server's own fare the rider agreed to, rounded once: settlement charges exactly it.
      acceptedFareNgn: pricedFareNgn,
      plannedTotalKm: pricedTotalKm ?? unpricedTotalKm,
      ...(pricedFareNgn !== undefined ? pricedBase : unpricedBase),
      route: plannedRoute?.geometry,
      priced: quotedRoute !== null,
      updatedBy: role,
      timestamp,
    });

    try {
      await publisher.publishRideEvent(event);
    } catch (error) {
      if (funded) await restoreRouteHold(event.rideId, funded); // the hold moved for a change that did not go
      if (redis) await releasePublish(redis, publishKey);
      throw error;
    }
    if (funded?.applied && funded.walletId && funded.userId && funded.previousHoldNgn !== null) {
      await Promise.resolve().then(() => publisher.publishWalletEvent(WalletHoldAdjustedEvent.parse({
        eventType: 'WALLET_HOLD_ADJUSTED', walletId: funded.walletId, userId: funded.userId, rideId: event.rideId,
        previousLockedAmountNgn: funded.previousHoldNgn, lockedAmountNgn: funded.newHoldNgn, reason: 'ride_route_updated', timestamp,
      }))).catch(() => undefined); // a notice only: the money has moved either way
    }
    if (quotedRoute && redis) await forgetTripRouteQuote(redis, event.rideId);
    if (pricedFareNgn !== undefined && redis) await clearPendingRoute(redis, event.rideId, auth.userId);
    return {
      type: 'ride:route:update:accepted',
      payload: {
        rideId: event.rideId,
        destination,
        stops,
        route: plannedRoute?.geometry,
        plannedDistanceKm: event.plannedDistanceKm,
        plannedDurationSeconds: event.plannedDurationSeconds,
        ...(pricedFareNgn !== undefined ? { fareNgn: pricedFareNgn } : {}),
        // Mid-trip the car is the start; only where the trip now ends decides an area factor.
        ...buildRideEstimatePricing(event.plannedDistanceKm, event.plannedDurationSeconds, { destination }),
      },
    };
  }

  if (type === 'ride:stop:confirm') {
    const rideId = requireString(payload, 'rideId');
    const { ride, role } = await assertPartyToLiveRide(rideId, auth);
    if (!ride.driverId) throw new Error('This ride has no driver yet.');
    // A driver confirms a stop only at it: the latest GPS point must be recent and within about 150 m of the next stop.
    if (stopFixedPriceEnabled() && role === 'driver') await assertDriverAtNextStop(rideId);
    const event = RideStopConfirmedEvent.parse({
      eventType: 'RIDE_STOP_CONFIRMED',
      rideId,
      riderId: ride.riderId,
      driverId: ride.driverId,
      confirmedBy: role,
      timestamp,
    });

    await publisher.publishRideEvent(event);

    return {
      type: 'ride:stop:confirm:accepted',
      payload: { rideId: event.rideId },
    };
  }

  if (type === 'ride:cancel') {
    const rideId = requireString(payload, 'rideId');
    const ride = await rideClient.findById(rideId).catch(() => null);
    // Who is cancelling is the ride's own answer: its rider, else a driver. Never "this account has a driver
    // profile": someone who is both is the rider on a ride they booked, and was told "This ride is not yours to
    // cancel" (Timi, 8 Dec 2026). With no row yet, as before.
    const cancelledBy: 'rider' | 'driver' = ride
      ? (ride.riderId === auth.userId ? 'rider' : 'driver')
      : (auth.driverId ? 'driver' : 'rider');

    // riderId must be the RIDER, not whoever sent the message. This was
    // auth.userId, so a driver-initiated cancel published the driver's own id
    // as riderId — the gateway then sent "ride cancelled" back to the driver
    // and the rider, the one person who needed to know, was never told.
    const riderId = ride?.riderId ?? (cancelledBy === 'rider' ? auth.userId : undefined);
    if (!riderId) {
      throw new Error('Could not resolve the rider for this ride.');
    }
    if (ride) {
      const isParty = cancelledBy === 'driver'
        ? Boolean(auth.driverId) && ride.driverId === auth.driverId
        : ride.riderId === auth.userId;
      if (!isParty) throw new Error('This ride is not yours to cancel.');
      // The row is already CANCELLED but still carries its driver: that driver cancelling again would send the rider
      // "your driver had to cancel" again and re-open the dead ride in the chat. Answered, nothing published.
      if (ride.status === 'CANCELLED' && cancelledBy === 'driver') return { type: 'ride:cancel:accepted', payload: { rideId } };
      // A group trip the driver leaves: every seat they had goes back to its own search (rides/group-trip.ts).
      if (ride.groupRole === 'TRIP' && cancelledBy === 'driver' && auth.driverId && redis) {
        try {
          await leaveTrip({ redis, publisher }, { driverId: auth.driverId, driverUserId: auth.userId }, rideId);
        } catch (error) {
          if (error instanceof GroupTripError) throw new Error(error.message);
          throw error;
        }
        return { type: 'ride:cancel:accepted', payload: { rideId } };
      }
      if (ride.groupRole === 'TRIP') throw new Error('This ride is not yours to cancel.');
      // One rider of a group is left only by Continue without them (after their free minutes).
      if (ride.groupRole === 'SEAT' && cancelledBy === 'driver') throw new Error('Use Continue without them at their pickup.');
      // From Start the only way out is End, for either side (rides/trip-started.ts).
      if (await tripHasStarted(redis, ride)) throw new Error(TRIP_STARTED_MESSAGE);
      // A ride for later booked ahead, not live yet (Timi, 23 Dec 2026): free for the rider, and a driver's cancel
      // ends it with the rider refunded (never a new search). rides/scheduled-booked.ts.
      if (ride.status === 'BOOKED') {
        await cancelBookedRide({ publisher }, rideId, cancelledBy);
        return { type: 'ride:cancel:accepted', payload: { rideId } };
      }
    }

    // A rider ending their search: over in the gateway's eyes now, before the ride service writes the row.
    if (cancelledBy === 'rider' && redis) await markSearchEnded(redis, rideId);

    // The driver is the ride's own. Only with no driver on the row yet, a driver the rider was booking (one with a
    // price on this ride) may be named, so they hear it; never just any driver.
    // A ride already CANCELLED had its driver told on the first cancel: a repeat names nobody from the row, so it
    // cannot alert them again or put them back ONLINE (the cleanup still runs, it never needed the driver).
    const alreadyCancelled = ride?.status === 'CANCELLED';
    let driverId: string | undefined = alreadyCancelled ? undefined : ride?.driverId ?? (cancelledBy === 'driver' ? auth.driverId ?? undefined : undefined);
    const namedDriver = getString(payload, 'driverId');
    // With no ride row nobody vouches for a named driver, so none is named. Only a bidder whose bid is still open.
    if (ride && !driverId && namedDriver) {
      if ((await driverBidClient.findByRide(rideId).catch(() => [])).some((bid) => bid.driverId === namedDriver && (bid.status === 'PENDING' || bid.status === 'DECLINED'))) driverId = namedDriver;
      // A bidder who has since been booked on another ride is not named (naming sets them ONLINE mid-trip and alerts
      // them). The lookup failing: not named. Naming is a courtesy; the consumer still tells every open bidder.
      if (driverId) {
        const busyWith = await rideClient.findActiveByDriver(namedDriver).then((active) => active, () => 'unknown' as const);
        if (busyWith === 'unknown' || (busyWith && busyWith.id !== rideId)) driverId = undefined;
      }
    }
    // Free text goes to a driver's alert and into cancelReason: kept short, never refused.
    const cancelReasonText = capReason(getString(payload, 'reason'));

    // A rider in a group with no driver yet: their seat is written cancelled now, so a booking at this same moment
    // never takes it (the group goes on without them). Booked meanwhile: it is a booked seat's cancel, with its driver.
    if (ride?.groupRole === 'SEAT' && cancelledBy === 'rider' && !ride.driverId) {
      const wrote = await prisma.ride.updateMany({
        where: { id: rideId, driverId: null, status: { in: ['REQUESTED', 'MATCHING'] } },
        data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: 'rider', cancelStage: 'BEFORE_MATCH', cancelReason: cancelReasonText ?? 'Rider cancelled' },
      }).catch(() => ({ count: 0 }));
      if (wrote.count === 0) driverId = (await rideClient.findById(rideId).catch(() => null))?.driverId ?? driverId;
    }

    const event = RideCancelledEvent.parse({
      eventType: 'RIDE_CANCELLED',
      rideId,
      riderId,
      driverId,
      reason: cancelReasonText,
      cancelledBy,
      driverUserId: cancelledBy === 'driver' ? auth.userId : undefined,
      timestamp,
    });

    // A cash rider who did not come, as the server can see it (rides/cash-no-show.ts). Read before the ride moves on.
    const noShow = cancelledBy === 'driver' && getString(payload, 'reason') === 'rider_no_show' && ride
      ? await noteCashNoShow(ride).catch((error) => { console.warn('[ride] no-show not noted', { rideId, error: error instanceof Error ? error.message : String(error) }); return false; })
      : false;
    if (noShow) console.info('[ride] cash no-show', { rideId, riderId });

    // The same cancel sent again within 30 s on a ride that is already CANCELLED (a resend) is answered and not published
    // again. A live row always publishes: a driver re-matched to the same ride can cancel twice inside 30 s. No row: no
    // dedupe. Redis down: publish anyway.
    const cancelSentKey = `ride:${rideId}:cancel-sent:${cancelledBy}${cancelledBy === 'driver' ? `:${auth.driverId ?? auth.userId}` : ''}`;
    if (redis && alreadyCancelled) {
      const first = await redis.setIfNotExists(cancelSentKey, '1', 30).catch(() => true);
      if (!first) return { type: 'ride:cancel:accepted', payload: { rideId } };
    }

    try {
      await publisher.publishRideEvent(event);
    } catch (error) {
      if (redis && alreadyCancelled) await redis.del(cancelSentKey).catch(() => undefined);
      // Not cancelled after all: the search is not over.
      if (cancelledBy === 'rider' && redis) await clearSearchEnded(redis, rideId);
      throw error;
    }

    return {
      type: 'ride:cancel:accepted',
      payload: { rideId: event.rideId },
    };
  }

  if (type === 'ride:start') {
    const startingRide = await assertDriverOwnsRide(requireString(payload, 'rideId'), auth);
    refuseGroupTrip(startingRide);
    refuseEndedRide(startingRide);
    const driverId = auth.driverId;
    if (!driverId) throw new Error('Missing required field: driverId');
    // FACE_CHECK on: the driver's face scan passed first (face/face-check.ts).
    await assertFaceCheckPassed(requireString(payload, 'rideId'), driverId);
    // The rider's 4-digit trip code, checked here so no app can skip it.
    await checkTripCodeAtStart(requireString(payload, 'rideId'), payload['tripCode'], redis);
    // Waiting time past the free minutes: taken from the rider's wallet now (paid to the driver at the end),
    // or, when it cannot be, the driver is asked first (WAITING_UNPAID) and the meter stops.
    await settleWaitingAtStart(requireString(payload, 'rideId'), payload);

    const event = RideStartedEvent.parse({
      eventType: 'RIDE_STARTED',
      rideId: requireString(payload, 'rideId'),
      riderId: startingRide.riderId,
      driverId,
      lockedFareNgn: requireNumber(payload, 'lockedFareNgn'),
      paymentMethod: parsePaymentMethod(payload['paymentMethod']),
      startedAt: getString(payload, 'startedAt') ?? timestamp,
      timestamp,
    });

    // Where the driver's phone put them (rides/geo-check.ts): recorded on the side, never in the way of the start.
    noteGeoCheck('start', startingRide, driverId, payload, redis);
    await publisher.publishRideEvent(event);
    // Started: from now this trip may be ended (the ride row follows a moment later).
    if (redis) await redis.set(`ride:started:${event.rideId}`, '1', 24 * 60 * 60).catch(() => undefined);
    // A seat of a group trip: the trip starts too, with the first rider's code.
    if (redis) await mirrorTrip({ redis, publisher }, event.rideId, 'started', driverId).catch(() => undefined);

    return {
      type: 'ride:start:accepted',
      payload: { rideId: event.rideId },
    };
  }

  // "Continue without them" on a group trip: a rider not there after their free minutes is left, free.
  if (type === 'group:skip') {
    if (!auth.driverId) throw new Error('Only a driver can do that.');
    if (!redis) throw new Error('Not available right now.');
    const rideId = requireString(payload, 'rideId');
    try {
      await skipSeat({ redis, publisher }, auth.driverId, rideId);
    } catch (error) {
      if (error instanceof GroupTripError) return { type: 'group:skip:rejected', payload: { rideId, code: error.code, message: error.message } };
      throw error;
    }
    return { type: 'group:skip:accepted', payload: { rideId } };
  }

  if (type === 'ride:end') {
    const endingRide = await assertDriverOwnsRide(requireString(payload, 'rideId'), auth);
    refuseGroupTrip(endingRide);
    // Only a trip that started ends (ending one nobody got into charged the rider and paid the driver for nothing).
    const started = String(endingRide.status) === 'IN_PROGRESS' || (redis ? Boolean(await redis.get(`ride:started:${endingRide.id}`).catch(() => null)) : true);
    if (!started) throw new Error('Start the trip first.');
    const endDriverId = auth.driverId;
    if (!endDriverId) throw new Error('Missing required field: driverId');

    const event = RideCompletionRequestedEvent.parse({
      eventType: 'RIDE_COMPLETION_REQUESTED',
      rideId: requireString(payload, 'rideId'),
      riderId: endingRide.riderId,
      driverId: endDriverId,
      fareNgn: getNumber(payload, 'fareNgn'),
      endedBy: normalizeEndedBy(payload['endedBy']),
      completedAt: getString(payload, 'completedAt'),
      timestamp,
    });

    await publisher.publishRideEvent(event);

    return {
      type: 'ride:end:accepted',
      payload: { rideId: event.rideId },
    };
  }

  if (type === 'ride:arrived') {
    const rideId = requireString(payload, 'rideId');

    // This used to ack the driver and publish nothing — so the rider was
    // never told the car was outside. The app only sends rideId, so resolve
    // the rider from the ride row.
    const ride = await assertDriverOwnsRide(rideId, auth);
    refuseGroupTrip(ride);
    refuseEndedRide(ride);
    const riderId = ride.riderId;
    const driverId = auth.driverId ?? ride.driverId;
    await assertFaceCheckPassed(rideId, ride.driverId);

    // Where the driver's phone put them (rides/geo-check.ts): recorded on the side, never in the way of the arrival.
    noteGeoCheck('arrive', ride, driverId, payload, redis);

    if (riderId && driverId) {
      const event = RideArrivedEvent.parse({
        eventType: 'RIDE_ARRIVED',
        rideId,
        riderId,
        driverId,
        timestamp,
      });
      await publisher.publishRideEvent(event);
      // A seat of a group trip: the trip shows Arrived too, the first time (rides/group-trip.ts).
      if (redis) await mirrorTrip({ redis, publisher }, rideId, 'arrived', driverId).catch(() => undefined);
    } else {
      console.warn('[api-gateway][ride] arrival could not be attributed — rider not notified', {
        rideId,
        hasRider: Boolean(riderId),
        hasDriver: Boolean(driverId),
      });
    }

    return {
      type: 'ride:arrived:ack',
      payload: { rideId },
    };
  }

  if (type === 'driver:accept') {
    const sentRideId = getString(payload, 'rideId');
    // Everything a bid reads, read once and at the same time (it was 9 reads one after
    // another: the same driver three times, the same ride four). The checks below still
    // run in their old order, so a refused bid says what it always said.
    const [, driver, bidRide, busyNow] = await Promise.all([
      // Only an approved driver may bid on or take a request.
      assertDriverApproved(auth.userId),
      // The driver is whoever is signed in. Identity, name, rating and car come from the
      // database only, never the payload.
      driverClient.findByUserId(auth.userId).catch(() => null),
      sentRideId ? rideClient.findById(sentRideId).catch(() => null) : Promise.resolve(null),
      auth.driverId ? rideClient.findActiveByDriver(auth.driverId).catch(() => null) : Promise.resolve(undefined),
    ]);
    if (!driver) throw new Error('Only a driver can do that.');
    // Owes Wheelers past the cash limit (rides/cash-owed.ts): no bids until a deposit.
    await assertNotOwingPastLimit(auth.userId);
    // FACE_CHECK on: no bids while the check is broken for this driver, or from an app that cannot scan.
    if (redis) {
      const faceRefusal = await faceCheckBidRefusal(redis, auth.userId);
      if (faceRefusal) throw new Error(faceRefusal);
    }
    const driverId = driver.id;
    const driverRowId: string = driver.id;
    const driverName = driver.user.name ?? driver.user.phone ?? 'Driver';
    const driverRating = driver.rating ?? 5.0;
    const vehiclePlate = driver.vehiclePlate ?? '';
    const vehicleModel = driver.vehicleModel ?? '';
    let bidRowId: string | undefined;

    const acceptRideId = requireString(payload, 'rideId');
    // The rider is the ride's own, never the payload's.
    const bidRiderId = bidRide?.riderId;
    if (!bidRiderId) {
      throw new Error('This request no longer exists.');
    }
    const claimedRiderId = getString(payload, 'riderId');
    if (claimedRiderId && claimedRiderId !== bidRiderId) {
      throw new Error('This request no longer exists.');
    }
    // The request must still be taking bids, and the bid must sit inside
    // the fare band (₦500/km ceiling, rider floor). The app's +100/+500
    // chips and "change bid" never checked the cap; the server must.
    await assertRideOpenForBids(acceptRideId, bidRide, payload['late'] === true);
    // A rider in a group is booked only with the group; a group trip only by a driver app that can drive one.
    if (bidRide?.groupRole === 'SEAT') throw new Error('This request is no longer open.');
    if (bidRide?.groupRole === 'TRIP' && (!redis || !(await drivesGroupTrips(redis, auth.userId)))) throw new Error('Update the app to take group rides.');
    if (await failedFaceCheckOn(acceptRideId, driverRowId)) throw new Error("You can't take this ride.");
    await assertOfferWithinBand(acceptRideId, await resolveDriverBidFareNgn(acceptRideId, payload, 'agreedFareNgn', bidRide), 'driver', bidRide);

    const proximity = await computeBidProximity(
      auth.userId,
      acceptRideId,
      requireNumber(payload, 'etaSeconds'),
      { driver, ride: bidRide },
    );

    // A driver already on a trip is not in the market.
    {
      const busy = auth.driverId === driverRowId && busyNow !== undefined
        ? busyNow
        : await rideClient.findActiveByDriver(driverRowId).catch(() => null);
      if (busy) {
        throw new Error('Finish your current trip before bidding on new requests.');
      }
    }

    // Record the bid FIRST so its durable id travels with the offer — the
    // rider's acceptance can then name this exact bid and price.
    {
      try {
        const bidRow = await driverBidClient.record({
          rideId: acceptRideId,
          driverId: driverRowId,
          driverUserId: auth.userId,
          riderId: bidRiderId,
          amountNgn: requireNumber(payload, 'agreedFareNgn'),
          etaSeconds: proximity.etaSeconds,
          distanceKm: proximity.distanceKm,
        });
        bidRowId = bidRow.id;
      } catch (error) {
        console.warn('[gateway] could not record driver bid', {
          rideId: acceptRideId,
          driverId: driverRowId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const counterOfferEvent = RideCounterOfferEvent.parse({
      eventType: 'RIDE_COUNTER_OFFER',
      rideId: acceptRideId,
      bidId: bidRowId,
      riderId: bidRiderId,
      driverId,
      driverUserId: auth.userId,
      counterOfferNgn: requireNumber(payload, 'agreedFareNgn'),
      driverName,
      driverRating,
      vehiclePlate,
      vehicleModel,
      etaSeconds: proximity.etaSeconds,
      distanceKm: proximity.distanceKm,
      timestamp,
    });

    await publisher.publishRideEvent(counterOfferEvent);
    // Analytics (not awaited, never fails the bid): this driver answered the request with a bid.
    void studioCaptureClient.noteResponse(acceptRideId, driverRowId, 'bid');
    if (bidRowId) void studioCaptureClient.noteBidDevice(bidRowId, auth.userId);
    // Always online: a bid means they are there; the run of passed requests starts again.
    void noteDriverThere(redis, driver.id);

    return {
      type: 'driver:accept:accepted',
      payload: {
        rideId: counterOfferEvent.rideId,
        riderId: counterOfferEvent.riderId,
      },
    };
  }

  if (type === 'driver:reject') {
    // The rider is the ride's: the app fills riderId from whatever offer is on
    // its screen, which can be another ride's (or empty, which used to refuse it).
    const rejectRideId = requireString(payload, 'rideId');
    const rejectedRide = await rideClient.findById(rejectRideId).catch(() => null);
    // The driver is whoever is signed in: a driver can only withdraw their own bid.
    const rejectingDriverId = auth.driverId ?? (await driverClient.findByUserId(auth.userId).catch(() => null))?.id;
    if (!rejectingDriverId) throw new Error('Only a driver can do that.');
    const event = RideDriverRejectedEvent.parse({
      eventType: 'RIDE_DRIVER_REJECTED',
      rideId: rejectRideId,
      riderId: rejectedRide?.riderId ?? requireString(payload, 'riderId'),
      driverId: rejectingDriverId,
      reason: getString(payload, 'reason') === 'manual_reject' ? 'manual_reject' : 'timeout',
      timestamp,
    });

    await publisher.publishRideEvent(event);
    // Analytics (not awaited): a driver who said no (a timeout is no answer, not a decline).
    if (event.reason === 'manual_reject') void studioCaptureClient.noteResponse(event.rideId, rejectingDriverId, 'declined');
    // A decline is an answer (they are there); a timeout is not.
    if (event.reason === 'manual_reject') void noteDriverThere(redis, rejectingDriverId);

    return {
      type: 'driver:reject:accepted',
      payload: {
        rideId: event.rideId,
      },
    };
  }

  if (type === 'feedback:submit') {
    // Who rates whom comes from the ride row and the signed-in user, never from the payload: only the ride's own rider
    // (rating its driver) or its own driver (rating its rider), once the ride is over.
    const feedbackRideId = requireString(payload, 'rideId');
    const feedbackRide = await rideClient.findById(feedbackRideId).catch(() => null);
    // IN_PROGRESS counts: the driver app shows the stars the moment the trip ends, before the row turns COMPLETED.
    if (!feedbackRide || !['IN_PROGRESS', 'COMPLETED', 'DISPUTED'].includes(String(feedbackRide.status))) throw new Error('This ride cannot be rated.');
    let reviewerRole: 'rider' | 'driver';
    let revieweeId: string | undefined;
    if (feedbackRide.riderId === auth.userId) {
      reviewerRole = 'rider';
      revieweeId = feedbackRide.driverId
        ? (await prisma.driver.findUnique({ where: { id: feedbackRide.driverId }, select: { userId: true } }).catch(() => null))?.userId
        : undefined;
    } else if (auth.driverId && feedbackRide.driverId === auth.driverId) {
      reviewerRole = 'driver';
      revieweeId = feedbackRide.riderId;
    } else {
      throw new Error('This ride cannot be rated.');
    }
    // A user who is both rider and driver can accept their own request: never let them rate themselves.
    if (!revieweeId || revieweeId === auth.userId) throw new Error('This ride cannot be rated.');

    const event = FeedbackLoggedEvent.parse({
      eventType: 'FEEDBACK_LOGGED',
      feedbackId: getString(payload, 'feedbackId') ?? randomUUID(),
      rideId: feedbackRideId,
      reviewerId: auth.userId,
      reviewerRole,
      revieweeId,
      rating: requireNumber(payload, 'rating'),
      comment: getString(payload, 'comment'),
      timestamp,
    });

    await publisher.publishComplianceEvent(event);

    return {
      type: 'feedback:submit:accepted',
      payload: {
        feedbackId: event.feedbackId,
        rideId: event.rideId,
      },
    };
  }

  // chat:send is answered by the trip chat (src/trip-chat), before this handler is asked.

  if (type === 'dispute:open') {
    const event = DisputeOpenedEvent.parse({
      eventType: 'DISPUTE_OPENED',
      disputeId: getString(payload, 'disputeId') ?? randomUUID(),
      rideId: requireString(payload, 'rideId'),
      openedBy: auth.userId,
      openedByRole: normalizeOpenedByRole(payload['openedByRole']),
      againstId: requireString(payload, 'againstId'),
      reason: requireString(payload, 'reason'),
      timestamp,
    });

    await publisher.publishComplianceEvent(event);

    return {
      type: 'dispute:open:accepted',
      payload: {
        disputeId: event.disputeId,
        rideId: event.rideId,
      },
    };
  }

  return null;
}

/**
 * A ride paid from the app's Stellar wallet pays at most the coins the rider confirmed at accept, so its
 * route does not change (a longer trip would be driven unpaid). The same words the XLM ride already gets.
 */
async function refuseStellarRoute(ride: { id: string; paymentMethod?: string | null }): Promise<void> {
  if (ride.paymentMethod !== 'XLM') return;
  // Read even with STELLAR_MAINNET switched off since: a ride locked before it still pays at most the lock.
  // Read without a catch: the database not answering refuses the change, it does not let it through.
  const lock = await stellarMainnetClient.rideLock(ride.id);
  if (lock && lock.status !== 'RELEASED') {
    throw new RouteChangeRefused('Route changes are not available for this payment.');
  }
}
