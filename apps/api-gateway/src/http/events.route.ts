import { timingSafeEqual } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import type { EventListing } from '@prisma/client';
import { activityClient, eventListingClient } from '@wheleers/db';
import { verifyLocalAccessToken, verifyWalletPageToken } from '../auth/local';
import { eventsNow, eventsPage } from '../events/list';
import { eventPrice } from '../events/worker';
import type { RedisClient } from '../redis/client';
import { overLimit } from '../trip-chat/limits';
import { extractBearerToken } from './authenticate';
import { readJsonBody, sendJson } from './utils';

/**
 * Events for the website's /event page (events/worker.ts keeps them):
 *   GET  /events           { events, off, all }   no sign-in. `events` are those a person said yes to and that are
 *                                            not over; `off` are ticket links refused, taken down or cancelled, so
 *                                            the website drops one it lists by hand. `all` is the one list a rider
 *                                            is shown (events/list.ts): the rider app reads only this.
 *   POST /events/decide    { id, yes, by }   the team's Add / Leave out tap, sent by the Telegram bot on this
 *                                            server (scripts/watchdog.mjs) with x-admin-key. The first answer counts.
 *   POST /events/tap       { id, tap }       a rider tapped Get ticket (tap: get_ticket) or Book a ride (book_ride)
 *                                            on an event, in the rider app (its sign-in) or on the WhatsApp events
 *                                            page (the page's own link). One line in the activity log per tap, so
 *                                            an organiser can be told what their listing did. The tap is never held
 *                                            up: the answer is 202 whether or not it was kept.
 *                                            `npm run events -- taps` reads the count.
 */
export interface EventsDeps { adminApiKey: string; jwtSecret?: string; redis?: RedisClient }

/** The two taps counted, and the name each is kept under (the website's Clarity events have the same names). */
export const EVENT_TAPS = { get_ticket: 'events_get_ticket', book_ride: 'events_book_ride' } as const;
/** One person, one minute: more than a thumb does, and far less than a script would send. */
const TAPS_A_MINUTE = 30;

/** Who tapped, and where: the app's sign-in first, then the WhatsApp page's link. Null when it is neither. */
function tapper(req: IncomingMessage, jwtSecret: string | undefined): { userId: string; source: 'app' | 'events_page' } | null {
  const token = extractBearerToken(typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined);
  if (!token) return null;
  try {
    return { userId: verifyLocalAccessToken(token, jwtSecret).sub, source: 'app' };
  } catch { /* not the app's: the page's, or nothing */ }
  try {
    const link = verifyWalletPageToken(token, jwtSecret);
    return link.scope === 'ride' ? { userId: link.userId, source: 'events_page' } : null;
  } catch {
    return null;
  }
}

async function handleTap(req: IncomingMessage, res: ServerResponse, deps: EventsDeps): Promise<void> {
  if (req.method !== 'POST') { sendJson(res, 405, { error: 'Method not allowed' }); return; }
  const who = tapper(req, deps.jwtSecret);
  if (!who) { sendJson(res, 401, { error: 'Unauthorized' }); return; }
  const body = (await readJsonBody(req).catch(() => null)) as { id?: unknown; tap?: unknown } | null;
  const tap = body?.tap === 'get_ticket' || body?.tap === 'book_ride' ? body.tap : null;
  const id = typeof body?.id === 'string' ? body.id : null;
  if (!tap || !id) { sendJson(res, 400, { error: 'id and tap are required' }); return; }
  let kept = false;
  try {
    const tooMany = deps.redis ? await overLimit(deps.redis, `events:tap:${who.userId}`, TAPS_A_MINUTE, 60) : false;
    // Only an event on the list is counted, under the list's own name for it: nothing typed in is stored.
    const event = tooMany ? undefined : (await eventsNow()).find((e) => e.id === id);
    if (event) {
      await activityClient.record({ userId: who.userId, eventType: EVENT_TAPS[tap], source: who.source, metadata: { eventId: event.id, name: event.name, kind: event.kind } });
      kept = true;
    }
  } catch (error) {
    console.warn('[events] a tap was not kept', { error: error instanceof Error ? error.message : String(error) });
  }
  sendJson(res, 202, { ok: true, kept });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One event as the website's list keeps it: the day and time are Lagos's. */
export function eventCard(row: EventListing) {
  const lagos = new Date(row.startsAt.getTime() + 3600_000).toISOString();
  return {
    id: `${row.source}-${row.sourceId}`, kind: row.kind, name: row.name, date: lagos.slice(0, 10), time: lagos.slice(11, 16),
    venue: row.venue, area: row.area, price: eventPrice(row.priceNgn), priceNgn: row.priceNgn, soldOut: row.soldOut,
    image: row.imageUrl, ticketUrl: row.ticketUrl, source: row.source,
  };
}

function hasKey(req: IncomingMessage, adminApiKey: string): boolean {
  const given = Buffer.from(typeof req.headers['x-admin-key'] === 'string' ? req.headers['x-admin-key'] : '');
  const expected = Buffer.from(adminApiKey);
  return expected.length > 0 && given.length === expected.length && timingSafeEqual(given, expected);
}

export async function handleEventsRoute(req: IncomingMessage, res: ServerResponse, deps: EventsDeps, url: URL): Promise<boolean> {
  const path = url.pathname;
  if (path !== '/events' && path !== '/events/decide' && path !== '/events/tap') return false;
  try {
    if (path === '/events/tap') { await handleTap(req, res, deps); return true; }
    if (path === '/events') {
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'Method not allowed' }); return true; }
      const { live, off, all } = await eventsPage(new Date());
      res.setHeader('cache-control', 'public, max-age=300');
      sendJson(res, 200, { events: live.map(eventCard), off, all });
      return true;
    }
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'Method not allowed' }); return true; }
    if (!hasKey(req, deps.adminApiKey)) { sendJson(res, 401, { error: 'Unauthorized' }); return true; }
    const body = (await readJsonBody(req)) as { id?: unknown; yes?: unknown; by?: unknown };
    if (typeof body.id !== 'string' || !UUID.test(body.id) || typeof body.yes !== 'boolean') { sendJson(res, 400, { error: 'id and yes are required' }); return true; }
    const by = typeof body.by === 'string' && body.by.trim() ? body.by.trim() : 'the team';
    const done = await eventListingClient.decide(body.id, body.yes, by, new Date());
    if (!done) { sendJson(res, 404, { error: 'Not found', code: 'EVENT_NOT_FOUND' }); return true; }
    sendJson(res, 200, { changed: done.changed, status: done.row.status, name: done.row.name, by: done.row.decidedBy });
    return true;
  } catch (error) {
    console.error('[events] request failed', { path, error: error instanceof Error ? error.message : String(error) });
    sendJson(res, 500, { error: 'Something went wrong' });
    return true;
  }
}
