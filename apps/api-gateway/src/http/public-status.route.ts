import type { IncomingMessage, ServerResponse } from 'http';
import { buildPublicStatus, type PublicStatus } from '../health/public-status';
import type { RedisClient } from '../redis/client';
import { clientIp } from '../utils/client-ip';
import { sendJson } from './utils';

/**
 * GET /status: the public status page's data (wheelersng.com/status). No sign-in. Built at most
 * once every 30 seconds per process and cached for browsers and the website for 30 seconds; 60 a
 * minute per address. Only the five public parts (health/public-status.ts), never inside names.
 */

const CACHE_MS = 30_000;
const PER_MINUTE = 60;
const COUNT = "local n = redis.call('INCR', KEYS[1]) if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end return n";

let cached: { at: number; body: PublicStatus } | null = null;
let building: Promise<PublicStatus> | null = null;

/** For tests. */
export function forgetPublicStatus(): void {
  cached = null;
  building = null;
}

export async function handlePublicStatusRoute(req: IncomingMessage, res: ServerResponse, deps: { redis: RedisClient }, url: URL): Promise<boolean> {
  if (url.pathname !== '/status') return false;
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return true;
  }
  // Too many from one address: refused. Redis down: let through (the answer is cached and public).
  const ip = clientIp(req) ?? 'unknown';
  const n = Number(await deps.redis.send('EVAL', COUNT, '1', `status:ip:${ip}`, '60').catch(() => 0));
  if (Number.isFinite(n) && n > PER_MINUTE) {
    res.setHeader('Retry-After', '60');
    sendJson(res, 429, { error: 'Too many requests. Try again in a minute.' });
    return true;
  }

  const now = Date.now();
  if (!cached || now - cached.at >= CACHE_MS) {
    // One build at a time per process: a crowd at once waits for the same one.
    building ??= buildPublicStatus(deps.redis, now).finally(() => { building = null; });
    try {
      cached = { at: now, body: await building };
    } catch {
      if (!cached) {
        sendJson(res, 503, { error: 'Status is not available right now.' });
        return true;
      }
    }
  }
  res.setHeader('Cache-Control', 'public, max-age=30');
  sendJson(res, 200, { ...cached.body });
  return true;
}
