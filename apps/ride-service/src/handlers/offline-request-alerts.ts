import { prisma } from '@wheleers/db';
import { haversineKm } from '../utils/geo';

/**
 * Requests for offline drivers who said Yes to Always online (Timi, 1 Jan 2027: "group them by area and keep
 * sending them requests"). A ride for now that no online driver has bid on after 30 s goes, as a push, to the
 * offline Yes drivers of that area: "New ride near you · Yaba → Ikeja · ₦4,500. Tap to go online." The tap opens
 * the app and goes online (the auto_online push the app already routes, so app 1.0.9 needs nothing), and the ride
 * is held for them like an operator's Nudge: the moment they are online the card is on their screen.
 *
 * Their area: a fresh spot (online or the rough Nearby ride alerts position, under an hour old) within 5 km of the
 * pickup, or anywhere they have been in the last 14 days (1 km squares) within 3 km of it. Any hour. At most one
 * every 10 minutes per driver. A Go Offline tap stops it, as it stops the wakes.
 *
 * OFFLINE_REQUESTS=off|testers|on (off by default). OFFLINE_REQUESTS_TESTERS=<phones>: who gets them while testers.
 */

export type OfflineRequestsMode = 'off' | 'testers' | 'on';
export type OfflineRequestsConfig = { mode: OfflineRequestsMode; testers: ReadonlySet<string> };

export const ALERT_AFTER_MS = 30_000;
export const ALERT_EVERY_MS = 10 * 60_000;
export const FRESH_SPOT_MS = 60 * 60_000;
export const FRESH_KM = 5;
export const AREA_KM = 3;
export const AREA_DAYS = 14;
const AREA_REFRESH_MS = 30 * 60_000;

const phoneKey = (phone: string) => phone.replace(/\D/g, '').replace(/^0(?=\d{10}$)/, '234');

export function offlineRequestsConfig(env: NodeJS.ProcessEnv = process.env): OfflineRequestsConfig {
  const raw = (env.OFFLINE_REQUESTS ?? 'off').trim().toLowerCase();
  const mode: OfflineRequestsMode = raw === 'on' || raw === 'testers' ? raw : 'off';
  const testers = new Set((env.OFFLINE_REQUESTS_TESTERS ?? '').split(/[,\s]+/).filter(Boolean).map(phoneKey));
  return { mode, testers };
}

export type AlertCandidate = {
  id: string;
  userId: string;
  phone: string | null;
  lat: number | null;
  lng: number | null;
  lastSeenAt: Date | null;
  standbyLat: number | null;
  standbyLng: number | null;
  standbySeenAt: Date | null;
};

/** 1 km squares (0.01°) each Yes driver has been in, online or on Nearby ride alerts. */
export type Areas = Map<string, Array<[number, number]>>;

/** The newest spot under an hour old: the online one or the rough one. */
function freshSpot(d: AlertCandidate, now: number): [number, number] | null {
  const spots: Array<{ at: number; lat: number; lng: number }> = [];
  if (d.lat != null && d.lng != null && d.lastSeenAt) spots.push({ at: d.lastSeenAt.getTime(), lat: d.lat, lng: d.lng });
  if (d.standbyLat != null && d.standbyLng != null && d.standbySeenAt) spots.push({ at: d.standbySeenAt.getTime(), lat: d.standbyLat, lng: d.standbyLng });
  const newest = spots.sort((a, b) => b.at - a.at)[0];
  return newest && now - newest.at <= FRESH_SPOT_MS ? [newest.lat, newest.lng] : null;
}

/** Who gets this pickup's request. Pure, so every rule is tested on its own. */
export function pickDrivers(
  pickup: { lat: number; lng: number },
  candidates: AlertCandidate[],
  areas: Areas,
  lastSent: ReadonlyMap<string, number>,
  config: OfflineRequestsConfig,
  now: number,
): AlertCandidate[] {
  if (config.mode === 'off') return [];
  return candidates.filter((d) => {
    if (config.mode === 'testers' && !(d.phone && config.testers.has(phoneKey(d.phone)))) return false;
    const last = lastSent.get(d.id);
    if (last != null && now - last < ALERT_EVERY_MS) return false;
    const spot = freshSpot(d, now);
    if (spot && haversineKm(pickup.lat, pickup.lng, spot[0], spot[1]) <= FRESH_KM) return true;
    return (areas.get(d.id) ?? []).some(([lat, lng]) => haversineKm(pickup.lat, pickup.lng, lat, lng) <= AREA_KM);
  });
}

/** "12 Herbert Macaulay Way, Yaba, Lagos" → "12 Herbert Macaulay Way". */
function shortPlace(address: string | undefined): string {
  const first = (address ?? '').split(',')[0]!.trim();
  return first.length > 40 ? `${first.slice(0, 39)}…` : first || 'Pickup';
}

export function alertText(event: { pickup: { address?: string }; destination: { address?: string }; riderOfferNgn: number }): { title: string; body: string } {
  const fare = `₦${Math.round(event.riderOfferNgn).toLocaleString('en-NG')}`;
  return { title: 'New ride near you', body: `${shortPlace(event.pickup.address)} → ${shortPlace(event.destination.address)} · ${fare}. Tap to go online.` };
}

async function loadCandidates(): Promise<AlertCandidate[]> {
  const rows = await prisma.driver.findMany({
    where: {
      kycStatus: 'APPROVED', status: 'OFFLINE', autoOnlineAt: { not: null }, autoOnlineOffByDriverAt: null,
      user: { NOT: { privyDid: { startsWith: 'deleted:' } } },
    },
    select: {
      id: true, userId: true, lat: true, lng: true, lastSeenAt: true, standbyLat: true, standbyLng: true, standbySeenAt: true,
      user: { select: { phone: true } },
    },
    take: 5_000,
  });
  return rows.map(({ user, ...d }) => ({ ...d, phone: user?.phone ?? null }));
}

async function loadAreas(): Promise<Areas> {
  const rows = await prisma.$queryRaw<Array<{ driverId: string; lat: number; lng: number }>>`
    SELECT p."driverId", ROUND(p.lat::numeric, 2)::float8 AS lat, ROUND(p.lng::numeric, 2)::float8 AS lng
    FROM "DriverLocationPoint" p
    JOIN "Driver" d ON d.id = p."driverId"
    WHERE d."autoOnlineAt" IS NOT NULL AND d."kycStatus" = 'APPROVED'
      AND p."recordedAt" >= now() - make_interval(days => ${AREA_DAYS}::int)
    GROUP BY 1, 2, 3`;
  const areas: Areas = new Map();
  for (const row of rows) {
    const list = areas.get(row.driverId) ?? [];
    list.push([row.lat, row.lng]);
    areas.set(row.driverId, list);
  }
  return areas;
}

type RequestForAlert = {
  rideId: string;
  pickup: { lat: number; lng: number; address?: string };
  destination: { lat: number; lng: number; address?: string };
  riderOfferNgn: number;
};

export type OfflineRequestAlertsDeps = {
  pushUsers: (params: { userIds: string[]; title: string; body: string; data: Record<string, string>; inApp?: boolean }) => Promise<void>;
  config?: () => OfflineRequestsConfig;
  candidates?: () => Promise<AlertCandidate[]>;
  areas?: () => Promise<Areas>;
  now?: () => number;
  afterMs?: number;
};

export function createOfflineRequestAlerts(deps: OfflineRequestAlertsDeps) {
  const config = deps.config ?? (() => offlineRequestsConfig());
  const now = deps.now ?? Date.now;
  const lastSent = new Map<string, number>();
  let areas: { at: number; value: Areas } | null = null;

  async function currentAreas(): Promise<Areas> {
    if (!areas || now() - areas.at > AREA_REFRESH_MS) areas = { at: now(), value: await (deps.areas ?? loadAreas)() };
    return areas.value;
  }

  /**
   * The push now, for a request still open with no bid. isOnline: drivers the ride service has online (the row's
   * status can lag). hold: the ride is kept for them, sent the moment they go online. Never throws.
   */
  async function send(event: RequestForAlert, isOnline: (driverId: string) => boolean, hold: (driverIds: string[]) => void): Promise<number> {
    try {
      const cfg = config();
      if (cfg.mode === 'off') return 0;
      const [candidates, area] = await Promise.all([(deps.candidates ?? loadCandidates)(), currentAreas()]);
      const at = now();
      const chosen = pickDrivers(event.pickup, candidates.filter((d) => !isOnline(d.id)), area, lastSent, cfg, at);
      if (chosen.length === 0) return 0;
      if (lastSent.size > 20_000) lastSent.clear();
      for (const d of chosen) lastSent.set(d.id, at);
      hold(chosen.map((d) => d.id));
      await deps.pushUsers({
        userIds: chosen.map((d) => d.userId),
        ...alertText(event),
        data: { type: 'auto_online', open: 'driver_home', rideId: event.rideId },
        inApp: false,
      });
      console.log(`[ride-service] offline request alert ${event.rideId}: ${chosen.length} offline drivers`);
      return chosen.length;
    } catch (err) {
      console.warn('[ride-service] offline request alert failed', { rideId: event.rideId, error: (err as any)?.message ?? err });
      return 0;
    }
  }

  /** After 30 s, if still open with no bid: send. Nothing is scheduled while off. */
  function consider(event: RequestForAlert, stillOpen: () => boolean, isOnline: (driverId: string) => boolean, hold: (driverIds: string[]) => void): void {
    if (config().mode === 'off') return;
    const timer = setTimeout(() => {
      if (!stillOpen()) return;
      void send(event, isOnline, hold);
    }, deps.afterMs ?? ALERT_AFTER_MS);
    timer.unref?.();
  }

  return { consider, send };
}
