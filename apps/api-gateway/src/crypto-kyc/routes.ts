import type { IncomingMessage, ServerResponse } from 'http';
import { timingSafeEqual } from 'node:crypto';
import { authenticateHttpUser, HttpAuthError } from '../http/authenticate';
import { readJsonBody, readRawBody, sendJson } from '../http/utils';
import { verifyAdminAuth } from '../http/admin-auth.route';
import { recordAdminActivity, clientIp as adminIp } from '../admin/activity';
import { clientIp } from '../utils/client-ip';
import type { RedisClient } from '../redis/client';
import { CryptoKycError, type CryptoKyc } from './service';

/**
 * The crypto identity check over HTTP (21 Dec 2026).
 *
 * Rider (the app's login):
 *   GET  /crypto-kyc            → status: NONE | PENDING | REVIEW | VERIFIED | FAILED | REJECTED, tries left, prefill
 *   POST /crypto-kyc/start      { legalName, dob, address, state, bvn, consent: true } → { sessionUrl, doneUrl }
 *   POST /crypto-kyc/refresh    back from Prembly's page: look the rider's own session up now → status
 *   GET  /crypto-kyc/done       where Prembly sends the rider at the end (the app closes the page on it)
 * Prembly:
 *   POST /kyc/prembly/<PREMBLY_WEBHOOK_TOKEN>    the session finished (we look it up ourselves)
 * Admin (the crypto-kyc tick):
 *   GET  /admin/crypto-kyc?status=REVIEW
 *   POST /admin/crypto-kyc/<userId>/approve | reject { reason }
 */

const WEBHOOK_MAX_BYTES = 512 * 1024;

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

const DONE_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Wheelers</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#FEFAEF;color:#0D0D0D;font:16px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;text-align:center;padding:24px}</style></head>
<body><div><h1 style="font-size:24px;margin:0 0 8px">Verifying your details</h1><p style="margin:0;color:#5C534B">Go back to the Wheelers app.</p></div></body></html>`;

export async function handleCryptoKycRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: { jwtSecret: string; adminApiKey: string; kyc: CryptoKyc | null; redis?: RedisClient | null; awaitWebhook?: boolean },
  url: URL,
): Promise<boolean> {
  const path = url.pathname;
  const kyc = deps.kyc;

  // ── Prembly ──
  const hook = /^\/kyc\/prembly\/([A-Za-z0-9_-]{1,200})$/.exec(path);
  if (hook) {
    const token = kyc?.config?.webhookToken ?? '';
    const given = Buffer.from(hook[1]!);
    const want = Buffer.from(token);
    if (!kyc || !token || given.length !== want.length || !timingSafeEqual(given, want) || req.method !== 'POST') {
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
    const answer = kyc.webhook(raw, req.headers['x-prembly-signature']);
    if (deps.awaitWebhook) await answer.done;
    // Prembly counts only an exact 200 as delivered.
    sendJson(res, answer.status, answer.status === 200 ? { received: true } : { error: answer.status === 401 ? 'invalid signature' : 'Not found' });
    return true;
  }

  // ── Admin ──
  if (path === '/admin/crypto-kyc' || path.startsWith('/admin/crypto-kyc/')) {
    const auth = await verifyAdminAuth(req, { jwtSecret: deps.jwtSecret, adminApiKey: deps.adminApiKey });
    if (!auth) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return true;
    }
    if (!auth.access?.['crypto-kyc']) {
      sendJson(res, 403, { error: 'Ask an owner for the Crypto checks tick.', code: 'SWITCHED_OFF' });
      return true;
    }
    res.setHeader('Cache-Control', 'no-store');
    if (!kyc?.config) {
      sendJson(res, 200, { enabled: false, people: [], counts: {} });
      return true;
    }
    try {
      if (path === '/admin/crypto-kyc' && req.method === 'GET') {
        const int = (k: string) => {
          const n = Number.parseInt(url.searchParams.get(k) ?? '', 10);
          return Number.isFinite(n) ? n : undefined;
        };
        sendJson(res, 200, { enabled: true, ...(await kyc.adminList({ status: url.searchParams.get('status'), limit: int('limit'), offset: int('offset') })) });
        return true;
      }
      const decide = /^\/admin\/crypto-kyc\/([0-9a-f-]{36})\/(approve|reject)$/i.exec(path);
      if (decide && req.method === 'POST') {
        const body = await readJsonBody(req, 8 * 1024).catch(() => null);
        const reason = body && typeof body === 'object' ? (body as Record<string, unknown>).reason : undefined;
        const decision = decide[2]!.toLowerCase() as 'approve' | 'reject';
        const result = await kyc.adminDecide(auth.adminName, decide[1]!, decision, reason);
        recordAdminActivity({ adminId: auth.adminId, adminName: auth.adminName, kind: `crypto-kyc-${decision}`, page: '/admin/crypto-kyc', detail: { userId: decide[1], reason: typeof reason === 'string' ? reason.slice(0, 300) : null }, ip: adminIp(req) });
        sendJson(res, 200, result);
        return true;
      }
      sendJson(res, 404, { error: 'Not found' });
      return true;
    } catch (error) {
      if (error instanceof CryptoKycError) {
        sendJson(res, error.status, { error: error.message, code: error.code });
        return true;
      }
      console.error('[crypto-kyc] admin route failed', { path, error: error instanceof Error ? error.message : String(error) });
      sendJson(res, 500, { error: 'Try again.' });
      return true;
    }
  }

  // ── Rider ──
  if (path !== '/crypto-kyc' && !path.startsWith('/crypto-kyc/')) return false;
  if (path === '/crypto-kyc/done') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' });
    res.end(DONE_PAGE);
    return true;
  }
  let user: Awaited<ReturnType<typeof authenticateHttpUser>>;
  try {
    user = await authenticateHttpUser(req, deps.jwtSecret);
  } catch (error) {
    sendJson(res, error instanceof HttpAuthError ? 401 : 500, { error: error instanceof HttpAuthError ? error.message : 'Try again.' });
    return true;
  }
  if (!kyc) {
    if (req.method === 'GET') sendJson(res, 200, { enabled: false });
    else sendJson(res, 403, { error: 'Crypto is not available yet.', code: 'NOT_AVAILABLE' });
    return true;
  }
  try {
    if (path === '/crypto-kyc' && req.method === 'GET') {
      sendJson(res, 200, (await kyc.status(user)) as Record<string, unknown>);
      return true;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }
    if (path === '/crypto-kyc/start') {
      if (await overLimit(deps.redis, `crypto-kyc:start:${user.id}`, 10, 60 * 60)) {
        sendJson(res, 429, { error: 'Too many tries. Try again later.', code: 'TOO_MANY' });
        return true;
      }
      let body: unknown = null;
      try {
        body = await readJsonBody(req, 16 * 1024);
      } catch {
        sendJson(res, 400, { error: 'Send your details again.' });
        return true;
      }
      const device = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null;
      sendJson(res, 200, await kyc.start(user, body, { ip: clientIp(req), device }));
      return true;
    }
    if (path === '/crypto-kyc/refresh') {
      if (await overLimit(deps.redis, `crypto-kyc:refresh:${user.id}`, 12, 60)) {
        sendJson(res, 200, (await kyc.status(user)) as Record<string, unknown>);
        return true;
      }
      sendJson(res, 200, (await kyc.refresh(user)) as Record<string, unknown>);
      return true;
    }
    sendJson(res, 404, { error: 'Not found' });
    return true;
  } catch (error) {
    if (error instanceof CryptoKycError) {
      sendJson(res, error.status, { error: error.message, code: error.code });
      return true;
    }
    console.error('[crypto-kyc] route failed', { path, error: error instanceof Error ? error.message : String(error) });
    sendJson(res, 500, { error: "We couldn't check your details right now. Try again.", code: 'FAILED' });
    return true;
  }
}
