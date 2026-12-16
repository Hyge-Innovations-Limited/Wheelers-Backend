import { isInServiceArea, LAGOS_OUTLINE } from '@wheleers/config';

/**
 * Google, the last place search asked (Timi, 10 Dec 2026: "9 Tayo Joseph Street" was in Bolt's list, "powered by
 * Google", and in neither ours nor TomTom's). Asked only when ours and TomTom have nothing carrying the words typed,
 * and only with GOOGLE_PLACES_FALLBACK=on (off by default) and the server's GOOGLE_MAPS_API_KEY.
 *
 *   googleSuggest  Places API (New) autocomplete, across Nigeria leaning to Lagos, with the rider's search session: Google bills the
 *                  typing and the pick as one session when the pick follows. No pin (Google gives none here).
 *   googlePlacePin the picked suggestion's pin (Place Details, location only, the cheapest field), same session.
 *   googleReverse  a GPS spot's street and area (Geocoding API), when ours and TomTom cannot name it.
 *
 * Every call counts towards GOOGLE_PLACES_DAILY_MAX (500 a day unless set), across every gateway process when the
 * gateway has given its Redis (useGoogleCounter). Over it, Google is left alone until the next Lagos day. Google's
 * answers are kept in memory for 10 minutes only and never written down (Google's terms: its places are not ours).
 *
 * So one rider cannot spend the day's calls for everyone (the adversary audit, 10 Dec 2026): suggestions stop at 80%
 * of the day (the rest kept for picks), and at GOOGLE_PLACES_USER_DAILY_MAX (40 unless set) for one rider; a pin is
 * asked only for an id a search listed in the last 10 minutes; a spot is named only inside the service area, and the
 * answer (even none) is kept 10 minutes.
 */
export interface GoogleSuggestion {
  /** "g" + Google's place id. */
  id: string;
  /** "9 Tayo Joseph Street" */
  name: string;
  /** "Surulere", without Lagos or Nigeria; null when Google says nothing more. */
  area: string | null;
  /** "Lagos" when Google's words say Lagos (or say nothing more); else the town or state they name ("Abuja"). */
  town?: string | null;
}

const LAGOS_BOX = LAGOS_OUTLINE.reduce(
  (box, [lat, lng]) => ({
    south: Math.min(box.south, lat), west: Math.min(box.west, lng),
    north: Math.max(box.north, lat), east: Math.max(box.east, lng),
  }),
  { south: 90, west: 180, north: -90, east: -180 },
);
const inNigeria = (lat: number, lng: number) => lat >= 4.2 && lat <= 13.9 && lng >= 2.6 && lng <= 14.7;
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
const userDailyMax = (): number => {
  const n = Number(process.env.GOOGLE_PLACES_USER_DAILY_MAX);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 40;
};
/** Suggestions stop here, so picks of what was already shown still get their pins. */
const SUGGEST_SHARE = 0.8;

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
let redisUp: (() => boolean) | null = null;
/**
 * The gateway's Redis, so every process shares one count a day. Without it (tests, scripts) each counts its own.
 * `up` says whether the command client is connected (it waits 3 s before throwing when it is not).
 */
export function useGoogleCounter(send: RedisSend | null, up?: () => boolean): void { redisSend = send; redisUp = up ?? null; }

const lagosDay = () => new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
let localDay = '';
let localCount = 0;
let overDay = '';
let suggestOverDay = '';
let warnedDay = '';
const localUsers = new Map<string, number>();

async function incr(key: string, local: () => number): Promise<number> {
  try {
    if (!redisSend) throw new Error('no redis');
    const count = Number(await redisSend('INCR', key));
    if (count === 1) await redisSend('EXPIRE', key, String(3 * 24 * 60 * 60));
    if (!Number.isFinite(count)) throw new Error('bad count');
    return count;
  } catch {
    return local();
  }
}

/**
 * One more Google call today; false when it may not be made. A suggestion stops at 80% of the day and at the rider's
 * own allowance; a pin or a spot's name at the whole day. Over the day, nothing is asked until tomorrow.
 */
async function countOne(kind: 'suggest' | 'pin', who?: string): Promise<boolean> {
  const day = lagosDay();
  if (overDay === day || (kind === 'suggest' && suggestOverDay === day)) return false;
  if (localDay !== day) { localDay = day; localCount = 0; localUsers.clear(); }
  if (kind === 'suggest' && who) {
    const mine = await incr(`places:google:u:${who}:${day}`, () => { const n = (localUsers.get(who) ?? 0) + 1; localUsers.set(who, n); return n; });
    if (mine > userDailyMax()) return false;
  }
  const max = dailyMax();
  const count = await incr(`places:google:${day}`, () => ++localCount);
  if (count >= max * 0.8 && warnedDay !== day) {
    warnedDay = day;
    console.warn('[places] Google: 80% of the day\'s allowance used; suggestions stop here, picks go on', { count, max });
  }
  if (count > max) { overDay = day; return false; }
  if (kind === 'suggest' && count > max * SUGGEST_SHARE) {
    suggestOverDay = day;
    // Not made: given back, so the picks keep their share.
    try { if (!redisSend) throw new Error('no redis'); await redisSend('DECR', `places:google:${day}`); } catch { localCount = Math.max(0, localCount - 1); }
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
export function wakeGoogle(): void {
  restUntil = 0; kept.clear(); pins.clear(); listed.clear(); names.clear();
  localCount = 0; localDay = ''; overDay = ''; suggestOverDay = ''; warnedDay = ''; localUsers.clear(); namesOverDay = '';
}

/** A refusal: 403 (the key or its billing) rests Google 10 minutes; 429, or no answer, a minute. */
async function ask(url: string, init: RequestInit, kind: 'suggest' | 'pin', who?: string): Promise<Response> {
  if (googleResting()) throw new Error('Google: resting after a refusal or a time-out');
  if (!(await countOne(kind, who))) throw new Error('Google: the day\'s allowance (or the rider\'s) is used');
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

/**
 * "Surulere, Lagos, Nigeria" → "Lagos"; "Wuse, Abuja, Nigeria" → "Abuja"; "Abeokuta, Ogun State, Nigeria" → "Ogun State".
 * Nothing said ("" from an old answer): "Lagos", as before. Only "Nigeria", or one place with no state ("Ikeja, Nigeria"):
 * null, so nothing is called Lagos that Google did not say is.
 */
function townOf(secondary: string): string | null {
  if (!secondary.trim()) return 'Lagos';
  const parts = secondary.split(',').map((p) => p.trim()).filter((p) => p && !/^(nigeria|\d{6})$/i.test(p));
  if (parts.some((p) => /^lagos( state)?$/i.test(p))) return 'Lagos';
  return parts[1] ?? null;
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
  options: { session?: string; near?: { lat: number; lng: number }; waitMs?: number; who?: string } = {},
): Promise<GoogleSuggestion[]> {
  const key = googleKey();
  if (!googleFallbackOn() || !key) throw new Error('Google: off');
  const q = query.replace(/\s+/g, ' ').trim().slice(0, 100);
  const memo = q.toLowerCase();
  const hit = kept.get(memo);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.found;
  let asked = asking.get(memo);
  if (!asked) {
    asked = askSuggest(q, key, memo, sessionOrNone(options.session), options.near, options.who).finally(() => asking.delete(memo));
    asking.set(memo, asked);
  }
  return within(asked, options.waitMs ?? TIME_LIMIT_MS, 'Google autocomplete');
}

async function askSuggest(q: string, apiKey: string, memo: string, session?: string, near?: { lat: number; lng: number }, who?: string): Promise<GoogleSuggestion[]> {
  const response = await ask('https://places.googleapis.com/v1/places:autocomplete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': apiKey },
    body: JSON.stringify({
      input: q,
      languageCode: 'en',
      includedRegionCodes: ['ng'],
      // Anywhere in Nigeria, leaning to Lagos (16 Dec 2026): a place outside Lagos is found, and its trip refused in words.
      locationBias: { rectangle: { low: { latitude: LAGOS_BOX.south, longitude: LAGOS_BOX.west }, high: { latitude: LAGOS_BOX.north, longitude: LAGOS_BOX.east } } },
      ...(near && inLagos(near.lat, near.lng) ? { origin: { latitude: near.lat, longitude: near.lng } } : {}),
      ...(session ? { sessionToken: session } : {}),
    }),
  }, 'suggest', who);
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
    const secondary = p?.structuredFormat?.secondaryText?.text?.trim() ?? rest.join(', ');
    const area = areaOf(secondary);
    if (found.some((f) => f.name.toLowerCase() === name.toLowerCase() && f.area === area)) continue;
    found.push({ id: `g${placeId}`, name, area: area && area.toLowerCase() !== name.toLowerCase() ? area : null, town: townOf(secondary) });
  }
  for (const f of found) markListed(f.id);
  kept.delete(memo);
  kept.set(memo, { at: Date.now(), found });
  if (kept.size > KEPT) { const oldest = kept.keys().next().value; if (oldest !== undefined) kept.delete(oldest); }
  return found;
}

/* ── a pick ────────────────────────────────────────────────────────────── */

const pins = new Map<string, { at: number; pin: { lat: number; lng: number } | null }>();
const keepPin = (id: string, pin: { lat: number; lng: number } | null) => {
  pins.delete(id);
  pins.set(id, { at: Date.now(), pin });
  if (pins.size > KEPT) { const oldest = pins.keys().next().value; if (oldest !== undefined) pins.delete(oldest); }
};

/** Ids a search listed in the last 10 minutes: only these are looked up (in Redis too, for the other processes). */
const listed = new Map<string, number>();
function markListed(id: string): void {
  listed.delete(id);
  listed.set(id, Date.now());
  if (listed.size > KEPT * 4) { const oldest = listed.keys().next().value; if (oldest !== undefined) listed.delete(oldest); }
  if (redisSend) void redisSend('SET', `places:google:listed:${id}`, '1', 'EX', String(KEEP_MS / 1000)).catch(() => undefined);
}
async function wasListed(id: string): Promise<boolean> {
  const at = listed.get(id);
  if (at && Date.now() - at < KEEP_MS) return true;
  if (!redisSend) return false;
  try { return Boolean(await redisSend('GET', `places:google:listed:${id}`)); } catch { return false; }
}

/**
 * Where a picked Google suggestion is, inside the service area; null when it was never listed by a search, Google
 * does not know it, or it is outside. The answer (even none) is kept 10 minutes. `waitMs`: the bot's shorter wait.
 */
export async function googlePlacePin(id: string, session?: string, waitMs?: number): Promise<{ lat: number; lng: number } | null> {
  const m = GOOGLE_ID.exec(id);
  const key = googleKey();
  if (!m || !googleFallbackOn() || !key) return null;
  const hit = pins.get(id);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.pin;
  if (!(await wasListed(id))) return null; // an id no search of ours showed: never sent to Google
  const s = sessionOrNone(session);
  const asked = (async () => {
    const response = await ask(`https://places.googleapis.com/v1/places/${encodeURIComponent(m[1])}${s ? `?sessionToken=${encodeURIComponent(s)}` : ''}`, {
      headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'location' },
    }, 'pin');
    if (response.status === 404 || response.status === 400) { keepPin(id, null); return null; }
    if (!response.ok) throw new Error(`Google place answered ${response.status}`);
    const body = (await response.json().catch(() => null)) as { location?: { latitude?: number; longitude?: number } } | null;
    const lat = body?.location?.latitude;
    const lng = body?.location?.longitude;
    // Its pin wherever it is in Nigeria: outside Lagos, the pick says "Wheelers is only in Lagos for now", not "not found".
    const pin = typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng) && inNigeria(lat, lng) ? { lat, lng } : null;
    keepPin(id, pin);
    return pin;
  })();
  return waitMs ? within(asked, waitMs, 'Google place') : asked;
}

/* ── naming a spot ─────────────────────────────────────────────────────── */

type SpotName = { street: string | null; area: string | null } | null;
const names = new Map<string, { at: number; name: SpotName }>();

/**
 * A spot's street and area from Google (Geocoding API): "Razak Balogun Street", "Surulere". 1.5 s limit. Only inside
 * the service area; the answer (even none) kept 10 minutes for the same spot (to about 10 m).
 */
export async function googleReverse(lat: number, lng: number): Promise<SpotName> {
  const key = googleKey();
  if (!googleFallbackOn() || !key || !isInServiceArea(lat, lng)) return null;
  const spot = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  const hit = names.get(spot);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.name;
  const name = await askReverse(lat, lng, key);
  names.delete(spot);
  names.set(spot, { at: Date.now(), name });
  if (names.size > KEPT) { const oldest = names.keys().next().value; if (oldest !== undefined) names.delete(oldest); }
  return name;
}

async function askReverse(lat: number, lng: number, key: string): Promise<SpotName> {
  const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat.toFixed(6)},${lng.toFixed(6)}&key=${encodeURIComponent(key)}`;
  const response = await within(ask(url, {}, 'pin'), TIME_LIMIT_MS, 'Google reverse');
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

/* ── naming a spot, Google first (Timi, 11 Dec 2026) ───────────────────── */

/**
 * SPOT_NAMES=google (opt-in, needs a Google key) | own (default, also when unset). Google's Geocoding is asked FIRST for a spot's
 * name; own is today's order only (ours + road, TomTom). Not tied to GOOGLE_PLACES_FALLBACK.
 *
 * What keeps the cost down:
 *   - every Google answer kept in Redis 30 days per ~20 m square (never a TomTom answer under Google's name);
 *   - GOOGLE_NAMES_DAILY_MAX a day (500), its own count apart from search's, new at midnight Lagos, shared by every
 *     gateway process through Redis; GOOGLE_NAMES_USER_DAILY_MAX (30) a rider a day;
 *   - Redis down: no count, so no Google (the caller goes on with TomTom);
 *   - a 403 / REQUEST_DENIED rests Google 10 minutes (shared with search), 429 one minute; a slow answer (over
 *     GOOGLE_REVERSE_WAIT_MS, 2500) is dropped and is not kept, so the next look tries Google again.
 */
export interface GoogleSpot { street: string | null; place: string | null; area: string | null }

export const spotNamesGoogle = (): boolean => process.env.SPOT_NAMES?.trim().toLowerCase() === 'google' && Boolean(googleKey());
const reverseWaitMs = (): number => {
  const n = Number(process.env.GOOGLE_REVERSE_WAIT_MS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 2_500;
};
const namesDailyMax = (): number => {
  const n = Number(process.env.GOOGLE_NAMES_DAILY_MAX);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 500;
};
const namesUserDailyMax = (): number => {
  const n = Number(process.env.GOOGLE_NAMES_USER_DAILY_MAX);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 30;
};
const SPOT_KEEP_SECONDS = 30 * 24 * 60 * 60;
/** About 20 m: 0.0002 degrees. */
const SQUARE = 0.0002;
const spotKey = (lat: number, lng: number) => `places:gname:v1:${Math.round(lat / SQUARE)}:${Math.round(lng / SQUARE)}`;
const PLUS_CODE = /^[23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,3}(\b|$)/i;
let namesOverDay = '';

/** A word fit to show: no plus code, no "Unnamed Road", not just "Lagos" or a number. */
const showable = (v: string | undefined | null): string | null => {
  const t = v?.trim();
  return t && !PLUS_CODE.test(t) && !/^(unnamed road|lagos|lagos state|nigeria|\d+)$/i.test(t) ? t : null;
};

export function spotFromGoogle(body: { results?: Array<{ types?: string[]; address_components?: Array<{ long_name?: string; types?: string[] }> }> } | null): GoogleSpot {
  let street: string | null = null, place: string | null = null, area: string | null = null;
  for (const r of body?.results ?? []) {
    if (r.types?.includes('plus_code')) continue;
    const c = r.address_components ?? [];
    const of = (...types: string[]) => types.map((t) => showable(c.find((x) => x.types?.includes(t))?.long_name)).find(Boolean) ?? null;
    if (!street) {
      const road = of('route');
      const number = c.find((x) => x.types?.includes('street_number'))?.long_name?.trim();
      if (road) street = number ? `${number} ${road}` : road;
    }
    if (!place) place = of('point_of_interest', 'establishment', 'premise', 'natural_feature');
    if (!area) area = of('sublocality_level_1', 'sublocality', 'neighborhood', 'locality');
  }
  return { street, place, area };
}

/**
 * Google's name for a spot, or a throw (Google off, resting, slow, refusing, over a cap, Redis down, outside the
 * service area): the caller then goes on with TomTom. An answer with no street (even an empty one) is returned.
 */
/** Skipped on purpose (a cap, no Redis to count with): the caller goes on with ours, and nothing is logged as a failure. */
export class GoogleSkipped extends Error {}
/** Google was really asked and failed (slow, refusing, odd answer): asking it again for the same spot would only double the call. */
export class GoogleAsked extends Error {}

/** Redis is asked quickly here: the real client waits 3 s before it throws, and a rider is waiting for a name. */
export const SPOT_REDIS_WAIT_MS = 300;
const quick = <T>(p: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Google: Redis too slow')), SPOT_REDIS_WAIT_MS); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
};

const naming = new Map<string, Promise<GoogleSpot>>();

/** One Google call for a new square, however many ask at once. */
export function googleSpotName(lat: number, lng: number, who?: string): Promise<GoogleSpot> {
  const memo = spotKey(lat, lng);
  let asked = naming.get(memo);
  if (!asked) {
    asked = nameSpot(lat, lng, who).finally(() => naming.delete(memo));
    naming.set(memo, asked);
  }
  return asked;
}

async function nameSpot(lat: number, lng: number, who?: string): Promise<GoogleSpot> {
  const key = googleKey();
  if (!key) throw new Error('Google: no key');
  if (!isInServiceArea(lat, lng)) throw new Error('Google: outside the service area');
  const raw = redisSend;
  if (!raw) throw new Error('Google: no Redis to count with');
  if (redisUp && !redisUp()) throw new GoogleSkipped('Google: Redis is not connected');
  const send = (...args: string[]) => quick(raw(...args));
  const memo = spotKey(lat, lng);
  const kept = await send('GET', memo); // throws when Redis is down or slow: TomTom only
  if (typeof kept === 'string' && kept) {
    try {
      const hit = JSON.parse(kept) as GoogleSpot;
      return { street: hit.street ?? null, place: hit.place ?? null, area: hit.area ?? null };
    } catch { /* a bad entry is asked again */ }
  }
  if (googleResting()) throw new Error('Google: resting after a refusal');
  const day = lagosDay();
  if (namesOverDay === day) throw new GoogleSkipped('Google: the day\'s names are used');
  if (who) {
    const mine = Number(await send('INCR', `places:gnames:u:${who}:${day}`));
    if (mine === 1) await send('EXPIRE', `places:gnames:u:${who}:${day}`, String(3 * 24 * 60 * 60)).catch(() => undefined);
    if (!Number.isFinite(mine)) throw new Error('Google: no count');
    if (mine > namesUserDailyMax()) throw new GoogleSkipped('Google: this rider\'s names are used');
  }
  const count = Number(await send('INCR', `places:gnames:${day}`));
  if (count === 1) await send('EXPIRE', `places:gnames:${day}`, String(3 * 24 * 60 * 60)).catch(() => undefined);
  if (!Number.isFinite(count)) throw new Error('Google: no count');
  if (count > namesDailyMax()) { namesOverDay = day; throw new GoogleSkipped('Google: the day\'s names are used'); }
  if (count >= namesDailyMax() * 0.8 && warnedDay !== `n${day}`) {
    warnedDay = `n${day}`;
    console.warn('[places] Google names: 80% of the day\'s allowance used', { count, max: namesDailyMax() });
  }

  try {
    return await askGeocode(lat, lng, key, memo, send);
  } catch (error) {
    throw error instanceof GoogleAsked ? error : new GoogleAsked(error instanceof Error ? error.message : String(error));
  }
}

async function askGeocode(lat: number, lng: number, key: string, memo: string, send: (...args: string[]) => Promise<unknown>): Promise<GoogleSpot> {
  let response: Response;
  try {
    response = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat.toFixed(6)},${lng.toFixed(6)}&language=en&key=${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(reverseWaitMs()) });
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error)); // slow or down: not kept, not rested
  }
  if (response.status === 403) rest(10 * 60_000);
  if (response.status === 429) rest(60_000);
  if (!response.ok) throw new Error(`Google reverse answered ${response.status}`);
  const body = (await response.json().catch(() => null)) as { status?: string; results?: Array<{ types?: string[]; address_components?: Array<{ long_name?: string; types?: string[] }> }> } | null;
  if (body?.status === 'REQUEST_DENIED') { rest(10 * 60_000); throw new Error('Google reverse: request denied'); }
  if (body?.status === 'OVER_QUERY_LIMIT') { rest(60_000); throw new Error('Google reverse: over its limit'); }
  if (body?.status !== 'OK' && body?.status !== 'ZERO_RESULTS') throw new Error(`Google reverse: ${body?.status ?? 'no answer'}`);
  const spot = spotFromGoogle(body);
  await send('SET', memo, JSON.stringify(spot), 'EX', String(SPOT_KEEP_SECONDS)).catch(() => undefined);
  return spot;
}
