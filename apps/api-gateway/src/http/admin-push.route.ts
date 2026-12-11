import type { IncomingMessage, ServerResponse } from 'http';
import { adminClient, prisma } from '@wheleers/db';
import { extractAdminId } from './admin-auth.route';
import { verifyLocalAccessToken } from '../auth/local';
import { readJsonBody, sendJson } from './utils';
import { getString, isRecord } from '../utils/object';
import type { RedisClient } from '../redis/client';
import {
  ADMIN_PUSH_KINDS, EXPO_TOKEN_PATTERN, MAX_DEVICES_PER_ADMIN, adminPushOn, adminPushTokenSet, isAdminPushKind, kindsFor, testPush, type PushDeps,
} from '../admin/push';

/**
 * Push for the Wheelers Admin app (admin/push.ts), behind the admin session door:
 *
 *   POST   /admin/me/push-device         { expoPushToken, platform: 'ios'|'android', deviceName? }
 *                                        a token belongs to the admin who registered it last
 *   DELETE /admin/me/push-device         { expoPushToken }   sign out removes it (only this admin's)
 *   GET    /admin/me/notifications       -> { kinds: [{ kind, label, on }], devices: [{ platform, deviceName, lastSeenAt }] }
 *                                        only the kinds this admin's role, switches and grants let them see; off until switched on
 *   PUT    /admin/me/notifications       { kind, on }
 *   POST   /admin/me/notifications/test  a test push to this admin's own phones
 */

interface Deps { jwtSecret: string; redis: RedisClient; pushDeps?: PushDeps }

const TAKEOVER_PROTECTED_MS = 30 * 24 * 60 * 60 * 1000;
const PATHS = new Set(['/admin/me/push-device', '/admin/me/notifications', '/admin/me/notifications/test']);

/** At most `max` in `seconds` per key. Redis down: let it through (these are not guessable secrets). */
async function allowed(redis: RedisClient, key: string, max: number, seconds: number): Promise<boolean> {
  try {
    const n = Number(await redis.send('EVAL', "local n = redis.call('INCR', KEYS[1]) if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end return n", '1', key, String(seconds)));
    return !Number.isFinite(n) || n <= max;
  } catch {
    return true;
  }
}
const TOO_MANY = { error: 'Too many tries. Wait a minute.', code: 'TOO_MANY_TRIES' };

export async function handleAdminPushRoute(req: IncomingMessage, res: ServerResponse, deps: Deps, url: URL): Promise<boolean> {
  const path = url.pathname;
  if (!PATHS.has(path)) return false;
  const method = (req.method ?? 'GET').toUpperCase();
  const okMethod = path === '/admin/me/push-device' ? method === 'POST' || method === 'DELETE'
    : path === '/admin/me/notifications' ? method === 'GET' || method === 'PUT'
      : method === 'POST';
  if (!okMethod) { sendJson(res, 405, { error: 'Method not allowed' }); return true; }

  const adminId = extractAdminId(req, deps.jwtSecret);
  const admin = adminId ? await adminClient.findById(adminId) : null;
  if (!admin?.active) { sendJson(res, 401, { error: 'Unauthorized' }); return true; }

  let body: Record<string, unknown> = {};
  if (method !== 'GET') {
    const read = await readJsonBody(req).catch(() => null);
    if (!isRecord(read)) { sendJson(res, 400, { error: 'Body must be a JSON object' }); return true; }
    body = read;
  }

  if (path === '/admin/me/push-device') {
    // A login from before the password was changed or reset, or an admin who must change their password, may not
    // register a phone (the same test as the door's adminSessionRefuses: iat against passwordChangedAt, in whole seconds).
    if (method === 'POST') {
      let iat = 0;
      try { iat = verifyLocalAccessToken((req.headers.authorization ?? '').slice(7), deps.jwtSecret).iat; } catch { /* extractAdminId passed it already */ }
      if (admin.passwordChangedAt && iat < Math.floor(admin.passwordChangedAt.getTime() / 1000)) {
        sendJson(res, 401, { error: 'You were signed out. Sign in again.', code: 'SIGNED_OUT' });
        return true;
      }
      if (admin.mustChangePassword === true) {
        sendJson(res, 403, { error: 'Set a new password first.', code: 'PASSWORD_CHANGE_REQUIRED' });
        return true;
      }
    }
    if (!(await allowed(deps.redis, `admin:push-device:${admin.id}`, 30, 900))) { sendJson(res, 429, TOO_MANY); return true; }
    const token = (getString(body, 'expoPushToken') ?? '').trim();
    if (!EXPO_TOKEN_PATTERN.test(token)) { sendJson(res, 400, { error: 'expoPushToken must be a valid Expo push token.', code: 'BAD_TOKEN' }); return true; }
    if (method === 'DELETE') {
      await prisma.adminPushDevice.deleteMany({ where: { expoPushToken: token, adminId: admin.id } });
      sendJson(res, 200, { ok: true });
      return true;
    }
    const platform = getString(body, 'platform');
    if (platform !== 'ios' && platform !== 'android') { sendJson(res, 400, { error: 'platform must be ios or android.', code: 'BAD_PLATFORM' }); return true; }
    const deviceName = (getString(body, 'deviceName') ?? '').trim().slice(0, 80) || null;
    // No silent takeover: a token another admin used in the last 30 days, and that is still on, is not moved.
    const held = await prisma.adminPushDevice.findUnique({ where: { expoPushToken: token }, select: { adminId: true, enabled: true, lastSeenAt: true } });
    const holder = held && held.adminId !== admin.id ? await adminClient.findById(held.adminId) : null;
    if (held && held.adminId !== admin.id && holder?.active !== false && held.enabled && Date.now() - held.lastSeenAt.getTime() < TAKEOVER_PROTECTED_MS) {
      sendJson(res, 409, { error: 'That phone is signed in to another admin. They must sign out of it first.', code: 'TOKEN_IN_USE' });
      return true;
    }
    // One statement: the token moves to this admin if another had it.
    await prisma.adminPushDevice.upsert({
      where: { expoPushToken: token },
      create: { adminId: admin.id, expoPushToken: token, platform, deviceName },
      update: { adminId: admin.id, platform, deviceName, enabled: true, lastSeenAt: new Date() },
    });
    // A handful of phones each: the oldest beyond that are turned off.
    const mine = await prisma.adminPushDevice.findMany({ where: { adminId: admin.id, enabled: true }, orderBy: { lastSeenAt: 'desc' }, select: { id: true }, skip: MAX_DEVICES_PER_ADMIN });
    if (mine.length > 0) await prisma.adminPushDevice.updateMany({ where: { id: { in: mine.map((d) => d.id) } }, data: { enabled: false } });
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (path === '/admin/me/notifications' && method === 'GET') {
    const [kinds, settings, devices] = await Promise.all([
      kindsFor(admin),
      prisma.adminNotificationSetting.findMany({ where: { adminId: admin.id }, select: { kind: true, on: true } }),
      prisma.adminPushDevice.findMany({ where: { adminId: admin.id, enabled: true }, orderBy: { lastSeenAt: 'desc' }, take: MAX_DEVICES_PER_ADMIN, select: { platform: true, deviceName: true, lastSeenAt: true } }),
    ]);
    const on = new Map(settings.map((s) => [s.kind, s.on]));
    sendJson(res, 200, {
      kinds: kinds.map((kind) => ({ kind, label: ADMIN_PUSH_KINDS[kind].label, on: on.get(kind) === true })),
      devices: devices.map((d) => ({ platform: d.platform, deviceName: d.deviceName, lastSeenAt: d.lastSeenAt.toISOString() })),
    });
    return true;
  }

  if (path === '/admin/me/notifications' && method === 'PUT') {
    if (!(await allowed(deps.redis, `admin:push-setting:${admin.id}`, 60, 60))) { sendJson(res, 429, TOO_MANY); return true; }
    const kind = body['kind'];
    const on = body['on'];
    if (!isAdminPushKind(kind) || typeof on !== 'boolean') { sendJson(res, 400, { error: 'Send a kind and on: true or false.', code: 'BAD_REQUEST' }); return true; }
    if (!(await kindsFor(admin)).includes(kind)) { sendJson(res, 403, { error: 'That one is not for your areas.', code: 'NOT_YOURS' }); return true; }
    await prisma.adminNotificationSetting.upsert({
      where: { adminId_kind: { adminId: admin.id, kind } },
      create: { adminId: admin.id, kind, on },
      update: { on },
    });
    sendJson(res, 200, { ok: true, kind, on });
    return true;
  }

  // POST /admin/me/notifications/test
  if (!(await allowed(deps.redis, `admin:push-test:${admin.id}`, 5, 60))) { sendJson(res, 429, TOO_MANY); return true; }
  if (!adminPushOn()) { sendJson(res, 503, { error: 'Admin notifications are not switched on yet.', code: 'PUSH_OFF' }); return true; }
  if (!adminPushTokenSet()) { sendJson(res, 503, { error: 'Admin notifications are not ready on the server yet.', code: 'PUSH_NOT_READY' }); return true; }
  const result = await testPush(admin.id, deps.pushDeps).catch(() => null);
  if (!result) { sendJson(res, 502, { error: 'Could not reach the push service. Try again.', code: 'PUSH_FAILED' }); return true; }
  if (result.devices === 0) { sendJson(res, 409, { error: 'This phone is not registered for notifications yet.', code: 'NO_DEVICE' }); return true; }
  sendJson(res, 200, { ok: true, sent: result.sent });
  return true;
}
