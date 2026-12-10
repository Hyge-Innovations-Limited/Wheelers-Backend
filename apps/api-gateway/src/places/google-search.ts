import { LAGOS_OUTLINE } from '@wheleers/config';

/**
 * Google, the last place search asked (Timi, 10 Dec 2026: "9 Tayo Joseph Street" was in Bolt's list, "powered by
 * Google", and in neither ours nor TomTom's). Asked only when ours and TomTom have nothing carrying the words typed,
 * and only with GOOGLE_PLACES_FALLBACK=on (off by default) and the server's GOOGLE_MAPS_API_KEY.
 *
 *   googleSuggest  Places API (New) autocomplete, inside Lagos, with the rider's search session: Google bills the
 *                  typing and the pick as one session when the pick follows. No pin (Google gives none here).
 *   googlePlacePin the picked suggestion's pin (Place Details, location only, the cheapest field), same session.
 *   googleReverse  a GPS spot's street and area (Geocoding API), when ours and TomTom cannot name it.
 *
 * Every call counts towards GOOGLE_PLACES_DAILY_MAX (500 a day unless set), across every gateway process when the
 * gateway has given its Redis (useGoogleCounter). Over it, Google is left alone until the next Lagos day. Google's
 * answers are kept in memory for 10 minutes only and never written down (Google's terms: its places are not ours).
 */
export interface GoogleSuggestion {
  /** "g" + Google's place id. */
  id: string;
  /** "9 Tayo Joseph Street" */
  name: string;
  /** "Surulere", without Lagos or Nigeria; null when Google says nothing more. */
  area: string | null;
}

const LAGOS_BOX = LAGOS_OUTLINE.reduce(
  (box, [lat, lng]) => ({
    south: Math.min(box.south, lat), west: Math.min(box.west, lng),
    north: Math.max(box.north, lat), east: Math.max(box.east, lng),
  }),
  { south: 90, west: 180, north: -90, east: -180 },
);
const inLagos = (lat: number, lng: number) => lat >= LAGOS_BOX.south && lat <= LAGOS_BOX.north && lng >= LAGOS_BOX.west && lng <= LAGOS_BOX.east;

const TIME_LIMIT_MS = 1_500;
const LATE_LIMIT_MS = 6_000;
const KEEP_MS = 10 * 60 * 1000;
const KEPT = 500;

export const googleFallbackOn = (): boolean => process.env.GOOGLE_PLACES_FALLBACK?.trim().toLowerCase() === 'on';
const googleKey = () => process.env.GOOGLE_MAPS_API_KEY?.trim() || '';
/** Google can be asked: the switch on and a key. */
export const googleReady = (): boolean => googleFallbackOn() && Boolean(googleKey());
const dailyMax = (): number => {
  const n = Number(process.env.GOOGLE_PLACES_DAILY_MAX);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 500;
};

/** Google's id as ours: "g" + its place id (letters, digits, _ and -). */
const GOOGLE_ID = /^g([A-Za-z0-9_-]{8,300})$/;
export const isGoogleId = (id: string) => GOOGLE_ID.test(id);
/** Google takes a session of at most 36 letters, digits, _ or -. Anything else is left off (billed per request). */
const SESSION = /^[A-Za-z0-9_-]{8,36}$/;
const sessionOrNone = (s: string | undefined) => (s && SESSION.test(s) ? s : undefined);

/* ── resting after a refusal, and the day's count ─────────────────────── */

let restUntil = 0;
const rest = (ms: number) => { restUntil = Math.max(restUntil, Date.now() + ms); };
export const googleResting = (): boolean => Date.now() < restUntil;

type RedisSend = (...args: string[]) => Promise<unknown>;
let redisSend: RedisSend | null = null;
/** The gateway's Redis, so every process shares one count a day. Without it (tests, scripts) each counts its own. */
export function useGoogleCounter(send: RedisSend | null): void { redisSend = send; }

const lagosDay = () => new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
let localDay = '';
let localCount = 0;
let overDay = '';

/** One more Google call today; false when the day's allowance is used (then nothing is asked until tomorrow). */
async function countOne(): Promise<boolean> {
  const day = lagosDay();
  if (overDay === day) return false;
  const max = dailyMax();
  let count: number;
  if (localDay !== day) { localDay = day; localCount = 0; }
  try {
    if (!redisSend) throw new Error('no redis');
    const key = `places:google:${day}`;
    count = Number(await redisSend('INCR', key));
    if (count === 1) await redisSend('EXPIRE', key, String(3 * 24 * 60 * 60));
    if (!Number.isFinite(count)) throw new Error('bad count');
  } catch {
    count = ++localCount;
  }
  if (count > max) {
    overDay = day;
    console.warn('[places] Google: the day\'s allowance is used; not asked again until tomorrow', { max });
    return false;
  }
  return true;
}

/** Today's Google calls, as counted (for the logs and tests). */
export async function googleCallsToday(): Promise<number> {
  const day = lagosDay();
  try {
    if (!redisSend) throw new Error('no redis');
    return Number(await redisSend('GET', `places:google:${day}`)) || 0;
  } catch {
    return localDay === day ? localCount : 0;
  }
}

/** For tests: Google asked again at once, nothing kept, the day's count from nought. */
export function wakeGoogle(): void { restUntil = 0; kept.clear(); pins.clear(); localCount = 0; localDay = ''; overDay = ''; }

/** A refusal: 403 (the key or its billing) rests Google 10 minutes; 429, or no answer, a minute. */
async function ask(url: string, init: RequestInit): Promise<Response> {
  if (googleResting()) throw new Error('Google: resting after a refusal or a time-out');
  if (!(await countOne())) throw new Error('Google: the day\'s allowance is used');
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(LATE_LIMIT_MS) });
  } catch (error) {
    rest(60_000);
    throw error;
  }
  if (response.status === 403) rest(10 * 60_000);
  if (response.status === 429) rest(60_000);
  return response;
}

async function within<T>(work: Promise<T>, waitMs: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: no answer within ${waitMs} ms`)), waitMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** "Surulere, Lagos, Nigeria" → "Surulere"; "Lagos, Nigeria" → null. */
function areaOf(secondary: string): string | null {
  const parts = secondary.split(',').map((p) => p.trim()).filter((p) => p && !/^(lagos|lagos state|nigeria|\d{6})$/i.test(p));
  return parts[0] ?? null;
}

/* ── search ────────────────────────────────────────────────────────────── */

const kept = new Map<string, { at: number; found: GoogleSuggestion[] }>();
const asking = new Map<string, Promise<GoogleSuggestion[]>>();

/**
 * Google's suggestions for some words, inside Lagos, within `waitMs` (1.5 s unless the caller is in a hurry); a later
 * answer is kept 10 minutes for the next keystroke. Throws when Google is off, resting, over the day or refusing.
 */
export async function googleSuggest(
  query: string,
  options: { session?: string; near?: { lat: number; lng: number }; waitMs?: number } = {},
): Promise<GoogleSuggestion[]> {
  const key = googleKey();
  if (!googleFallbackOn() || !key) throw new Error('Google: off');
  const q = query.replace(/\s+/g, ' ').trim().slice(0, 100);
  const memo = q.toLowerCase();
  const hit = kept.get(memo);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.found;
  let asked = asking.get(memo);
  if (!asked) {
    asked = askSuggest(q, key, memo, sessionOrNone(options.session), options.near).finally(() => asking.delete(memo));
    asking.set(memo, asked);
  }
  return within(asked, options.waitMs ?? TIME_LIMIT_MS, 'Google autocomplete');
}

async function askSuggest(q: string, apiKey: string, memo: string, session?: string, near?: { lat: number; lng: number }): Promise<GoogleSuggestion[]> {
  const response = await ask('https://places.googleapis.com/v1/places:autocomplete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': apiKey },
    body: JSON.stringify({
      input: q,
      languageCode: 'en',
      includedRegionCodes: ['ng'],
      locationRestriction: { rectangle: { low: { latitude: LAGOS_BOX.south, longitude: LAGOS_BOX.west }, high: { latitude: LAGOS_BOX.north, longitude: LAGOS_BOX.east } } },
      ...(near && inLagos(near.lat, near.lng) ? { origin: { latitude: near.lat, longitude: near.lng } } : {}),
      ...(session ? { sessionToken: session } : {}),
    }),
  });
  if (!response.ok) throw new Error(`Google autocomplete answered ${response.status}`);
  const body = (await response.json().catch(() => null)) as {
    suggestions?: Array<{ placePrediction?: { placeId?: string; text?: { text?: string }; structuredFormat?: { mainText?: { text?: string }; secondaryText?: { text?: string } } } }>;
  } | null;
  const found: GoogleSuggestion[] = [];
  for (const s of body?.suggestions ?? []) {
    const p = s.placePrediction;
    const placeId = p?.placeId?.trim();
    const whole = p?.text?.text?.trim() ?? '';
    if (!placeId || !/^[A-Za-z0-9_-]{8,300}$/.test(placeId)) continue;
    const [first, ...rest] = whole.split(',').map((part) => part.trim());
    const name = (p?.structuredFormat?.mainText?.text?.trim() || first || '').slice(0, 120);
    if (!name) continue;
    const area = areaOf(p?.structuredFormat?.secondaryText?.text?.trim() ?? rest.join(', '));
    if (found.some((f) => f.name.toLowerCase() === name.toLowerCase() && f.area === area)) continue;
    found.push({ id: `g${placeId}`, name, area: area && area.toLowerCase() !== name.toLowerCase() ? area : null });
  }
  kept.delete(memo);
  kept.set(memo, { at: Date.now(), found });
  if (kept.size > KEPT) { const oldest = kept.keys().next().value; if (oldest !== undefined) kept.delete(oldest); }
  return found;
}

/* ── a pick ────────────────────────────────────────────────────────────── */

const pins = new Map<string, { at: number; pin: { lat: number; lng: number } | null }>();

/** Where a picked Google suggestion is, inside Lagos; null when Google does not know it or it is outside. */
export async function googlePlacePin(id: string, session?: string): Promise<{ lat: number; lng: number } | null> {
  const m = GOOGLE_ID.exec(id);
  const key = googleKey();
  if (!m || !googleFallbackOn() || !key) return null;
  const hit = pins.get(id);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.pin;
  const s = sessionOrNone(session);
  const response = await ask(`https://places.googleapis.com/v1/places/${encodeURIComponent(m[1])}${s ? `?sessionToken=${encodeURIComponent(s)}` : ''}`, {
    headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'location' },
  });
  if (response.status === 404 || response.status === 400) return null;
  if (!response.ok) throw new Error(`Google place answered ${response.status}`);
  const body = (await response.json().catch(() => null)) as { location?: { latitude?: number; longitude?: number } } | null;
  const lat = body?.location?.latitude;
  const lng = body?.location?.longitude;
  const pin = typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng) && inLagos(lat, lng) ? { lat, lng } : null;
  pins.set(id, { at: Date.now(), pin });
  if (pins.size > KEPT) { const oldest = pins.keys().next().value; if (oldest !== undefined) pins.delete(oldest); }
  return pin;
}

/* ── naming a spot ─────────────────────────────────────────────────────── */

/** A spot's street and area from Google (Geocoding API): "Razak Balogun Street", "Surulere". 1.5 s limit. */
export async function googleReverse(lat: number, lng: number): Promise<{ street: string | null; area: string | null } | null> {
  const key = googleKey();
  if (!googleFallbackOn() || !key) return null;
  const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat.toFixed(6)},${lng.toFixed(6)}&key=${encodeURIComponent(key)}`;
  const response = await within(ask(url, {}), TIME_LIMIT_MS, 'Google reverse');
  if (!response.ok) throw new Error(`Google reverse answered ${response.status}`);
  const body = (await response.json().catch(() => null)) as {
    status?: string;
    results?: Array<{ address_components?: Array<{ long_name?: string; types?: string[] }> }>;
  } | null;
  if (body?.status === 'REQUEST_DENIED') { rest(10 * 60_000); throw new Error('Google reverse: request denied'); }
  const part = (c: Array<{ long_name?: string; types?: string[] }>, ...types: string[]) =>
    types.map((t) => c.find((x) => x.types?.includes(t))?.long_name?.trim()).find((v) => v && !/^(unnamed road|lagos)$/i.test(v)) ?? null;
  for (const r of body?.results ?? []) {
    const c = r.address_components ?? [];
    const road = part(c, 'route');
    if (!road) continue;
    const number = part(c, 'street_number');
    return { street: number ? `${number} ${road}` : road, area: part(c, 'sublocality_level_1', 'sublocality', 'neighborhood', 'locality') };
  }
  const first = body?.results?.[0]?.address_components ?? [];
  const area = part(first, 'sublocality_level_1', 'sublocality', 'neighborhood', 'locality');
  return area ? { street: null, area } : null;
}
