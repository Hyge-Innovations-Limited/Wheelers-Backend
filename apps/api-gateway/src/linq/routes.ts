import type { IncomingMessage, ServerResponse } from 'http';
import { authenticateHttpUser, HttpAuthError } from '../http/authenticate';
import { readJsonBody, readRawBody, sendJson } from '../http/utils';
import type { RedisClient } from '../redis/client';
import { LinqError, type Linq } from './service';

/**
 * Naira → crypto over HTTP (21 Dec 2026).
 *
 * Rider (the app's login):
 *   GET  /wallet/own/naira               → { enabled, step, rate, feeNgn, minUsdc, leftTodayNgn, order }
 *   POST /wallet/own/naira/nin           { nin } → Linq checks it once; we never keep it
 *   POST /wallet/own/naira/quote         { coin, amountNgn } → { quoteId, get, payNgn, expiresAt }: one all-in price held a minute
 *   POST /wallet/own/naira/order         { quoteId, walletAddress } (older builds: { coin, amountNgn } or { amountUsdc }) → Linq's bank account, amount and expiry
 *   POST /wallet/own/naira/order/<id>/finish { step, moveId } → the phone did a finishing send/swap; the next step or done
 *   POST /wallet/own/naira/order/<id>/sent  the rider tapped "I've sent it": an unpaid deposit is set aside (a new one may start)
 *   GET  /wallet/own/naira/order/<id>    one of the rider's own orders, asked of Linq while open
 * Linq:
 *   POST /linq/webhook                   signed with LINQ_WEBHOOK_SECRET; only makes us ask Linq
 */

const WEBHOOK_MAX_BYTES = 256 * 1024;

async function overLimit(redis: RedisClient | null | undefined, key: string, max: number, seconds: number): Promise<boolean> {
  if (!redis) return false;
  try {
    const n = Number(await redis.send('INCR', key));
    if (n === 1) await redis.send('EXPIRE', key, String(seconds));
    return n > max;
  } catch {
    return false;
  }
}

export async function handleLinqRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: { jwtSecret: string; linq: Linq | null; redis?: RedisClient | null; awaitWebhook?: boolean },
  url: URL,
): Promise<boolean> {
  const path = url.pathname;
  const linq = deps.linq;

  if (path === '/linq/webhook') {
    if (!linq || req.method !== 'POST') {
      sendJson(res, 404, { error: 'Not found' });
      return true;
    }
    let raw: Buffer;
    try {
      raw = await readRawBody(req, WEBHOOK_MAX_BYTES);
    } catch {
      sendJson(res, 413, { error: 'Too large' });
      return true;
    }
    const answer = linq.webhook(raw, req.headers['x-linq-signature']);
    if (deps.awaitWebhook) await answer.done;
    sendJson(res, answer.status, answer.status === 200 ? { ok: true } : { error: answer.status === 401 ? 'Invalid signature' : 'Not found' });
    return true;
  }

  if (path !== '/wallet/own/naira' && !path.startsWith('/wallet/own/naira/')) return false;
  let user: Awaited<ReturnType<typeof authenticateHttpUser>>;
  try {
    user = await authenticateHttpUser(req, deps.jwtSecret);
  } catch (error) {
    sendJson(res, error instanceof HttpAuthError ? 401 : 500, { error: error instanceof HttpAuthError ? error.message : 'Try again.' });
    return true;
  }
  res.setHeader('Cache-Control', 'no-store');
  if (!linq) {
    if (req.method === 'GET' && path === '/wallet/own/naira') sendJson(res, 200, { enabled: false });
    else sendJson(res, 403, { error: 'Naira deposits are not available yet.', code: 'NOT_AVAILABLE' });
    return true;
  }
  try {
    if (path === '/wallet/own/naira' && req.method === 'GET') {
      sendJson(res, 200, (await linq.status(user)) as Record<string, unknown>);
      return true;
    }
    const one = /^\/wallet\/own\/naira\/order\/([0-9a-f-]{36})$/i.exec(path);
    if (one && req.method === 'GET') {
      if (await overLimit(deps.redis, `linq:look:${user.id}`, 30, 60)) {
        sendJson(res, 429, { error: 'Too many tries. Try again later.', code: 'TOO_MANY' });
        return true;
      }
      sendJson(res, 200, (await linq.orderNow(user, one[1]!)) as Record<string, unknown>);
      return true;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }
    let body: unknown = null;
    try {
      body = await readJsonBody(req, 4 * 1024);
    } catch {
      sendJson(res, 400, { error: 'Try again.', code: 'BAD_BODY' });
      return true;
    }
    if (path === '/wallet/own/naira/nin') {
      if (await overLimit(deps.redis, `linq:nin:${user.id}`, 5, 60 * 60)) {
        sendJson(res, 429, { error: 'Too many tries. Try again later.', code: 'TOO_MANY' });
        return true;
      }
      sendJson(res, 200, (await linq.confirmNin(user, body)) as Record<string, unknown>);
      return true;
    }
    if (path === '/wallet/own/naira/quote') {
      if (await overLimit(deps.redis, `linq:quote:${user.id}`, 60, 60 * 60)) {
        sendJson(res, 429, { error: 'Too many tries. Try again later.', code: 'TOO_MANY' });
        return true;
      }
      sendJson(res, 200, (await linq.quote(user, body)) as Record<string, unknown>);
      return true;
    }
    const sentTap = /^\/wallet\/own\/naira\/order\/([0-9a-f-]{36})\/sent$/i.exec(path);
    if (sentTap) {
      if (await overLimit(deps.redis, `linq:sent:${user.id}`, 20, 60 * 60)) {
        sendJson(res, 429, { error: 'Too many tries. Try again later.', code: 'TOO_MANY' });
        return true;
      }
      sendJson(res, 200, (await linq.sent(user, sentTap[1]!)) as Record<string, unknown>);
      return true;
    }
    const finishing = /^\/wallet\/own\/naira\/order\/([0-9a-f-]{36})\/finish$/i.exec(path);
    if (finishing) {
      if (await overLimit(deps.redis, `linq:finish:${user.id}`, 30, 60 * 60)) {
        sendJson(res, 429, { error: 'Too many tries. Try again later.', code: 'TOO_MANY' });
        return true;
      }
      sendJson(res, 200, (await linq.finish(user, finishing[1]!, body)) as Record<string, unknown>);
      return true;
    }
    if (path === '/wallet/own/naira/order') {
      if (await overLimit(deps.redis, `linq:order:${user.id}`, 10, 60 * 60)) {
        sendJson(res, 429, { error: 'Too many tries. Try again later.', code: 'TOO_MANY' });
        return true;
      }
      sendJson(res, 200, (await linq.order(user, body)) as Record<string, unknown>);
      return true;
    }
    sendJson(res, 404, { error: 'Not found' });
    return true;
  } catch (error) {
    if (error instanceof LinqError) {
      sendJson(res, error.status, { error: error.message, code: error.code });
      return true;
    }
    console.error('[linq] route failed', { path, error: error instanceof Error ? error.message : String(error) });
    sendJson(res, 500, { error: 'Try again.', code: 'FAILED' });
    return true;
  }
}
