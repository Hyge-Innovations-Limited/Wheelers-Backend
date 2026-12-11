import { VITALS_KEY, type VitalsSample } from '@wheleers/config';
import type { RedisClient } from '../redis/client';
import { dayKey } from '../usage/service-usage';
import type { ComponentCheck, HealthStatus } from './checks';
import { zrange } from './monitor';

/**
 * The public status page (wheelersng.com/status, Timi, 11 Dec 2026): five parts named for riders
 * and drivers, never our inside names, numbers or errors.
 *
 * Each minute the leader turns that minute's checks (checks.ts) into a status per part and keeps:
 *   status:now               the latest minute (5 minutes, then "unknown")
 *   status:day:<Lagos day>   minutes up / slow / down per part (100 days)
 *   status:open, status:incidents   a part not up opens an incident; back up closes it (90 days)
 *
 * What each part follows:
 *   every part:                                the API servers, the database and the cache (the core checks)
 *   Booking on WhatsApp, Rider app, Driver app: also the ride service (matching, offers, trips) reporting in
 *   Payments and wallet, Maps and prices:      the core checks only (Paystack's failures include people's
 *                                              own mistakes, and maps fall back to a second provider)
 * Minutes with no record at all (the gateway itself stopped) count as down for every part.
 */

export type PartKey = 'booking' | 'rider-app' | 'driver-app' | 'payments' | 'maps';
export type PartStatus = HealthStatus;

export const PARTS: Array<{ key: PartKey; name: string; needsRides: boolean }> = [
  { key: 'booking', name: 'Booking on WhatsApp', needsRides: true },
  { key: 'rider-app', name: 'Rider app', needsRides: true },
  { key: 'driver-app', name: 'Driver app', needsRides: true },
  { key: 'payments', name: 'Payments and wallet', needsRides: false },
  { key: 'maps', name: 'Maps and prices', needsRides: false },
];

export const STATUS_DAYS = 90;
const MINUTE = 60_000;
const DAY_KEEP_SECONDS = 100 * 24 * 3600;
const INCIDENT_KEEP_MS = STATUS_DAYS * 24 * 3600_000;
const NOW_KEY = 'status:now';
const LAST_AT_KEY = 'status:last-at';
const OPEN_KEY = 'status:open';
const INCIDENTS_KEY = 'status:incidents';
const dayHashKey = (day: string) => `status:day:${day}`;
/** A gap longer than this between two recorded minutes: the gateway was not running (a restart is shorter). */
const GAP_MS = 5 * MINUTE;
const RIDES_FRESH_MS = 3 * MINUTE;
const RIDES_SEEN_KEY = 'status:rides-seen';

const RANK: Record<HealthStatus, number> = { up: 0, degraded: 1, down: 2 };
const worse = (a: HealthStatus, b: HealthStatus): HealthStatus => (RANK[b] > RANK[a] ? b : a);

/**
 * The ride service: 'up' when it reported in the last 3 minutes, 'down' when it has reported in the
 * kept window but not lately, null when it never has (not run here: then it is not counted).
 */
export async function rideServiceState(redis: RedisClient, now = Date.now()): Promise<'up' | 'down' | null> {
  // The last 3 minutes only (the whole kept set is tens of thousands of entries); "ever seen" is its own key.
  const recent = await zrange<VitalsSample>(redis, VITALS_KEY, now - RIDES_FRESH_MS);
  if (recent.some((s) => s.svc === 'ride-service')) {
    await redis.send('SET', RIDES_SEEN_KEY, String(now), 'EX', String(DAY_KEEP_SECONDS)).catch(() => undefined);
    return 'up';
  }
  const seen = await redis.send('GET', RIDES_SEEN_KEY).catch(() => null);
  return seen ? 'down' : null;
}

/** One minute's checks → a status per public part. */
export function partStatuses(checks: ComponentCheck[], rides: 'up' | 'down' | null): Record<PartKey, PartStatus> {
  let core: HealthStatus = 'up';
  for (const check of checks) if (check.core) core = worse(core, check.status);
  const out = {} as Record<PartKey, PartStatus>;
  for (const part of PARTS) out[part.key] = part.needsRides && rides === 'down' ? 'down' : core;
  return out;
}

interface OpenIncident { from: number; last: number; worst: PartStatus }
export interface StoredIncident { part: PartKey; from: number; to: number; worst: PartStatus }

async function countMinutes(redis: RedisClient, at: number, statuses: Record<PartKey, PartStatus>, minutes = 1): Promise<void> {
  const key = dayHashKey(dayKey(new Date(at)));
  for (const part of PARTS) await redis.send('HINCRBY', key, `${part.key}:${statuses[part.key]}`, String(minutes));
  await redis.send('EXPIRE', key, String(DAY_KEEP_SECONDS));
}

async function closeIncident(redis: RedisClient, part: PartKey, open: OpenIncident, to: number): Promise<void> {
  const stored: StoredIncident = { part, from: open.from, to, worst: open.worst };
  // Only what the page would show is kept (review: slow blips that flap would fill the list).
  if (worthShowing(stored)) await redis.send('ZADD', INCIDENTS_KEY, String(open.from), JSON.stringify(stored));
  await redis.send('HDEL', OPEN_KEY, part);
}

/** The leader, once a minute, after the checks. */
export async function recordPublicMinute(redis: RedisClient, statuses: Record<PartKey, PartStatus>, now = Date.now()): Promise<void> {
  // Once per clock minute, whoever is leader (two leaders around a hand-over would count it twice).
  const first = await redis.send('SET', `status:minute:${Math.floor(now / MINUTE)}`, '1', 'NX', 'EX', '180');
  if (first !== 'OK') return;
  // The gateway was not running for a while: those minutes were down for everyone.
  const lastAt = Number(await redis.send('GET', LAST_AT_KEY).catch(() => null)) || 0;
  if (lastAt > 0 && now - lastAt > GAP_MS) {
    const down = Object.fromEntries(PARTS.map((p) => [p.key, 'down'])) as Record<PartKey, PartStatus>;
    const perDay = new Map<string, { at: number; minutes: number }>();
    for (let at = lastAt + MINUTE; at < now && at - lastAt <= 3 * 24 * 3600_000; at += MINUTE) {
      const day = dayKey(new Date(at));
      const seen = perDay.get(day) ?? { at, minutes: 0 };
      seen.minutes += 1;
      perDay.set(day, seen);
    }
    for (const { at, minutes } of perDay.values()) await countMinutes(redis, at, down, minutes);
    for (const part of PARTS) {
      const open = await readOpen(redis, part.key);
      await closeIncident(redis, part.key, { from: open?.from ?? lastAt + MINUTE, last: now, worst: 'down' }, now);
    }
  }
  await redis.send('SET', LAST_AT_KEY, String(now), 'EX', String(DAY_KEEP_SECONDS));
  await redis.send('SET', NOW_KEY, JSON.stringify({ at: now, parts: statuses }), 'EX', String(5 * 60));
  await countMinutes(redis, now, statuses);

  for (const part of PARTS) {
    const status = statuses[part.key];
    const open = await readOpen(redis, part.key);
    if (status !== 'up') {
      const next: OpenIncident = open ? { ...open, last: now, worst: worse(open.worst, status) } : { from: now, last: now, worst: status };
      await redis.send('HSET', OPEN_KEY, part.key, JSON.stringify(next));
    } else if (open) {
      await closeIncident(redis, part.key, open, now);
    }
  }
  await redis.send('ZREMRANGEBYSCORE', INCIDENTS_KEY, '-inf', String(now - INCIDENT_KEEP_MS));
}

async function readOpen(redis: RedisClient, part: PartKey, strict = false): Promise<OpenIncident | null> {
  const raw = strict ? await redis.send('HGET', OPEN_KEY, part) : await redis.send('HGET', OPEN_KEY, part).catch(() => null);
  if (typeof raw !== 'string' || !raw) return null;
  try { return JSON.parse(raw) as OpenIncident; } catch { return null; }
}

/* ── The public answer ───────────────────────────────────────────────── */

export type DayStatus = PartStatus | 'none';

/** A day: down for 5 minutes or more is down; any down minute, or 15 slow ones, is slow. */
export function dayStatus(up: number, degraded: number, down: number): DayStatus {
  if (up + degraded + down === 0) return 'none';
  if (down >= 5) return 'down';
  if (down > 0 || degraded >= 15) return 'degraded';
  return 'up';
}

/** Shown on the page: any time a part was down, or slow for 5 minutes or more (one slow minute is not news). */
function worthShowing(i: { worst: PartStatus; from: number; to: number }): boolean {
  return i.worst === 'down' || i.to - i.from >= 5 * MINUTE;
}

export interface PublicStatus {
  generatedAt: number;
  overall: PartStatus | 'unknown';
  parts: Array<{ key: PartKey; name: string; status: PartStatus | 'unknown'; uptimePct: number | null; days: Array<{ day: string; status: DayStatus }> }>;
  incidents: Array<{ parts: string[]; status: PartStatus; from: number; to: number | null; minutes: number }>;
}

export async function buildPublicStatus(redis: RedisClient, now = Date.now()): Promise<PublicStatus> {
  // Right now: the latest minute, if it is recent.
  let current: Partial<Record<PartKey, PartStatus>> = {};
  // A read that fails throws: the route keeps its last good answer rather than publishing "no data, no incidents".
  const rawNow = await redis.send('GET', NOW_KEY);
  if (typeof rawNow === 'string') {
    try {
      const parsed = JSON.parse(rawNow) as { at: number; parts: Record<PartKey, PartStatus> };
      if (now - parsed.at <= 3 * MINUTE) current = parsed.parts;
    } catch { /* unknown */ }
  }

  const days = Array.from({ length: STATUS_DAYS }, (_, i) => dayKey(new Date(now - (STATUS_DAYS - 1 - i) * 24 * 3600_000)));
  const hashes = await Promise.all(days.map(async (day) => {
    const raw = await redis.send('HGETALL', dayHashKey(day));
    const map: Record<string, number> = {};
    if (Array.isArray(raw)) for (let i = 0; i + 1 < raw.length; i += 2) map[String(raw[i])] = Number(raw[i + 1]) || 0;
    return map;
  }));

  const parts = PARTS.map((part) => {
    let total = 0;
    let down = 0;
    const perDay = days.map((day, i) => {
      const h = hashes[i]!;
      const u = h[`${part.key}:up`] ?? 0;
      const s = h[`${part.key}:degraded`] ?? 0;
      const d = h[`${part.key}:down`] ?? 0;
      total += u + s + d;
      down += d;
      return { day, status: dayStatus(u, s, d) };
    });
    const status = current[part.key];
    return {
      key: part.key,
      name: part.name,
      status: status === 'up' || status === 'degraded' || status === 'down' ? status : 'unknown' as const,
      uptimePct: total ? Math.floor(((total - down) / total) * 10000) / 100 : null,
      days: perDay,
    };
  });

  // Incidents: closed ones from the list, open ones as ongoing; the same span across parts is one.
  const rawIncidents = await redis.send('ZRANGEBYSCORE', INCIDENTS_KEY, String(now - INCIDENT_KEEP_MS), '+inf');
  const stored: StoredIncident[] = [];
  if (Array.isArray(rawIncidents)) for (const item of rawIncidents) { try { stored.push(JSON.parse(String(item)) as StoredIncident); } catch { /* skipped */ } }
  const all: Array<StoredIncident & { ongoing: boolean }> = stored.map((i) => ({ ...i, ongoing: false }));
  for (const part of PARTS) {
    const open = await readOpen(redis, part.key, true);
    if (open && now - open.last <= 3 * MINUTE) all.push({ part: part.key, from: open.from, to: open.last, worst: open.worst, ongoing: true });
  }
  const name = new Map(PARTS.map((p) => [p.key, p.name]));
  const grouped = new Map<string, PublicStatus['incidents'][number]>();
  // Ongoing too: down, or slow for 5 minutes so far (one slow minute is not news, now or later).
  for (const i of all.filter((x) => worthShowing(x))) {
    const id = `${Math.floor(i.from / MINUTE)}:${i.ongoing ? 'open' : Math.floor(i.to / MINUTE)}:${i.worst}`;
    const g = grouped.get(id);
    if (g) {
      g.parts.push(name.get(i.part)!);
      g.status = worse(g.status, i.worst);
    } else {
      // Times to the minute (exact milliseconds would tell the world our restarts to the second).
      const minute = (t: number) => Math.floor(t / MINUTE) * MINUTE;
      grouped.set(id, { parts: [name.get(i.part)!], status: i.worst, from: minute(i.from), to: i.ongoing ? null : minute(i.to), minutes: Math.max(1, Math.round((i.to - i.from) / MINUTE)) });
    }
  }
  const order = new Map(PARTS.map((p, idx) => [p.name, idx]));
  const incidents = [...grouped.values()]
    .map((g) => ({ ...g, parts: g.parts.sort((a, b) => order.get(a)! - order.get(b)!) }))
    .sort((a, b) => b.from - a.from)
    .slice(0, 20);

  const statuses = parts.map((p) => p.status);
  const overall: PublicStatus['overall'] = statuses.includes('unknown')
    ? 'unknown'
    : statuses.reduce<PartStatus>((acc, s) => worse(acc, s as PartStatus), 'up');

  return { generatedAt: now, overall, parts, incidents };
}
