import { isInLagos } from '@wheleers/config';
import { backupPin, isBackupId, tomtomReverse, tomtomSearch } from './tomtom-search';
import { googlePlacePin, GoogleAsked, GoogleSkipped, googleReady, googleReverse, googleSpotName, googleSuggest, isGoogleId, spotNamesGoogle, type GoogleSpot, type GoogleSuggestion } from './google-search';

export type { GoogleSuggestion };

/**
 * Finding places, for everything that does (Timi, 10 Dec 2026: Google refused us; our search main, TomTom the backup,
 * Google only for the map picture): the app's search box (http/places.route.ts), the WhatsApp bot's addresses
 * (LLM/geocoding.ts) and the ride page's search (http/ride-page.route.ts). One way of answering, so all three agree.
 *
 * SEARCH_PROVIDER: own (default) | google. google puts back the old Google lookups everywhere (the way back).
 *
 *   search      ours (places-service, 1.5 s) → TomTom when ours has nothing or does not answer → Google, for callers
 *               that ask for it, when neither carries the words typed (GOOGLE_PLACES_FALLBACK=on) → nothing
 *   place       a picked place by id: ours from places-service, TomTom's from the pin in its id, Google's from Google
 *   nameForSpot a GPS spot as words: the road there (our router) or the place there, and its area (ours) → TomTom
 *               → Google (GOOGLE_PLACES_FALLBACK=on)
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

/** How long a search waits for TomTom when it is asked beside ours (from the server it answers in about 0.1 to 0.3 s). */
const BESIDE_OURS_WAIT_MS = 800;

const kmBetween = (a: { lat: number; lng: number }, b: { lat: number; lng: number }): number => {
  const r = Math.PI / 180, dLa = (b.lat - a.lat) * r, dLo = (b.lng - a.lng) * r;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLo / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
};
/** Words that name a kind of place, not which one: sharing them ("Church Street" for "Aiyetoro Street") is no match. */
const GENERIC_WORDS = new Set(['street', 'road', 'avenue', 'close', 'crescent', 'lane', 'drive', 'estate', 'junction', 'market', 'plaza', 'stop', 'station', 'lagos', 'nigeria']);
/** Words that say where a place is, not which one ("Ikeja City Mall Lagos State", "opposite UBA"). */
const WHERE_WORDS = new Set(['state', 'near', 'opposite', 'beside', 'behind', 'before', 'after', 'inside', 'along', 'around', 'close', 'gate', 'area']);
/** Lower case words, nothing else: "Lekki Phase I" → "lekki phase i". */
const wordsOf = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const plainName = (name: string) => name.toLowerCase().replace(/^\d+[a-z]?\s+/, '').replace(/^ay/, 'aiy').replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Places for some words (Timi, 10 Dec 2026, beside inDrive: "15 Aiyetoro st" gave him the nearest Aiyetoro Street
 * first, with the house number; ours gave Fadeyi's, without it, and had no Akoka one at all):
 *   ours first (the house number left out for ours: it knows streets, not houses; a last word still being typed left
 *   out when the whole finds nothing, so the list does not blink empty);
 *   TomTom beside it, waited for 0.8 s at most, when ours has nothing or the search has a house number; its answers
 *   that carry the words searched join ours (TomTom knows many streets ours does not name);
 *   in the order of how well the words match, then the area the words name, then nearness to the rider;
 *   a street keeps the house number typed ("15 Aiyetoro Street"), so the driver reads it.
 */
export async function searchPlaces(
  query: string,
  limit = 8,
  near?: { lat: number; lng: number },
  options: { google?: { session?: string; who?: string } } = {},
): Promise<{ places: FoundPlace[]; from: 'own' | 'tomtom' | 'both' | 'none'; google: Array<GoogleSuggestion & { full: boolean }> }> {
  const started = Date.now();
  const q = query.replace(/\s+/g, ' ').trim().slice(0, 100);
  if (q.length < 2) return { places: [], from: 'none', google: [] };
  const n = Math.min(8, Math.max(1, limit));
  const house = HOUSE_NUMBER.exec(q)?.[0].trim().replace(/^no\.?\s*/i, '') ?? null;
  const forOurs = house ? q.replace(HOUSE_NUMBER, '').replace(/^[\s,.-]+/, '') : q;
  const words = forOurs.split(' ');
  const typing = words.length > 1 && words[words.length - 1].length < 3 ? words.slice(0, -1).join(' ') : null;
  const rider = near && Number.isFinite(near.lat) && Number.isFinite(near.lng) ? near : undefined;

  let ours: Array<FoundPlace & { score?: number }> = [];
  let areasSaid: string[] = [];
  try {
    for (const w of [forOurs, typing]) {
      if (!w || w.length < 2) continue;
      const { places, areas } = await askService<{ places?: Array<FoundPlace & { score?: number }>; areas?: unknown }>(`/search?q=${encodeURIComponent(w)}&limit=8`);
      if (places?.length) {
        ours = places;
        areasSaid = Array.isArray(areas) ? areas.filter((a): a is string => typeof a === 'string' && a.trim().length > 0).map(wordsOf) : [];
        break;
      }
    }
  } catch (error) {
    warn('places-service did not answer; trying the backup', error);
  }

  // An area typed that none of ours' first answers is in (Timi, 28 Dec 2026: "harvesters gbagada" gave only
  // "Harvesters International Christian Center, Bariga"; "ask tomtom when the area isnt on ours").
  const inArea = (p: { name: string; area: string | null }, a: string) => ` ${wordsOf(`${p.name} ${p.area ?? ''}`)} `.includes(` ${a} `);
  const areaMissed = areasSaid.length > 0 && !ours.slice(0, 3).some((p) => areasSaid.every((a) => inArea(p, a)));

  const key = tomtomKey();
  // TomTom beside ours: when ours has nothing, for a house number (TomTom knows streets ours does not name, like
  // Ayetoro Street in Akoka), or when ours' answers are not in the area typed. Never for a named place ours found in
  // the area asked, wherever the rider is.
  const askBackup = key && worthAskingBackup(query) && (ours.length === 0 || house !== null || areaMissed);
  let backup: FoundPlace[] = [];
  // The words that name the place ("tayo", "joseph" in "9 Tayo Joseph Street"): not kind words, four letters or more.
  const wanted = forOurs.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !GENERIC_WORDS.has(w)).map((w) => plainName(w));
  if (askBackup) {
    try {
      const found = await tomtomSearch(q, key, n, { near: rider, waitMs: ours.length ? BESIDE_OURS_WAIT_MS : undefined });
      // Only TomTom's answers that carry the words searched ("Allen Avenue" is not an answer to "Ikeja City Mall").
      // A crossing ("Ayetoro Street & Wulemotu Ajoke Street") is not a destination.
      const destinations = found.filter((p) => !p.name.includes(' & '));
      backup = wanted.length ? destinations.filter((p) => wanted.some((w) => ` ${plainName(p.name)} `.includes(w))) : destinations;
    } catch (error) {
      if (!ours.length) warn('the backup did not answer either', error);
    }
  }

  // Google last, only for a caller that asks (the app with g=1, the ride page, the bot), only when nothing ours or
  // TomTom found carries every word typed, and only its suggestions that carry one: "9 Tayo Joseph Street" is in
  // neither of ours; "Ikeja City Mall" never reaches Google.
  let google: Array<GoogleSuggestion & { full: boolean }> = [];
  const carries = (text: string, w: string) => ` ${plainName(text)} `.includes(` ${w}`);
  // Words that say where, not which place ("near", "opposite", "state"): not needed in a match before Google is asked.
  const named = wanted.filter((w) => !WHERE_WORDS.has(w));
  const fullMatch = (p: { name: string; area: string | null }) => named.every((w) => carries(`${p.name} ${p.area ?? ''}`, w));
  // "9 Tayo Joseph S", "… Str", "… Stree": the last word only starts a kind word, so Google is asked (or its kept
  // answer reused) for the words before it; one call for the whole street name, not one per letter.
  const qWords = q.split(' ');
  const lastWord = qWords[qWords.length - 1].toLowerCase();
  const forGoogle = qWords.length > 1 && !HOUSE_NUMBER.test(lastWord) && [...GENERIC_WORDS].some((g) => g.startsWith(lastWord) && g !== lastWord)
    ? qWords.slice(0, -1).join(' ') : q;
  if (options.google && googleReady() && named.length && worthAskingBackup(forGoogle) && ![...ours, ...backup].some(fullMatch)) {
    try {
      // What is left of about 2 s, so a keystroke stays quick; a late answer is kept for the next keystroke.
      const waitMs = Math.max(400, 2_000 - (Date.now() - started));
      const found = await googleSuggest(forGoogle, { session: options.google.session, near: rider, waitMs, who: options.google.who });
      google = found
        .filter((g) => named.some((w) => carries(`${g.name} ${g.area ?? ''}`, w)))
        // A place already listed by name (a typo ours forgave: "Ikeja Citty Mall") is not listed twice.
        .filter((g) => ![...ours, ...backup].some((p) => plainName(p.name) === plainName(g.name)))
        .map((g) => ({ ...g, full: fullMatch(g) }))
        .sort((a, b) => Number(b.full) - Number(a.full))
        .slice(0, 3);
    } catch (error) {
      warn('Google did not answer', error);
    }
  }
  if (!ours.length && !backup.length) return { places: [], from: 'none', google };

  // One list: how well the words match (ours' score; TomTom's in its own order, level with ours' best), the area the
  // words name, then nearness to the rider (a match 20 km away gives way to an equal one nearby).
  const said = ` ${q.toLowerCase()} `;
  const top = ours[0]?.score ?? 2;
  const scored = [
    ...ours.map((p, i) => ({ p, s: p.score ?? top - 0.05 * i, backup: false })),
    ...backup.map((p, i) => ({ p, s: top - 0.08 * i, backup: true })),
  ].map(({ p, s, backup: fromBackup }) => {
    let total = s;
    // The area the words name: ours already weighs it (places/engine.ts); TomTom's answers get it here.
    if (fromBackup && p.area && said.includes(` ${p.area.toLowerCase()} `)) total += 0.3;
    // Nearness settles equal matches; it never outweighs a better one (0.1 for 10 km, at most 0.3).
    if (rider) total -= Math.min(0.3, 0.01 * kmBetween(rider, p));
    return { p, total };
  }).sort((a, b) => b.total - a.total);

  const out: FoundPlace[] = [];
  for (const { p } of scored) {
    // The same place twice (ours and TomTom's; one long street found twice) is one answer.
    if (out.some((o) => plainName(o.name) === plainName(p.name) && kmBetween(o, p) < (p.kind === 'street' || o.kind === 'street' ? 1.2 : 0.3))) continue;
    const named = house && p.kind === 'street' && !/^\d/.test(p.name) ? `${house} ${p.name}` : p.name;
    out.push({ id: p.id, name: named, kind: p.kind, sub: p.sub, area: p.area, lat: p.lat, lng: p.lng });
    if (out.length >= limit) break;
  }
  const from = ours.length && backup.length ? 'both' : ours.length ? 'own' : 'tomtom';
  return { places: out, from, google };
}

/**
 * A picked place by its id: ours ("p…") from places-service, TomTom's ("b…") from the pin in its id, Google's ("g…")
 * from Google, in the search's session (so the typing and the pick are billed as one).
 */
export async function placeById(id: string, session?: string, waitMs?: number): Promise<{ lat: number; lng: number } | null> {
  if (isBackupId(id)) return backupPin(id);
  if (isGoogleId(id)) return googlePlacePin(id, session, waitMs);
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
export async function nameForSpot(lat: number, lng: number, who?: string): Promise<string | null> {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  // Ours is asked at once beside Google, so a slow or failing Google costs no extra wait.
  const oursAsked = Promise.all([
    askService<{ place?: FoundPlace | null; area?: FoundPlace | null }>(`/near?lat=${lat}&lng=${lng}`).catch((error) => { warn('places-service did not name the spot', error); return null; }),
    roadAt(lat, lng).catch(() => null),
  ]);
  // Google first (SPOT_NAMES=google; unset or own keeps our order): its street, else the named place, then the area. Any trouble (slow,
  // refusing, over a cap, no Redis, no street) goes on with ours and TomTom as before.
  let g: GoogleSpot | null = null;
  let googleTried = false; // Google was really asked for this spot (an answer, or a failure after the call)
  if (spotNamesGoogle()) {
    try {
      g = await googleSpotName(lat, lng, who);
      googleTried = true;
      const head = g.street ?? g.place;
      if (head && g.area && head.toLowerCase() !== g.area.toLowerCase()) return `${head}, ${g.area}`;
    } catch (error) {
      // Asked, or skipped by a cap (rider, day, Redis down): either way the old reverse call must not ask Google again.
      if (error instanceof GoogleAsked || error instanceof GoogleSkipped) googleTried = true;
      if (!(error instanceof GoogleSkipped)) warn('Google did not name the spot', error); // a cap is not a failure
    }
  }
  const [near, road] = await oursAsked;
  // The road first, as Google's answers were read before (the street, else the named place there); Google's street
  // when ours has no road there.
  const first = road ?? near?.place?.name ?? g?.street ?? null;
  // The place's own area first (it was filed under it), else the map's nearest area, else Google's.
  const area = near?.place?.area ?? near?.area?.name ?? g?.area ?? null;
  const label = [first, area].filter((part, i, all): part is string => Boolean(part) && all.findIndex((o) => o?.toLowerCase() === part?.toLowerCase()) === i);
  if (label.length >= 2) return label.join(', ');

  const key = tomtomKey();
  if (key) {
    try {
      const t = await tomtomReverse(lat, lng, key);
      const parts = [first ?? t?.street ?? null, g?.area ?? area ?? t?.area ?? null]
        .filter((part, i, all): part is string => Boolean(part) && all.findIndex((o) => o?.toLowerCase() === part?.toLowerCase()) === i);
      if (parts.length >= 2) return parts.join(', ');
    } catch (error) {
      warn('the backup did not name the spot', error);
    }
  }
  // Not asked twice: when Google named the spot above, the old reverse call would only ask it again.
  if (!googleTried && googleReady()) {
    try {
      const g = await googleReverse(lat, lng);
      const parts = [first ?? g?.street ?? null, area ?? g?.area ?? null]
        .filter((part, i, all): part is string => Boolean(part) && all.findIndex((o) => o?.toLowerCase() === part?.toLowerCase()) === i);
      if (parts.length >= 2) return parts.join(', ');
    } catch (error) {
      warn('Google did not name the spot', error);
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

/**
 * Where a place is, under its name: "Alausa, Lagos", or "Lagos". Outside Lagos (search finds all of Nigeria since
 * 16 Dec 2026) its own town, never "Lagos": "Wuse, Abuja". `town` is what Google's words said (it gives no pin yet).
 */
export function areaLine(p: { name: string; area: string | null; lat?: number; lng?: number; town?: string | null }): string {
  const area = p.area && p.area.toLowerCase() !== p.name.toLowerCase() ? p.area : null;
  const town = p.town !== undefined ? p.town
    : typeof p.lat === 'number' && typeof p.lng === 'number' && !isInLagos(p.lat, p.lng) ? null : 'Lagos';
  return [area, town && town.toLowerCase() !== (area ?? '').toLowerCase() ? town : null].filter(Boolean).join(', ');
}

/** "Ikeja City Mall, Alausa, Lagos": what a rider and a driver read for a place. */
export function addressOf(p: { name: string; area: string | null; lat?: number; lng?: number; town?: string | null }): string {
  return [p.name, areaLine(p)].filter(Boolean).join(', ');
}
