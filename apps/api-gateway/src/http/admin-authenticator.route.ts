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

/**
 * The authenticator app and passwords (Timi, 11 Dec 2026; admin/authenticator.ts):
 *
 *   POST /admin/login/code                { ticket, code, deviceId? }   the code after the password → the login
 *   POST /admin/me/authenticator/start                                   a new secret: { qrSvg, secret }
 *   POST /admin/me/authenticator/confirm  { code }                       on, with a code from it → { backupCodes } (shown once)
 *   POST /admin/me/password               { current, next, code? }      change it (the code too when the app is on)
 *   POST /admin/password/forgot           { username, code, next }      a new password with the app's code (or a backup code)
 *
 * Wrong codes count against the admin (five, then 15 minutes). A password change signs that admin
 * out everywhere else: the answer carries a new login for this browser. No "turn off": a lost
 * phone is cleared on the server (npm run admin:reset).
 */

export const ADMIN_PASSWORD_MIN = 12;

interface Deps {
  jwtSecret: string;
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
  await prisma.adminUser.update({ where: { id: adminId }, data: { passwordHash: await hashPassword(next), passwordChangedAt: changedAt, mustChangePassword: false } });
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
  if (path === '/admin/password/forgot') {
    const username = getString(body, 'username')?.trim().toLowerCase() ?? '';
    const next = getString(body, 'next');
    const admin = username ? await adminClient.findByUsername(username) : null;
    // One answer for an unknown name and for no app, so the page does not say which names exist.
    if (!admin?.active || !admin.totpEnabledAt) {
      recordAdminActivity({ adminId: admin?.id ?? null, adminName: admin?.name ?? username, kind: 'password-reset-failed', ip, detail: { username } });
      sendJson(res, 403, { error: 'Wrong username or code.', code: 'WRONG_CODE' });
      return true;
    }
    const problem = passwordProblem(next, admin.username);
    if (problem) {
      sendJson(res, 400, { error: problem, code: 'WEAK_PASSWORD' });
      return true;
    }
    const check = await checkAdminCode(admin, body.code);
    if (!check.ok) {
      recordAdminActivity({ adminId: admin.id, adminName: admin.name, kind: 'password-reset-failed', ip, detail: { username, why: check.code } });
      const status = check.code === 'WRONG_CODE' ? 403 : check.status;
      sendJson(res, status, { error: check.code === 'WRONG_CODE' ? 'Wrong username or code.' : check.error, code: check.code, ...(check.triesLeft !== undefined ? { triesLeft: check.triesLeft } : {}) });
      return true;
    }
    await setPassword(admin.id, next!);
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
    const secret = newSecret();
    await prisma.adminUser.update({ where: { id: admin.id }, data: { totpPending: encryptSecret(secret) } });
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
    const code = (getString(body, 'code') ?? '').replace(/\s/g, '');
    const step = matchStep(secret, code);
    if (step === null) {
      sendJson(res, 403, { error: 'Wrong code. Type the 6 digits the app shows now.', code: 'WRONG_CODE' });
      return true;
    }
    const backupCodes = newBackupCodes();
    // Only while still pending and off: two confirms at once give one set of backup codes.
    const on = await prisma.adminUser.updateMany({
      where: { id: admin.id, totpEnabledAt: null, totpPending: admin.totpPending },
      data: {
        totpSecret: admin.totpPending, totpPending: null, totpEnabledAt: new Date(), totpLastStep: step,
        totpBackupCodes: backupCodes.map((c) => hashBackupCode(admin.id, c)), totpFails: 0, totpBlockedUntil: null,
      },
    });
    if (on.count !== 1) {
      sendJson(res, 409, { error: 'Start again: scan a new QR code.', code: 'NO_PENDING' });
      return true;
    }
    forgetAdmin(admin.id);
    recordAdminActivity({ adminId: admin.id, adminName: admin.name, kind: 'authenticator-on', ip });
    sendJson(res, 200, { authenticator: true, backupCodes });
    return true;
  }

  // POST /admin/me/password
  const current = getString(body, 'current');
  const next = getString(body, 'next');
  // After a reset on the server, the one-time password is the current one.
  if (!current || !(await verifyPassword(current, admin.passwordHash))) {
    recordAdminActivity({ adminId: admin.id, adminName: admin.name, kind: 'password-change-failed', ip, detail: { why: 'current' } });
    sendJson(res, 403, { error: 'Your current password is wrong.', code: 'WRONG_PASSWORD' });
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
