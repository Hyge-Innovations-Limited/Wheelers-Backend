import type { IncomingMessage, ServerResponse } from 'http';
import { buildPublicStatus, type PublicStatus } from '../health/public-status';
import type { RedisClient } from '../redis/client';
import { sendJson } from './utils';

/**
 * GET /status: the public status page's data (wheelersng.com/status). No sign-in. Built at most
 * once every 30 seconds per process and cached for browsers and the website for 30 seconds. Only
 * the five public parts (health/public-status.ts), never inside names.
 *
 * No per-address limit (adversary audit, 11 Dec 2026): the answer comes from memory and costs
 * nothing, while a limit keyed by address blanked the page for everyone behind the website's shared
 * address, and wrote a Redis key per (spoofable) address. A build that fails (Redis down) keeps the
 * last good answer, and the next build waits its 30 seconds.
 */

const CACHE_MS = 30_000;

let cached: { at: number; body: PublicStatus } | null = null;
let failedAt = 0;
let building: Promise<PublicStatus> | null = null;

/** For tests. */
export function forgetPublicStatus(): void {
  cached = null;
  building = null;
  failedAt = 0;
}

export async function handlePublicStatusRoute(req: IncomingMessage, res: ServerResponse, deps: { redis: RedisClient }, url: URL): Promise<boolean> {
  if (url.pathname !== '/status') return false;
  // HEAD too: uptime monitors ask with it (Node sends no body).
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return true;
  }
  const now = Date.now();
  if ((!cached || now - cached.at >= CACHE_MS) && now - failedAt >= CACHE_MS) {
    // One build at a time per process: a crowd at once waits for the same one.
    building ??= buildPublicStatus(deps.redis, now).finally(() => { building = null; });
    try {
      cached = { at: now, body: await building };
    } catch {
      failedAt = now;
    }
  }
  if (!cached) {
    sendJson(res, 503, { error: 'Status is not available right now.' });
    return true;
  }
  res.setHeader('Cache-Control', 'public, max-age=30');
  sendJson(res, 200, { ...cached.body });
  return true;
}
