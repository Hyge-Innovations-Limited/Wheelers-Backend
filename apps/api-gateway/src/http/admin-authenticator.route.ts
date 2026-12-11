import type { IncomingMessage, ServerResponse } from 'http';
import QRCode from 'qrcode';
import { adminClient, prisma } from '@wheleers/db';
import { createLocalAccessToken, hashPassword, verifyPassword } from '../auth/local';
import { clientIp, recordAdminActivity } from '../admin/activity';
import {
  authenticatorReady, base32Encode, checkAdminCode, decryptSecret, encryptSecret, hashBackupCode, matchStep,
  newBackupCodes, newSecret, otpauthUrl, readTicket,
} from '../admin/authenticator';
import { ADMIN_SESSION_SECONDS, extractAdminId, forgetAdmin, sendAdminLogin } from './admin-auth.route';
import { readJsonBody, sendJson } from './utils';
import { getString, isRecord } from '../utils/object';
import type { RedisClient } from '../redis/client';

/**
 * The authenticator app and passwords (Timi, 11 Dec 2026; admin/authenticator.ts):
 *
 *   POST /admin/login/code                { ticket, code, deviceId? }   the code after the password → the login
 *   POST /admin/me/authenticator/start    { current }                   a new secret: { qrSvg, secret } (the password again)
 *   POST /admin/me/authenticator/confirm  { code }                       on, with a code from it → { backupCodes } (shown once)
 *                                                                        and a new login: every other login signed out
 *   POST /admin/me/password               { current, next, code? }      change it (the code too when the app is on)
 *   POST /admin/password/forgot           { username, code, next }      a new password with the app's code (or a backup code)
 *
 * Wrong codes count against the admin (five, then 15 minutes), except on forgot password, which
 * counts per username and per address in Redis (a stranger cannot lock an admin out of sign-in).
 * The current password: five wrong, then 15 minutes. A password change signs that admin out
 * everywhere else: the answer carries a new login for this browser. No "turn off": a lost phone
 * is cleared on the server (npm run admin:reset).
 */

export const ADMIN_PASSWORD_MIN = 12;

interface Deps {
  jwtSecret: string;
  redis: RedisClient;
}

const LIMIT_SECONDS = 15 * 60;
const PASSWORD_TRIES = 5;
const FORGOT_TRIES_PER_NAME = 5;
const FORGOT_TRIES_PER_ADDRESS = 10;
const CODE_TRIES_PER_ADDRESS = 30;
const CONFIRM_TRIES = 5;

/**
 * One try taken from a Redis count that lives 15 minutes from the first. One atomic step (a
 * script): the count and its end are set together, so a count can never live on without an end
 * (adversary re-audit: SET NX then INCR could leave one at the window's edge, blocking for good).
 * Redis down: 'down' (the caller refuses where a guess could get through).
 */
const TAKE_TRY = "local n = redis.call('INCR', KEYS[1]) if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end return n";
/** The count after this try, or null when Redis cannot be reached. */
async function countTry(redis: RedisClient, key: string): Promise<number | null> {
  try {
    const n = Number(await redis.send('EVAL', TAKE_TRY, '1', key, String(LIMIT_SECONDS)));
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}
async function takeTry(redis: RedisClient, key: string, max: number): Promise<'ok' | 'blocked' | 'down'> {
  const n = await countTry(redis, key);
  if (n === null) return 'down';
  return n > max ? 'blocked' : 'ok';
}

const TOO_MANY = { error: 'Too many tries. Try again in 15 minutes.', code: 'TOO_MANY_TRIES' };
const BUSY = { error: 'Try again in a minute.', code: 'UNAVAILABLE' };
const passwordTriesKey = (adminId: string) => `admin:password-tries:${adminId}`;

/** The current password, five wrong at most in 15 minutes. Null: right (the count starts again). */
async function currentPasswordRefused(redis: RedisClient, admin: { id: string; passwordHash: string }, current: string | undefined): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const taken = await takeTry(redis, passwordTriesKey(admin.id), PASSWORD_TRIES);
  if (taken === 'down') return { status: 503, body: BUSY };
  if (taken === 'blocked') return { status: 429, body: TOO_MANY };
  if (!current || !(await verifyPassword(current, admin.passwordHash))) return { status: 403, body: { error: 'Your current password is wrong.', code: 'WRONG_PASSWORD' } };
  await redis.del(passwordTriesKey(admin.id)).catch(() => undefined);
  return null;
}

const PATHS = new Set(['/admin/login/code', '/admin/me/authenticator/start', '/admin/me/authenticator/confirm', '/admin/me/password', '/admin/password/forgot']);

function passwordProblem(next: string | undefined, username: string): string | null {
  if (!next || next.length < ADMIN_PASSWORD_MIN) return `Use at least ${ADMIN_PASSWORD_MIN} characters.`;
  if (next.length > 200) return 'That password is too long.';
  // The sign-in page trims what is typed: a space at either end would never match.
  if (next !== next.trim()) return 'No space at the start or end.';
  if (next.toLowerCase().includes(username.toLowerCase())) return 'Do not put your username in it.';
  return null;
}

async function setPassword(adminId: string, next: string): Promise<Date> {
  // Whole seconds: a login made in the same second as this change is the new one (adminSessionRefuses).
  const changedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
  const passwordHash = await hashPassword(next);
  // A new password turns the admin's push phones off: a lost phone stops getting alerts once the password is changed.
  await prisma.$transaction([
    prisma.adminUser.update({ where: { id: adminId }, data: { passwordHash, passwordChangedAt: changedAt, mustChangePassword: false } }),
    prisma.adminPushDevice.updateMany({ where: { adminId }, data: { enabled: false } }),
  ]);
  forgetAdmin(adminId);
  return changedAt;
}

export async function handleAdminAuthenticatorRoute(req: IncomingMessage, res: ServerResponse, deps: Deps, url: URL): Promise<boolean> {
  const path = url.pathname;
  if (!PATHS.has(path)) return false;
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return true;
  }
  const body = await readJsonBody(req).catch(() => null);
  if (!isRecord(body)) {
    sendJson(res, 400, { error: 'Body must be a JSON object' });
    return true;
  }
  const ip = clientIp(req);

  // ── The code after the password ──────────────────────────────────────────
  if (path === '/admin/login/code') {
    // Per address too (the admin's own count is on its row): 'down' lets it through, the row still counts.
    if (await takeTry(deps.redis, `admin:code-ip:${ip}`, CODE_TRIES_PER_ADDRESS) === 'blocked') {
      sendJson(res, 429, TOO_MANY);
      return true;
    }
    const ticket = readTicket(body.ticket, deps.jwtSecret);
    const admin = ticket ? await adminClient.findById(ticket.adminId) : null;
    if (!ticket || !admin?.active || !admin.totpEnabledAt) {
      sendJson(res, 401, { error: 'Sign in again.', code: 'TICKET_EXPIRED' });
      return true;
    }
    if (admin.passwordChangedAt && ticket.iat < Math.floor(admin.passwordChangedAt.getTime() / 1000)) {
      sendJson(res, 401, { error: 'Sign in again.', code: 'TICKET_EXPIRED' });
      return true;
    }
    const check = await checkAdminCode(admin, body.code);
    if (!check.ok) {
      recordAdminActivity({ adminId: admin.id, adminName: admin.name, kind: 'login-failed', ip, detail: { username: admin.username, why: check.code }, flagged: check.code === 'TOO_MANY_TRIES' });
      sendJson(res, check.status, { error: check.error, code: check.code, ...(check.triesLeft !== undefined ? { triesLeft: check.triesLeft } : {}) });
      return true;
    }
    await sendAdminLogin(req, res, admin, deps.jwtSecret, getString(body, 'deviceId')?.trim() ?? '', check.via);
    return true;
  }

  // ── Forgot password: the app's code is the proof ─────────────────────────
  // Its own count (per username and per address, in Redis), never the admin's sign-in count: a
  // stranger guessing here cannot lock an admin out (adversary audit). Every refusal of a name or
  // a code is the same answer, so the page does not say which names exist or have the app.
  if (path === '/admin/password/forgot') {
    const username = getString(body, 'username')?.trim().toLowerCase() ?? '';
    const next = getString(body, 'next');
    const code = getString(body, 'code')?.trim() ?? '';
    if (!username || !code) {
      sendJson(res, 400, { error: 'Enter your username and the code from your authenticator app.', code: 'CODE_NEEDED' });
      return true;
    }
    const problem = passwordProblem(next, username);
    if (problem) {
      sendJson(res, 400, { error: problem, code: 'WEAK_PASSWORD' });
      return true;
    }
    const byAddress = await takeTry(deps.redis, `admin:forgot-ip:${ip}`, FORGOT_TRIES_PER_ADDRESS);
    const byName = byAddress === 'ok' ? await takeTry(deps.redis, `admin:forgot-name:${username}`, FORGOT_TRIES_PER_NAME) : byAddress;
    if (byName !== 'ok') {
      sendJson(res, byName === 'down' ? 503 : 429, byName === 'down' ? BUSY : TOO_MANY);
      return true;
    }
    const admin = await adminClient.findByUsername(username);
    const check = admin?.active && admin.totpEnabledAt ? await checkAdminCode(admin, code, Date.now(), { count: false }) : null;
    if (!admin || !check?.ok) {
      recordAdminActivity({ adminId: admin?.id ?? null, adminName: admin?.name ?? username, kind: 'password-reset-failed', ip, detail: { username, ...(check && !check.ok ? { why: check.code } : {}) } });
      sendJson(res, 403, { error: 'Wrong username or code.', code: 'WRONG_CODE' });
      return true;
    }
    await setPassword(admin.id, next!);
    await deps.redis.del(`admin:forgot-name:${username}`).catch(() => undefined);
    recordAdminActivity({ adminId: admin.id, adminName: admin.name, kind: 'password-reset', ip, flagged: true, detail: { how: check.via === 'backup' ? 'backup code' : 'authenticator' } });
    sendJson(res, 200, { ok: true });
    return true;
  }

  // ── Signed in from here ──────────────────────────────────────────────────
  const adminId = extractAdminId(req, deps.jwtSecret);
  const admin = adminId ? await adminClient.findById(adminId) : null;
  if (!admin?.active) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return true;
  }

  if (path === '/admin/me/authenticator/start') {
    if (admin.totpEnabledAt) {
      sendJson(res, 409, { error: 'Your authenticator is already set up.', code: 'ALREADY_ON' });
      return true;
    }
    if (!authenticatorReady()) {
      sendJson(res, 503, { error: 'The authenticator cannot be set up yet. Tell an owner.', code: 'NOT_CONFIGURED' });
      return true;
    }
    // The password again: a login taken from a browser alone cannot put its own app on this
    // admin and then reset the password with it (adversary audit).
    const refused = await currentPasswordRefused(deps.redis, admin, getString(body, 'current'));
    if (refused) {
      if (refused.status === 403) recordAdminActivity({ adminId: admin.id, adminName: admin.name, kind: 'authenticator-failed', ip, detail: { why: 'password' } });
      sendJson(res, refused.status, refused.body);
      return true;
    }
    const secret = newSecret();
    await prisma.adminUser.update({ where: { id: admin.id }, data: { totpPending: encryptSecret(secret) } });
    forgetAdmin(admin.id);
    // A new QR (the password was given again): its own five codes.
    await deps.redis.del(`admin:confirm-tries:${admin.id}`).catch(() => undefined);
    const link = otpauthUrl(admin.username, secret);
    const qrSvg = await QRCode.toString(link, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    sendJson(res, 200, { qrSvg, secret: base32Encode(secret).replace(/(.{4})/g, '$1 ').trim(), account: `Wheelers (${admin.username})` });
    return true;
  }

  if (path === '/admin/me/authenticator/confirm') {
    if (admin.totpEnabledAt) {
      sendJson(res, 409, { error: 'Your authenticator is already set up.', code: 'ALREADY_ON' });
      return true;
    }
    const secret = admin.totpPending ? decryptSecret(admin.totpPending) : null;
    if (!secret) {
      sendJson(res, 409, { error: 'Start again: scan a new QR code.', code: 'NO_PENDING' });
      return true;
    }
    // Five codes for one QR (adversary re-audit: without a limit, a login taken from a browser could
    // try every code against a setup left waiting). The fifth wrong one throws the QR away: a new
    // one needs the password again.
    // Only this QR is thrown away (adversary re-check: never a newer one the admin just started).
    const throwAway = async () => {
      await prisma.adminUser.updateMany({ where: { id: admin.id, totpEnabledAt: null, totpPending: admin.totpPending }, data: { totpPending: null } });
      forgetAdmin(admin.id);
    };
    const tried = await countTry(deps.redis, `admin:confirm-tries:${admin.id}`);
    if (tried === null) {
      sendJson(res, 503, BUSY);
      return true;
    }
    if (tried > CONFIRM_TRIES) {
      await throwAway();
      sendJson(res, 429, { error: 'Too many wrong codes. Start again: scan a new QR code.', code: 'TOO_MANY_TRIES' });
      return true;
    }
    const code = (getString(body, 'code') ?? '').replace(/\s/g, '');
    const step = matchStep(secret, code);
    if (step === null) {
      recordAdminActivity({ adminId: admin.id, adminName: admin.name, kind: 'authenticator-failed', ip, detail: { why: 'code' } });
      // The fifth wrong code throws the QR away at once (not only when a sixth comes in the same
      // 15 minutes: waiting the window out would otherwise give five more, again and again).
      if (tried >= CONFIRM_TRIES) {
        await throwAway();
        sendJson(res, 429, { error: 'Too many wrong codes. Start again: scan a new QR code.', code: 'TOO_MANY_TRIES' });
        return true;
      }
      sendJson(res, 403, { error: 'Wrong code. Type the 6 digits the app shows now.', code: 'WRONG_CODE' });
      return true;
    }
    const backupCodes = newBackupCodes();
    const hashed = backupCodes.map((c) => hashBackupCode(admin.id, c));
    if (hashed.some((h) => h === null)) {
      sendJson(res, 503, { error: 'The authenticator cannot be set up yet. Tell an owner.', code: 'NOT_CONFIGURED' });
      return true;
    }
    // Every other login of this admin is signed out (whole seconds, as setPassword): a login made
    // before the app was on cannot carry on without it. This browser gets a new one below.
    const changedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
    // Only while still pending and off: two confirms at once give one set of backup codes.
    const on = await prisma.adminUser.updateMany({
      where: { id: admin.id, totpEnabledAt: null, totpPending: admin.totpPending },
      data: {
        totpSecret: admin.totpPending, totpPending: null, totpEnabledAt: new Date(), totpLastStep: step,
        totpBackupCodes: hashed as string[], totpFails: 0, totpBlockedUntil: null, passwordChangedAt: changedAt,
      },
    });
    if (on.count !== 1) {
      sendJson(res, 409, { error: 'Start again: scan a new QR code.', code: 'NO_PENDING' });
      return true;
    }
    forgetAdmin(admin.id);
    recordAdminActivity({ adminId: admin.id, adminName: admin.name, kind: 'authenticator-on', ip, flagged: true });
    sendJson(res, 200, {
      authenticator: true, backupCodes,
      accessToken: createLocalAccessToken(admin.id, deps.jwtSecret, ADMIN_SESSION_SECONDS),
      expiresAt: new Date(Date.now() + ADMIN_SESSION_SECONDS * 1000).toISOString(),
    });
    return true;
  }

  // POST /admin/me/password
  const current = getString(body, 'current');
  const next = getString(body, 'next');
  // After a reset on the server, the one-time password is the current one.
  const refused = await currentPasswordRefused(deps.redis, admin, current);
  if (refused) {
    if (refused.status === 403) recordAdminActivity({ adminId: admin.id, adminName: admin.name, kind: 'password-change-failed', ip, detail: { why: 'current' } });
    sendJson(res, refused.status, refused.body);
    return true;
  }
  const problem = passwordProblem(next, admin.username) ?? (next === current ? 'Choose a password you have not used here.' : null);
  if (problem) {
    sendJson(res, 400, { error: problem, code: 'WEAK_PASSWORD' });
    return true;
  }
  if (admin.totpEnabledAt) {
    const check = await checkAdminCode(admin, body.code);
    if (!check.ok) {
      sendJson(res, check.status, { error: check.error, code: check.code, ...(check.triesLeft !== undefined ? { triesLeft: check.triesLeft } : {}) });
      return true;
    }
  }
  await setPassword(admin.id, next!);
  recordAdminActivity({ adminId: admin.id, adminName: admin.name, kind: 'password-changed', ip });
  // Every other login of this admin is now refused; this browser gets a fresh one.
  sendJson(res, 200, {
    accessToken: createLocalAccessToken(admin.id, deps.jwtSecret, ADMIN_SESSION_SECONDS),
    expiresAt: new Date(Date.now() + ADMIN_SESSION_SECONDS * 1000).toISOString(),
  });
  return true;
}
