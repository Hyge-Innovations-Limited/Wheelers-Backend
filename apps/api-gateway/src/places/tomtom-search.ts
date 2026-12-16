import { createHash } from 'node:crypto';

/**
 * The search box's backup (Timi, 10 Dec 2026: the backup is TomTom, not Google): TomTom Search, asked by the gateway
 * only when our own search found nothing or did not answer, with TOMTOM_API_KEY from the server's .env (never in the
 * app). Anywhere in Nigeria (Timi, 16 Dec 2026: no Lagos box on places; a place outside Lagos is found, and the
 * trip is refused with "Wheelers is only in Lagos for now"), Lagos first. On the 139 sandbox test searches TomTom was right first on 69 (ours 117) but right on 4 that
 * ours missed, so it is a backup, never the first answer. Its answers are kept in memory for 10 minutes (the same
 * letters typed again cost nothing) and never written down anywhere.
 */
export interface BackupPlace { id: string; name: string; kind: string; sub: null; area: string | null; lat: number; lng: number }

/** How long a search waits for TomTom. A late answer still lands in the 10-minute memory, for the next keystroke. */
const TIME_LIMIT_MS = 1_500;
const LATE_LIMIT_MS = 6_000;
const KEEP_MS = 10 * 60 * 1000;
const KEPT = 500;
/** Nigeria's box: a pin outside it is not a Nigerian place. Lagos is only where results lean. */
const NIGERIA = { north: 13.9, west: 2.6, south: 4.2, east: 14.7 };
const LAGOS_CENTRE = { lat: 6.5244, lng: 3.3792 };
const inNigeria = (lat: number, lng: number) => lat >= NIGERIA.south && lat <= NIGERIA.north && lng >= NIGERIA.west && lng <= NIGERIA.east;
const kept = new Map<string, { at: number; places: BackupPlace[] }>();

/**
 * A backup place's id: "b", its pin in millionths of a degree, and 8 hex of TomTom's id ("b6441900_3512900_ab12cd34").
 * The pin travels in the id, so a pick reaches its spot on any gateway process with nothing written down; it says
 * nothing about where the place came from.
 */
export const backupId = (lat: number, lng: number, tomtomId: string) =>
  `b${Math.round(lat * 1e6)}_${Math.round(lng * 1e6)}_${createHash('sha1').update(tomtomId).digest('hex').slice(0, 8)}`;
const BACKUP_ID = /^b(\d{6,8})_(\d{6,8})_[0-9a-f]{8}$/;
export const isBackupId = (id: string) => BACKUP_ID.test(id);
/** The pin a backup id carries, inside Nigeria; null for anything else. */
export function backupPin(id: string): { lat: number; lng: number } | null {
  const m = BACKUP_ID.exec(id);
  if (!m) return null;
  const lat = Number(m[1]) / 1e6;
  const lng = Number(m[2]) / 1e6;
  return inNigeria(lat, lng) ? { lat, lng } : null;
}

interface TomTomResult {
  id?: string;
  type?: string;
  poi?: { name?: string };
  address?: { freeformAddress?: string; streetName?: string; municipalitySubdivision?: string; municipality?: string };
  position?: { lat?: number; lon?: number };
}

const asking = new Map<string, Promise<BackupPlace[]>>();

/**
 * After TomTom refuses (429 too many, 403) or does not answer in time, it is left alone for a minute: every search in
 * that minute goes on without it at once, instead of each one waiting on it again (Timi, 10 Dec 2026: 429s in the log
 * while typing). Routes ask TomTom separately (packages/config routing.ts) and fall back on their own.
 */
const REST_MS = 60_000;
let restUntil = 0;
export const tomtomResting = (): boolean => Date.now() < restUntil;
const rest = () => { restUntil = Date.now() + REST_MS; };
/** For tests: TomTom asked again at once. */
export function wakeTomTom(): void { restUntil = 0; kept.clear(); }

/**
 * TomTom's places for some words, within `waitMs` (1.5 s unless the caller is in a hurry); an answer that comes later
 * is kept for the next time they are typed. `near` (the rider's spot) makes TomTom favour places close by.
 */
export async function tomtomSearch(
  query: string,
  apiKey: string,
  limit = 8,
  options: { near?: { lat: number; lng: number }; waitMs?: number } = {},
): Promise<BackupPlace[]> {
  const near = options.near && Number.isFinite(options.near.lat) && Number.isFinite(options.near.lng) ? options.near : undefined;
  const key = `${limit}|${near ? `${near.lat.toFixed(2)},${near.lng.toFixed(2)}` : ''}|${query.trim().toLowerCase()}`;
  const hit = kept.get(key);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.places;
  if (tomtomResting()) throw new Error('TomTom search: resting after a refusal or a time-out');
  let asked = asking.get(key);
  if (!asked) {
    asked = askTomTom(query, apiKey, limit, key, near).finally(() => asking.delete(key));
    asking.set(key, asked);
  }
  const waitMs = options.waitMs ?? TIME_LIMIT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      asked,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`TomTom search: no answer within ${waitMs} ms`)), waitMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function askTomTom(query: string, apiKey: string, limit: number, key: string, near?: { lat: number; lng: number }): Promise<BackupPlace[]> {

  const url = new URL(`https://api.tomtom.com/search/2/search/${encodeURIComponent(query.trim())}.json`);
  url.searchParams.set('key', apiKey);
  url.searchParams.set('countrySet', 'NG');
  url.searchParams.set('typeahead', 'true');
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('language', 'en-GB');
  // Leaning towards the rider, or Lagos: the place nearest wins a tie, nothing is cut off.
  const lean = near ?? LAGOS_CENTRE;
  url.searchParams.set('lat', lean.lat.toFixed(5));
  url.searchParams.set('lon', lean.lng.toFixed(5));
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(LATE_LIMIT_MS) });
  } catch (error) {
    rest(); // no answer at all within 6 s, or no connection: leave it alone a minute
    throw error;
  }
  if (!response.ok) {
    if (response.status === 429 || response.status === 403) rest();
    throw new Error(`TomTom search answered ${response.status}`);
  }
  const body = (await response.json()) as { results?: TomTomResult[] };

  const places: BackupPlace[] = [];
  for (const r of body.results ?? []) {
    const lat = r.position?.lat;
    const lng = r.position?.lon;
    if (typeof lat !== 'number' || typeof lng !== 'number' || !inNigeria(lat, lng)) continue;
    const name = (r.poi?.name || r.address?.streetName || r.address?.freeformAddress?.split(',')[0] || '').trim();
    if (!name || !r.id) continue;
    const area = r.address?.municipalitySubdivision || r.address?.municipality || null;
    const kind = r.type === 'Street' || r.type === 'Cross Street' ? 'street' : r.type === 'Geography' ? 'area' : 'place';
    places.push({ id: backupId(lat, lng, r.id), name, kind, sub: null, area: area && area.toLowerCase() !== 'lagos' ? area : null, lat, lng });
  }
  kept.delete(key);
  kept.set(key, { at: Date.now(), places });
  if (kept.size > KEPT) { const oldest = kept.keys().next().value; if (oldest !== undefined) kept.delete(oldest); }
  return places;
}

/** A spot's street and area from TomTom (reverse geocode): "Herbert Macaulay Way, Yaba", or null. 1.5 s limit. */
export async function tomtomReverse(lat: number, lng: number, apiKey: string): Promise<{ street: string | null; area: string | null } | null> {
  const url = new URL(`https://api.tomtom.com/search/2/reverseGeocode/${lat.toFixed(6)},${lng.toFixed(6)}.json`);
  url.searchParams.set('key', apiKey);
  url.searchParams.set('language', 'en-GB');
  if (tomtomResting()) throw new Error('TomTom reverse: resting after a refusal or a time-out');
  const response = await fetch(url, { signal: AbortSignal.timeout(TIME_LIMIT_MS) });
  if (!response.ok) {
    if (response.status === 429 || response.status === 403) rest();
    throw new Error(`TomTom reverse answered ${response.status}`);
  }
  const body = (await response.json()) as { addresses?: Array<{ address?: { streetName?: string; streetNumber?: string; municipalitySubdivision?: string; municipality?: string } }> };
  const a = body.addresses?.[0]?.address;
  if (!a) return null;
  const street = a.streetName ? (a.streetNumber ? `${a.streetNumber} ${a.streetName}` : a.streetName) : null;
  const area = a.municipalitySubdivision || a.municipality || null;
  return { street, area: area && area.toLowerCase() !== 'lagos' ? area : null };
}
