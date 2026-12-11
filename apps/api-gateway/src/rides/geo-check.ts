import { prisma, driverPresence } from '@wheleers/db';
import { haversineKm } from '../utils/geo';

/**
 * Where the driver was when they tapped "I've arrived" or "Start trip" (Timi, 11 Dec 2026: warn, never stop).
 *
 * The app sends { lat, lng, accuracyM, fixAt, mocked, far }, all optional. The server works the distance to the ride's
 * pickup out itself (never trusting `far`) and keeps one GeoCheck row per tap. It never refuses and never waits: the
 * recording runs after the tap is on its way, and a failure is a warning in the log.
 *
 * GEO_CHECK=on (default) | off. Off keeps nothing.
 */
export type GeoResult = 'near' | 'far' | 'fake' | 'mismatch' | 'nofix' | 'oldapp' | 'stale' | 'coarse';
export type GeoKind = 'arrive' | 'start';

export const geoCheckOn = (): boolean => process.env.GEO_CHECK?.trim().toLowerCase() !== 'off';

/** Near the pickup: this far, plus the fix's own accuracy (at most 30 m more), because GPS in Lagos drifts. */
export const GEO_RADIUS_M = 100;
export const GEO_ACCURACY_CAP_M = 30;
/** A fix this far from the driver's newest location point (the stream) does not add up. */
export const GEO_MISMATCH_M = 300;
/** ...plus how far a car goes between the point's time and the fix's time (25 m/s, about 90 km/h): 300 m + 25 m/s x that gap. */
export const GEO_MISMATCH_MPS = 25;
/** The driver's last known point (Redis presence or the stream) counts only while this fresh (its own time, not lastSeenAt: pongs refresh that). */
export const GEO_STREAM_FRESH_MS = 5 * 60_000;
/** A fix older than this when the driver tapped is not "where they were": recorded stale (the app sends one at most 15 s old). */
export const GEO_FIX_USABLE_MS = 60_000;
/** A fix less sure than this (metres) is never near: recorded coarse. */
export const GEO_COARSE_M = 150;
/** fixAt is kept only when it is within a day of now. */
export const GEO_FIX_KEEP_MS = 24 * 3_600_000;
/** A fix's own time must be no more than this ahead of now, nor older than the second. */
export const GEO_FIX_FUTURE_MS = 30_000;
export const GEO_ACCURACY_MAX_M = 5_000;
/** The same ride, driver and tap once in this many seconds. */
export const GEO_DEDUPE_SECONDS = 10;
/** The most rows kept for one ride, per kind (arrive spam cannot push out the start row). */
export const GEO_MAX_PER_KIND = 25;
/** Rides in these statuses can still take an arrive or a start tap. */
export const GEO_LIVE_STATUSES: readonly string[] = ['DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED'];

const FIELDS = ['lat', 'lng', 'accuracyM', 'fixAt', 'fixAgeMs', 'mocked', 'far'] as const;
/** Why the new app has no fix (geo: { none }). Anything else counts as not sent. */
export const GEO_NONE_REASONS = ['denied', 'off', 'timeout', 'error'] as const;

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const metres = (aLat: number, aLng: number, bLat: number, bLng: number) => Math.round(haversineKm(aLat, aLng, bLat, bLng) * 1000);

export const geoRadiusM = (accuracyM: number | null): number =>
  GEO_RADIUS_M + Math.round(Math.min(Math.max(accuracyM ?? 0, 0), GEO_ACCURACY_CAP_M));

export interface GeoVerdict {
  result: GeoResult;
  distanceM: number | null;
  streamDistanceM: number | null;
  radiusM: number;
  accuracyM: number | null;
  mocked: boolean;
  appFar: boolean | null;
  lat: number | null;
  lng: number | null;
  fixAt: Date | null;
}

/** The verdict for one tap. Pure: the driver's newest location point (with its own time) is given in. */
export function judgeTap(
  payload: Record<string, unknown>,
  pickup: { lat: number; lng: number },
  last: { lat: number; lng: number; at: Date | null } | null,
  now = Date.now(),
): GeoVerdict {
  // The new app says why it has no fix: geo: { none: 'denied' | 'off' | 'timeout' | 'error' }. That is nofix, not an old app.
  const none = typeof payload.geo === 'object' && payload.geo !== null ? (payload.geo as Record<string, unknown>).none : undefined;
  const geoNone = typeof none === 'string' && (GEO_NONE_REASONS as readonly string[]).includes(none);
  const sent = geoNone || FIELDS.some((f) => payload[f] !== undefined && payload[f] !== null);
  const validPos = finite(payload.lat) && finite(payload.lng) && Math.abs(payload.lat) <= 90 && Math.abs(payload.lng) <= 180
    && !(payload.lat === 0 && payload.lng === 0);
  const lat = validPos ? (payload.lat as number) : null;
  const lng = validPos ? (payload.lng as number) : null;
  const accuracyM = finite(payload.accuracyM) && payload.accuracyM >= 0 ? Math.min(payload.accuracyM, GEO_ACCURACY_MAX_M) : null;
  const mocked = payload.mocked === true;
  const appFar = typeof payload.far === 'boolean' ? payload.far : null;
  const fixTime = typeof payload.fixAt === 'string' ? new Date(payload.fixAt) : null;
  const sentFixAt = fixTime && Number.isFinite(fixTime.getTime()) ? fixTime : null;
  const radiusM = geoRadiusM(accuracyM);

  // The phone's own word for the fix's age (fixAgeMs, on its own clock) beats fixAt, which is only right when the two
  // clocks agree. Without it the age is now minus fixAt. No time given at all is allowed (an older app).
  const ageMs = finite(payload.fixAgeMs) && payload.fixAgeMs >= 0 ? payload.fixAgeMs : null;
  const futureFixAt = ageMs === null && sentFixAt !== null && sentFixAt.getTime() - now > GEO_FIX_FUTURE_MS;
  const badFixAt = ageMs === null && fixTime !== null && sentFixAt === null;
  const age = ageMs !== null ? ageMs : sentFixAt !== null ? Math.max(0, now - sentFixAt.getTime()) : null;
  const stale = age !== null && age > GEO_FIX_USABLE_MS;
  // The fix's time is stored only when believable (now +- 1 day).
  const rawFixAt = ageMs !== null ? new Date(now - ageMs) : sentFixAt;
  const fixAt = rawFixAt && Math.abs(rawFixAt.getTime() - now) <= GEO_FIX_KEEP_MS ? rawFixAt : null;
  const base = { accuracyM, mocked, appFar, lat, lng, fixAt, radiusM };
  const usable = lat !== null && lng !== null && !futureFixAt && !badFixAt && !stale;
  const distanceM = usable ? metres(lat, lng, pickup.lat, pickup.lng) : null;
  const streamFresh = last?.at && now - last.at.getTime() <= GEO_STREAM_FRESH_MS ? last : null;
  const streamDistanceM = usable && streamFresh ? metres(lat, lng, streamFresh.lat, streamFresh.lng) : null;

  if (!sent) return { ...base, result: 'oldapp', distanceM: null, streamDistanceM: null };
  if (mocked) return { ...base, result: 'fake', distanceM, streamDistanceM };
  if (stale && lat !== null && lng !== null && !futureFixAt && !badFixAt) return { ...base, result: 'stale', distanceM: null, streamDistanceM: null };
  if (distanceM === null) return { ...base, result: 'nofix', distanceM, streamDistanceM };
  // A fix this unsure is never near, whatever its distance.
  if (accuracyM !== null && accuracyM > GEO_COARSE_M) return { ...base, result: 'coarse', distanceM, streamDistanceM };
  // The car can go 25 m/s between the point and the fix: the allowance grows with the gap between their two times.
  // When the point is newer than the fix, the gap is the larger of (fix to point) and (point to now).
  let gapS = 0;
  if (streamFresh?.at) {
    const fixMs = fixAt ? fixAt.getTime() : now;
    const pointMs = streamFresh.at.getTime();
    gapS = (pointMs > fixMs ? Math.max(pointMs - fixMs, now - pointMs) : fixMs - pointMs) / 1000;
  }
  if (streamDistanceM !== null && streamDistanceM > GEO_MISMATCH_M + GEO_MISMATCH_MPS * gapS) return { ...base, result: 'mismatch', distanceM, streamDistanceM };
  if (lat === pickup.lat && lng === pickup.lng) return { ...base, result: 'fake', distanceM, streamDistanceM };
  return { ...base, result: distanceM > radiusM ? 'far' : 'near', distanceM, streamDistanceM };
}

const pending = new Set<Promise<void>>();
/** For tests: resolves when every recording started so far has finished (well or badly). */
export const geoChecksIdle = async (): Promise<void> => { while (pending.size) await Promise.allSettled([...pending]); };

/** Redis presence position of the driver (own time), never throws, gives up after 500 ms. */
async function presencePoint(driverId: string): Promise<{ lat: number; lng: number; at: Date } | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 500); });
    const rec = await Promise.race([driverPresence.get(driverId), late]);
    if (!rec || rec.lat === null || rec.lng === null || !rec.posAt) return null;
    return { lat: rec.lat, lng: rec.lng, at: new Date(rec.posAt) };
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function recordGeoCheck(
  kind: GeoKind,
  ride: { id: string; pickupLat: number; pickupLng: number },
  driverId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  // Rows are capped per ride and kind: a loop of arrive taps cannot fill the table or push out the start row.
  if ((await prisma.geoCheck.count({ where: { rideId: ride.id, kind } })) >= GEO_MAX_PER_KIND) return;
  // Where the driver was last: the Redis presence position (own time) or the stream's newest point (its own time), whichever is newer.
  const [fromRedis, point] = await Promise.all([
    presencePoint(driverId),
    prisma.driverLocationPoint.findFirst({
      where: { driverId, recordedAt: { gte: new Date(Date.now() - GEO_STREAM_FRESH_MS) } },
      orderBy: { recordedAt: 'desc' },
      select: { lat: true, lng: true, recordedAt: true },
    }),
  ]);
  const fromStream = point ? { lat: point.lat, lng: point.lng, at: point.recordedAt } : null;
  const last = fromRedis && (!fromStream || fromRedis.at.getTime() >= fromStream.at.getTime()) ? fromRedis : fromStream;
  const v = judgeTap(payload, { lat: ride.pickupLat, lng: ride.pickupLng }, last);
  await prisma.geoCheck.create({
    data: {
      rideId: ride.id, driverId, kind, result: v.result, distanceM: v.distanceM, accuracyM: v.accuracyM, mocked: v.mocked,
      appFar: v.appFar, lat: v.lat, lng: v.lng, fixAt: v.fixAt, pickupLat: ride.pickupLat, pickupLng: ride.pickupLng,
      streamDistanceM: v.streamDistanceM, radiusM: v.radiusM,
    },
  });
}

/**
 * True when this ride, driver and tap has not been recorded in the last GEO_DEDUPE_SECONDS (Redis SET NX). Redis down
 * or slow: true, because a recording must never be lost to it (this runs after the tap, never in its way).
 */
async function firstTap(redis: { setIfNotExists(key: string, value: string, ttlSeconds: number): Promise<boolean> } | null | undefined, rideId: string, driverId: string, kind: GeoKind): Promise<boolean> {
  if (!redis) return true;
  let timer: NodeJS.Timeout | undefined;
  try {
    const set = redis.setIfNotExists(`geo:tap:${rideId}:${driverId}:${kind}`, '1', GEO_DEDUPE_SECONDS);
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Redis too slow')), 500); });
    return (await Promise.race([set, late])) === true;
  } catch {
    return true;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Started and left alone: the tap goes on at once; a failed recording is one warning with the ride and driver. */
export function noteGeoCheck(
  kind: GeoKind,
  ride: { id: string; status?: string | null; pickupLat?: number | null; pickupLng?: number | null },
  driverId: string | null | undefined,
  payload: Record<string, unknown>,
  redis?: { setIfNotExists(key: string, value: string, ttlSeconds: number): Promise<boolean>; del?(key: string): Promise<void> } | null,
): void {
  if (!geoCheckOn() || !driverId || typeof ride.pickupLat !== 'number' || typeof ride.pickupLng !== 'number') return;
  // Only a ride that can still take this tap is recorded.
  if (!ride.status || !GEO_LIVE_STATUSES.includes(ride.status)) return;
  const { pickupLat, pickupLng } = ride;
  const job: Promise<void> = firstTap(redis, ride.id, driverId, kind)
    .then((first) => (first ? recordGeoCheck(kind, { id: ride.id, pickupLat, pickupLng }, driverId, payload) : undefined))
    .catch((error) => {
      // The write failed: free the dedupe key so the driver's next tap is recorded. Log the code or name only (a message can carry lat/lng).
      Promise.resolve().then(() => redis?.del?.(`geo:tap:${ride.id}:${driverId}:${kind}`)).catch(() => {});
      const e = error as { code?: unknown; name?: unknown } | null;
      console.warn('[geo-check] not recorded', { rideId: ride.id, driverId, kind, error: typeof e?.code === 'string' ? e.code : typeof e?.name === 'string' ? e.name : 'Error' });
    })
    .finally(() => { pending.delete(job); });
  pending.add(job);
}
