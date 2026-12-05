import { timingSafeEqual } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import type { EventListing } from '@prisma/client';
import { eventListingClient } from '@wheleers/db';
import { eventsPage } from '../events/list';
import { eventPrice } from '../events/worker';
import { readJsonBody, sendJson } from './utils';

/**
 * Events for the website's /event page (events/worker.ts keeps them):
 *   GET  /events           { events, off, all }   no sign-in. `events` are those a person said yes to and that are
 *                                            not over; `off` are ticket links refused, taken down or cancelled, so
 *                                            the website drops one it lists by hand. `all` is the one list a rider
 *                                            is shown (events/list.ts): the rider app reads only this.
 *   POST /events/decide    { id, yes, by }   the team's Add / Leave out tap, sent by the Telegram bot on this
 *                                            server (scripts/watchdog.mjs) with x-admin-key. The first answer counts.
 */
export interface EventsDeps { adminApiKey: string }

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
  if (path !== '/events' && path !== '/events/decide') return false;
  try {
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
