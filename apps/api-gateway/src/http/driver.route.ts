import { meterLocation } from '../health/location-meter';
import { calculateRideFees, formatTripId } from '@wheleers/config';
import type { IncomingMessage, ServerResponse } from 'http';
import { cleanFreeText, driverClient, driverLocationClient, driverPresence, prisma, rideClient, userClient, walletClient, driverBidClient } from '@wheleers/db';
import type { Prisma } from '@wheleers/db';
import { notifyAlwaysOnlineOn, type NotifyDeps } from '../drivers/auto-online-notify';
import { authenticateHttpUser, HttpAuthError, authenticateHttpToken } from './authenticate';
import { readJsonBody, sendJson } from './utils';
import type { RedisClient } from '../redis/client';
import { payingStatusEnabled, payingWindow, readPaying } from '../rides/paying-status';
import { loadDriverActiveRideSnapshot } from '../websocket/driver-ride-sync';
import { listedRidesNear, openRequestsForOffline } from '../rides/scheduled-listing';
import { assertDriverApproved, DriverKycError, DriverPapersError } from '../rides/driver-kyc-gate';
import { previouslyOnlineForDrivers } from '../drivers/driver-online-history';
import { autoOnlineMode } from '../drivers/auto-online-mode';
import { inWakeHours, wakeHours } from '../drivers/auto-online-job';
import {
  driverGoOffline,
  driverGoOnline,
  goOfflineHours,
  goOnlineIsYes,
  reviveFromHeartbeat,
  DriverOnlineError,
  type DriverEventPublisher,
} from '../drivers/driver-online';
import { overLimit } from '../trip-chat/limits';

interface DriverRouteDeps {
  jwtSecret: string;
  /** For the bids list's "rider is paying" state (DRIVER_PAYING_STATUS_ENABLED). Absent: not added. */
  redisClient?: RedisClient;
  /** Driver online/offline events. Absent in narrow route tests: state changes still happen. */
  publisher?: DriverEventPublisher;
  /** Pushes and in-app notes (the "Always online is on" message). Absent: nothing is sent. */
  notifier?: NotifyDeps['publisher'];
}

/**
 * 401 only for real auth failures. Anything else is our fault, not the
 * client's — reporting it as 401 makes the app treat a server error as an
 * expired session and sign the driver out.
 */
function sendDriverRouteError(
  res: ServerResponse,
  route: string,
  error: unknown,
  fallbackMessage: string,
): void {
  if (error instanceof HttpAuthError) {
    sendJson(res, 401, { error: error.message });
    return;
  }

  console.error(`[api-gateway][driver] ${route} failed`, {
    error: error instanceof Error ? error.message : String(error),
  });
  sendJson(res, 500, { error: fallbackMessage });
}

function decimalToNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  if (
    value &&
    typeof value === 'object' &&
    'toNumber' in value &&
    typeof value.toNumber === 'function'
  ) {
    const parsed = value.toNumber();
    return Number.isFinite(parsed) ? parsed : 0;
  }

  return 0;
}

function parseLimit(value: string | null): number {
  if (!value) return 20;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 20;
  return Math.min(parsed, 50);
}

// GET /drivers/me/stats
export async function handleGetDriverStatsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverRouteDeps,
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    const driver = await driverClient.findByUserId(user.id);

    if (!driver) {
      sendJson(res, 404, { error: 'No driver profile found.' });
      return;
    }

    const wallet = await walletClient.findByUserId(user.id);
    const [completedRides, cancelledRides] = await Promise.all([
      rideClient.countCompletedByDriver(driver.id).catch(() => 0),
      rideClient.countCancelledByDriver(driver.id).catch(() => 0),
    ]);
    const decidedRides = completedRides + cancelledRides;

    sendJson(res, 200, {
      driverId: driver.id,
      userId: driver.userId,
      status: driver.status,
      kycStatus: driver.kycStatus,
      rating: driver.rating,
      totalRides: driver.totalRides,
      totalEarningsNgn: decimalToNumber(driver.totalEarningsNgn),
      ratingCount: driver.ratingCount,
      completedRides,
      cancelledRides,
      // Share of decided trips that ended cancelled. Accountability starts
      // as a number on your own profile before it's ever a policy.
      cancellationRate: decidedRides > 0 ? Math.round((cancelledRides / decidedRides) * 100) / 100 : 0,
      vehicleMake: driver.vehicleMake,
      vehicleModel: driver.vehicleModel,
      vehiclePlate: driver.vehiclePlate,
      vehicleYear: driver.vehicleYear,
      balanceNgn: wallet ? decimalToNumber(wallet.balanceNgn) : 0,
      lockedNgn: wallet ? decimalToNumber(wallet.lockedNgn) : 0,
    });
  } catch (error) {
    sendDriverRouteError(res, 'GET /drivers/me/stats', error, 'Could not load driver stats.');
  }
}

// GET /drivers/me/rides/active — the ride this driver is assigned to right
// now, or null. The socket is the primary channel, but it is fire-and-forget:
// a driver whose app was backgrounded (or restarted) when the rider paid
// never got `ride:matched`. This is how the app catches up on reconnect,
// on foreground, and when it is unsure what a stale "bid sent" card means.
export async function handleGetDriverActiveRideRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverRouteDeps,
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    const driver = await driverClient.findByUserId(user.id);

    if (!driver) {
      sendJson(res, 404, { error: 'No driver profile found.' });
      return;
    }

    const ride = await loadDriverActiveRideSnapshot(driver.id);
    sendJson(res, 200, { ride });
  } catch (error) {
    sendDriverRouteError(res, 'GET /drivers/me/rides/active', error, 'Could not load active ride.');
  }
}

// GET /drivers/me/rides/booked — the driver's rides for later that are booked and not live yet (Timi, 23 Dec 2026),
// soonest first: when, where, the rider's first name, and what they get. Cancel one with ride:cancel (free for the
// rider; the ride ends and the rider is refunded).
export async function handleGetDriverBookedRidesRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverRouteDeps,
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    const driver = await driverClient.findByUserId(user.id);
    if (!driver) {
      sendJson(res, 404, { error: 'No driver profile found.' });
      return;
    }
    const rides = await rideClient.findBookedByDriver(driver.id);
    const items = await Promise.all(rides.map(async (ride) => {
      const rider = await userClient.findById(ride.riderId).catch(() => null);
      const fareNgn = Number(ride.agreedFareNgn ?? 0);
      const fees = calculateRideFees(fareNgn, await rideClient.pricingVersionOf(ride.id));
      return {
        rideId: ride.id,
        scheduledFor: ride.scheduledFor?.toISOString() ?? null,
        pickupAddress: ride.pickupAddress,
        destAddress: ride.destAddress,
        pickup: { lat: ride.pickupLat, lng: ride.pickupLng },
        riderName: rider?.name?.trim().split(/\s+/)[0] ?? null,
        agreedFareNgn: fareNgn,
        driverEarningsNgn: fees.driverPayoutNgn,
      };
    }));
    sendJson(res, 200, { items });
  } catch (error) {
    sendDriverRouteError(res, 'GET /drivers/me/rides/booked', error, 'Could not load booked rides.');
  }
}

// GET /drivers/me/scheduled-requests?lat=&lng= — rides for later near the driver that are still listed (Timi,
// 25 Dec 2026: in the normal feed, like Bolt). Each is the same card a live request is (rides/scheduled-listing.ts).
// Only an approved driver sees them; bidding on one goes the usual way.
export async function handleGetScheduledRequestsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverRouteDeps,
  url: URL,
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    await assertDriverApproved(user.id);
    const lat = Number(url.searchParams.get('lat'));
    const lng = Number(url.searchParams.get('lng'));
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) {
      sendJson(res, 400, { error: 'Your location is needed to show rides near you.' });
      return;
    }
    sendJson(res, 200, { items: await listedRidesNear({ lat, lng }, user.id) });
  } catch (error) {
    sendDriverRouteError(res, 'GET /drivers/me/scheduled-requests', error, 'Could not load scheduled rides.');
  }
}

// POST /drivers/me/offline-requests { lat, lng } — an offline driver with the app open (Timi, 25 Dec 2026): their
// position is kept (Driver.appOpen*, for the admin Live map and Nudge; never matching), and the requests they may
// look at come back, each viewOnly: rides for later from anywhere, rides for now searching near. A driver not yet
// approved is kept on the map but sees none. Online: nothing kept, the 30-second heartbeat is their position.
export async function handlePostOfflineRequestsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverRouteDeps,
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    const driver = await driverClient.findByUserId(user.id);
    if (!driver) {
      sendJson(res, 404, { error: 'No driver profile found.' });
      return;
    }
    const point = readLatLng(await readJsonBody(req).catch(() => null));
    // 0,0 is a phone with no fix, not a place.
    if (!point || (point.lat === 0 && point.lng === 0)) {
      sendJson(res, 400, { error: 'lat and lng are required numbers.' });
      return;
    }
    await driverLocationClient.updateAppOpenLocation(driver.id, point.lat, point.lng);
    const approved = await assertDriverApproved(user.id).then(() => true, () => false);
    sendJson(res, 200, { items: approved ? await openRequestsForOffline(point, user.id) : [] });
  } catch (error) {
    sendDriverRouteError(res, 'POST /drivers/me/offline-requests', error, 'Could not load requests.');
  }
}

// GET /drivers/me/bids?limit=20&cursor= — every bid this driver has sent,
// newest first, with how each one ended and the trip it was on.
export async function handleGetDriverBidsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverRouteDeps,
  url: URL,
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    const driver = await driverClient.findByUserId(user.id);

    if (!driver) {
      sendJson(res, 404, { error: 'No driver profile found.' });
      return;
    }

    const limit = parseLimit(url.searchParams.get('limit'));
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const bids = await driverBidClient.findForDriver(driver.id, limit + 1, cursor);
    const hasMore = bids.length > limit;
    const page = hasMore ? bids.slice(0, limit) : bids;

    // The rider is paying for this driver right now: the card is restored on reconnect (one read per waiting bid).
    const paying = new Map<string, { payingSince: string; payingUntil: string; payingRemainingMs: number }>();
    if (payingStatusEnabled() && deps.redisClient) {
      const redis = deps.redisClient;
      await Promise.all(page.filter((bid) => bid.status === 'PENDING').map(async (bid) => {
        const state = await readPaying(redis, bid.rideId);
        if (state && state.driverUserId === user.id) {
          const window = payingWindow(state);
          paying.set(bid.id, { ...window, payingRemainingMs: Math.max(0, Date.parse(window.payingUntil) - Date.now()) });
        }
      }));
    }

    sendJson(res, 200, {
      items: page.map((bid) => ({
        id: bid.id,
        rideId: bid.rideId,
        // The rider's id — without it a re-bid from a backfilled card had
        // nothing to address and the gateway rejected it.
        riderId: bid.riderId,
        amountNgn: decimalToNumber(bid.amountNgn),
        etaSeconds: bid.etaSeconds,
        distanceKm: bid.distanceKm ?? null,
        status: bid.status,
        createdAt: bid.createdAt.toISOString(),
        resolvedAt: bid.resolvedAt?.toISOString() ?? null,
        // Only with DRIVER_PAYING_STATUS_ENABLED, and only while the rider is paying for this driver.
        ...(paying.get(bid.id) ?? {}),
        ride: {
          status: bid.ride.status,
          pickupAddress: bid.ride.pickupAddress,
          destAddress: bid.ride.destAddress,
          riderOfferNgn:
            bid.ride.riderOfferNgn === null ? null : decimalToNumber(bid.ride.riderOfferNgn),
          agreedFareNgn:
            bid.ride.agreedFareNgn === null ? null : decimalToNumber(bid.ride.agreedFareNgn),
          fareEstimateNgn:
            bid.ride.fareEstimateNgn === null ? null : decimalToNumber(bid.ride.fareEstimateNgn),
          distanceKm: bid.ride.distanceKm ?? null,
          pricingVersion: bid.ride.pricingVersion,
          // A ride for later: its bid stays on the driver's card until go-live, not 30 min (Timi, 25 Dec 2026).
          scheduledFor: bid.ride.scheduledFor?.toISOString() ?? null,
          matchedAt: bid.ride.matchedAt?.toISOString() ?? null,
          completedAt: bid.ride.completedAt?.toISOString() ?? null,
          cancelledAt: bid.ride.cancelledAt?.toISOString() ?? null,
        },
      })),
      nextCursor: hasMore ? page[page.length - 1]!.id : null,
    });
  } catch (error) {
    sendDriverRouteError(res, 'GET /drivers/me/bids', error, 'Could not load your bids.');
  }
}

// POST /drivers/me/location — background heartbeat. The WebSocket dies when
// the app is backgrounded; this is how a pocketed phone stays a live driver
// (matching requires lastSeenAt within 90s). Body: { lat, lng }.
//
// Every online driver calls this every 30 seconds, so it does no more than it
// must: the token is verified without reading the user, which driver the user
// is comes from memory after the first call, and the position goes to Redis
// (the row in Postgres is brought up to date every couple of minutes).
const DRIVER_ID_TTL_MS = 10 * 60_000;
const DRIVER_ID_CACHE_MAX = 50_000;
const driverIdByUser = new Map<string, { driverId: string | null; at: number }>();

async function driverIdFor(userId: string): Promise<string | null> {
  const cached = driverIdByUser.get(userId);
  if (cached && Date.now() - cached.at < DRIVER_ID_TTL_MS) return cached.driverId;
  const driver = await driverClient.findByUserId(userId);
  if (driverIdByUser.size >= DRIVER_ID_CACHE_MAX) driverIdByUser.clear();
  // "Not a driver" is remembered too, but only briefly: they may be approved any minute.
  driverIdByUser.set(userId, { driverId: driver?.id ?? null, at: driver ? Date.now() : Date.now() - DRIVER_ID_TTL_MS + 30_000 });
  return driver?.id ?? null;
}

export async function handlePostDriverLocationRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverRouteDeps,
): Promise<void> {
  try {
    const { userId } = authenticateHttpToken(req, deps.jwtSecret);
    const driverId = await driverIdFor(userId);
    if (!driverId) {
      sendJson(res, 404, { error: 'No driver profile found.' });
      return;
    }
    const driver = { id: driverId };
    const body = await readJsonBody(req).catch(() => null);
    const record = (body ?? {}) as Record<string, unknown>;
    const lat = typeof record.lat === 'number' ? record.lat : Number(record.lat);
    const lng = typeof record.lng === 'number' ? record.lng : Number(record.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      sendJson(res, 400, { error: 'lat and lng are required numbers.' });
      return;
    }
    // Taken offline while the phone still sends (network gap, app swiped away): back online (reviveFromHeartbeat).
    // Only when presence is gone (the offline sweep removes it), so a normal heartbeat costs no extra read.
    if (!(await driverPresence.get(driver.id).catch(() => null))) {
      await reviveFromHeartbeat({ userId, driverId: driver.id, lat, lng, redis: deps.redisClient, publisher: deps.publisher }).catch(() => false);
    }
    await meterLocation(() => driverClient.updateLocation(driver.id, lat, lng));
    sendJson(res, 200, { ok: true });
  } catch (error) {
    sendDriverRouteError(res, 'POST /drivers/me/location', error, 'Could not update location.');
  }
}

function readLatLng(body: unknown): { lat: number; lng: number } | null {
  const record = (body ?? {}) as Record<string, unknown>;
  const lat = typeof record.lat === 'number' ? record.lat : Number(record.lat);
  const lng = typeof record.lng === 'number' ? record.lng : Number(record.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

function serialiseStandby(state: { standbyEnabled: boolean; standbyConsentAt: Date | null; standbySeenAt: Date | null }) {
  return {
    enabled: state.standbyEnabled,
    consentAt: state.standbyConsentAt?.toISOString() ?? null,
    lastSentAt: state.standbySeenAt?.toISOString() ?? null,
  };
}

// GET /drivers/me/standby  — is "Nearby ride alerts" on?
// PUT /drivers/me/standby  — { enabled }. Off also erases the stored position.
export async function handleDriverStandbyRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverRouteDeps,
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    const driver = await driverClient.findByUserId(user.id);
    if (!driver) {
      sendJson(res, 404, { error: 'No driver profile found.' });
      return;
    }
    if (req.method === 'GET') {
      const state = await driverLocationClient.getStandby(driver.id);
      sendJson(res, 200, serialiseStandby(state ?? { standbyEnabled: false, standbyConsentAt: null, standbySeenAt: null }));
      return;
    }
    const body = (await readJsonBody(req).catch(() => null)) as Record<string, unknown> | null;
    if (typeof body?.enabled !== 'boolean') {
      sendJson(res, 400, { error: 'enabled must be true or false.' });
      return;
    }
    const state = await driverLocationClient.setStandby(driver.id, body.enabled);
    console.info('[driver] nearby ride alerts ' + (body.enabled ? 'on' : 'off'), { driverId: driver.id });
    sendJson(res, 200, serialiseStandby(state));
  } catch (error) {
    sendDriverRouteError(res, 'PUT /drivers/me/standby', error, 'Could not update nearby ride alerts.');
  }
}

// POST /drivers/me/standby-location — rough position while OFF shift. Never
// touches lat/lng/lastSeenAt, so it cannot make an offline driver matchable.
// 409 STANDBY_OFF tells the app to stop its background task.
export async function handlePostDriverStandbyLocationRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverRouteDeps,
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    const driver = await driverClient.findByUserId(user.id);
    if (!driver) {
      sendJson(res, 404, { error: 'No driver profile found.' });
      return;
    }
    const point = readLatLng(await readJsonBody(req).catch(() => null));
    if (!point) {
      sendJson(res, 400, { error: 'lat and lng are required numbers.' });
      return;
    }
    const stored = await driverLocationClient.updateStandbyLocation(driver.id, point.lat, point.lng);
    if (!stored) {
      sendJson(res, 409, { error: 'Nearby ride alerts are off.', code: 'STANDBY_OFF' });
      return;
    }
    sendJson(res, 200, { ok: true });
  } catch (error) {
    sendDriverRouteError(res, 'POST /drivers/me/standby-location', error, 'Could not update location.');
  }
}

/* ── Always online (Timi, 1 Jan 2027) ─────────────────────────────────── */

const AUTO_ONLINE_RATE_WINDOW_SECONDS = 60;
const OFFLINE_REASONS = new Set(['manual', 'app_closed', 'inactivity', 'admin']);

async function limited(deps: DriverRouteDeps, key: string, max: number): Promise<boolean> {
  if (!deps.redisClient) return false;
  return overLimit(deps.redisClient, key, max, AUTO_ONLINE_RATE_WINDOW_SECONDS);
}

function tooManyRequests(res: ServerResponse): void {
  sendJson(res, 429, { error: 'Too many requests. Try again in a minute.', code: 'RATE_LIMITED' });
}

function objectBody(body: unknown): Record<string, unknown> | null {
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

function readinessText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = Array.from(cleanFreeText(value.slice(0, max * 4)).replace(/\s+/g, ' ').trim()).slice(0, max).join('').trim();
  return cleaned || null;
}

export type DriverReadiness = {
  platform: string;
  osVersion: string;
  brand: string;
  appVersion: string;
  locationAlways: boolean;
  locationPrecise: boolean;
  notifications: boolean;
  batteryUnrestricted: boolean | null;
  backgroundCapable: boolean;
  reportedAt: string;
};

function parseReadiness(body: unknown, now: Date): DriverReadiness | null {
  const record = objectBody(body);
  if (!record) return null;
  const platform = readinessText(record.platform, 20);
  const osVersion = readinessText(record.osVersion, 20);
  const brand = readinessText(record.brand, 40);
  const appVersion = readinessText(record.appVersion, 20);
  if (!platform || !osVersion || !brand || !appVersion) return null;
  for (const key of ['locationAlways', 'locationPrecise', 'notifications', 'backgroundCapable'] as const) {
    if (typeof record[key] !== 'boolean') return null;
  }
  const batteryUnrestricted = record.batteryUnrestricted;
  if (batteryUnrestricted !== null && typeof batteryUnrestricted !== 'boolean') return null;
  return {
    platform: platform.toLowerCase(),
    osVersion,
    brand,
    appVersion,
    locationAlways: record.locationAlways as boolean,
    locationPrecise: record.locationPrecise as boolean,
    notifications: record.notifications as boolean,
    batteryUnrestricted,
    backgroundCapable: record.backgroundCapable as boolean,
    // The server's clock, not the phone's: a phone with the wrong date cannot make a report look fresh.
    reportedAt: now.toISOString(),
  };
}

// GET /drivers/me/auto-online — the app checks this on open and after sign-in.
// PUT /drivers/me/auto-online { enabled } — the one Yes tap (or turning it off in Settings). Enabling keeps the
// first consent timestamp and clears off-by-driver + the pause; disabling clears everything.
export async function handleDriverAutoOnlineRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverRouteDeps,
): Promise<void> {
  try {
    const { userId } = authenticateHttpToken(req, deps.jwtSecret);
    const driver = await driverClient.findByUserId(userId);
    if (!driver) {
      sendJson(res, 404, { error: 'No driver profile found.' });
      return;
    }

    if (req.method === 'GET') {
      if (await limited(deps, `driver:auto-online:get:${driver.id}`, 120)) {
        tooManyRequests(res);
        return;
      }
      const previously = (await previouslyOnlineForDrivers([driver])).get(driver.id) ?? false;
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, 200, {
        enabled: driver.autoOnlineAt !== null,
        consentedAt: driver.autoOnlineAt?.toISOString() ?? null,
        offByDriverAt: driver.autoOnlineOffByDriverAt?.toISOString() ?? null,
        pausedUntil: driver.autoOnlinePausedUntil?.toISOString() ?? null,
        mode: autoOnlineMode(),
        previouslyOnline: previously,
        // How long a Go Offline tap lasts while Always online is on (the app's question says when they are back).
        goOfflineHours: goOfflineHours(),
        // A Go Online tap is the Yes (so any driver online by his own tap is a Yes driver).
        goOnlineIsYes: goOnlineIsYes(),
        readiness: driver.autoOnlineReadiness ?? null,
        // A phone woken in the background (silent push, iPhone geofence) goes online by itself only while this is
        // true: mode on and inside AUTO_ONLINE_HOURS, the same hours the wake job sends in.
        wakeNow: autoOnlineMode() === 'on' && inWakeHours(new Date(), wakeHours()),
      });
      return;
    }

    if (req.method !== 'PUT') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    if (await limited(deps, `driver:auto-online:put:${driver.id}`, 30)) {
      tooManyRequests(res);
      return;
    }
    const record = objectBody(await readJsonBody(req, 4_096).catch(() => null));
    if (typeof record?.enabled !== 'boolean') {
      sendJson(res, 400, { error: 'enabled must be true or false.' });
      return;
    }
    const now = new Date();
    const [row] = record.enabled
      ? await prisma.$queryRaw<Array<{ autoOnlineAt: Date | null }>>`
          UPDATE "Driver"
          SET "autoOnlineAt" = COALESCE("autoOnlineAt", ${now}),
              "autoOnlineOffByDriverAt" = NULL,
              "autoOnlinePausedUntil" = NULL
          WHERE "id" = ${driver.id}
          RETURNING "autoOnlineAt"`
      : await prisma.$queryRaw<Array<{ autoOnlineAt: Date | null }>>`
          UPDATE "Driver"
          SET "autoOnlineAt" = NULL,
              "autoOnlineOffByDriverAt" = NULL,
              "autoOnlinePausedUntil" = NULL
          WHERE "id" = ${driver.id}
          RETURNING "autoOnlineAt"`;
    sendJson(res, 200, {
      enabled: record.enabled,
      consentedAt: row?.autoOnlineAt?.toISOString() ?? null,
    });
    // The Yes was just given (the timestamp is this request's): say what it does, once ever (step 6).
    if (record.enabled && row?.autoOnlineAt?.getTime() === now.getTime()) {
      await notifyAlwaysOnlineOn({ publisher: deps.notifier }, userId, now);
    }
  } catch (error) {
    sendDriverRouteError(res, `${req.method} /drivers/me/auto-online`, error, 'Could not update Always online.');
  }
}

// POST /drivers/me/offline { reason } — the driver tapped Go Offline (reason 'manual'): a Yes driver is paused for
// GO_OFFLINE_HOURS (pausedUntil), anyone else stays offline until they tap Go Online themselves. app_closed / inactivity / admin are accepted for parity with the socket and never set
// the flag (accidental offline is still woken). No pause durations and no public pause route.
export async function handlePostDriverOfflineRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverRouteDeps,
): Promise<void> {
  try {
    const { userId } = authenticateHttpToken(req, deps.jwtSecret);
    const driver = await driverClient.findByUserId(userId);
    if (!driver) {
      sendJson(res, 404, { error: 'No driver profile found.' });
      return;
    }
    if (await limited(deps, `driver:offline:${driver.id}`, 30)) {
      tooManyRequests(res);
      return;
    }
    const record = objectBody(await readJsonBody(req, 4_096).catch(() => null));
    const reason = typeof record?.reason === 'string' ? record.reason : null;
    if (!reason || !OFFLINE_REASONS.has(reason)) {
      sendJson(res, 400, { error: 'reason must be manual, app_closed, inactivity or admin.' });
      return;
    }
    // Shared with the socket's driver:offline: publishes DRIVER_OFFLINE, and only a manual tap sets
    // offByDriverAt. Accidental reasons keep reporting whatever off-by-driver state already existed.
    const result = await driverGoOffline({
      driverId: driver.id,
      rawReason: reason,
      publisher: deps.publisher,
      redis: deps.redisClient,
    });
    const offByDriverAt = reason === 'manual' ? result.offByDriverAt : driver.autoOnlineOffByDriverAt;
    if (reason === 'manual') {
      console.info('[driver] went offline', { userId: driver.userId, reason, pausedUntil: result.pausedUntil?.toISOString() ?? null });
    }
    sendJson(res, 200, {
      offline: true,
      offByDriverAt: offByDriverAt?.toISOString() ?? null,
      pausedUntil: result.pausedUntil?.toISOString() ?? null,
    });
  } catch (error) {
    sendDriverRouteError(res, 'POST /drivers/me/offline', error, 'Could not record going offline.');
  }
}

function readOnlinePoint(body: unknown): { lat: number; lng: number } | null {
  const record = objectBody(body);
  if (!record) return null;
  const lat = record.lat;
  const lng = record.lng;
  if (typeof lat !== 'number' || !Number.isFinite(lat) || Math.abs(lat) > 90) return null;
  if (typeof lng !== 'number' || !Number.isFinite(lng) || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

function isNotApprovedError(error: unknown): error is Error {
  if (error instanceof DriverKycError || error instanceof DriverPapersError) return true;
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return code === 'KYC_REQUIRED' || code === 'PAPERS_REQUIRED';
}

// POST /drivers/me/online { lat, lng, source: 'manual'|'auto' } — the same go-online body as the socket.
// manual clears offByDriverAt and pausedUntil and proceeds; auto is refused 409 while either blocks.
// The driver always comes from the bearer token; lat/lng and source are all this route reads from the body.
export async function handlePostDriverOnlineRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverRouteDeps,
): Promise<void> {
  try {
    const { userId } = authenticateHttpToken(req, deps.jwtSecret);
    const driver = await driverClient.findByUserId(userId);
    if (!driver) {
      sendJson(res, 404, { error: 'No driver profile found.' });
      return;
    }
    if (await limited(deps, `driver:online:${driver.id}`, 30)) {
      tooManyRequests(res);
      return;
    }
    const record = objectBody(await readJsonBody(req, 4_096).catch(() => null));
    const point = readOnlinePoint(record);
    const source = record?.source;
    if (!point || (source !== 'manual' && source !== 'auto')) {
      sendJson(res, 400, { error: 'lat, lng and source (manual or auto) are required.' });
      return;
    }

    const result = await driverGoOnline({
      userId,
      driverId: driver.id,
      lat: point.lat,
      lng: point.lng,
      source,
      dedupe: true,
      profile: driver,
      redis: deps.redisClient,
      publisher: deps.publisher ?? { publishDriverEvent: async () => undefined },
      timestamp: new Date().toISOString(),
    });
    sendJson(res, 200, { accepted: true, driverId: result.driverId });
  } catch (error) {
    if (isNotApprovedError(error)) {
      sendJson(res, 403, { code: 'NOT_APPROVED', error: error.message });
      return;
    }
    if (error instanceof DriverOnlineError) {
      sendJson(res, 409, { code: error.code, error: error.message });
      return;
    }
    sendDriverRouteError(res, 'POST /drivers/me/online', error, 'Could not go online.');
  }
}

// POST /drivers/me/readiness — the phone's permissions and app version, stored on the driver for the wake job
// and admin readiness. 204; 400 on junk; rate-limited per driver (called on open, not per heartbeat).
export async function handlePostDriverReadinessRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverRouteDeps,
): Promise<void> {
  try {
    const { userId } = authenticateHttpToken(req, deps.jwtSecret);
    const driver = await driverClient.findByUserId(userId);
    if (!driver) {
      sendJson(res, 404, { error: 'No driver profile found.' });
      return;
    }
    if (await limited(deps, `driver:readiness:${driver.id}`, 60)) {
      tooManyRequests(res);
      return;
    }
    const readiness = parseReadiness(await readJsonBody(req, 4_096).catch(() => null), new Date());
    if (!readiness) {
      sendJson(res, 400, { error: 'Send a valid readiness report.' });
      return;
    }
    await prisma.driver.update({
      where: { id: driver.id },
      data: { autoOnlineReadiness: readiness as unknown as Prisma.InputJsonValue },
    });
    res.statusCode = 204;
    res.end();
  } catch (error) {
    sendDriverRouteError(res, 'POST /drivers/me/readiness', error, 'Could not save readiness.');
  }
}

// GET /drivers/me/earnings?period=today|week|month
export async function handleGetDriverEarningsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverRouteDeps,
  url: URL,
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    const driver = await driverClient.findByUserId(user.id);

    if (!driver) {
      sendJson(res, 404, { error: 'No driver profile found.' });
      return;
    }

    const period = url.searchParams.get('period') ?? 'today';
    const now = new Date();
    let since: Date;

    if (period === 'week') {
      since = new Date(now);
      since.setDate(since.getDate() - 7);
      since.setHours(0, 0, 0, 0);
    } else if (period === 'month') {
      since = new Date(now.getFullYear(), now.getMonth(), 1);
    } else {
      since = new Date(now);
      since.setHours(0, 0, 0, 0);
    }

    const wallet = await walletClient.findByUserId(user.id);
    const earningTransactions = wallet
      ? await walletClient.findDriverPayoutsSince(wallet.id, since)
      : [];

    const totalEarningsNgn = earningTransactions.reduce(
      (sum, tx) => sum + decimalToNumber(tx.amountNgn),
      0,
    );

    sendJson(res, 200, {
      period,
      totalEarningsNgn: Math.round(totalEarningsNgn * 100) / 100,
      rideCount: earningTransactions.length,
      items: earningTransactions.map((tx) => ({
        id: tx.id,
        amountNgn: decimalToNumber(tx.amountNgn),
        referenceId: tx.referenceId,
        createdAt: tx.createdAt.toISOString(),
      })),
    });
  } catch (error) {
    sendDriverRouteError(res, 'GET /drivers/me/earnings', error, 'Could not load driver earnings.');
  }
}

// GET /drivers/me/rides/history?limit=20&cursor=
export async function handleGetDriverRideHistoryRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverRouteDeps,
  url: URL,
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    const driver = await driverClient.findByUserId(user.id);

    if (!driver) {
      sendJson(res, 404, { error: 'No driver profile found.' });
      return;
    }

    const limit = parseLimit(url.searchParams.get('limit'));
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const rides = await rideClient.findDriverHistory(driver.id, limit, cursor);

    sendJson(res, 200, {
      items: rides.map((ride) => ({
        id: ride.id,
        tripId: formatTripId(ride.tripNumber),
        status: ride.status,
        pickupAddress: ride.pickupAddress,
        destAddress: ride.destAddress,
        fareEstimateNgn: decimalToNumber(ride.fareEstimateNgn),
        fareFinalNgn: ride.fareFinalNgn ? decimalToNumber(ride.fareFinalNgn) : null,
        distanceKm: ride.distanceKm ? decimalToNumber(ride.distanceKm) : null,
        durationSeconds: ride.durationSeconds,
        matchedAt: ride.matchedAt?.toISOString() ?? null,
        startedAt: ride.startedAt?.toISOString() ?? null,
        completedAt: ride.completedAt?.toISOString() ?? null,
        cancelledAt: ride.cancelledAt?.toISOString() ?? null,
        cancelReason: ride.cancelReason,
        createdAt: ride.createdAt.toISOString(),
      })),
      nextCursor:
        rides.length === limit ? (rides[rides.length - 1]?.id ?? null) : null,
    });
  } catch (error) {
    sendDriverRouteError(res, 'GET /drivers/me/rides/history', error, 'Could not load driver ride history.');
  }
}
