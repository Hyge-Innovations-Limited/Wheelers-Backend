import { prisma } from '@wheleers/db';
import { haversineKm } from '../utils/geo';
import { notifyAdminsLater } from '../admin/push';

/**
 * Where the driver was when they tapped "I've arrived" or "Start trip" (Timi, 11 Dec 2026: warn, never stop).
 *
 * The app sends { lat, lng, accuracyM, fixAt, mocked, far }, all optional. The server works the distance to the ride's
 * pickup out itself (never trusting `far`) and keeps one GeoCheck row per tap. It never refuses and never waits: the
 * recording runs after the tap is on its way, and a failure is a warning in the log.
 *
 * GEO_CHECK=on (default) | off. Off keeps nothing.
 */
export type GeoResult = 'near' | 'far' | 'fake' | 'mismatch' | 'nofix' | 'oldapp';
export type GeoKind = 'arrive' | 'start';

export const geoCheckOn = (): boolean => process.env.GEO_CHECK?.trim().toLowerCase() !== 'off';

/** Near the pickup: this far, plus the fix's own accuracy (at most 30 m more), because GPS in Lagos drifts. */
export const GEO_RADIUS_M = 100;
export const GEO_ACCURACY_CAP_M = 30;
/** A fix this far from where the trip stream last put the driver does not add up. */
export const GEO_MISMATCH_M = 1_000;
/** The trip stream's position counts only while this fresh. */
export const GEO_STREAM_FRESH_MS = 60_000;

const FIELDS = ['lat', 'lng', 'accuracyM', 'fixAt', 'mocked', 'far'] as const;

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

/** The verdict for one tap. Pure: the driver's last trip position is given in. */
export function judgeTap(
  payload: Record<string, unknown>,
  pickup: { lat: number; lng: number },
  last: { lat: number; lng: number; at: Date | null } | null,
  now = Date.now(),
): GeoVerdict {
  const sent = FIELDS.some((f) => payload[f] !== undefined && payload[f] !== null);
  const validPos = finite(payload.lat) && finite(payload.lng) && Math.abs(payload.lat) <= 90 && Math.abs(payload.lng) <= 180;
  const lat = validPos ? (payload.lat as number) : null;
  const lng = validPos ? (payload.lng as number) : null;
  const accuracyM = finite(payload.accuracyM) && payload.accuracyM >= 0 ? payload.accuracyM : null;
  const mocked = payload.mocked === true;
  const appFar = typeof payload.far === 'boolean' ? payload.far : null;
  const fixTime = typeof payload.fixAt === 'string' ? new Date(payload.fixAt) : null;
  const fixAt = fixTime && Number.isFinite(fixTime.getTime()) ? fixTime : null;
  const radiusM = geoRadiusM(accuracyM);
  const base = { accuracyM, mocked, appFar, lat, lng, fixAt, radiusM };

  const distanceM = lat !== null && lng !== null ? metres(lat, lng, pickup.lat, pickup.lng) : null;
  const streamFresh = last?.at && now - last.at.getTime() <= GEO_STREAM_FRESH_MS ? last : null;
  const streamDistanceM = lat !== null && lng !== null && streamFresh ? metres(lat, lng, streamFresh.lat, streamFresh.lng) : null;

  if (!sent) return { ...base, result: 'oldapp', distanceM: null, streamDistanceM: null };
  if (mocked) return { ...base, result: 'fake', distanceM, streamDistanceM };
  if (distanceM === null) return { ...base, result: 'nofix', distanceM, streamDistanceM };
  if (streamDistanceM !== null && streamDistanceM > GEO_MISMATCH_M) return { ...base, result: 'mismatch', distanceM, streamDistanceM };
  return { ...base, result: distanceM > radiusM ? 'far' : 'near', distanceM, streamDistanceM };
}

const pending = new Set<Promise<void>>();
/** For tests: resolves when every recording started so far has finished (well or badly). */
export const geoChecksIdle = async (): Promise<void> => { while (pending.size) await Promise.allSettled([...pending]); };

export async function recordGeoCheck(
  kind: GeoKind,
  ride: { id: string; pickupLat: number; pickupLng: number },
  driverId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const driver = await prisma.driver.findUnique({ where: { id: driverId }, select: { lat: true, lng: true, lastSeenAt: true } });
  const last = driver && driver.lat != null && driver.lng != null ? { lat: driver.lat, lng: driver.lng, at: driver.lastSeenAt } : null;
  const v = judgeTap(payload, { lat: ride.pickupLat, lng: ride.pickupLng }, last);
  await prisma.geoCheck.create({
    data: {
      rideId: ride.id, driverId, kind, result: v.result, distanceM: v.distanceM, accuracyM: v.accuracyM, mocked: v.mocked,
      appFar: v.appFar, lat: v.lat, lng: v.lng, fixAt: v.fixAt, pickupLat: ride.pickupLat, pickupLng: ride.pickupLng,
      streamDistanceM: v.streamDistanceM, radiusM: v.radiusM,
    },
  });
  if (v.result === 'far' || v.result === 'fake' || v.result === 'mismatch') {
    notifyAdminsLater('geo-far', { title: 'Driver far from pickup', body: 'A driver tapped away from the pickup.', url: '/admin/dashboard/rides' });
  }
}

/** Started and left alone: the tap goes on at once; a failed recording is one warning with the ride and driver. */
export function noteGeoCheck(
  kind: GeoKind,
  ride: { id: string; pickupLat?: number | null; pickupLng?: number | null },
  driverId: string | null | undefined,
  payload: Record<string, unknown>,
): void {
  if (!geoCheckOn() || !driverId || typeof ride.pickupLat !== 'number' || typeof ride.pickupLng !== 'number') return;
  const job: Promise<void> = recordGeoCheck(kind, { id: ride.id, pickupLat: ride.pickupLat, pickupLng: ride.pickupLng }, driverId, payload)
    .catch((error) => { console.warn('[geo-check] not recorded', { rideId: ride.id, driverId, kind, error: error instanceof Error ? error.message : String(error) }); })
    .finally(() => { pending.delete(job); });
  pending.add(job);
}
