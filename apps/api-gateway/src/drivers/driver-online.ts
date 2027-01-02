import { driverClient, pinnedPosition, prisma } from '@wheleers/db';
import { DriverOfflineEvent, DriverOnlineEvent } from '@wheleers/kafka-schemas';
import type { DriverEvent } from '@wheleers/kafka-schemas';
import { assertDriverApproved } from '../rides/driver-kyc-gate';
import { noteGroupTripDriver } from '../rides/group-trip';
import { noteFaceCheckDriver } from '../face/face-check';
import type { RedisClient } from '../redis/client';
import { noteDriverThere } from './auto-pause';
import { autoOnlineMode } from './auto-online-mode';

/**
 * Going online and offline, shared by the driver socket (`driver:online` /
 * `driver:offline`) and the HTTP routes (`POST /drivers/me/online` / `offline`).
 * They must run the same approved/papers gate, publish the same Kafka events
 * and record the same off-by-driver state (Timi, 1 Jan 2027: if a driver taps
 * Go Offline, leave them offline until they tap Go Online themselves; an
 * accidental offline is still wake-able). Since 2 Jan 2027 a Go Online tap is
 * the Yes to Always online, and a Yes driver's Go Offline lasts GO_OFFLINE_HOURS.
 */

export type DriverOnlineSource = 'manual' | 'auto';

export type DriverEventPublisher = {
  publishDriverEvent(event: DriverEvent): Promise<void>;
};

export type DriverOnlineProfile = {
  vehiclePlate?: string | null;
  vehicleModel?: string | null;
  autoOnlineOffByDriverAt?: Date | null;
  autoOnlinePausedUntil?: Date | null;
};

export class DriverOnlineError extends Error {
  readonly code: 'OFF_BY_DRIVER' | 'PAUSED';

  constructor(code: 'OFF_BY_DRIVER' | 'PAUSED', message: string) {
    super(message);
    this.name = 'DriverOnlineError';
    this.code = code;
  }
}

export type DriverOfflineReason = 'manual' | 'app_closed' | 'inactivity' | 'admin';

/** Only the reasons the app sends; anything else is a manual tap, as the socket has always read it. */
export function normalizeDriverOfflineReason(value: unknown): DriverOfflineReason {
  return value === 'app_closed' || value === 'inactivity' || value === 'admin' ? value : 'manual';
}

export const ONLINE_DEDUPE_SECONDS = 10;

export function onlineDedupeKey(driverId: string): string {
  return `driver:online:published:${driverId}`;
}

const CLAIM_ONLINE_SCRIPT = `
local current = redis.call('get', KEYS[1])
if not current then
  redis.call('set', KEYS[1], ARGV[1], 'EX', ARGV[2])
  return 1
end
if current == ARGV[1] then return 0 end
if current == 'auto' and ARGV[1] == 'manual' then
  redis.call('set', KEYS[1], 'manual', 'EX', ARGV[2])
  return 1
end
return 0
`;

/**
 * HTTP only (dedupe: true): two background wakes racing each other should publish one DRIVER_ONLINE, not
 * two. The socket never dedupes: every reconnect re-announces online, and that is what makes ride-service
 * re-send the requests missed while the socket was down (ride-service onDriverOnline).
 * The key is in Redis (shared by every gateway process) and lasts ten
 * seconds. A manual tap is never swallowed by an earlier automatic one, but
 * a repeated tap of the same kind is a duplicate. The check-and-set is one
 * atomic script so two racing requests cannot both claim it.
 */
async function claimOnlinePublish(
  redis: RedisClient | undefined,
  driverId: string,
  source: DriverOnlineSource,
): Promise<boolean> {
  if (!redis) return true;
  const key = onlineDedupeKey(driverId);
  try {
    const store = redis as RedisClient & { send?: (...args: string[]) => Promise<unknown> };
    if (typeof store.send === 'function') {
      const claimed = await store.send('EVAL', CLAIM_ONLINE_SCRIPT, '1', key, source, String(ONLINE_DEDUPE_SECONDS)).catch(() => null);
      if (claimed === 1 || claimed === '1') return true;
      if (claimed === 0 || claimed === '0') return false;
    }
    // A narrow test fake with no EVAL: same rule, without the atomicity Redis gives.
    const existing = (await redis.get(key)) ?? null;
    if (existing === source) return false;
    if (existing !== null && !(source === 'manual' && existing === 'auto')) return false;
    if (existing === 'auto' && source === 'manual') {
      await redis.set(key, 'manual', ONLINE_DEDUPE_SECONDS);
      return true;
    }
    if (await redis.setIfNotExists(key, source, ONLINE_DEDUPE_SECONDS)) return true;
    const after = (await redis.get(key)) ?? null;
    if (after === 'auto' && source === 'manual') {
      await redis.set(key, 'manual', ONLINE_DEDUPE_SECONDS);
      return true;
    }
    return false;
  } catch {
    // Redis down never stops a driver going online.
    return true;
  }
}

export async function clearOnlineDedupe(redis: RedisClient | undefined, driverId: string): Promise<void> {
  if (!redis) return;
  try {
    await redis.del(onlineDedupeKey(driverId));
  } catch {
    /* at worst the next online is deduped for ten seconds */
  }
}

/**
 * Record the driver's own Go Offline: the first timestamp of this spell is kept. Not for a driver who said Yes to
 * Always online: they are paused for GO_OFFLINE_HOURS instead (pauseAfterGoOffline). Null for them.
 */
export async function markDriverOffByDriver(driverId: string, now = new Date()): Promise<Date | null> {
  const [row] = await prisma.$queryRaw<Array<{ autoOnlineOffByDriverAt: Date | null }>>`
    UPDATE "Driver"
    SET "autoOnlineOffByDriverAt" = COALESCE("autoOnlineOffByDriverAt", ${now})
    WHERE "id" = ${driverId} AND "autoOnlineAt" IS NULL
    RETURNING "autoOnlineOffByDriverAt"`;
  return row?.autoOnlineOffByDriverAt ?? null;
}

/**
 * Hours a Go Offline tap lasts for a driver who said Yes (Timi, 2 Jan 2027: "we bring them back ourselves after
 * 3 hrs"). GO_OFFLINE_HOURS, 0.25 to 24, default 3.
 */
export function goOfflineHours(): number {
  const raw = Number((process.env.GO_OFFLINE_HOURS ?? '').trim());
  return Number.isFinite(raw) && raw >= 0.25 && raw <= 24 ? raw : 3;
}

/**
 * A Yes driver's Go Offline: paused for goOfflineHours(), then the wake job and the heartbeat bring them back. A
 * longer pause already set (auto-pause) is kept. Null when they did not say Yes (markDriverOffByDriver instead).
 */
export async function pauseAfterGoOffline(driverId: string, now = new Date()): Promise<Date | null> {
  const until = new Date(now.getTime() + goOfflineHours() * 3600_000);
  const [row] = await prisma.$queryRaw<Array<{ autoOnlinePausedUntil: Date | null }>>`
    UPDATE "Driver"
    SET "autoOnlinePausedUntil" = GREATEST(COALESCE("autoOnlinePausedUntil", ${until}), ${until})
    WHERE "id" = ${driverId} AND "autoOnlineAt" IS NOT NULL
    RETURNING "autoOnlinePausedUntil"`;
  return row?.autoOnlinePausedUntil ?? null;
}

/** GO_ONLINE_IS_YES=off stops a Go Online tap from counting as Yes to Always online (on by default). */
export function goOnlineIsYes(): boolean {
  return (process.env.GO_ONLINE_IS_YES ?? 'on').trim().toLowerCase() !== 'off';
}

/** Shift ends the server made for silence (the phone went quiet), not the driver's tap or an admin's. */
const SILENCE_REASONS = new Set(['inactivity', 'stale']);
/** One try a minute per driver: a phone the server will not take (paused, papers) pings every 30 s. */
const REVIVE_EVERY_MS = 60_000;
const lastRevive = new Map<string, number>();

/** HEARTBEAT_REVIVE=off stops the revival of drivers who did not say Yes (Yes drivers follow AUTO_ONLINE). */
export function heartbeatReviveOn(): boolean {
  return (process.env.HEARTBEAT_REVIVE ?? 'on').trim().toLowerCase() !== 'off';
}

/**
 * A heartbeat from a phone the server took offline. The app sends its position only while it shows the driver
 * online (it stops on Go Offline, sign-out, or a refusal), so the phone still thinks he is online: he goes back
 * online (source auto, so the pause and a Go Offline tap still hold).
 *  - Said Yes to Always online, AUTO_ONLINE=on (Timi, 1 Jan 2027, option C).
 *  - Anyone else whose last shift the server ended for silence, HEARTBEAT_REVIVE not off (Timi, 2 Jan 2027: Akolade's
 *    old app sent an online position every few minutes for days while the server had him offline). Never after an
 *    admin took him off or his own Go Offline.
 * True when it put them online.
 */
export async function reviveFromHeartbeat(input: {
  userId: string;
  driverId: string;
  lat: number;
  lng: number;
  redis?: RedisClient;
  publisher?: DriverEventPublisher;
  now?: number;
}): Promise<boolean> {
  if (!input.publisher) return false;
  const now = input.now ?? Date.now();
  if (now - (lastRevive.get(input.driverId) ?? 0) < REVIVE_EVERY_MS) return false;
  if (lastRevive.size > 50_000) lastRevive.clear();
  lastRevive.set(input.driverId, now);
  const row = await prisma.driver.findUnique({
    where: { id: input.driverId },
    select: {
      status: true, kycStatus: true, autoOnlineAt: true, autoOnlineOffByDriverAt: true, autoOnlinePausedUntil: true, vehiclePlate: true, vehicleModel: true,
      shifts: { orderBy: { startedAt: 'desc' }, take: 1, select: { endReason: true } },
    },
  });
  if (!row || row.status !== 'OFFLINE' || row.kycStatus !== 'APPROVED') return false;
  const alwaysOnline = Boolean(row.autoOnlineAt) && autoOnlineMode() === 'on';
  const droppedForSilence = heartbeatReviveOn() && SILENCE_REASONS.has(row.shifts[0]?.endReason ?? '');
  if (!alwaysOnline && !droppedForSilence) return false;
  try {
    await driverGoOnline({
      userId: input.userId, driverId: input.driverId, lat: input.lat, lng: input.lng, source: 'auto', dedupe: true,
      profile: row, redis: input.redis, publisher: input.publisher,
    });
    console.info(alwaysOnline ? '[driver] back online from a heartbeat (Always online)' : '[driver] back online from a heartbeat (app still online)', { driverId: input.driverId });
    return true;
  } catch {
    // Paused, tapped off, papers missing, or the publish failed: the next heartbeat tries again.
    return false;
  }
}

export interface DriverOnlineInput {
  userId: string;
  /** The signed-in driver's row id. Socket auth has it; HTTP reads it from the token's Driver. */
  driverId?: string | null;
  lat?: number;
  lng?: number;
  source: DriverOnlineSource;
  /** Socket payload may send the car; HTTP uses the profile (does not pass these). */
  vehiclePlate?: string;
  vehicleModel?: string;
  groupTrips?: boolean;
  faceChecks?: boolean;
  /** Skip a repeat within 10 s (HTTP). The socket leaves it off: each reconnect must publish. */
  dedupe?: boolean;
  /** Loaded Driver row when the caller has one (HTTP, for source auto's blocks). */
  profile?: DriverOnlineProfile | null;
  redis?: RedisClient;
  publisher: DriverEventPublisher;
  timestamp?: string;
  now?: Date;
}

export interface DriverOnlineResult {
  driverId: string;
  event: DriverOnlineEvent;
  published: boolean;
}

export async function driverGoOnline(input: DriverOnlineInput): Promise<DriverOnlineResult> {
  const now = input.now ?? new Date();
  const timestamp = input.timestamp ?? now.toISOString();

  // Not approved (KYC not done, in review or rejected), or required papers missing: never on shift.
  // The same errors (KYC_REQUIRED / PAPERS_REQUIRED) go back to the socket; HTTP maps them to 403 NOT_APPROVED.
  await assertDriverApproved(input.userId);

  const driverId = input.driverId;
  if (!driverId) {
    throw new Error('No driver profile found for this account.');
  }

  let profile = input.profile;
  const needsProfile = profile === undefined && (
    input.source === 'auto' ||
    !(input.vehiclePlate && input.vehicleModel)
  );
  if (needsProfile) {
    profile = await driverClient.findByUserId(input.userId).catch(() => null);
  }

  const lat = input.lat;
  const lng = input.lng;
  if (typeof lat !== 'number' || !Number.isFinite(lat)) {
    throw new Error('Missing required field: lat');
  }
  if (typeof lng !== 'number' || !Number.isFinite(lng)) {
    throw new Error('Missing required field: lng');
  }

  if (input.source === 'auto') {
    if (profile?.autoOnlineOffByDriverAt) {
      throw new DriverOnlineError('OFF_BY_DRIVER', 'You turned off Always online. Tap Go online to come back online.');
    }
    const pausedUntil = profile?.autoOnlinePausedUntil;
    if (pausedUntil && pausedUntil.getTime() > now.getTime()) {
      throw new DriverOnlineError('PAUSED', 'We paused your requests. Tap Go online when you are ready.');
    }
  } else {
    // A manual Go Online ends both blocks. Done after the approval/papers check, never before it.
    // It is also the Yes to Always online (Timi, 2 Jan 2027: going online is the permission), first time kept.
    const yes = goOnlineIsYes();
    await prisma.driver.updateMany({
      where: {
        id: driverId,
        OR: [{ autoOnlineOffByDriverAt: { not: null } }, { autoOnlinePausedUntil: { not: null } }],
      },
      data: { autoOnlineOffByDriverAt: null, autoOnlinePausedUntil: null },
    });
    if (yes) {
      await prisma.driver.updateMany({ where: { id: driverId, autoOnlineAt: null }, data: { autoOnlineAt: now } });
    }
    // Their own Go online also starts the run of passed requests again (step 5, auto-pause).
    await noteDriverThere(input.redis, driverId);
  }

  const event = DriverOnlineEvent.parse({
    eventType: 'DRIVER_ONLINE',
    driverId,
    userId: input.userId,
    // A test driver held at a spot (DRIVER_TEST_PINS) goes online there.
    ...pinnedPosition(driverId, lat, lng),
    vehiclePlate: input.vehiclePlate ?? profile?.vehiclePlate ?? '',
    vehicleModel: input.vehicleModel ?? profile?.vehicleModel ?? '',
    timestamp,
  });

  const publish = input.dedupe === true ? await claimOnlinePublish(input.redis, driverId, input.source) : true;
  if (publish) {
    try {
      await input.publisher.publishDriverEvent(event);
    } catch (error) {
      await clearOnlineDedupe(input.redis, driverId);
      throw error;
    }
  }

  // These flags describe the app that said online (not auto-online), renewed each time.
  if (input.redis && input.groupTrips === true) {
    await noteGroupTripDriver(input.redis, input.userId).catch(() => undefined);
  }
  if (input.redis && input.faceChecks === true) {
    await noteFaceCheckDriver(input.redis, input.userId);
  }

  return { driverId, event, published: publish };
}

export interface DriverOfflineInput {
  driverId: string;
  rawReason?: unknown;
  publisher?: DriverEventPublisher;
  redis?: RedisClient;
  timestamp?: string;
  now?: Date;
}

export interface DriverOfflineResult {
  driverId: string;
  event: DriverOfflineEvent;
  offByDriverAt: Date | null;
  /** Set for a Yes driver's Go Offline tap: back online after this. */
  pausedUntil: Date | null;
}

export async function driverGoOffline(input: DriverOfflineInput): Promise<DriverOfflineResult> {
  const now = input.now ?? new Date();
  const timestamp = input.timestamp ?? now.toISOString();
  const reason = normalizeDriverOfflineReason(input.rawReason);
  const event = DriverOfflineEvent.parse({
    eventType: 'DRIVER_OFFLINE',
    driverId: input.driverId,
    reason,
    timestamp,
  });

  let offByDriverAt: Date | null = null;
  let pausedUntil: Date | null = null;
  if (reason === 'manual') {
    // Driver tapped Go Offline. Said Yes: off for GO_OFFLINE_HOURS, then brought back. Did not: left offline
    // until they tap Go Online themselves. App closed / silence / admin set neither (still wake-able).
    pausedUntil = await pauseAfterGoOffline(input.driverId, now);
    if (!pausedUntil) offByDriverAt = await markDriverOffByDriver(input.driverId, now);
  }
  await clearOnlineDedupe(input.redis, input.driverId);
  if (input.publisher) await input.publisher.publishDriverEvent(event);

  return { driverId: input.driverId, event, offByDriverAt, pausedUntil };
}
