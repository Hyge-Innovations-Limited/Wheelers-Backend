import { backupPin, isBackupId, tomtomReverse, tomtomSearch } from './tomtom-search';

/**
 * Finding places, for everything that does (Timi, 10 Dec 2026: Google refused us; our search main, TomTom the backup,
 * Google only for the map picture): the app's search box (http/places.route.ts), the WhatsApp bot's addresses
 * (LLM/geocoding.ts) and the ride page's search (http/ride-page.route.ts). One way of answering, so all three agree.
 *
 * SEARCH_PROVIDER: own (default) | google. google puts back the old Google lookups everywhere (the way back).
 *
 *   search      ours (places-service, 1.5 s) → TomTom when ours has nothing or does not answer → nothing
 *   place       a picked place by id: ours from places-service, TomTom's from the pin in its id
 *   nameForSpot a GPS spot as words: the road there (our router) or the place there, and its area (ours) → TomTom
 *   spotsIn     bus stops and landmarks in an area ("Ikorodu"), for a rider who named only the area
 */
export const searchProvider = (): 'own' | 'google' => (process.env.SEARCH_PROVIDER?.trim().toLowerCase() === 'google' ? 'google' : 'own');

export interface FoundPlace { id: string; name: string; kind: string; sub: string | null; area: string | null; lat: number; lng: number }

const SERVICE_TIME_LIMIT_MS = 1_500;
const ROUTER_TIME_LIMIT_MS = 1_500;
const serviceUrl = () => (process.env.PLACES_SERVICE_URL || `http://127.0.0.1:${process.env.PLACES_PORT || '3041'}`).replace(/\/+$/, '');
const routerUrl = () => (process.env.OSRM_URL || `http://127.0.0.1:${process.env.OSRM_PORT || '5055'}`).replace(/\/+$/, '');
const tomtomKey = () => process.env.TOMTOM_API_KEY?.trim() || '';

async function askService<T>(path: string): Promise<T> {
  const response = await fetch(`${serviceUrl()}${path}`, { signal: AbortSignal.timeout(SERVICE_TIME_LIMIT_MS) });
  if (!response.ok) throw new Error(`places-service answered ${response.status}`);
  return (await response.json()) as T;
}

const warn = (what: string, error: unknown) =>
  console.warn(`[places] ${what}`, { error: error instanceof Error ? error.message : String(error) });

/** "15 Aiyetoro Street", "No 7 Osaro Isokpan": a house number. Ours knows one point per street, not the house. */
export const HOUSE_NUMBER = /^\s*(?:no\.?\s*)?\d+[a-z]?\b/i;

/**
 * Worth asking TomTom: four letters or more, and the last word finished or three letters long. "ik", "ikeja c" are
 * still being typed; asking the backup for them is slow and tells nothing.
 */
export function worthAskingBackup(q: string): boolean {
  if (q.length < 4) return false;
  if (/\s$/.test(q)) return true;
  const last = q.trim().split(/\s+/).pop() ?? '';
  return last.length >= 3;
}

/**
 * Places for some words: ours first, always; TomTom only when ours has nothing; else none. `from` says who answered.
 * (Timi, 10 Dec 2026: "15 Aiyetoro street" in the app said "check your connection". Asking TomTom first for a house
 * number made every keystroke wait up to 1.5 s on it, past the app's 2.5 s; ours had the street each time.)
 * A house number is left out for ours (it knows streets, not houses). A last word still too short to match ("15
 * Aiyetoro s") is left out too when the whole finds nothing, so the list does not blink empty mid-word.
 */
export async function searchPlaces(query: string, limit = 8): Promise<{ places: FoundPlace[]; from: 'own' | 'tomtom' | 'none' }> {
  const q = query.replace(/\s+/g, ' ').trim().slice(0, 100);
  if (q.length < 2) return { places: [], from: 'none' };
  const n = Math.min(8, Math.max(1, limit));
  // "31 Emily Akinola, Akoka" is searched as "Emily Akinola, Akoka".
  const forOurs = HOUSE_NUMBER.test(q) ? q.replace(HOUSE_NUMBER, '').replace(/^[\s,.-]+/, '') : q;
  const words = forOurs.split(' ');
  const typing = words.length > 1 && words[words.length - 1].length < 3 ? words.slice(0, -1).join(' ') : null;
  try {
    for (const words of [forOurs, typing]) {
      if (!words || words.length < 2) continue;
      const { places } = await askService<{ places?: FoundPlace[] }>(`/search?q=${encodeURIComponent(words)}&limit=${n}`);
      if (places?.length) return { places: places.slice(0, limit), from: 'own' };
    }
  } catch (error) {
    warn('places-service did not answer; trying the backup', error);
  }
  const key = tomtomKey();
  if (key && worthAskingBackup(query)) {
    try {
      const places = await tomtomSearch(q, key, n);
      if (places.length) return { places: places.slice(0, limit), from: 'tomtom' };
    } catch (error) {
      warn('the backup did not answer either', error);
    }
  }
  return { places: [], from: 'none' };
}

/** A picked place by its id: ours ("p…") from places-service, TomTom's ("b…") from the pin in its id. */
export async function placeById(id: string): Promise<{ lat: number; lng: number } | null> {
  if (isBackupId(id)) return backupPin(id);
  if (!/^p[0-9a-f]{16}$/.test(id)) return null;
  const { place } = await askService<{ place?: FoundPlace | null }>(`/place?id=${encodeURIComponent(id)}`);
  return place ? { lat: place.lat, lng: place.lng } : null;
}

/** The road at a point, from our own router (it knows every road; our places know one point per street name). */
async function roadAt(lat: number, lng: number): Promise<string | null> {
  const response = await fetch(`${routerUrl()}/nearest/v1/driving/${lng.toFixed(6)},${lat.toFixed(6)}?number=1`, { signal: AbortSignal.timeout(ROUTER_TIME_LIMIT_MS) });
  if (!response.ok) return null;
  const body = (await response.json()) as { code?: string; waypoints?: Array<{ name?: string; distance?: number }> };
  const w = body.waypoints?.[0];
  const name = w?.name?.trim();
  return body.code === 'Ok' && name && typeof w?.distance === 'number' && w.distance <= 80 ? name : null;
}

/**
 * A GPS spot as words a person reads, the way ride apps show it: "Herbert Macaulay Way, Yaba", "Ikeja City Mall,
 * Alausa". Ours first (the road there, else a landmark there; with its area), TomTom when ours has only one part.
 * Null when neither can say two things about it.
 */
export async function nameForSpot(lat: number, lng: number): Promise<string | null> {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const [near, road] = await Promise.all([
    askService<{ place?: FoundPlace | null; area?: FoundPlace | null }>(`/near?lat=${lat}&lng=${lng}`).catch((error) => { warn('places-service did not name the spot', error); return null; }),
    roadAt(lat, lng).catch(() => null),
  ]);
  // The road first, as Google's answers were read before (the street, else the named place there).
  const first = road ?? near?.place?.name ?? null;
  // The place's own area first (it was filed under it), else the map's nearest area.
  const area = near?.place?.area ?? near?.area?.name ?? null;
  const label = [first, area].filter((part, i, all): part is string => Boolean(part) && all.findIndex((o) => o?.toLowerCase() === part?.toLowerCase()) === i);
  if (label.length >= 2) return label.join(', ');

  const key = tomtomKey();
  if (key) {
    try {
      const t = await tomtomReverse(lat, lng, key);
      const parts = [first ?? t?.street ?? null, area ?? t?.area ?? null]
        .filter((part, i, all): part is string => Boolean(part) && all.findIndex((o) => o?.toLowerCase() === part?.toLowerCase()) === i);
      if (parts.length >= 2) return parts.join(', ');
    } catch (error) {
      warn('the backup did not name the spot', error);
    }
  }
  return null;
}

/** Bus stops, junctions and landmarks in an area the rider named ("Ikorodu"); none when the words are not an area. */
export async function spotsIn(area: string, limit = 8): Promise<FoundPlace[]> {
  try {
    const { spots } = await askService<{ spots?: FoundPlace[] }>(`/spots?q=${encodeURIComponent(area.trim().slice(0, 100))}`);
    return (spots ?? []).slice(0, limit);
  } catch (error) {
    warn('places-service did not list the spots', error);
    return [];
  }
}

/** "Ikeja City Mall, Alausa, Lagos": what a rider and a driver read for a place. */
export function addressOf(p: { name: string; area: string | null }): string {
  const area = p.area && p.area.toLowerCase() !== p.name.toLowerCase() ? p.area : null;
  return [p.name, area, 'Lagos'].filter(Boolean).join(', ');
}
