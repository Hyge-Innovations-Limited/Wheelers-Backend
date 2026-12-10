import type { IncomingMessage, ServerResponse } from 'http';
import { prisma } from '@wheleers/db';
import { verifyLocalAccessToken } from '../auth/local';
import type { RedisClient } from '../redis/client';
import { overLimit } from '../trip-chat/limits';
import { isBackupId } from '../places/tomtom-search';
import { nameForSpot, searchPlaces, searchProvider } from '../places/lookup';
import { extractBearerToken } from './authenticate';
import { readJsonBody, sendJson } from './utils';

/**
 * Our own place search for the app (Timi, 10 Dec 2026: Google refused us; ours main, TomTom the backup). The finding
 * is places/lookup.ts, shared with the WhatsApp bot and the ride page; this is the app's door to it. App sign-in only.
 *
 *   GET  /places/search?q=&lat=&lng=  { provider: 'own', places: [{ id, name, area, address, kind, lat, lng }] }: ours,
 *                              with TomTom's (ids "b…", the pin inside) beside it when ours may be missing the place,
 *                              nearer first when lat/lng say where the rider is. Never Google.
 *   GET  /places/reverse?lat=&lng=  { provider: 'own', label }: the spot as words ("Herbert Macaulay Way, Yaba"), or null.
 *   Either answers { provider: 'google' } only with SEARCH_PROVIDER=google (the way back); then the app asks Google.
 *   POST /places/pick          { typed, placeId?, position?, lat?, lng? } → 202. What the rider typed and picked, so the
 *                              search can learn (PlacePick; the place's picks count goes up). Never holds the rider up.
 */
export interface PlacesDeps { jwtSecret?: string; redis?: RedisClient }

/** A rider typing fast, a few searches a minute, at most one request per keystroke after the app's 200 ms wait. */
const SEARCHES_A_MINUTE = 120;
const PICKS_A_MINUTE = 30;
const MAX_QUERY = 100;

export { searchProvider };

function signedIn(req: IncomingMessage, jwtSecret: string | undefined): string | null {
  const token = extractBearerToken(typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined);
  if (!token) return null;
  try {
    return verifyLocalAccessToken(token, jwtSecret).sub;
  } catch {
    return null;
  }
}

interface ServicePlace { id: string; name: string; kind: string; sub: string | null; area: string | null; lat: number; lng: number }

/** The words shown under a name, and the whole line drivers read once it is picked. */
function shown(p: ServicePlace): { id: string; name: string; area: string; address: string; kind: string; lat: number; lng: number } {
  const area = p.area && p.area.toLowerCase() !== p.name.toLowerCase() ? `${p.area}, Lagos` : 'Lagos';
  return { id: p.id, name: p.name, area, address: `${p.name}, ${area}`, kind: p.kind, lat: p.lat, lng: p.lng };
}

async function handleSearch(req: IncomingMessage, res: ServerResponse, deps: PlacesDeps, url: URL): Promise<void> {
  if (req.method !== 'GET') { sendJson(res, 405, { error: 'Method not allowed' }); return; }
  const userId = signedIn(req, deps.jwtSecret);
  if (!userId) { sendJson(res, 401, { error: 'Unauthorized' }); return; }
  if (searchProvider() !== 'own') { sendJson(res, 200, { provider: 'google' }); return; }
  if (deps.redis && (await overLimit(deps.redis, `places:search:${userId}`, SEARCHES_A_MINUTE, 60))) {
    sendJson(res, 429, { error: 'Too many searches. Try again in a minute.' });
    return;
  }
  const q = (url.searchParams.get('q') ?? '').trim().slice(0, MAX_QUERY);
  if (q.length < 2) { sendJson(res, 200, { provider: 'own', places: [] }); return; }
  // Ours, with TomTom beside it when ours may be missing it; nearer first when the app says where the rider is
  // (lat, lng: rounded by the app). Never Google (places/lookup.ts).
  const lat = Number(url.searchParams.get('lat'));
  const lng = Number(url.searchParams.get('lng'));
  const near = url.searchParams.has('lat') && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : undefined;
  const { places } = await searchPlaces(q, 8, near);
  sendJson(res, 200, { provider: 'own', places: places.map(shown) });
}

/** A GPS spot as words ("Herbert Macaulay Way, Yaba"): the app's pickup when the rider uses where they are. */
async function handleReverse(req: IncomingMessage, res: ServerResponse, deps: PlacesDeps, url: URL): Promise<void> {
  if (req.method !== 'GET') { sendJson(res, 405, { error: 'Method not allowed' }); return; }
  const userId = signedIn(req, deps.jwtSecret);
  if (!userId) { sendJson(res, 401, { error: 'Unauthorized' }); return; }
  if (searchProvider() !== 'own') { sendJson(res, 200, { provider: 'google' }); return; }
  const lat = Number(url.searchParams.get('lat'));
  const lng = Number(url.searchParams.get('lng'));
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) { sendJson(res, 400, { error: 'lat and lng are required' }); return; }
  if (deps.redis && (await overLimit(deps.redis, `places:reverse:${userId}`, SEARCHES_A_MINUTE, 60))) {
    sendJson(res, 429, { error: 'Too many lookups. Try again in a minute.' });
    return;
  }
  sendJson(res, 200, { provider: 'own', label: await nameForSpot(lat, lng) });
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

async function handlePick(req: IncomingMessage, res: ServerResponse, deps: PlacesDeps): Promise<void> {
  if (req.method !== 'POST') { sendJson(res, 405, { error: 'Method not allowed' }); return; }
  const userId = signedIn(req, deps.jwtSecret);
  if (!userId) { sendJson(res, 401, { error: 'Unauthorized' }); return; }
  const body = (await readJsonBody(req).catch(() => null)) as Record<string, unknown> | null;
  const typed = typeof body?.typed === 'string' ? body.typed.trim().slice(0, MAX_QUERY) : '';
  if (!typed) { sendJson(res, 400, { error: 'typed is required' }); return; }
  const picked = typeof body?.placeId === 'string' && body.placeId.length <= 64 ? body.placeId : null;
  // A backup (TomTom) place is never kept: only that ours had nothing for what was typed.
  const backup = picked !== null && isBackupId(picked);
  const placeId = backup ? null : picked;
  const position = backup ? null : num(body?.position);
  const lat = backup ? null : num(body?.lat);
  const lng = backup ? null : num(body?.lng);
  try {
    if (!deps.redis || !(await overLimit(deps.redis, `places:pick:${userId}`, PICKS_A_MINUTE, 60))) {
      await prisma.placePick.create({
        data: { userId, typed, placeId, position: position === null ? null : Math.max(0, Math.min(50, Math.round(position))), lat, lng },
      });
      // Raw, so updatedAt stays: places-service reloads only when the places themselves change, not on every pick.
      if (placeId) await prisma.$executeRaw`UPDATE "Place" SET "picks" = "picks" + 1 WHERE "id" = ${placeId}`;
    }
  } catch (error) {
    console.warn('[places] a pick was not kept', { error: error instanceof Error ? error.message : String(error) });
  }
  sendJson(res, 202, { ok: true });
}

export async function handlePlacesRoute(req: IncomingMessage, res: ServerResponse, deps: PlacesDeps, url: URL): Promise<boolean> {
  if (url.pathname === '/places/search') { await handleSearch(req, res, deps, url); return true; }
  if (url.pathname === '/places/pick') { await handlePick(req, res, deps); return true; }
  if (url.pathname === '/places/reverse') { await handleReverse(req, res, deps, url); return true; }
  return false;
}
