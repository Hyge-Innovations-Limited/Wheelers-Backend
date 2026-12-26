import type { IncomingMessage, ServerResponse } from 'http';
import { mailBulkClient } from '@wheleers/db';

/**
 * Opens and taps of a tracked email to many people (Timi, 26 Dec 2026: "track if they opened the mail"). No sign-in:
 * the link is the person's own row id, which nobody can guess.
 *   GET /m/o/:id.gif   the 1-pixel picture: an open
 *   GET /m/c/:id       the button: a tap (and an open), then on to the send's own link, never anywhere else
 */
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const UUID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
const FALLBACK = 'https://wheelersng.com';

type Store = Pick<typeof mailBulkClient, 'recordOpen' | 'recordClick'>;

export async function handleMailTrackRoute(req: IncomingMessage, res: ServerResponse, url: URL, store: Store = mailBulkClient): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const open = url.pathname.match(new RegExp(`^/m/o/${UUID}\\.gif$`, 'i'));
  if (open) {
    if (req.method === 'GET') await store.recordOpen(open[1].toLowerCase()).catch((e) => console.warn('[mail-track] open not counted', { error: e instanceof Error ? e.message : String(e) }));
    res.writeHead(200, { 'Content-Type': 'image/gif', 'Content-Length': GIF.length, 'Cache-Control': 'no-store, no-cache, must-revalidate, private', Pragma: 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : GIF);
    return true;
  }
  const tap = url.pathname.match(new RegExp(`^/m/c/${UUID}$`, 'i'));
  if (tap) {
    let to = FALLBACK;
    if (req.method === 'GET') {
      const link = await store.recordClick(tap[1].toLowerCase()).catch((e) => { console.warn('[mail-track] tap not counted', { error: e instanceof Error ? e.message : String(e) }); return null; });
      if (link && /^https:\/\//i.test(link)) to = link;
    }
    res.writeHead(302, { Location: to, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    res.end();
    return true;
  }
  return false;
}
