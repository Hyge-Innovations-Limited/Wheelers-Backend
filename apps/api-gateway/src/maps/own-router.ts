import { prisma } from '@wheleers/db';
import { planRouteWithOwnRouter, type RouteWaypoint } from '@wheleers/config';

/**
 * Our own router (OSRM on our server, scripts/osrm; 127.0.0.1:OSRM_PORT, default 5055) beside the route a price is made
 * from (Timi, 10 Dec 2026: TomTom main, ours the backup, Google out). Prices use ours only when TomTom fails
 * (packages/config routing.ts); its minutes are road speeds, not Lagos traffic.
 *
 * ROUTE_COMPARE=on: every route TomTom (or Google) answers on a route-cache miss is also asked of ours, after the price
 * is made and without holding it up, and both are kept in RouteCompare. `npm run routes:compare` reads them; they are
 * what our own Lagos traffic table is built from, so that one day ours is main and TomTom the backup. Default off.
 */
export const compareOn = (): boolean => process.env.ROUTE_COMPARE?.trim().toLowerCase() === 'on';

export interface OwnRoute { distanceKm: number; durationSeconds: number }

/** Ours for the same trip: distance and minutes. Throws when the router does not answer or finds no road. */
export async function ownRoute(points: RouteWaypoint[]): Promise<OwnRoute> {
  if (points.length < 2) throw new Error('a route needs two points');
  const route = await planRouteWithOwnRouter({ origin: points[0], stops: points.slice(1, -1), destination: points[points.length - 1] });
  return { distanceKm: route.distanceKm, durationSeconds: route.durationSeconds };
}

/** Lagos hour of the week, 0 (Monday 00:00) to 167: what a traffic table is keyed by. */
export function lagosHourOfWeek(at: Date): number {
  const lagos = new Date(at.getTime() + 60 * 60 * 1000); // Lagos is UTC+1, no summer time
  return ((lagos.getUTCDay() + 6) % 7) * 24 + lagos.getUTCHours();
}

/**
 * Ask ours for the trip the price was just made from, and keep both. Never throws, never awaited by the quote.
 * One row per distinct route (the route cache sends repeats nowhere near here). Our own answer is not compared with itself.
 */
export function compareWithOwnRouter(
  params: { origin: RouteWaypoint; stops?: RouteWaypoint[]; destination: RouteWaypoint },
  main: { distanceKm: number; durationSeconds: number; trafficRatio?: number; provider?: 'tomtom' | 'own' },
): Promise<void> {
  if (!compareOn() || main.provider === 'own') return Promise.resolve();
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
        provider: main.provider ?? 'google',
        mainKm: main.distanceKm, mainSeconds: main.durationSeconds, mainTrafficRatio: main.trafficRatio ?? null,
        ownKm: own?.distanceKm ?? null, ownSeconds: own?.durationSeconds ?? null, ownMs: Date.now() - started, ownError: error,
      },
    }))
    .then(() => undefined)
    .catch((error) => console.warn('[routing] comparison not kept', { error: error instanceof Error ? error.message : String(error) }));
}
