import { calculateSuggestedFare, priceReasonOf, trafficFactorOn, type PriceReason, type SuggestedFare } from './pricing';

export type RouteWaypoint = {
  lat: number;
  lng: number;
};

export type RouteBounds = {
  northEast: RouteWaypoint;
  southWest: RouteWaypoint;
};

export type PlannedRouteGeometry = {
  coordinates: RouteWaypoint[];
  bounds: RouteBounds;
};

export type PlannedRouteMetrics = {
  distanceKm: number;
  durationSeconds: number;
  suggestedFareNgn: number;
  minOfferNgn: number;
  ratePerKmNgn: number;
  fareEstimateNgn: number;
  ridePrice: SuggestedFare;
  /** Why the price is up (busy area, rain, rush hour) and by how much; null when nothing notable lifted it. */
  priceReason?: PriceReason | null;
  geometry: PlannedRouteGeometry;
  /**
   * Travel time now ÷ travel time on an empty road, when the traffic factor
   * is on (PRICING_TRAFFIC_FACTOR=on). Absent otherwise.
   */
  trafficRatio?: number;
  /** Who answered: 'tomtom' (main), 'own' (our router, the backup); absent for Google's own answer. */
  provider?: 'tomtom' | 'own';
};

export class RoutePlanningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoutePlanningError';
  }
}

export class GoogleMapsRoutePlanner {
  private readonly normalizedBaseUrl: URL;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
  ) {
    this.normalizedBaseUrl = normalizeGoogleMapsBaseUrl(baseUrl);
  }

  /**
   * The route a price is made from (Timi, 10 Dec 2026: Google refused us; TomTom main, our own router backup, Google
   * out). ROUTING_PROVIDER:
   *   tomtom (default): TomTom (TOMTOM_API_KEY; live traffic) → our router (OSRM on 127.0.0.1) → error. Google is
   *                     never asked.
   *   google:           Google → TomTom when Google fails (the way back, if Google is ever used again).
   */
  async planRoute(params: {
    origin: RouteWaypoint;
    stops?: RouteWaypoint[];
    destination: RouteWaypoint;
  }): Promise<PlannedRouteMetrics> {
    if (routeProvider() === 'tomtom') return planRouteWithoutGoogle(params, (late) => this.onLateRoute(params, late));
    try {
      return await this.planRouteWithGoogle(params);
    } catch (googleError) {
      const key = process.env.TOMTOM_API_KEY?.trim();
      if (!key) throw googleError;
      try {
        const metrics = await planRouteWithTomTom(params, key);
        console.warn('[routing] Google failed; TomTom answered', { error: googleError instanceof Error ? googleError.message.slice(0, 160) : String(googleError) });
        return metrics;
      } catch (tomtomError) {
        console.warn('[routing] Google and TomTom both failed', { tomtom: tomtomError instanceof Error ? tomtomError.message.slice(0, 160) : String(tomtomError) });
        throw googleError;
      }
    }
  }

  /**
   * TomTom answered after the quote had gone out on our own router's route: a planner that remembers routes keeps this
   * one, so the next quote for the trip (edit, confirm) is TomTom's. Nothing here.
   */
  protected onLateRoute(_params: { origin: RouteWaypoint; stops?: RouteWaypoint[]; destination: RouteWaypoint }, _late: PlannedRouteMetrics): void {}

  private async planRouteWithGoogle(params: {
    origin: RouteWaypoint;
    stops?: RouteWaypoint[];
    destination: RouteWaypoint;
  }): Promise<PlannedRouteMetrics> {
    const traffic = trafficFactorOn();
    const response = await fetch(
      new URL('directions/v2:computeRoutes', this.normalizedBaseUrl),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': this.apiKey,
          // With the traffic factor on, Google is asked for the time now AND
          // the time on an empty road; their ratio is what moves the price.
          'x-goog-fieldmask': traffic
            ? 'routes.distanceMeters,routes.duration,routes.staticDuration,routes.polyline.encodedPolyline,routes.viewport'
            : 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline,routes.viewport',
        },
        body: JSON.stringify({
          origin: buildWaypoint(params.origin),
          destination: buildWaypoint(params.destination),
          ...(params.stops?.length
            ? { intermediates: params.stops.map((stop) => buildWaypoint(stop)) }
            : {}),
          travelMode: 'DRIVE',
          routingPreference: traffic ? 'TRAFFIC_AWARE' : 'TRAFFIC_UNAWARE',
          computeAlternativeRoutes: false,
          languageCode: 'en-US',
          units: 'METRIC',
          polylineQuality: 'OVERVIEW',
          polylineEncoding: 'ENCODED_POLYLINE',
        }),
      },
    );

    const contentType = response.headers.get('content-type') ?? '';
    const payload = contentType.includes('application/json')
      ? await response.json()
      : await response.text();

    if (!response.ok) {
      const detail =
        typeof payload === 'string'
          ? payload
          : safeSerializeErrorPayload(payload);
      throw new RoutePlanningError(
        `Google Maps route request failed with status ${response.status}${
          detail ? `: ${detail}` : ''
        }`,
      );
    }

    const route = extractPrimaryRoute(payload);
    const distanceKm = round3(route.distanceMeters / 1000);
    const durationSeconds = Math.max(0, Math.round(route.durationSeconds));
    const trafficRatio = traffic ? trafficRatioOf(payload, route.durationSeconds) : undefined;
    const priceFactors = { trafficRatio, durationSeconds, origin: params.origin, destination: params.destination };
    const ridePrice = calculateSuggestedFare(distanceKm, priceFactors);

    return {
      distanceKm,
      durationSeconds,
      suggestedFareNgn: ridePrice.suggestedFareNgn,
      minOfferNgn: ridePrice.minOfferNgn,
      ratePerKmNgn: ridePrice.ratePerKmNgn,
      fareEstimateNgn: ridePrice.suggestedFareNgn,
      ridePrice,
      priceReason: priceReasonOf(distanceKm, priceFactors, ridePrice),
      geometry: {
        coordinates: route.coordinates,
        bounds: route.bounds,
      },
      ...(trafficRatio !== undefined ? { trafficRatio } : {}),
    };
  }
}

/** Which company a price's route comes from: TomTom unless ROUTING_PROVIDER=google. */
export function routeProvider(): 'tomtom' | 'google' {
  return process.env.ROUTING_PROVIDER?.trim().toLowerCase() === 'google' ? 'google' : 'tomtom';
}

/**
 * How long a quote waits for TomTom before it is priced on our own router instead. Measured from Lagos on 10 Dec 2026:
 * TomTom took 0.2 to 4 s a route (longer trips slower). A late answer is not lost: `onLate` gets it.
 */
const TOMTOM_WAIT_MS = 3_000;

/** TomTom (waited for up to 3 s), then our own router; the error says why both failed. */
async function planRouteWithoutGoogle(
  params: { origin: RouteWaypoint; stops?: RouteWaypoint[]; destination: RouteWaypoint },
  onLate?: (late: PlannedRouteMetrics) => void,
): Promise<PlannedRouteMetrics> {
  const key = process.env.TOMTOM_API_KEY?.trim();
  let tomtomFailure = 'no TOMTOM_API_KEY';
  if (key) {
    const asked = planRouteWithTomTom(params, key);
    let waited: ReturnType<typeof setTimeout> | undefined;
    const LATE = Symbol('late');
    const first = await Promise.race([
      asked.then((metrics) => ({ metrics }), (error: unknown) => ({ error })),
      new Promise<typeof LATE>((resolve) => { waited = setTimeout(() => resolve(LATE), TOMTOM_WAIT_MS); }),
    ]);
    clearTimeout(waited);
    if (first === LATE) {
      tomtomFailure = `no answer within ${TOMTOM_WAIT_MS / 1000} s`;
      if (onLate) asked.then((late) => { try { onLate(late); } catch { /* never in the way */ } }, () => undefined);
    } else if ('metrics' in first) {
      return first.metrics;
    } else {
      tomtomFailure = first.error instanceof Error ? first.error.message : String(first.error);
    }
  }
  try {
    const metrics = await planRouteWithOwnRouter(params);
    console.warn('[routing] TomTom did not answer; our own router did', { tomtom: tomtomFailure.slice(0, 160) });
    return metrics;
  } catch (error) {
    const own = error instanceof Error ? error.message : String(error);
    throw new RoutePlanningError(`No route: TomTom (${tomtomFailure.slice(0, 120)}) and our own router (${own.slice(0, 120)}) both failed`);
  }
}

const OWN_ROUTER_TIME_LIMIT_MS = 3_000;
const ownRouterUrl = () => (process.env.OSRM_URL || `http://127.0.0.1:${process.env.OSRM_PORT || '5055'}`).replace(/\/+$/, '');

/**
 * Our own router (OSRM on our server, scripts/osrm): distance and the line, priced like any other route. Its minutes are
 * road speeds without Lagos traffic, so it is the backup, never the first answer, until our traffic table exists.
 */
export async function planRouteWithOwnRouter(params: { origin: RouteWaypoint; stops?: RouteWaypoint[]; destination: RouteWaypoint }): Promise<PlannedRouteMetrics> {
  const path = [params.origin, ...(params.stops ?? []), params.destination].map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
  let response: Response;
  try {
    response = await fetch(`${ownRouterUrl()}/route/v1/driving/${path}?overview=simplified&geometries=polyline&alternatives=false&steps=false`, {
      signal: AbortSignal.timeout(OWN_ROUTER_TIME_LIMIT_MS),
    });
  } catch {
    throw new RoutePlanningError('our own router: no answer');
  }
  const body = (await response.json().catch(() => null)) as { code?: string; routes?: Array<{ distance?: number; duration?: number; geometry?: string }> } | null;
  const route = body?.routes?.[0];
  if (!response.ok || body?.code !== 'Ok' || typeof route?.distance !== 'number' || typeof route?.duration !== 'number' || route.distance <= 0) {
    throw new RoutePlanningError(`our own router answered ${response.status} ${body?.code ?? ''}`.trim());
  }
  let coordinates = typeof route.geometry === 'string' && route.geometry ? decodePolyline(route.geometry) : [];
  if (coordinates.length < 2) coordinates = [params.origin, params.destination];
  const distanceKm = round3(route.distance / 1000);
  const durationSeconds = Math.max(0, Math.round(route.duration));
  const priceFactors = { durationSeconds, origin: params.origin, destination: params.destination };
  const ridePrice = calculateSuggestedFare(distanceKm, priceFactors);
  return {
    distanceKm,
    durationSeconds,
    suggestedFareNgn: ridePrice.suggestedFareNgn,
    minOfferNgn: ridePrice.minOfferNgn,
    ratePerKmNgn: ridePrice.ratePerKmNgn,
    fareEstimateNgn: ridePrice.suggestedFareNgn,
    ridePrice,
    priceReason: priceReasonOf(distanceKm, priceFactors, ridePrice),
    geometry: { coordinates, bounds: computeBounds(coordinates) },
    provider: 'own',
  };
}

const TOMTOM_TIME_LIMIT_MS = 6_000;

/**
 * TomTom's minutes read like Google's (Timi, 10 Dec 2026: prices fell after TomTom took over from Google, which
 * refuses us). Measured on the server the same day: 120 trips Google priced, asked of TomTom at the same weekday and
 * hour, priced with the live settings: TomTom's distance the same (1.00), its minutes 10 to 13% shorter, so the middle
 * trip came out 4% cheaper and 35 of 120 more than 10% cheaper. With these factors: the middle trip 0%, 101 of 120
 * within 10% (from 80), 12 more than 10% cheaper (from 35), 7 more than 10% dearer (from 5). By part of the Lagos day.
 * On with TOMTOM_MINUTES_FIX=on; off, TomTom's minutes as they come.
 */
export const TOMTOM_MINUTES_FIX: Readonly<Record<'morning' | 'afternoon' | 'evening' | 'night', number>> = {
  morning: 1.15, // 05:00 to 12:00
  afternoon: 1.15, // 12:00 to 16:00
  evening: 1.11, // 16:00 to 21:00
  night: 1.13, // 21:00 to 05:00
};

/** The factor on TomTom's minutes now (1 when the fix is off). Lagos is UTC+1 all year. */
export function tomtomMinutesFactor(at: Date = new Date()): number {
  if (process.env.TOMTOM_MINUTES_FIX?.trim().toLowerCase() !== 'on') return 1;
  const h = (at.getUTCHours() + 1) % 24;
  const part = h >= 5 && h < 12 ? 'morning' : h >= 12 && h < 16 ? 'afternoon' : h >= 16 && h < 21 ? 'evening' : 'night';
  return TOMTOM_MINUTES_FIX[part];
}
/** The line on the map: TomTom gives every bend; a few hundred points draw the same line. */
const MAX_LINE_POINTS = 300;

/** TomTom's route (Routing API, live traffic), priced exactly as Google's would be. */
export async function planRouteWithTomTom(
  params: { origin: RouteWaypoint; stops?: RouteWaypoint[]; destination: RouteWaypoint },
  apiKey: string,
): Promise<PlannedRouteMetrics> {
  const traffic = trafficFactorOn();
  const path = [params.origin, ...(params.stops ?? []), params.destination].map((p) => `${p.lat},${p.lng}`).join(':');
  const url = new URL(`https://api.tomtom.com/routing/1/calculateRoute/${path}/json`);
  url.searchParams.set('key', apiKey);
  url.searchParams.set('travelMode', 'car');
  url.searchParams.set('traffic', traffic ? 'true' : 'false');
  // The line as Google's encoding (precision 5): 2 KB instead of 16 KB for a 20 km trip.
  url.searchParams.set('routeRepresentation', 'encodedPolyline');
  if (traffic) url.searchParams.set('computeTravelTimeFor', 'all');
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(TOMTOM_TIME_LIMIT_MS) });
  } catch {
    throw new RoutePlanningError('TomTom route: no answer');
  }
  const body = (await response.json().catch(() => null)) as {
    routes?: Array<{
      summary?: { lengthInMeters?: number; travelTimeInSeconds?: number; noTrafficTravelTimeInSeconds?: number };
      legs?: Array<{ points?: Array<{ latitude?: number; longitude?: number }>; encodedPolyline?: string; encodedPolylinePrecision?: number }>;
    }>;
  } | null;
  const route = body?.routes?.[0];
  const meters = route?.summary?.lengthInMeters;
  const seconds = route?.summary?.travelTimeInSeconds;
  if (!response.ok || typeof meters !== 'number' || typeof seconds !== 'number' || meters <= 0) {
    throw new RoutePlanningError(`TomTom route request failed with status ${response.status}`);
  }
  const all = (route?.legs ?? []).flatMap((leg) => {
    if (typeof leg.encodedPolyline === 'string' && leg.encodedPolyline && (leg.encodedPolylinePrecision ?? 5) === 5) return decodePolyline(leg.encodedPolyline);
    return (leg.points ?? [])
      .filter((p): p is { latitude: number; longitude: number } => typeof p.latitude === 'number' && typeof p.longitude === 'number')
      .map((p) => ({ lat: p.latitude, lng: p.longitude }));
  });
  const step = Math.max(1, Math.ceil(all.length / MAX_LINE_POINTS));
  const coordinates = all.filter((_, i) => i % step === 0 || i === all.length - 1);
  if (coordinates.length < 2) coordinates.splice(0, coordinates.length, params.origin, params.destination);

  const distanceKm = round3(meters / 1000);
  const empty = route?.summary?.noTrafficTravelTimeInSeconds;
  // The traffic ratio from TomTom's own two times; the minutes priced read like Google's (TOMTOM_MINUTES_FIX).
  const trafficRatio = traffic && typeof empty === 'number' && empty > 0 && seconds > 0
    ? Math.max(1, Math.round((seconds / empty) * 100) / 100)
    : undefined;
  const durationSeconds = Math.max(0, Math.round(seconds * tomtomMinutesFactor()));
  const priceFactors = { trafficRatio, durationSeconds, origin: params.origin, destination: params.destination };
  const ridePrice = calculateSuggestedFare(distanceKm, priceFactors);
  return {
    distanceKm,
    durationSeconds,
    suggestedFareNgn: ridePrice.suggestedFareNgn,
    minOfferNgn: ridePrice.minOfferNgn,
    ratePerKmNgn: ridePrice.ratePerKmNgn,
    fareEstimateNgn: ridePrice.suggestedFareNgn,
    ridePrice,
    priceReason: priceReasonOf(distanceKm, priceFactors, ridePrice),
    geometry: { coordinates, bounds: computeBounds(coordinates) },
    ...(trafficRatio !== undefined ? { trafficRatio } : {}),
    provider: 'tomtom',
  };
}

/** Time now ÷ time on an empty road for the first route, or undefined when Google did not say. */
function trafficRatioOf(payload: unknown, durationSeconds: number): number | undefined {
  const first = (payload as { routes?: Array<{ staticDuration?: unknown }> } | null)?.routes?.[0];
  const raw = typeof first?.staticDuration === 'string' ? Number.parseFloat(first.staticDuration) : NaN;
  if (!Number.isFinite(raw) || raw <= 0 || !(durationSeconds > 0)) return undefined;
  return Math.max(1, Math.round((durationSeconds / raw) * 100) / 100);
}

function normalizeGoogleMapsBaseUrl(baseUrl: string): URL {
  const url = new URL(baseUrl);
  if (!url.pathname.endsWith('/')) {
    url.pathname = `${url.pathname}/`;
  }
  return url;
}

function buildWaypoint(point: RouteWaypoint): {
  location: {
    latLng: {
      latitude: number;
      longitude: number;
    };
  };
} {
  return {
    location: {
      latLng: {
        latitude: point.lat,
        longitude: point.lng,
      },
    },
  };
}

export function estimateRideFareNgn(
  ridePrice: SuggestedFare,
): number {
  return ridePrice.suggestedFareNgn;
}

function extractPrimaryRoute(payload: unknown): {
  distanceMeters: number;
  durationSeconds: number;
  coordinates: RouteWaypoint[];
  bounds: RouteBounds;
} {
  if (!payload || typeof payload !== 'object') {
    throw new RoutePlanningError('Google Maps returned an invalid response body');
  }

  const routes = (payload as { routes?: unknown }).routes;
  if (!Array.isArray(routes) || routes.length === 0) {
    throw new RoutePlanningError('Google Maps returned no routes');
  }

  const primaryRoute = routes[0];
  if (!primaryRoute || typeof primaryRoute !== 'object') {
    throw new RoutePlanningError('Google Maps returned an invalid route');
  }

  const distanceMeters = (primaryRoute as { distanceMeters?: unknown }).distanceMeters;
  if (typeof distanceMeters !== 'number' || !Number.isFinite(distanceMeters)) {
    throw new RoutePlanningError('Google Maps response is missing route distance');
  }

  const durationSeconds = parseDurationSeconds(
    (primaryRoute as { duration?: unknown }).duration,
  );

  const encodedPolyline = extractEncodedPolyline(primaryRoute);
  const coordinates = decodePolyline(encodedPolyline);
  const bounds =
    parseViewport((primaryRoute as { viewport?: unknown }).viewport) ??
    computeBounds(coordinates);

  return {
    distanceMeters,
    durationSeconds,
    coordinates,
    bounds,
  };
}

function parseDurationSeconds(value: unknown): number {
  if (typeof value !== 'string') {
    throw new RoutePlanningError('Google Maps response is missing route duration');
  }

  const match = /^(-?\d+(?:\.\d+)?)s$/.exec(value.trim());
  if (!match) {
    throw new RoutePlanningError('Google Maps returned an invalid route duration');
  }

  const parsed = Number(match[1]);
  if (!Number.isFinite(parsed)) {
    throw new RoutePlanningError('Google Maps returned an invalid route duration');
  }

  return parsed;
}

function extractEncodedPolyline(route: object): string {
  const polyline = (route as { polyline?: unknown }).polyline;
  if (!polyline || typeof polyline !== 'object') {
    throw new RoutePlanningError('Google Maps response is missing route polyline');
  }

  const encodedPolyline = (polyline as { encodedPolyline?: unknown }).encodedPolyline;
  if (typeof encodedPolyline !== 'string' || encodedPolyline.length === 0) {
    throw new RoutePlanningError('Google Maps returned an invalid route polyline');
  }

  return encodedPolyline;
}

function parseViewport(value: unknown): RouteBounds | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const low = parseGoogleLatLng((value as { low?: unknown }).low);
  const high = parseGoogleLatLng((value as { high?: unknown }).high);
  if (!low || !high) {
    return null;
  }

  return {
    southWest: low,
    northEast: high,
  };
}

function parseGoogleLatLng(value: unknown): RouteWaypoint | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const latitude = (value as { latitude?: unknown }).latitude;
  const longitude = (value as { longitude?: unknown }).longitude;
  if (
    typeof latitude !== 'number' ||
    !Number.isFinite(latitude) ||
    typeof longitude !== 'number' ||
    !Number.isFinite(longitude)
  ) {
    return null;
  }

  return {
    lat: latitude,
    lng: longitude,
  };
}

function computeBounds(coordinates: RouteWaypoint[]): RouteBounds {
  let minLat = coordinates[0]?.lat ?? 0;
  let maxLat = minLat;
  let minLng = coordinates[0]?.lng ?? 0;
  let maxLng = minLng;

  coordinates.forEach((coordinate) => {
    minLat = Math.min(minLat, coordinate.lat);
    maxLat = Math.max(maxLat, coordinate.lat);
    minLng = Math.min(minLng, coordinate.lng);
    maxLng = Math.max(maxLng, coordinate.lng);
  });

  return {
    southWest: {
      lat: minLat,
      lng: minLng,
    },
    northEast: {
      lat: maxLat,
      lng: maxLng,
    },
  };
}

function decodePolyline(encoded: string): RouteWaypoint[] {
  const coordinates: RouteWaypoint[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    const latitudeDelta = decodePolylineValue(encoded, index);
    lat += latitudeDelta.value;
    index = latitudeDelta.nextIndex;

    const longitudeDelta = decodePolylineValue(encoded, index);
    lng += longitudeDelta.value;
    index = longitudeDelta.nextIndex;

    coordinates.push({
      lat: lat / 1e5,
      lng: lng / 1e5,
    });
  }

  if (coordinates.length < 2) {
    throw new RoutePlanningError('Google Maps returned too few polyline coordinates');
  }

  return coordinates;
}

function decodePolylineValue(
  encoded: string,
  startIndex: number,
): { value: number; nextIndex: number } {
  let result = 0;
  let shift = 0;
  let index = startIndex;

  while (index < encoded.length) {
    const byte = encoded.charCodeAt(index) - 63;
    index += 1;
    result |= (byte & 0x1f) << shift;
    shift += 5;

    if (byte < 0x20) {
      const value = result & 1 ? ~(result >> 1) : result >> 1;
      return { value, nextIndex: index };
    }
  }

  throw new RoutePlanningError('Google Maps returned an invalid encoded polyline');
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function safeSerializeErrorPayload(payload: unknown): string {
  try {
    return JSON.stringify(payload);
  } catch {
    return '';
  }
}
