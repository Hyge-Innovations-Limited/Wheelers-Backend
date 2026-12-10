import { prisma } from '@wheleers/db';
import type { RouteWaypoint } from '@wheleers/config';

/**
 * Our own router (Timi, 10 Dec 2026: our infra, not Google Maps): OSRM on our server with the Lagos road map
 * (scripts/osrm/build.sh, scripts/osrm/start.sh; 127.0.0.1:OSRM_PORT, default 5055). Not yet used for prices.
 *
 * ROUTING_PROVIDER=shadow: every route Google is asked for (a cache miss in maps/cached-route-planner.ts) is also asked
 * of ours, after Google has answered and without holding the quote up, and both answers are kept in RouteCompare.
 * `npm run routes:compare` reads them. Prices only move to ours once these numbers say they can (minutes especially:
 * our router's minutes are road speeds, not Lagos traffic). Default: google, ours is never asked.
 */
export type RoutingMode = 'google' | 'shadow';

export const routingMode = (): RoutingMode => (process.env.ROUTING_PROVIDER?.trim().toLowerCase() === 'shadow' ? 'shadow' : 'google');

const routerUrl = () => (process.env.OSRM_URL || `http://127.0.0.1:${process.env.OSRM_PORT || '5055'}`).replace(/\/+$/, '');
const TIME_LIMIT_MS = 2_000;

export interface OwnRoute { distanceKm: number; durationSeconds: number }

/** Ours for the same trip: distance and minutes. Throws when the router does not answer or finds no road. */
export async function ownRoute(points: RouteWaypoint[]): Promise<OwnRoute> {
  const path = points.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
  const response = await fetch(`${routerUrl()}/route/v1/driving/${path}?overview=false&alternatives=false&steps=false`, {
    signal: AbortSignal.timeout(TIME_LIMIT_MS),
  });
  const body = (await response.json().catch(() => null)) as { code?: string; routes?: Array<{ distance?: number; duration?: number }> } | null;
  const route = body?.routes?.[0];
  if (!response.ok || body?.code !== 'Ok' || typeof route?.distance !== 'number' || typeof route?.duration !== 'number') {
    throw new Error(`router answered ${response.status} ${body?.code ?? ''}`.trim());
  }
  return { distanceKm: Math.round(route.distance) / 1000, durationSeconds: Math.round(route.duration) };
}

/** Lagos hour of the week, 0 (Monday 00:00) to 167: what a traffic table is keyed by later. */
export function lagosHourOfWeek(at: Date): number {
  const lagos = new Date(at.getTime() + 60 * 60 * 1000); // Lagos is UTC+1, no summer time
  return ((lagos.getUTCDay() + 6) % 7) * 24 + lagos.getUTCHours();
}

/**
 * Shadow: ask ours for the trip Google just answered, and keep both. Never throws, never awaited by the quote.
 * One row per distinct route asked of Google (the route cache sends repeats nowhere near here).
 */
export function compareWithOwnRouter(
  params: { origin: RouteWaypoint; stops?: RouteWaypoint[]; destination: RouteWaypoint },
  google: { distanceKm: number; durationSeconds: number; trafficRatio?: number },
): Promise<void> {
  if (routingMode() !== 'shadow') return Promise.resolve();
  const at = new Date();
  const started = Date.now();
  return ownRoute([params.origin, ...(params.stops ?? []), params.destination])
    .then((own) => ({ own, error: null as string | null }))
    .catch((error) => ({ own: null, error: (error instanceof Error ? error.message : String(error)).slice(0, 200) }))
    .then(({ own, error }) => prisma.routeCompare.create({
      data: {
        createdAt: at,
        hourOfWeek: lagosHourOfWeek(at),
        originLat: params.origin.lat, originLng: params.origin.lng,
        destLat: params.destination.lat, destLng: params.destination.lng,
        stops: params.stops?.length ?? 0,
        googleKm: google.distanceKm, googleSeconds: google.durationSeconds, googleTrafficRatio: google.trafficRatio ?? null,
        ownKm: own?.distanceKm ?? null, ownSeconds: own?.durationSeconds ?? null, ownMs: Date.now() - started, ownError: error,
      },
    }))
    .then(() => undefined)
    .catch((error) => console.warn('[routing] shadow comparison not kept', { error: error instanceof Error ? error.message : String(error) }));
}
