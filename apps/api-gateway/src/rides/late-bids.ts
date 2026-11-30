import { LATE_BID_FRESH_MS, LATE_BID_MOVED_KM, lateBidsEnabled } from '@wheleers/config';
import { driverBidClient, prisma, rideClient, SEARCH_TIMED_OUT_REASON } from '@wheleers/db';
import { RideDispatchDirectedEvent } from '@wheleers/kafka-schemas';
import { randomUUID } from 'node:crypto';
import type { RedisClient } from '../redis/client';
import type { GatewayPublisher } from '../websocket/publisher';
import { estimateEtaSeconds, haversineKm } from '../utils/geo';
import {
  addBid, clearSearchTimedOut, getActiveRide, setActiveRide, setRideState, storeWhatsappRide, type WhatsappBid,
} from '../whatsapp-flows/bid-state';
import { clearSearchEnded } from './booking-lock';
import { areaOf } from './group-people';
import { offeredDriverUsers, startSearchClock } from './search-status';

/**
 * Bid again (Timi, 30 Nov 2026). A search that ended with no driver stays open to bids, with no clock, until the ride
 * is taken, the rider cancels it or says they no longer need it, or the rider starts a newer one (only their latest
 * ended search is open). Behind LATE_BIDS_ENABLED.
 *
 *   driver   bids on it (driver:accept with late: true). The bid waits: nothing is held, nobody moves, and nothing
 *            here touches the rider's active ride or books anything.
 *   rider    is told once ("A driver can take you"), then sees it on their Home, the ride page and the chat's button.
 *   yes      the SAME search runs again (rideClient.reopenTimedOut, one write that decides it) for its five minutes,
 *            with the fresh bids in it. From there everything is the ordinary search: accepting, the wallet, cash,
 *            the locks and the clock are the code that books every ride. A bid over five minutes old, or whose driver
 *            has moved over a kilometre, is asked for again: that driver confirms by sending their price.
 *   no       closed for every driver.
 */

type LateRide = NonNullable<Awaited<ReturnType<typeof readRide>>>;

const RIDE_SELECT = {
  id: true, riderId: true, status: true, cancelStage: true, cancelReason: true, cancelledAt: true, createdAt: true, matchedAt: true, updatedAt: true, driverId: true, groupRole: true, channel: true,
  pickupLat: true, pickupLng: true, pickupAddress: true, destLat: true, destLng: true, destAddress: true, distanceKm: true, durationSeconds: true,
  riderOfferNgn: true, fareEstimateNgn: true, bookingSuggestedFareNgn: true,
  pricingVersion: true, passengers: true, hasLuggage: true, hasPet: true,
  routeStops: { orderBy: { stopOrder: 'asc' as const }, select: { type: true, lat: true, lng: true, address: true } },
} as const;

const readRide = (rideId: string) => prisma.ride.findUnique({ where: { id: rideId }, select: RIDE_SELECT });

function timedOut(ride: Pick<LateRide, 'status' | 'cancelStage' | 'cancelReason' | 'groupRole'>): boolean {
  return ride.status === 'CANCELLED' && ride.cancelStage === 'BEFORE_MATCH' && ride.cancelReason === SEARCH_TIMED_OUT_REASON && ride.groupRole === null;
}

export type LateState = 'open' | 'searching' | 'taken' | 'cancelled';

/** Where each ended search stands for a driver who wants to bid on it; 'replaced': their newer ride (or a ride for later) counts instead. */
async function standings(rides: LateRide[]): Promise<Map<string, LateState | 'replaced'>> {
  const ended = rides.filter(timedOut);
  const riders = [...new Set(ended.map((r) => r.riderId))];
  const [users, latest, scheduled] = ended.length === 0 ? [[], [], []] : await Promise.all([
    prisma.user.findMany({ where: { id: { in: riders } }, select: { id: true, privyDid: true } }),
    prisma.ride.groupBy({ by: ['riderId'], where: { riderId: { in: riders } }, _max: { createdAt: true } }),
    prisma.scheduledRide.findMany({ where: { requestedRideId: { in: ended.map((r) => r.id) } }, select: { requestedRideId: true } }),
  ]);
  const here = new Set(users.filter((u) => !u.privyDid.startsWith('deleted:')).map((u) => u.id));
  const newest = new Map(latest.map((l) => [l.riderId, l._max.createdAt?.getTime() ?? 0]));
  const later = new Set(scheduled.map((x) => x.requestedRideId));
  return new Map(rides.map((ride) => [ride.id,
    ride.status === 'REQUESTED' || ride.status === 'MATCHING' ? (ride.groupRole === null ? 'searching' : 'cancelled')
    : ride.status !== 'CANCELLED' ? 'taken'
    : !timedOut(ride) ? 'cancelled'
    : !here.has(ride.riderId) || (newest.get(ride.riderId) ?? 0) > ride.createdAt.getTime() || later.has(ride.id) ? 'replaced' : 'open']));
}

/** The ride when a late bid may be placed on it; null when not (off, taken, cancelled, replaced, never ended). */
export async function lateOpenRide(rideId: string): Promise<LateRide | null> {
  if (!lateBidsEnabled()) return null;
  const ride = await readRide(rideId);
  return ride && (await standings([ride])).get(ride.id) === 'open' ? ride : null;
}

/* ── the driver's list ─────────────────────────────────────────────────── */

export interface EndedRequest {
  rideId: string;
  state: LateState;
  /** Areas only: an ended search may stay open for days, so nobody's street is shown to drivers who never booked it. */
  pickupArea: string;
  destArea: string;
  riderOfferNgn: number | null;
  yourBidNgn: number | null;
  /** Their late bid is with the rider now. */
  sent: boolean;
  endedAt: string | null;
  distanceKm: number | null;
  /** What the bidding screen needs, places as areas (coordinates to about 100 m). Only while it can be bid on. */
  offer: {
    riderId: string; pickup: { lat: number; lng: number; address: string }; destination: { lat: number; lng: number; address: string };
    fareEstimateNgn: number; plannedDistanceKm: number | null; plannedDurationSeconds: number | null; pricingVersion: number;
    /** People, luggage, pet. Never the note: it may name the place. */
    tripDetails?: { passengers: number; luggage: boolean; pet: boolean };
  } | null;
}

const ENDED_LIMIT = 30;
const STORY_MS = 10 * 60_000;
const about = (n: number) => Math.round(n * 1000) / 1000;

/** Ended requests this driver bid on (their rows), and those their phone remembers (`rideIds`): newest first. */
export async function endedRequestsFor(driver: { id: string; lat: number | null; lng: number | null }, rideIds: string[]): Promise<EndedRequest[]> {
  if (!lateBidsEnabled()) return [];
  const since = new Date(Date.now() - 30 * 86_400_000);
  const told = new Date(Date.now() - STORY_MS);
  const select = { rideId: true, amountNgn: true, status: true } as const;
  // What can still be bid on first; what ended another way only for its ten minutes, as the cards always lingered.
  const [still, stories] = await Promise.all([
    prisma.driverBid.findMany({
      where: {
        driverId: driver.id, status: { in: ['EXPIRED', 'PENDING', 'WITHDRAWN', 'DECLINED'] }, createdAt: { gt: since },
        ride: { groupRole: null, OR: [{ status: { in: ['REQUESTED', 'MATCHING'] } }, { status: 'CANCELLED', cancelReason: SEARCH_TIMED_OUT_REASON }] },
      },
      orderBy: { createdAt: 'desc' }, take: ENDED_LIMIT, select,
    }),
    prisma.driverBid.findMany({ where: { driverId: driver.id, status: { in: ['LOST', 'CANCELLED', 'EXPIRED'] }, createdAt: { gt: since }, resolvedAt: { gt: told } }, orderBy: { createdAt: 'desc' }, take: 10, select }),
  ]);
  const phone = rideIds.slice(0, ENDED_LIMIT);
  const ids = [...new Set([...still.map((b) => b.rideId), ...phone, ...stories.map((b) => b.rideId)])];
  if (ids.length === 0) return [];
  const [rides, mine] = await Promise.all([
    prisma.ride.findMany({ where: { id: { in: ids }, createdAt: { gt: since }, groupRole: null }, select: RIDE_SELECT, orderBy: { createdAt: 'desc' } }),
    // Their bids on the ones the phone named, too.
    prisma.driverBid.findMany({ where: { driverId: driver.id, rideId: { in: phone } }, select }),
  ]);
  const bidOn = new Map([...still, ...stories, ...mine].map((b) => [b.rideId, b]));
  const stands = await standings(rides);
  const out: EndedRequest[] = [];
  for (const ride of rides) {
    const state = stands.get(ride.id);
    // Replaced: their new search is a request of its own. And a trip that was this driver's is not a story.
    if (!state || state === 'replaced' || ride.driverId === driver.id) continue;
    const bid = bidOn.get(ride.id) ?? null;
    // On their Live side already.
    if (state === 'searching' && bid && ['PENDING', 'DECLINED', 'ACCEPTED'].includes(bid.status)) continue;
    if ((state === 'taken' || state === 'cancelled') && ((state === 'taken' ? ride.matchedAt : null) ?? ride.cancelledAt ?? ride.updatedAt) < told) continue;
    const open = state === 'open' || state === 'searching';
    const pickup = areaOf(ride.pickupAddress, ride.pickupLat, ride.pickupLng);
    const dest = areaOf(ride.destAddress, ride.destLat, ride.destLng);
    out.push({
      rideId: ride.id,
      state,
      pickupArea: pickup,
      destArea: dest,
      riderOfferNgn: ride.riderOfferNgn === null ? null : Number(ride.riderOfferNgn),
      yourBidNgn: bid ? Number(bid.amountNgn) : null,
      sent: state === 'open' && bid?.status === 'PENDING',
      endedAt: ride.cancelledAt?.toISOString() ?? null,
      distanceKm: driver.lat != null && driver.lng != null ? Math.round(haversineKm(driver.lat, driver.lng, ride.pickupLat, ride.pickupLng) * 10) / 10 : null,
      offer: open
        ? {
            riderId: ride.riderId,
            pickup: { lat: about(ride.pickupLat), lng: about(ride.pickupLng), address: pickup },
            destination: { lat: about(ride.destLat), lng: about(ride.destLng), address: dest },
            fareEstimateNgn: Number(ride.riderOfferNgn ?? ride.fareEstimateNgn ?? 0),
            plannedDistanceKm: ride.distanceKm ?? null,
            plannedDurationSeconds: ride.durationSeconds ?? null,
            pricingVersion: ride.pricingVersion,
            ...(ride.passengers !== null ? { tripDetails: { passengers: ride.passengers, luggage: ride.hasLuggage === true, pet: ride.hasPet === true } } : {}),
          }
        : null,
    });
  }
  return out;
}

/* ── the rider's side ──────────────────────────────────────────────────── */

export interface LateOffer {
  bidId: string; driverId: string; driverName: string; driverRating: number; vehicle: string; plate: string;
  priceNgn: number; etaMin: number; distanceKm: number | null;
  /** The driver sends it again when the rider says yes (old, or they have moved). */
  confirms: boolean;
}
export interface LateView {
  rideId: string; pickupAddress: string; destAddress: string; offerNgn: number; usualNgn: number | null; searchedAt: string; offers: LateOffer[];
}

const LIVE = ['DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED', 'IN_PROGRESS'] as const;

/** The bids waiting on an ended search, from drivers online and free now; the nearest first. */
async function waitingBids(ride: LateRide) {
  const rows = await prisma.driverBid.findMany({
    where: { rideId: ride.id, status: 'PENDING' },
    include: { driver: { select: { id: true, userId: true, status: true, lat: true, lng: true, lastSeenAt: true, rating: true, totalRides: true, vehiclePlate: true, vehicleMake: true, vehicleModel: true, user: { select: { name: true, phone: true } } } } },
  });
  const busy = new Set((await prisma.ride.findMany({ where: { driverId: { in: rows.map((r) => r.driverId) }, status: { in: [...LIVE] } }, select: { driverId: true } })).map((r) => r.driverId));
  return rows
    .filter((r) => r.driver.status === 'ONLINE' && !busy.has(r.driverId))
    .map((row) => {
      const km = row.driver.lat != null && row.driver.lng != null ? Math.round(haversineKm(row.driver.lat, row.driver.lng, ride.pickupLat, ride.pickupLng) * 100) / 100 : row.distanceKm;
      const moved = km != null && row.distanceKm != null && Math.abs(km - row.distanceKm) > LATE_BID_MOVED_KM;
      return { row, km, etaSeconds: km != null ? estimateEtaSeconds(km) : row.etaSeconds, fresh: Date.now() - row.updatedAt.getTime() <= LATE_BID_FRESH_MS && !moved };
    })
    .sort((a, b) => (a.km ?? 99) - (b.km ?? 99));
}

/** The rider's latest ended search with bids waiting on it; null when there is nothing to show. */
export async function lateViewFor(riderId: string): Promise<LateView | null> {
  if (!lateBidsEnabled()) return null;
  const latest = await prisma.ride.findFirst({ where: { riderId }, orderBy: { createdAt: 'desc' }, select: { id: true, status: true, cancelReason: true } });
  if (!latest || latest.status !== 'CANCELLED' || latest.cancelReason !== SEARCH_TIMED_OUT_REASON) return null;
  const ride = await lateOpenRide(latest.id);
  if (!ride) return null;
  const bids = await waitingBids(ride);
  if (bids.length === 0) return null;
  const usual = Number(ride.bookingSuggestedFareNgn ?? ride.fareEstimateNgn ?? 0) || null;
  return {
    rideId: ride.id, pickupAddress: ride.pickupAddress, destAddress: ride.destAddress,
    offerNgn: Number(ride.riderOfferNgn ?? ride.fareEstimateNgn ?? 0), usualNgn: usual, searchedAt: ride.createdAt.toISOString(),
    offers: bids.map(({ row, km, etaSeconds, fresh }) => ({
      bidId: row.id, driverId: row.driverId, driverName: row.driver.user.name ?? 'Driver', driverRating: row.driver.rating ?? 5,
      vehicle: [row.driver.vehicleMake, row.driver.vehicleModel].filter(Boolean).join(' '), plate: row.driver.vehiclePlate ?? '',
      priceNgn: Number(row.amountNgn), etaMin: Math.max(1, Math.ceil(etaSeconds / 60)), distanceKm: km ?? null, confirms: !fresh,
    })),
  };
}

const toldKey = (rideId: string) => `late:told:${rideId}`;
const appKey = (riderId: string) => `late:app:${riderId}`;
const TOLD_SECONDS = 30 * 86_400;

/** This rider's app can show late offers (it asked for them): a push may go to it. */
export async function noteLateApp(redis: RedisClient, riderId: string): Promise<void> {
  await redis.set(appKey(riderId), '1', TOLD_SECONDS).catch(() => undefined);
}
export async function hasLateApp(redis: RedisClient, riderId: string): Promise<boolean> {
  return Boolean(await redis.get(appKey(riderId)).catch(() => null));
}
/** They have looked: the next driver's bid may tell them again. */
export async function lateSeen(redis: RedisClient, rideId: string): Promise<void> {
  await redis.del(toldKey(rideId)).catch(() => undefined);
}

/** 10 at night to 6 in the morning in Lagos: an old search does not wake anyone. */
export function quietNow(searchedAt: Date, now = new Date()): boolean {
  const hour = (now.getUTCHours() + 1) % 24;
  return now.getTime() - searchedAt.getTime() > 60 * 60_000 && (hour >= 22 || hour < 6);
}

/** Tell the rider now? One message per search until they look. (At night for an old one: no, they see it when they open.) */
export async function claimLateTelling(redis: RedisClient, ride: { id: string; createdAt: Date }, now = new Date()): Promise<boolean> {
  if (quietNow(ride.createdAt, now)) return false;
  return redis.setIfNotExists(toldKey(ride.id), '1', TOLD_SECONDS).catch(() => false);
}
export async function releaseLateTelling(redis: RedisClient, rideId: string): Promise<void> {
  await redis.del(toldKey(rideId)).catch(() => undefined);
}

export interface LateDeps { redisClient: RedisClient; publisher: GatewayPublisher }
export type ReopenResult = { ok: true; rideId: string; waitingFor: string[] } | { ok: false; code: 'OFF' | 'GONE' | 'BUSY' | 'NO_DRIVERS' };

/**
 * The rider said yes: the same search runs again. `door`: the ride page (and the chat) keeps its search in Redis; the app
 * reads the database.
 */
export async function reopenLate(deps: LateDeps, riderId: string, rideId: string, door: 'app' | 'page'): Promise<ReopenResult> {
  if (!lateBidsEnabled()) return { ok: false, code: 'OFF' };
  const redis = deps.redisClient;
  const claim = `late:reopening:${rideId}`;
  if (!(await redis.setIfNotExists(claim, '1', 20).catch(() => true))) return { ok: false, code: 'BUSY' };
  try {
    const ride = await lateOpenRide(rideId);
    if (!ride || ride.riderId !== riderId) return { ok: false, code: 'GONE' };
    const [live, pointer] = await Promise.all([rideClient.findActiveByRider(riderId), getActiveRide(redis, riderId).catch(() => null)]);
    if (live || (pointer && pointer !== rideId)) return { ok: false, code: 'BUSY' };
    const bids = await waitingBids(ride);
    if (bids.length === 0) return { ok: false, code: 'NO_DRIVERS' };

    // The one write that decides it: a second phone, a cancel or a booking at this moment finds nothing to open.
    if ((await rideClient.reopenTimedOut(rideId, riderId)).count === 0) return { ok: false, code: 'GONE' };
    await clearSearchEnded(redis, rideId);
    await lateSeen(redis, rideId);

    const fresh = bids.filter((b) => b.fresh);
    const stale = bids.filter((b) => !b.fresh);
    await Promise.all([
      ...fresh.map((b) => prisma.driverBid.update({ where: { id: b.row.id }, data: { etaSeconds: b.etaSeconds, distanceKm: b.km } })),
      // Asked for again: not on the table until their driver sends it.
      prisma.driverBid.updateMany({ where: { id: { in: stale.map((b) => b.row.id) }, status: 'PENDING' }, data: { status: 'EXPIRED', resolvedAt: new Date() } }),
    ]);

    if (door === 'page') {
      const phone = (await prisma.user.findUnique({ where: { id: riderId }, select: { phone: true } }))?.phone ?? '';
      await storeWhatsappRide(redis, rideId, {
        riderId, phone,
        pickupAddress: ride.pickupAddress, pickupLat: ride.pickupLat, pickupLng: ride.pickupLng,
        destinationAddress: ride.destAddress, destinationLat: ride.destLat, destinationLng: ride.destLng,
        stops: ride.routeStops.filter((s) => s.type === 'INTERMEDIATE').map((s) => ({ lat: s.lat, lng: s.lng, address: s.address })),
        distanceKm: ride.distanceKm ?? undefined, durationSeconds: ride.durationSeconds ?? undefined,
        offerNgn: Number(ride.riderOfferNgn ?? ride.fareEstimateNgn ?? 0),
        suggestedFareNgn: Number(ride.bookingSuggestedFareNgn ?? ride.fareEstimateNgn ?? ride.riderOfferNgn ?? 0),
        paymentMethod: 'WALLET', createdAt: new Date().toISOString(),
      });
      for (const b of fresh) {
        await addBid(redis, rideId, {
          bidId: b.row.id, driverId: b.row.driverId, driverUserId: b.row.driverUserId, counterOfferNgn: Number(b.row.amountNgn),
          driverName: b.row.driver.user.name ?? 'Driver', driverRating: b.row.driver.rating ?? 5, vehiclePlate: b.row.driver.vehiclePlate ?? '', vehicleModel: b.row.driver.vehicleModel ?? '',
          etaSeconds: b.etaSeconds, ...(b.km != null ? { distanceKm: b.km } : {}), receivedAt: new Date().toISOString(),
        } satisfies WhatsappBid);
      }
      if (fresh.length > 0) await setRideState(redis, rideId, 'bidding');
      await setActiveRide(redis, riderId, rideId);
      await clearSearchTimedOut(redis, riderId);
    }
    await startSearchClock(redis, rideId);

    // The ride service searches again from the row (its ordinary rebuild), and the drivers who bid are in it however far.
    for (const b of bids) {
      await deps.publisher.publishRideEvent(RideDispatchDirectedEvent.parse({
        eventType: 'RIDE_DISPATCH_DIRECTED', rideId, driverId: b.row.driverId, driverUserId: b.row.driverUserId, timestamp: new Date().toISOString(),
      })).catch((error) => console.error('[late-bids] search not restarted', { rideId, error: error instanceof Error ? error.message : String(error) }));
      await pushTo(deps, b.row.driverUserId, b.fresh
        ? { title: 'The rider is back', body: `They are looking at your ₦${Number(b.row.amountNgn).toLocaleString('en-NG')}.` }
        : { title: 'The rider is back', body: 'Send your price again to take this ride.' }, rideId);
    }
    return { ok: true, rideId, waitingFor: stale.map((b) => (b.row.driver.user.name ?? 'Driver').split(' ')[0]!) };
  } finally {
    await redis.del(claim).catch(() => undefined);
  }
}

async function pushTo(deps: LateDeps, userId: string, message: { title: string; body: string }, rideId: string): Promise<void> {
  await deps.publisher.publishNotificationEvent({
    eventType: 'PUSH_SEND', notificationId: randomUUID(), userId, ...message, data: { type: 'ride:late_reopened', rideId }, priority: 'high', timestamp: new Date().toISOString(),
  }).catch(() => undefined);
}

/** "I don't need a ride": closed for every driver. False when it was not theirs to close, or already gone. */
export async function closeLate(
  deps: LateDeps & { tellDriver?: (userId: string, type: string, payload: Record<string, unknown>) => Promise<unknown> },
  riderId: string,
  rideId: string,
): Promise<boolean> {
  if (!lateBidsEnabled()) return false;
  const bids = await driverBidClient.findByRide(rideId).catch(() => []);
  if ((await rideClient.closeTimedOut(rideId, riderId)).count === 0) return false;
  await driverBidClient.resolvePending(rideId, 'CANCELLED').catch(() => undefined);
  await clearSearchTimedOut(deps.redisClient, riderId).catch(() => undefined);
  await lateSeen(deps.redisClient, rideId);
  const told = new Set([...bids.map((b) => b.driverUserId), ...(await offeredDriverUsers(deps.redisClient, rideId).catch(() => []))]);
  await Promise.all([...told].map((userId) => deps.tellDriver?.(userId, 'ride:bid_timeout', { rideId, reason: 'rider_cancelled' })?.catch(() => undefined)));
  return true;
}
