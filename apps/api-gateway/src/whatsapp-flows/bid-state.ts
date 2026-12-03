import { zoneFor, type PriceReason, type TripDetails } from '@wheleers/config';
import { logActivity } from '../analytics/log-activity';
import type { RedisClient } from '../redis/client';

export type RideState = 'setup' | 'searching' | 'bidding' | 'confirmed' | 'in_progress' | 'completed';

export interface PendingLocation {
  lat: number;
  lng: number;
  address: string;
  savedAt: string;
  /**
   * A destination the rider already named in their first message, carried
   * forward so "yes" at the destination prompt confirms it instead of being
   * geocoded as a place called "Yes".
   */
  suggestedDestination?: string;
}

export interface WhatsappRideMeta {
  riderId: string;
  phone: string;
  /** 'flow' = booked inside the WhatsApp form; bid chat spam is suppressed. */
  source?: 'chat' | 'flow';
  pickupAddress: string;
  pickupLat?: number;
  pickupLng?: number;
  destinationAddress: string;
  destinationLat?: number;
  destinationLng?: number;
  /** Places to pass through on the way, in order. */
  stops?: RouteStop[];
  distanceKm?: number;
  durationSeconds?: number;
  offerNgn: number;
  suggestedFareNgn: number;
  /** Why the suggested price is up (busy area, rain, rush hour), from the quote. Absent on older searches. */
  priceReason?: PriceReason | null;
  paymentMethod: 'CASH' | 'WALLET';
  createdAt: string;
}

export interface RouteStop {
  lat: number;
  lng: number;
  address: string;
}

/** A chat booking carries at most this many stops (the ride event allows 5). */
export const MAX_CHAT_STOPS = 3;

export interface WhatsappBid {
  /** Durable DriverBid.id — acceptance names this exact bid and price. */
  bidId?: string;
  /**
   * Only ever added on the way to a message, never stored: the driver's rating and trips as the rating contract has
   * them (Stellar Testnet), for a listed tester of the trip escrow.
   */
  stellar?: { rating: number | null; trips: number };
  driverId: string;
  driverUserId: string;
  counterOfferNgn: number;
  driverName: string;
  driverRating: number;
  vehiclePlate: string;
  vehicleModel: string;
  etaSeconds: number;
  /** Driver→pickup km at bid time — shown next to the ETA in the bid list. */
  distanceKm?: number;
  receivedAt: string;
}

// A search runs 5 minutes (RIDE.BID_TIMEOUT_SECONDS); everything a search needs lives longer.
const RIDE_META_TTL = 7200;          // 2 hours
const BIDS_TTL = 7200;               // 2 hours
const RIDE_STATE_TTL = 7200;         // 2 hours
const ACTIVE_RIDE_TTL = 7200;        // 2 hours — outlives the search (and a price change restarting it)
/**
 * Once a driver is assigned the pointer must outlive the trip. It used to
 * expire 30 minutes after booking, so on a long ride "cancel" fell into the
 * booking flow and the completion message never came.
 */
export const IN_TRIP_ACTIVE_RIDE_TTL = 3 * 60 * 60;
/**
 * How long a booking in progress (the trip, a shared pickup, the step it is
 * at) waits for the rider: an hour, and it starts again every time they do
 * something with it. Ten minutes lost the trip of anyone who stopped to
 * answer a call before tapping Confirm.
 */
export const BOOKING_TTL = 60 * 60;
const PENDING_LOCATION_TTL = BOOKING_TTL;

/** Keep a booking key alive while the rider is using it. Best effort: never blocks or throws. */
function touch(redis: RedisClient, key: string, ttlSeconds: number): void {
  void Promise.resolve()
    .then(() => redis.send('EXPIRE', key, String(ttlSeconds)))
    .catch(() => undefined);
}
const PHONE_LOOKUP_TTL = 86400;      // 24 hours
const DEBOUNCE_TTL = 3;              // offers that are not urgent are bundled this long (was 15: riders waited too long)
const BID_BATCH_TTL = 7200;          // 2 hours — stores last batch sent to rider

function rideMetaKey(rideId: string): string {
  return `whatsapp:ride:${rideId}:meta`;
}

function rideBidsKey(rideId: string): string {
  return `whatsapp:ride:${rideId}:bids`;
}

function rideStateKey(rideId: string): string {
  return `whatsapp:ride:${rideId}:state`;
}

function activeRideKey(userId: string): string {
  return `whatsapp:user:${userId}:active_ride`;
}

function pendingLocationKey(userId: string): string {
  return `whatsapp:user:${userId}:pending_location`;
}

function areaHintKey(userId: string): string {
  return `whatsapp:user:${userId}:area_hint`;
}

function phoneLookupKey(userId: string): string {
  return `whatsapp:phone_by_user:${userId}`;
}

function debounceKey(rideId: string): string {
  return `whatsapp:ride:${rideId}:last_notified`;
}

export async function storeWhatsappRide(
  redis: RedisClient,
  rideId: string,
  meta: WhatsappRideMeta,
): Promise<void> {
  await Promise.all([
    redis.set(rideMetaKey(rideId), JSON.stringify(meta), RIDE_META_TTL),
    redis.set(rideBidsKey(rideId), JSON.stringify([]), BIDS_TTL),
    redis.set(rideStateKey(rideId), 'searching' as RideState, RIDE_STATE_TTL),
  ]);
}

/**
 * The rider changed their price mid-search. The meta is rewritten with the
 * SEARCH's TTL (it used to be re-set for 15 minutes here, which told a rider who
 * raised their price at minute 2 that the search had ended at minute 17 while the
 * auction was still live), and the remembered route learns the new price so
 * "Search again" and the ended-search screen repeat what the rider last asked.
 */
export async function storeRiderOfferChange(
  redis: RedisClient,
  rideId: string,
  meta: WhatsappRideMeta,
  offerNgn: number,
): Promise<void> {
  meta.offerNgn = offerNgn;
  await redis.set(rideMetaKey(rideId), JSON.stringify(meta), RIDE_META_TTL);
  const route = await getLastRoute(redis, meta.riderId);
  if (route) await storeLastRoute(redis, meta.riderId, { ...route, offerNgn });
}

export async function getRideMeta(
  redis: RedisClient,
  rideId: string,
): Promise<WhatsappRideMeta | null> {
  const raw = await redis.get(rideMetaKey(rideId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as WhatsappRideMeta;
  } catch {
    console.warn('[bid-state] Corrupted ride meta, clearing', { rideId });
    await redis.del(rideMetaKey(rideId)).catch(() => {});
    return null;
  }
}

export async function addBid(
  redis: RedisClient,
  rideId: string,
  bid: WhatsappBid,
): Promise<number> {
  const bids = await getBids(redis, rideId);
  // Replace if same driver already bid, otherwise append
  const existing = bids.findIndex((b) => b.driverId === bid.driverId);
  if (existing >= 0) {
    bids[existing] = bid;
  } else {
    bids.push(bid);
  }
  await redis.set(rideBidsKey(rideId), JSON.stringify(bids), BIDS_TTL);
  return bids.length;
}

export async function getBids(
  redis: RedisClient,
  rideId: string,
): Promise<WhatsappBid[]> {
  const raw = await redis.get(rideBidsKey(rideId));
  if (!raw) return [];
  try {
    return JSON.parse(raw) as WhatsappBid[];
  } catch {
    console.warn('[bid-state] Corrupted bids data, clearing', { rideId });
    await redis.del(rideBidsKey(rideId)).catch(() => {});
    return [];
  }
}

export async function clearBids(
  redis: RedisClient,
  rideId: string,
): Promise<void> {
  await redis.set(rideBidsKey(rideId), JSON.stringify([]), BIDS_TTL);
}

export async function removeBid(
  redis: RedisClient,
  rideId: string,
  driverId: string,
): Promise<WhatsappBid[]> {
  const bids = await getBids(redis, rideId);
  const filtered = bids.filter((b) => b.driverId !== driverId);
  await redis.set(rideBidsKey(rideId), JSON.stringify(filtered), BIDS_TTL);
  return filtered;
}

export async function setActiveRide(
  redis: RedisClient,
  userId: string,
  rideId: string,
  ttlSeconds: number = ACTIVE_RIDE_TTL,
): Promise<void> {
  await redis.set(activeRideKey(userId), rideId, ttlSeconds);
}

/**
 * Clear the pointer only if it still names this ride. Cleanup for a ride
 * that ended used to wipe whatever the rider had moved on to.
 */
export async function clearActiveRideIfMatches(
  redis: RedisClient,
  userId: string,
  rideId: string,
): Promise<boolean> {
  const current = await redis.get(activeRideKey(userId)).catch(() => null);
  if (current !== null && current !== rideId) return false;
  await redis.del(activeRideKey(userId));
  return true;
}

export async function getActiveRide(
  redis: RedisClient,
  userId: string,
): Promise<string | null> {
  return redis.get(activeRideKey(userId));
}

export async function clearActiveRide(
  redis: RedisClient,
  userId: string,
): Promise<void> {
  await redis.del(activeRideKey(userId));
}

export async function isWhatsappRider(
  redis: RedisClient,
  riderId: string,
): Promise<boolean> {
  const activeRide = await redis.get(activeRideKey(riderId)).catch(() => null);
  return activeRide !== null;
}

/**
 * A rider cancelled in the chat and gave a reason: kept for the one message
 * that follows (reason + refund together), sent once the cancellation and
 * the refund have gone through.
 */
const cancelChatKey = (rideId: string) => `whatsapp:cancel:${rideId}`;

/** Cancelled by the rider on the ride page: they did it there, so the chat says nothing. */
const pageCancelKey = (rideId: string) => `whatsapp:cancel:${rideId}:on_page`;
export async function markCancelledOnPage(redis: RedisClient, rideId: string): Promise<void> {
  await redis.set(pageCancelKey(rideId), '1', 15 * 60);
}
/** The cancel did not go out after all: the ride is not over, and the chat may speak of it again. */
export async function unmarkCancelledOnPage(redis: RedisClient, rideId: string): Promise<void> {
  await redis.del(pageCancelKey(rideId));
}
export async function wasCancelledOnPage(redis: RedisClient, rideId: string): Promise<boolean> {
  return (await redis.get(pageCancelKey(rideId)).catch(() => null)) !== null;
}

export async function rememberChatCancellation(redis: RedisClient, rideId: string, phone: string, reason: string): Promise<void> {
  await redis.set(cancelChatKey(rideId), JSON.stringify({ phone, reason }), 15 * 60);
}

export async function takeChatCancellation(redis: RedisClient, rideId: string): Promise<{ phone: string; reason: string } | null> {
  const raw = await redis.get(cancelChatKey(rideId)).catch(() => null);
  if (!raw) return null;
  await redis.del(cancelChatKey(rideId)).catch(() => undefined);
  try {
    return JSON.parse(raw) as { phone: string; reason: string };
  } catch {
    return null;
  }
}

const userLookupKey = (phone: string) => `whatsapp:phone:${phone.replace(/^\+/, '')}:user`;

/** Both directions: the consumer needs user → phone; the reply sender needs phone → user. */
export async function setPhoneLookup(
  redis: RedisClient,
  userId: string,
  phone: string,
): Promise<void> {
  await redis.set(phoneLookupKey(userId), phone, PHONE_LOOKUP_TTL);
  await redis.set(userLookupKey(phone), userId, PHONE_LOOKUP_TTL);
}

/**
 * Meta's customer-service window: a plain message reaches a WhatsApp user only
 * this long after their last message to us. Outside it, only an approved template.
 */
export const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;
const lastInboundKey = (userId: string) => `whatsapp:user:${userId}:last_in`;
/**
 * The time is kept long after the window closes: while it is there it alone says
 * whether the window is open (the phone lookup's TTL is renewed by other things).
 */
const LAST_INBOUND_TTL_SECONDS = 30 * 24 * 60 * 60;
/** A start template went out and the rider has not answered since: chat bubbles wait for the page. */
const chatWaitKey = (userId: string) => `whatsapp:user:${userId}:chat_wait`;
const CHAT_WAIT_TTL_SECONDS = 6 * 60 * 60;

/** The rider just wrote to us (any message, a template's button included): their window runs 24 h from now. */
export async function markWhatsappInbound(redis: RedisClient, userId: string, at = Date.now()): Promise<void> {
  await redis.set(lastInboundKey(userId), new Date(at).toISOString(), LAST_INBOUND_TTL_SECONDS);
  // They answered: the chat can speak to them again.
  await redis.del(chatWaitKey(userId)).catch(() => undefined);
}

/**
 * A ride for later's start went out as the template (outside the rider's
 * window): until they answer or tap it, free-form messages would not reach
 * them, so everything the chat would say waits for the page (as if they were
 * on it; page-catchup says what is still true once they answer).
 */
export async function holdChatUntilAnswered(redis: RedisClient, userId: string): Promise<void> {
  await redis.set(chatWaitKey(userId), String(Date.now()), CHAT_WAIT_TTL_SECONDS);
}

export async function isChatHeldUntilAnswered(redis: RedisClient, userId: string): Promise<boolean> {
  return (await redis.get(chatWaitKey(userId)).catch(() => null)) !== null;
}

/**
 * When the rider's window closes (ms since epoch), or null when it is closed or
 * unknown. Before their last message's time was kept, the phone lookup — renewed
 * for 24 h on every message — says it.
 */
export async function whatsappWindowEnd(redis: RedisClient, userId: string, now = Date.now()): Promise<number | null> {
  const raw = await redis.get(lastInboundKey(userId)).catch(() => null);
  const at = raw ? Date.parse(raw) : NaN;
  if (Number.isFinite(at)) return at + WHATSAPP_WINDOW_MS > now ? at + WHATSAPP_WINDOW_MS : null;
  const ttl = await Promise.resolve().then(() => redis.send('TTL', phoneLookupKey(userId))).catch(() => null);
  return typeof ttl === 'number' && ttl > 0 ? now + ttl * 1000 : null;
}

export async function lookupUserIdByPhone(redis: RedisClient, phone: string): Promise<string | null> {
  return redis.get(userLookupKey(phone));
}

export async function lookupPhoneByUserId(
  redis: RedisClient,
  userId: string,
): Promise<string | null> {
  return redis.get(phoneLookupKey(userId));
}

export async function cleanupRideKeys(
  redis: RedisClient,
  rideId: string,
): Promise<void> {
  await Promise.all([
    redis.del(rideMetaKey(rideId)),
    redis.del(rideBidsKey(rideId)),
    redis.del(rideStateKey(rideId)),
    redis.del(debounceKey(rideId)),
    redis.del(lastBatchKey(rideId)),
    redis.del(acceptedBidKey(rideId)),
  ]).catch(() => {});
}

export async function shouldNotify(
  redis: RedisClient,
  rideId: string,
): Promise<boolean> {
  const existing = await redis.get(debounceKey(rideId)).catch(() => null);
  if (existing) return false;
  await redis.set(debounceKey(rideId), Date.now().toString(), DEBOUNCE_TTL);
  return true;
}

/**
 * With the offers form, the chat holds at most ONE unopened offers message per
 * search: the form shows the live list whenever it is opened, so a second
 * message about offers they have not looked at yet is only noise. Set when the
 * form message is sent; cleared when the form is opened, or after two minutes.
 */
const unopenedOffersKey = (rideId: string) => `whatsapp:ride:${rideId}:offers_message_unopened`;

// Two minutes, not the whole search: a rider who never opened it is buzzed again by
// the next offer after that — silence must never be why a driver was missed.
const UNOPENED_OFFERS_TTL = 120;

/**
 * With the offers form, a search gets ONE message with the button — sent the moment
 * the bid goes in, or by the first offer when nothing was sent — and never another:
 * the form shows the live list, and its own row checks for more. This mark lives
 * as long as the search does.
 */
const offersMessageKey = (rideId: string) => `whatsapp:ride:${rideId}:offers_message_sent`;
const OFFERS_MESSAGE_TTL = 7200;

export async function markOffersMessageSent(redis: RedisClient, rideId: string): Promise<void> {
  await redis.set(unopenedOffersKey(rideId), Date.now().toString(), UNOPENED_OFFERS_TTL);
  await redis.set(offersMessageKey(rideId), Date.now().toString(), OFFERS_MESSAGE_TTL);
}
export async function hasOffersMessage(redis: RedisClient, rideId: string): Promise<boolean> {
  return Boolean(await redis.get(offersMessageKey(rideId)).catch(() => null));
}
export async function markOffersMessageOpened(redis: RedisClient, rideId: string): Promise<void> {
  await redis.del(unopenedOffersKey(rideId));
}
export async function hasUnopenedOffersMessage(redis: RedisClient, rideId: string): Promise<boolean> {
  return Boolean(await redis.get(unopenedOffersKey(rideId)).catch(() => null));
}

/**
 * The last search ended with no driver. Nothing is sent to the chat about it: the
 * rider finds out in the offers form (its button is already in the chat), which
 * offers Search again and Change my price. Cleared the moment a new search starts.
 */
/** How a search ended (rides/search-situation.ts): the end screen's title and the prices worth trying, if any. */
export interface SearchEnded { kind: string; title: string; usualNgn: number | null; retryNgn: number[] }
export interface SearchTimedOut { rideId: string; offerNgn: number; at: string; ended?: SearchEnded }
const searchTimedOutKey = (userId: string) => `whatsapp:user:${userId}:search_timed_out`;
const SEARCH_TIMED_OUT_TTL = 86_400;

export async function markSearchTimedOut(redis: RedisClient, userId: string, info: SearchTimedOut): Promise<void> {
  await redis.set(searchTimedOutKey(userId), JSON.stringify(info), SEARCH_TIMED_OUT_TTL);
}
export async function getSearchTimedOut(redis: RedisClient, userId: string): Promise<SearchTimedOut | null> {
  const raw = await redis.get(searchTimedOutKey(userId)).catch(() => null);
  if (!raw) return null;
  try { return JSON.parse(raw) as SearchTimedOut; } catch { return null; }
}
export async function clearSearchTimedOut(redis: RedisClient, userId: string): Promise<void> {
  await redis.del(searchTimedOutKey(userId)).catch(() => undefined);
}

/** An urgent offer went out regardless of the window: start a fresh one behind it. */
export async function noteNotified(redis: RedisClient, rideId: string): Promise<void> {
  await redis.set(debounceKey(rideId), Date.now().toString(), DEBOUNCE_TTL);
}

// ── Accepted bid (stored so driver profile flow can read it) ──────────────

export interface AcceptedBidInfo {
  driverName: string;
  driverPhone: string;
  driverUserId: string;
  vehicleModel: string;
  vehiclePlate: string;
  vehicleColor: string;
  driverRating: number;
  totalRides: number;
  etaSeconds: number;
  fareNgn: number;
}

function acceptedBidKey(rideId: string): string {
  return `whatsapp:ride:${rideId}:accepted_bid`;
}

export async function clearAcceptedBid(redis: RedisClient, rideId: string): Promise<void> {
  await redis.del(acceptedBidKey(rideId));
}

export async function storeAcceptedBid(
  redis: RedisClient,
  rideId: string,
  info: AcceptedBidInfo,
): Promise<void> {
  await redis.set(acceptedBidKey(rideId), JSON.stringify(info), RIDE_STATE_TTL);
}

export async function getAcceptedBid(
  redis: RedisClient,
  rideId: string,
): Promise<AcceptedBidInfo | null> {
  const raw = await redis.get(acceptedBidKey(rideId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AcceptedBidInfo;
  } catch {
    return null;
  }
}

// ── Ride state machine ─────────────────────────────────────────────────────

export async function setRideState(
  redis: RedisClient,
  rideId: string,
  state: RideState,
  ttlSeconds: number = RIDE_STATE_TTL,
): Promise<void> {
  await redis.set(rideStateKey(rideId), state, ttlSeconds);
}

export async function getRideState(
  redis: RedisClient,
  rideId: string,
): Promise<RideState | null> {
  const raw = await redis.get(rideStateKey(rideId));
  return (raw as RideState) ?? null;
}

// ── Pending location (saved when rider shares WhatsApp location pin) ────

export async function setPendingLocation(
  redis: RedisClient,
  userId: string,
  location: PendingLocation,
): Promise<void> {
  await redis.set(pendingLocationKey(userId), JSON.stringify(location), PENDING_LOCATION_TTL);
}

export async function getPendingLocation(
  redis: RedisClient,
  userId: string,
): Promise<PendingLocation | null> {
  const raw = await redis.get(pendingLocationKey(userId));
  if (!raw) return null;
  touch(redis, pendingLocationKey(userId), PENDING_LOCATION_TTL);
  try {
    return JSON.parse(raw) as PendingLocation;
  } catch {
    return null;
  }
}

export async function clearPendingLocation(
  redis: RedisClient,
  userId: string,
): Promise<void> {
  await redis.del(pendingLocationKey(userId));
}

// ── Rider booking stage (tracks where the rider is in the booking flow) ───

export type BookingStage = 'awaiting_pickup' | 'awaiting_destination' | 'awaiting_route_confirmation' | 'awaiting_trip_confirm' | 'adding_stop' | 'awaiting_price' | 'awaiting_payment' | 'awaiting_cancel_reason' | 'awaiting_withdrawal_amount' | 'awaiting_withdrawal_bank' | 'awaiting_withdrawal_account' | 'awaiting_withdrawal_confirmation' | 'searching' | 'bidding' | 'editing_pickup' | 'editing_destination' | 'group_awaiting_pickup' | 'group_awaiting_destination' | 'group_awaiting_confirm' | 'group_awaiting_face_photo';

function bookingStageKey(userId: string): string {
  return `whatsapp:user:${userId}:booking_stage`;
}

export async function setBookingStage(
  redis: RedisClient,
  userId: string,
  stage: BookingStage,
): Promise<void> {
  // Every stage, solo or group, waits the booking window (an hour, restarted
  // on use): riders answer on their own time, and a short expiry silently
  // dropped them out of the step they were in.
  await redis.set(bookingStageKey(userId), stage, BOOKING_TTL);
}

export async function getBookingStage(
  redis: RedisClient,
  userId: string,
): Promise<BookingStage | null> {
  const raw = await redis.get(bookingStageKey(userId));
  if (raw) touch(redis, bookingStageKey(userId), BOOKING_TTL);
  return (raw as BookingStage) ?? null;
}

export async function clearBookingStage(
  redis: RedisClient,
  userId: string,
): Promise<void> {
  await redis.del(bookingStageKey(userId));
}

// ── Pending WhatsApp wallet withdrawal ────────────────────────────────────

export interface PendingWhatsappWithdrawal {
  amountNgn: number;
  bankUuid?: string;
  bankName?: string;
  accountNumber?: string;
  accountName?: string;
}

const PENDING_WITHDRAWAL_TTL = 600; // 10 minutes

function pendingWithdrawalKey(userId: string): string {
  return `whatsapp:user:${userId}:pending_withdrawal`;
}

export async function storePendingWhatsappWithdrawal(
  redis: RedisClient,
  userId: string,
  data: PendingWhatsappWithdrawal,
): Promise<void> {
  await redis.set(pendingWithdrawalKey(userId), JSON.stringify(data), PENDING_WITHDRAWAL_TTL);
}

export async function getPendingWhatsappWithdrawal(
  redis: RedisClient,
  userId: string,
): Promise<PendingWhatsappWithdrawal | null> {
  const raw = await redis.get(pendingWithdrawalKey(userId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PendingWhatsappWithdrawal;
  } catch {
    return null;
  }
}

export async function clearPendingWhatsappWithdrawal(
  redis: RedisClient,
  userId: string,
): Promise<void> {
  await redis.del(pendingWithdrawalKey(userId));
}

// ── Pending route (stored after destination pin, awaiting rider's price) ──

export interface PendingRouteData {
  pickupLat: number;
  pickupLng: number;
  pickupAddress: string;
  destLat: number;
  destLng: number;
  destAddress: string;
  distanceKm: number;
  durationSeconds: number;
  suggestedFareNgn: number;
  minOfferNgn: number;
  ratePerKmNgn: number;
  route: unknown;
  /** Places to pass through on the way, in order. */
  stops?: RouteStop[];
  /**
   * The rider has looked at this exact trip and said it is right. Any change
   * to it stores a new route WITHOUT this, so the changed trip is shown for
   * confirmation again before a price is asked for.
   */
  confirmed?: boolean;
  /** Price the rider already named, held across the confirmation step. */
  offerNgn?: number;
  /** Why the suggested price is up (busy area, rain, rush hour) and by how much; null or absent: nothing notable. */
  priceReason?: PriceReason | null;
  /** People, luggage, pet and a note the trip was searched with (search again keeps them). */
  tripDetails?: TripDetails;
}

const PENDING_ROUTE_TTL = BOOKING_TTL;

function pendingRouteKey(userId: string): string {
  return `whatsapp:user:${userId}:pending_route`;
}

export async function storePendingRoute(
  redis: RedisClient,
  userId: string,
  data: PendingRouteData,
): Promise<void> {
  await redis.set(pendingRouteKey(userId), JSON.stringify(data), PENDING_ROUTE_TTL);
  // For analytics: a WhatsApp rider shown a price for a trip (ride_quoted), or saying the trip is right
  // (ride_trip_confirmed). With the search that follows (ride_search_started), where they stopped.
  logActivity({
    userId,
    eventType: data.confirmed ? 'ride_trip_confirmed' : 'ride_quoted',
    source: 'whatsapp',
    metadata: {
      distanceKm: data.distanceKm,
      suggestedFareNgn: data.suggestedFareNgn,
      minOfferNgn: data.minOfferNgn,
      stops: data.stops?.length ?? 0,
      pickupZone: zoneFor(data.pickupLat, data.pickupLng) ?? 'outside',
      ...(data.offerNgn ? { offerNgn: data.offerNgn } : {}),
    },
  });
}

export async function getPendingRoute(
  redis: RedisClient,
  userId: string,
): Promise<PendingRouteData | null> {
  const raw = await redis.get(pendingRouteKey(userId));
  if (!raw) return null;
  touch(redis, pendingRouteKey(userId), PENDING_ROUTE_TTL);
  try {
    return JSON.parse(raw) as PendingRouteData;
  } catch {
    return null;
  }
}

export async function clearPendingRoute(
  redis: RedisClient,
  userId: string,
): Promise<void> {
  await redis.del(pendingRouteKey(userId));
}

// ── Pending accept (rider picked a driver, awaiting wallet payment) ───────

export interface PendingAcceptData {
  bidId?: string;
  rideId: string;
  driverId: string;
  driverUserId: string;
  driverName: string;
  driverPhone: string;
  driverRating: number;
  totalRides: number;
  vehicleModel: string;
  vehiclePlate: string;
  etaSeconds: number;
  fareNgn: number;
}

// Long enough for a bank transfer to land: the chosen driver is confirmed by
// the deposit itself, so the choice has to outlive the trip to the bank app.
const PENDING_ACCEPT_TTL = 15 * 60;
/** How long a rider's choice of a driver waits on their payment (seconds). */
export const PENDING_ACCEPT_TTL_SECONDS = PENDING_ACCEPT_TTL;

function pendingAcceptKey(userId: string): string {
  return `whatsapp:user:${userId}:pending_accept`;
}

export interface LastCompletedRide {
  rideId: string;
  driverUserId: string;
  driverName?: string;
}

const lastCompletedKey = (userId: string) => `wa:lastcompleted:${userId}`;
const LAST_COMPLETED_TTL = 24 * 3600; // the rating window

export async function storeLastCompletedRide(
  redis: RedisClient,
  userId: string,
  data: LastCompletedRide,
): Promise<void> {
  await redis.set(lastCompletedKey(userId), JSON.stringify(data), LAST_COMPLETED_TTL);
}

export async function getLastCompletedRide(
  redis: RedisClient,
  userId: string,
): Promise<LastCompletedRide | null> {
  const raw = await redis.get(lastCompletedKey(userId));
  if (!raw) return null;
  try { return JSON.parse(raw) as LastCompletedRide; } catch { return null; }
}

export async function clearLastCompletedRide(redis: RedisClient, userId: string): Promise<void> {
  await redis.del(lastCompletedKey(userId));
}

export interface LastRouteData {
  pickupLat: number;
  pickupLng: number;
  pickupAddress: string;
  destLat: number;
  destLng: number;
  destAddress: string;
  distanceKm: number;
  durationSeconds: number;
  suggestedFareNgn: number;
  minOfferNgn: number;
  ratePerKmNgn: number;
  route?: unknown;
  /** Carried so "search again" asks drivers for the same trip, stops included. */
  stops?: RouteStop[];
  offerNgn: number;
  priceReason?: PriceReason | null;
  /** People, luggage, pet and a note it was searched with: search again sends them again. */
  tripDetails?: TripDetails;
}

const lastRouteKey = (userId: string) => `wa:lastroute:${userId}`;
const LAST_ROUTE_TTL = 86_400; // a day — "search again" should survive a nap

/** The route the rider last searched with — fuel for "search again". */
export async function storeLastRoute(
  redis: RedisClient,
  userId: string,
  data: LastRouteData,
): Promise<void> {
  await redis.set(lastRouteKey(userId), JSON.stringify(data), LAST_ROUTE_TTL);
}

export async function getLastRoute(
  redis: RedisClient,
  userId: string,
): Promise<LastRouteData | null> {
  const raw = await redis.get(lastRouteKey(userId));
  if (!raw) return null;
  try { return JSON.parse(raw) as LastRouteData; } catch { return null; }
}

export async function storePendingAccept(
  redis: RedisClient,
  userId: string,
  data: PendingAcceptData,
): Promise<void> {
  await redis.set(pendingAcceptKey(userId), JSON.stringify(data), PENDING_ACCEPT_TTL);
}

export async function getPendingAccept(
  redis: RedisClient,
  userId: string,
): Promise<PendingAcceptData | null> {
  const raw = await redis.get(pendingAcceptKey(userId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PendingAcceptData;
  } catch {
    return null;
  }
}

export async function clearPendingAccept(
  redis: RedisClient,
  userId: string,
): Promise<void> {
  await redis.del(pendingAcceptKey(userId));
}

// ── Last bid batch sent to rider (for numbered accept/counter) ────────────

function lastBatchKey(rideId: string): string {
  return `whatsapp:ride:${rideId}:last_batch`;
}

export async function storeLastBatch(
  redis: RedisClient,
  rideId: string,
  bids: WhatsappBid[],
): Promise<void> {
  await redis.set(lastBatchKey(rideId), JSON.stringify(bids), BID_BATCH_TTL);
}

export async function getLastBatch(
  redis: RedisClient,
  rideId: string,
): Promise<WhatsappBid[]> {
  const raw = await redis.get(lastBatchKey(rideId));
  if (!raw) return [];
  try {
    return JSON.parse(raw) as WhatsappBid[];
  } catch {
    return [];
  }
}

/**
 * The broad area a rider named when they were not specific enough to geocode —
 * "Allen", "Lekki", "Ikeja". Held so the follow-up answer can be resolved
 * against it: someone who says "from Allen" and is asked "whereabouts in
 * Allen?" replies "roundabout", which only means anything combined with the
 * area they already gave. Without this the reply is geocoded on its own and
 * lands nowhere, and the rider has to retype the whole thing.
 */
export type PendingAreaHint = {
  kind: 'pickup' | 'destination';
  area: string;
  /** The other end of the trip, if they already gave it. */
  counterpartAddress?: string;
};

export async function setPendingAreaHint(
  redis: RedisClient,
  userId: string,
  hint: PendingAreaHint,
): Promise<void> {
  await redis.set(areaHintKey(userId), JSON.stringify(hint), PENDING_LOCATION_TTL);
}

export async function getPendingAreaHint(
  redis: RedisClient,
  userId: string,
): Promise<PendingAreaHint | null> {
  const raw = await redis.get(areaHintKey(userId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PendingAreaHint;
  } catch {
    return null;
  }
}

export async function clearPendingAreaHint(
  redis: RedisClient,
  userId: string,
): Promise<void> {
  await redis.del(areaHintKey(userId));
}

// ── Pending group ride (WhatsApp group-ride booking flow state) ───────────

export interface PendingGroupRide {
  pickupLat?: number;
  pickupLng?: number;
  pickupAddress?: string;
  destLat?: number;
  destLng?: number;
  destAddress?: string;
  plannedDistanceKm?: number;
  plannedDurationSeconds?: number;
  fareEstimateNgn?: number;
  /** Set once the match request row exists and we're waiting on the selfie. */
  matchRequestId?: string;
  /** Rejected selfie attempts — the flow gives up after a few. */
  faceAttempts?: number;
}

const PENDING_GROUP_TTL = 1800; // 30 minutes — matches the group booking stages

function pendingGroupKey(userId: string): string {
  return `whatsapp:user:${userId}:pending_group`;
}

export async function storePendingGroupRide(
  redis: RedisClient,
  userId: string,
  data: PendingGroupRide,
): Promise<void> {
  await redis.set(pendingGroupKey(userId), JSON.stringify(data), PENDING_GROUP_TTL);
}

export async function getPendingGroupRide(
  redis: RedisClient,
  userId: string,
): Promise<PendingGroupRide | null> {
  const raw = await redis.get(pendingGroupKey(userId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PendingGroupRide;
  } catch {
    return null;
  }
}

export async function clearPendingGroupRide(
  redis: RedisClient,
  userId: string,
): Promise<void> {
  await redis.del(pendingGroupKey(userId));
}

// Marks a rider as having an active WhatsApp group-ride request, so group
// events for them are delivered over WhatsApp instead of a websocket.

function groupRequestRiderKey(userId: string): string {
  return `whatsapp:group_request_rider:${userId}`;
}

export async function setGroupRequestRider(
  redis: RedisClient,
  userId: string,
  matchRequestId: string,
): Promise<void> {
  await redis.set(groupRequestRiderKey(userId), matchRequestId, 86400);
}

export async function getGroupRequestRider(
  redis: RedisClient,
  userId: string,
): Promise<string | null> {
  return redis.get(groupRequestRiderKey(userId));
}

export async function clearGroupRequestRider(
  redis: RedisClient,
  userId: string,
): Promise<void> {
  await redis.del(groupRequestRiderKey(userId));
}

// ── Pending geocode disambiguation (numbered "which one did you mean?") ───

export interface PendingGeoChoices {
  /** Which field the answer fills. */
  context: 'group_pickup' | 'group_destination' | 'pickup' | 'destination' | 'edit_pickup' | 'edit_destination' | 'stop' | 'menu' | 'history';
  options: Array<{ lat: number; lng: number; address: string }>;
}

function geoChoicesKey(userId: string): string {
  return `whatsapp:user:${userId}:geo_choices`;
}

export async function storePendingGeoChoices(
  redis: RedisClient,
  userId: string,
  data: PendingGeoChoices,
): Promise<void> {
  await redis.set(geoChoicesKey(userId), JSON.stringify(data), 600);
}

export async function getPendingGeoChoices(
  redis: RedisClient,
  userId: string,
): Promise<PendingGeoChoices | null> {
  const raw = await redis.get(geoChoicesKey(userId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PendingGeoChoices;
  } catch {
    return null;
  }
}

export async function clearPendingGeoChoices(
  redis: RedisClient,
  userId: string,
): Promise<void> {
  await redis.del(geoChoicesKey(userId));
}

// ── A place in another city, waiting for the rider to say "yes, really" ────

/**
 * The bot found the place the rider typed — hundreds of kilometres from the
 * other end of the trip. It is held here, not applied, until they confirm.
 */
export interface PendingFarPlace {
  field: 'pickup' | 'destination';
  lat: number;
  lng: number;
  address: string;
  distanceKm: number;
}

function farPlaceKey(userId: string): string {
  return `whatsapp:user:${userId}:far_place`;
}

export async function storePendingFarPlace(redis: RedisClient, userId: string, data: PendingFarPlace): Promise<void> {
  await redis.set(farPlaceKey(userId), JSON.stringify(data), 600);
}

export async function getPendingFarPlace(redis: RedisClient, userId: string): Promise<PendingFarPlace | null> {
  const raw = await redis.get(farPlaceKey(userId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PendingFarPlace;
  } catch {
    return null;
  }
}

export async function clearPendingFarPlace(redis: RedisClient, userId: string): Promise<void> {
  await redis.del(farPlaceKey(userId));
}

// ── Is the rider looking at the bidding page right now? ────────────────────

const RIDE_PAGE_SEEN_TTL = 25; // the page asks for news every 3 s; 25 s of silence = gone

function ridePageSeenKey(userId: string): string {
  return `whatsapp:user:${userId}:ride_page_seen`;
}

/** Every request from the bidding page doubles as "still here". */
export async function markRidePageSeen(redis: RedisClient, userId: string): Promise<void> {
  await redis.set(ridePageSeenKey(userId), String(Date.now()), RIDE_PAGE_SEEN_TTL);
}

/**
 * While this is true, offers reach the rider as toasts on the page and the chat
 * stays quiet. The moment they leave, chat notifications resume on their own.
 */
export async function isRidePageOpen(redis: RedisClient, userId: string): Promise<boolean> {
  if ((await redis.get(ridePageSeenKey(userId)).catch(() => null)) !== null) return true;
  // A start template is waiting for their answer: the chat cannot reach them, so it waits as for the page.
  return isChatHeldUntilAnswered(redis, userId);
}

/** Really on the page now (not only the chat waiting for an answer). */
export async function isRidePageSeen(redis: RedisClient, userId: string): Promise<boolean> {
  return (await redis.get(ridePageSeenKey(userId)).catch(() => null)) !== null;
}

// ── One line for Home on the ride page ─────────────────────────────────────

/** Something the rider must hear that the chat could not say (its window closed): shown on Home until seen. */
const pageNoticeKey = (userId: string) => `ride_page:notice:${userId}`;
const PAGE_NOTICE_TTL_SECONDS = 3 * 24 * 60 * 60;

export interface PageNotice { id: string; text: string }

export async function setPageNotice(redis: RedisClient, userId: string, notice: PageNotice): Promise<void> {
  await redis.set(pageNoticeKey(userId), JSON.stringify(notice), PAGE_NOTICE_TTL_SECONDS);
}

export async function getPageNotice(redis: RedisClient, userId: string): Promise<PageNotice | null> {
  const raw = await redis.get(pageNoticeKey(userId)).catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PageNotice;
    return parsed && typeof parsed.id === 'string' && typeof parsed.text === 'string' ? { id: parsed.id, text: parsed.text } : null;
  } catch {
    return null;
  }
}

/** Seen on the page: gone (only the notice with this id: a newer one stays). */
export async function clearPageNotice(redis: RedisClient, userId: string, id: string): Promise<boolean> {
  const notice = await getPageNotice(redis, userId);
  if (!notice || notice.id !== id) return false;
  await redis.del(pageNoticeKey(userId)).catch(() => undefined);
  return true;
}

// ── Not getting anywhere ───────────────────────────────────────────────────

function bookingMissKey(userId: string): string {
  return `whatsapp:user:${userId}:booking_misses`;
}

/**
 * Count one reply the booking flow could not use. Read-then-write is fine: one
 * rider sends one message at a time, and an off-by-one only changes which
 * reply first shows the way out.
 */
export async function noteBookingMiss(redis: RedisClient, userId: string): Promise<number> {
  const current = Number(await redis.get(bookingMissKey(userId))) || 0;
  const next = current + 1;
  await redis.set(bookingMissKey(userId), String(next), 600);
  return next;
}

export async function clearBookingMisses(redis: RedisClient, userId: string): Promise<void> {
  await redis.del(bookingMissKey(userId));
}

// ── Group seat bidding (per-rider negotiation on shared rides) ────────────

export interface GroupSeatInfo {
  /** The group's anchor ride id — the id drivers and assignment run on. */
  anchorRideId: string;
  groupId: string;
  memberCount: number;
}

function groupSeatKey(memberRideId: string): string {
  return `whatsapp:group_seat:${memberRideId}`;
}

export async function storeGroupSeat(
  redis: RedisClient,
  memberRideId: string,
  info: GroupSeatInfo,
): Promise<void> {
  await redis.set(groupSeatKey(memberRideId), JSON.stringify(info), 1800);
}

export async function getGroupSeat(
  redis: RedisClient,
  memberRideId: string,
): Promise<GroupSeatInfo | null> {
  const raw = await redis.get(groupSeatKey(memberRideId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as GroupSeatInfo;
  } catch {
    return null;
  }
}

export interface AcceptedSeat {
  memberRideId: string;
  riderId: string;
  driverId: string;
  driverUserId: string;
  driverName: string;
  amountNgn: number;
  etaSeconds: number;
}

function acceptedSeatsKey(anchorRideId: string): string {
  return `whatsapp:group:${anchorRideId}:accepted_seats`;
}

/** Record one member's seat acceptance; returns all seats accepted so far. */
export async function recordAcceptedSeat(
  redis: RedisClient,
  anchorRideId: string,
  seat: AcceptedSeat,
): Promise<AcceptedSeat[]> {
  const raw = await redis.get(acceptedSeatsKey(anchorRideId));
  let seats: AcceptedSeat[] = [];
  if (raw) {
    try {
      seats = JSON.parse(raw) as AcceptedSeat[];
    } catch {
      seats = [];
    }
  }
  const existing = seats.findIndex((s) => s.memberRideId === seat.memberRideId);
  if (existing >= 0) {
    seats[existing] = seat;
  } else {
    seats.push(seat);
  }
  await redis.set(acceptedSeatsKey(anchorRideId), JSON.stringify(seats), 1800);
  return seats;
}

export async function clearAcceptedSeats(
  redis: RedisClient,
  anchorRideId: string,
): Promise<void> {
  await redis.del(acceptedSeatsKey(anchorRideId));
}

export interface GroupSeatMember {
  memberRideId: string;
  riderId: string;
  phone: string | null;
  offerNgn: number;
}

function groupMembersKey(anchorRideId: string): string {
  return `whatsapp:group:${anchorRideId}:members`;
}

export async function storeGroupSeatMembers(
  redis: RedisClient,
  anchorRideId: string,
  members: GroupSeatMember[],
): Promise<void> {
  await redis.set(groupMembersKey(anchorRideId), JSON.stringify(members), 1800);
}

export async function getGroupSeatMembers(
  redis: RedisClient,
  anchorRideId: string,
): Promise<GroupSeatMember[]> {
  const raw = await redis.get(groupMembersKey(anchorRideId));
  if (!raw) return [];
  try {
    return JSON.parse(raw) as GroupSeatMember[];
  } catch {
    return [];
  }
}

// ── Flow fare estimate (RIDE_SETUP -> FARE_CONFIRM handoff) ───────────────
// The estimate step geocodes and plans the route; Find Drivers reuses that
// work instead of paying for a second geocode + route call.

export interface FlowEstimate {
  pickupAddress: string;
  pickupLat: number;
  pickupLng: number;
  destinationAddress: string;
  destinationLat: number;
  destinationLng: number;
  distanceKm: number;
  durationSeconds: number;
  suggestedFareNgn: number;
  minOfferNgn: number;
  ratePerKmNgn: number;
  geometry: unknown;
}

const flowEstimateKey = (userId: string) => `whatsapp:flow:estimate:${userId}`;
const FLOW_ESTIMATE_TTL = 15 * 60;

export async function storeFlowEstimate(
  redis: RedisClient,
  userId: string,
  estimate: FlowEstimate,
): Promise<void> {
  await redis.set(flowEstimateKey(userId), JSON.stringify(estimate), FLOW_ESTIMATE_TTL);
}

export async function getFlowEstimate(
  redis: RedisClient,
  userId: string,
): Promise<FlowEstimate | null> {
  const raw = await redis.get(flowEstimateKey(userId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as FlowEstimate;
  } catch {
    return null;
  }
}

export async function clearFlowEstimate(redis: RedisClient, userId: string): Promise<void> {
  await redis.del(flowEstimateKey(userId));
}

// ── Flow pending accept (BID_LIST -> TOP_UP -> re-check handoff) ──────────

export interface FlowPendingAccept {
  rideId: string;
  driverId: string;
  /** The price the rider saw for this driver (absent on choices kept before it was recorded). */
  fareNgn?: number;
}

const flowPendingAcceptKey = (userId: string) => `whatsapp:flow:pendingaccept:${userId}`;
const FLOW_PENDING_ACCEPT_TTL = 30 * 60;

export async function storeFlowPendingAccept(
  redis: RedisClient,
  userId: string,
  pending: FlowPendingAccept,
): Promise<void> {
  await redis.set(flowPendingAcceptKey(userId), JSON.stringify(pending), FLOW_PENDING_ACCEPT_TTL);
}

export async function getFlowPendingAccept(
  redis: RedisClient,
  userId: string,
): Promise<FlowPendingAccept | null> {
  const raw = await redis.get(flowPendingAcceptKey(userId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as FlowPendingAccept;
  } catch {
    return null;
  }
}

export async function clearFlowPendingAccept(redis: RedisClient, userId: string): Promise<void> {
  await redis.del(flowPendingAcceptKey(userId));
}

// ── A booked trip's road, once its route was changed ───────────────────────

/** The road a booked trip takes after a route change (the last route saved is the one searched). */
const tripLineKey = (rideId: string) => `ride:${rideId}:trip_line`;
const TRIP_LINE_TTL_SECONDS = 12 * 60 * 60;

export async function storeTripLine(redis: RedisClient, rideId: string, line: Array<{ lat: number; lng: number }>): Promise<void> {
  const points = line.filter((p) => typeof p?.lat === 'number' && typeof p?.lng === 'number').map((p) => ({ lat: p.lat, lng: p.lng }));
  if (points.length) await redis.set(tripLineKey(rideId), JSON.stringify(points), TRIP_LINE_TTL_SECONDS);
}

export async function getTripLine(redis: RedisClient, rideId: string): Promise<Array<{ lat: number; lng: number }> | null> {
  const raw = await redis.get(tripLineKey(rideId)).catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.length ? (parsed as Array<{ lat: number; lng: number }>) : null;
  } catch {
    return null;
  }
}
