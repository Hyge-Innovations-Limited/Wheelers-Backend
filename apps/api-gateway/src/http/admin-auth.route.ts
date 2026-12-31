import type { IncomingMessage, ServerResponse } from 'http';
import { adminActivityClient, adminClient } from '@wheleers/db';
import { hashPassword, verifyPassword, createLocalAccessToken, verifyLocalAccessToken } from '../auth/local';
import { isRecord, getString } from '../utils/object';
import { readJsonBody, sendJson } from './utils';
import { adminMarkCode, clientIp, recordAdminActivity, type AdminRoleName } from '../admin/activity';
import { supportDeskAllows } from '../admin/support-desk';
import { deviceLabel, effectiveAccess, isAdminSwitch, switchFor, type AdminAccess, type AdminSwitch } from '../admin/access';
import { activeGrants, grantCovers, useGrant, userIdInPath } from '../admin/access-requests';
import { authenticatorRequired, signTicket } from '../admin/authenticator';
import { watermarkFor } from '../admin/watermark';
import { notifyAdminsLater } from '../admin/push';

/** Who is asking: their ID (null for the bootstrap key), name, role and switches (admin/access). */
export interface AdminAuth {
  adminId: string | null;
  adminName: string;
  role: AdminRoleName;
  access?: AdminAccess;
  /** The admin's sign-in name (null for the API key). */
  username?: string | null;
}

/** May this admin use that area? Owners always; others by their switches (the role's defaults when none were read). */
export function adminMay(auth: Pick<AdminAuth, 'role' | 'access'>, area: AdminSwitch): boolean {
  if (auth.role === 'OWNER') return true;
  return (auth.access ?? effectiveAccess(auth.role, null))[area];
}

/**
 * The door rule for one admin and one /admin request: support only gets the
 * support desk, plus any area an owner switched on for them; anyone but an
 * owner is refused an area switched off for them.
 */
async function adminMayUsePath(
  admin: { id: string; role: AdminRoleName; access?: unknown },
  method: string | undefined,
  path: string,
  // At the door only: a one-use grant (freeze, unfreeze, sign-out) is spent by the request it lets through.
  spend = false,
): Promise<boolean> {
  if (admin.role === 'OWNER') return true;
  const access = effectiveAccess(admin.role, admin.access);
  let area = switchFor(method, path);
  // Staff without "User IDs and details" do not get a person's page by the support desk's look-up either.
  if (!area && admin.role === 'STAFF' && /^\/admin\/desk\/people\/[^/]+(\/|$)/.test(path)) area = 'user-details';
  if (area) {
    if (access[area]) return true;
    // Switched off: an owner may have said yes to this admin's ask (admin/access-requests).
    const grant = grantCovers(await activeGrants(admin.id), area, userIdInPath(path));
    if (!grant) return false;
    // Freeze, unfreeze and sign-out are POSTs: anything else is refused without spending the grant.
    if (area === 'user-actions') return method === 'POST' && (!spend || await useGrant(grant, admin.id));
    return true;
  }
  if (admin.role === 'SUPPORT') return supportDeskAllows(method, path);
  return true;
}

/** The switches with any area an owner allowed for the hour added (one-person grants are checked per request). */
async function accessWithGrants(admin: { id: string; role: AdminRoleName; access?: unknown }): Promise<AdminAccess> {
  const access = effectiveAccess(admin.role, admin.access);
  if (admin.role === 'OWNER' || Object.values(access).every(Boolean)) return access;
  for (const grant of await activeGrants(admin.id).catch(() => [])) {
    if (grant.userId === null && isAdminSwitch(grant.area)) access[grant.area] = true;
  }
  return access;
}

/** An admin login lasts two hours; then the dashboard asks for the password again. */
export const ADMIN_SESSION_SECONDS = 2 * 60 * 60;

/**
 * The answer to a sign-in that passed (the password, and the code when the app is on): the device
 * noted (a non-owner on a device not seen before is flagged for the owners), and the token.
 */
export async function sendAdminLogin(
  req: IncomingMessage,
  res: ServerResponse,
  admin: { id: string; username: string; name: string; role: AdminRoleName; access: unknown; totpEnabledAt: Date | null; mustChangePassword: boolean },
  jwtSecret: string,
  rawDeviceId: string,
  via?: 'app' | 'backup',
): Promise<void> {
  const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : null;
  const deviceId = /^[A-Za-z0-9_-]{8,64}$/.test(rawDeviceId) ? rawDeviceId : null;
  const newDevice = deviceId && admin.role !== 'OWNER'
    ? !(await adminActivityClient.hasLoginFromDevice(admin.id, deviceId).catch(() => true))
    : false;
  recordAdminActivity({
    adminId: admin.id, adminName: admin.name, kind: 'login', ip: clientIp(req),
    detail: { device: deviceLabel(userAgent), deviceId, userAgent, ...(newDevice ? { newDevice: true } : {}), ...(via ? { code: via } : {}) },
    // A backup code used is flagged too: the phone may be lost.
    flagged: Boolean(newDevice) || via === 'backup',
  });

  if (newDevice) notifyAdminsLater('new-device-signin', { title: 'New sign-in', body: 'Your account was signed in on a new device.', url: '/admin/dashboard/account', adminId: admin.id });

  const accessToken = createLocalAccessToken(admin.id, jwtSecret, ADMIN_SESSION_SECONDS);

  sendJson(res, 200, {
    accessToken,
    tokenType: 'Bearer',
    // The dashboard logs out on its own at this moment; the server refuses the token after it anyway.
    expiresAt: new Date(Date.now() + ADMIN_SESSION_SECONDS * 1000).toISOString(),
    admin: {
      id: admin.id,
      username: admin.username,
      name: admin.name,
      role: admin.role,
      markCode: adminMarkCode(admin.id, jwtSecret),
      watermark: watermarkFor(admin.username),
      access: effectiveAccess(admin.role, admin.access),
      ...adminSecurity(admin),
    },
  });
}

/** What the dashboard needs to know about this admin's sign-in safety (/admin/login, /admin/me). */
export function adminSecurity(admin: { role: AdminRoleName; totpEnabledAt: Date | null; mustChangePassword: boolean }) {
  const authenticator = Boolean(admin.totpEnabledAt);
  return {
    authenticator,
    mustSetUpAuthenticator: !authenticator && authenticatorRequired(admin.role),
    mustChangePassword: admin.mustChangePassword === true,
  };
}

interface AdminAuthDeps {
  jwtSecret: string;
  adminApiKey: string;
}

/**
 * POST /admin/login
 * Authenticates an admin user with username/password.
 * Returns a JWT access token.
 */
export async function handleAdminLoginRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AdminAuthDeps,
): Promise<void> {
  try {
    const rawBody = await readJsonBody(req);
    if (!isRecord(rawBody)) {
      sendJson(res, 400, { error: 'Body must be a JSON object' });
      return;
    }

    const username = getString(rawBody, 'username')?.trim().toLowerCase();
    const password = getString(rawBody, 'password');

    if (!username || !password) {
      sendJson(res, 400, { error: 'username and password are required' });
      return;
    }

    const admin = await adminClient.findByUsername(username);
    const valid = admin?.active ? await verifyPassword(password, admin.passwordHash) : false;
    if (!admin || !admin.active || !valid) {
      recordAdminActivity({ adminId: admin?.id ?? null, adminName: admin?.name ?? username, kind: 'login-failed', ip: clientIp(req), detail: { username } });
      sendJson(res, 401, { error: 'Invalid username or password' });
      return;
    }
    const rawDeviceId = getString(rawBody, 'deviceId')?.trim() ?? '';
    // The authenticator app on: the password was right, now the code (POST /admin/login/code).
    if (admin.totpEnabledAt && admin.totpSecret) {
      recordAdminActivity({ adminId: admin.id, adminName: admin.name, kind: 'login-password', ip: clientIp(req), detail: { username } });
      sendJson(res, 200, { needsCode: true, ticket: signTicket(admin.id, deps.jwtSecret) });
      return;
    }
    await sendAdminLogin(req, res, admin, deps.jwtSecret, rawDeviceId);
  } catch (error) {
    console.error('[admin-auth] login failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    sendJson(res, 500, { error: 'Login failed' });
  }
}

/**
 * POST /admin/create-admin
 * Creates a new admin user. Requires x-admin-key header (bootstrap key).
 * This is how you create the first admin users.
 *
 * Body: { username, password, name }
 */
export async function handleCreateAdminRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AdminAuthDeps,
): Promise<void> {
  // Only the bootstrap API key can create admin users
  const key = req.headers['x-admin-key'] as string | undefined;
  if (key !== deps.adminApiKey || !deps.adminApiKey) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  try {
    const rawBody = await readJsonBody(req);
    if (!isRecord(rawBody)) {
      sendJson(res, 400, { error: 'Body must be a JSON object' });
      return;
    }

    const username = getString(rawBody, 'username')?.trim().toLowerCase();
    const password = getString(rawBody, 'password');
    const name = getString(rawBody, 'name')?.trim();
    // New admins are staff unless the bootstrap call says otherwise.
    const asked = getString(rawBody, 'role');
    const role: AdminRoleName = asked === 'OWNER' || asked === 'SUPPORT' ? asked : 'STAFF';

    if (!username || !password || !name) {
      sendJson(res, 400, { error: 'username, password, and name are required' });
      return;
    }

    if (username.length < 3 || !/^[a-z][a-z0-9_]*$/.test(username)) {
      sendJson(res, 400, { error: 'Username must be 3+ chars, lowercase, starting with a letter' });
      return;
    }

    if (password.length < 8) {
      sendJson(res, 400, { error: 'Password must be at least 8 characters' });
      return;
    }

    const existing = await adminClient.findByUsername(username);
    if (existing) {
      sendJson(res, 409, { error: 'Username already taken' });
      return;
    }

    const passwordHash = await hashPassword(password);
    const admin = await adminClient.create({ username, passwordHash, name, role });

    sendJson(res, 201, {
      admin: {
        id: admin.id,
        username: admin.username,
        name: admin.name,
        role: admin.role,
      },
    });
  } catch (error) {
    console.error('[admin-auth] create admin failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    sendJson(res, 500, { error: 'Failed to create admin' });
  }
}

/**
 * Extracts and verifies admin user from Bearer token.
 * Returns admin ID or null.
 */
export function extractAdminId(req: IncomingMessage, jwtSecret: string): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) return null;

  try {
    const payload = verifyLocalAccessToken(authHeader.slice(7), jwtSecret);
    // Two hours from login, whatever the token says: admin tokens issued
    // before sessions were short carry a 30-day expiry.
    if (Math.floor(Date.now() / 1000) - payload.iat > ADMIN_SESSION_SECONDS) return null;
    return payload.sub;
  } catch {
    return null;
  }
}

const pathOf = (req: IncomingMessage) => new URL(req.url ?? '/', 'http://localhost').pathname;

/** While an admin must set up the authenticator or change their password: only these (Account). */
const SETUP_PATHS: Array<[string, string]> = [
  ['GET', '/admin/me'],
  ['POST', '/admin/me/authenticator/start'],
  ['POST', '/admin/me/authenticator/confirm'],
  ['POST', '/admin/me/password'],
  ['POST', '/admin/activity'],
];

/**
 * Checked at the door for every /admin path but the sign-in ones (index.ts), before the others:
 *  - a login from before the admin's password was changed or reset: 401, signed out everywhere;
 *  - an admin who must set up the authenticator (ADMIN_AUTHENTICATOR_REQUIRED) or change a
 *    password reset on the server: 403 with the reason, except the Account calls.
 * Null: let it through to the other doors.
 */
export async function adminSessionRefuses(req: IncomingMessage, jwtSecret: string): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) return null;
  let payload: { sub: string; iat: number };
  try {
    payload = verifyLocalAccessToken(authHeader.slice(7), jwtSecret);
  } catch {
    return null;
  }
  const admin = await adminById(payload.sub).catch(() => null);
  if (!admin?.active) return null;
  if (admin.passwordChangedAt && payload.iat < Math.floor(admin.passwordChangedAt.getTime() / 1000)) {
    return { status: 401, body: { error: 'You were signed out. Sign in again.', code: 'SIGNED_OUT' } };
  }
  const security = adminSecurity(admin);
  if (!security.mustChangePassword && !security.mustSetUpAuthenticator) return null;
  const method = (req.method ?? 'GET').toUpperCase();
  const path = pathOf(req);
  if (SETUP_PATHS.some(([m, p]) => m === method && p === path)) return null;
  return security.mustChangePassword
    ? { status: 403, body: { error: 'Set a new password first.', code: 'PASSWORD_CHANGE_REQUIRED' } }
    : { status: 403, body: { error: 'Set up your authenticator app first.', code: 'AUTHENTICATOR_REQUIRED' } };
}

/**
 * A support login asking the server for anything outside the support desk.
 * Checked once at the door for every /admin path, so it is refused with 403
 * (not 401, which would sign them out) before any route runs.
 */
export async function supportDeskRefuses(req: IncomingMessage, jwtSecret: string): Promise<boolean> {
  const adminId = extractAdminId(req, jwtSecret);
  if (!adminId) return false;
  const admin = await adminClient.findById(adminId);
  if (!admin?.active || admin.role !== 'SUPPORT') return false;
  const allowed = await adminMayUsePath(admin, req.method, pathOf(req), true);
  // Let through here: the route's own check (verifyAdminAuth) does not ask again, so a one-use grant spent here still counts.
  if (allowed) passedDoor.add(req);
  return !allowed;
}

/** Requests a support login was let through at the door (supportDeskRefuses). */
const passedDoor = new WeakSet<IncomingMessage>();

/**
 * A staff login asking for an area an owner switched off for them (admin/access).
 * Checked at the door with supportDeskRefuses, so it is a 403, not a sign-out.
 */
export async function adminAccessRefuses(req: IncomingMessage, jwtSecret: string): Promise<boolean> {
  const adminId = extractAdminId(req, jwtSecret);
  if (!adminId) return false;
  const admin = await adminById(adminId);
  return Boolean(admin?.active && admin.role === 'STAFF' && !(await adminMayUsePath(admin, req.method, pathOf(req), true)));
}

/**
 * Verifies the request is from an authenticated admin (JWT) or has the bootstrap API key.
 * Returns the admin's name for audit logging, or null if unauthorized.
 */
/**
 * The admin behind a token, kept 15 seconds: every admin request asks, and a
 * dashboard opens ten at once (3,600 lookups a day that each waited for a
 * database connection). A role change or a deactivation here is seen at once
 * by this process (forgetAdmin), by the other gateway process within 15 seconds.
 */
const ADMIN_KEEP_MS = 15_000;
const knownAdmins = new Map<string, { at: number; admin: Awaited<ReturnType<typeof adminClient.findById>> }>();

async function adminById(id: string) {
  const hit = knownAdmins.get(id);
  if (hit && Date.now() - hit.at < ADMIN_KEEP_MS) return hit.admin;
  const admin = await adminClient.findById(id);
  knownAdmins.set(id, { at: Date.now(), admin });
  if (knownAdmins.size > 500) knownAdmins.delete(knownAdmins.keys().next().value!);
  return admin;
}

/** After changing an admin (role, active, password): the next request reads them fresh. */
export function forgetAdmin(id: string): void {
  knownAdmins.delete(id);
}

export async function verifyAdminAuth(
  req: IncomingMessage,
  deps: AdminAuthDeps,
): Promise<AdminAuth | null> {
  // Try JWT first
  const adminId = extractAdminId(req, deps.jwtSecret);
  if (adminId) {
    const admin = await adminById(adminId);
    if (admin?.active) {
      // Support only gets the support desk (and what an owner switched on), whichever route asks.
      if (admin.role === 'SUPPORT' && !passedDoor.has(req) && !(await adminMayUsePath(admin, req.method, pathOf(req)))) return null;
      return { adminId: admin.id, adminName: admin.name, role: admin.role, access: await accessWithGrants(admin), username: admin.username };
    }
  }

  // Fall back to API key (bootstrap): it can do anything an owner can.
  const key = req.headers['x-admin-key'] as string | undefined;
  if (key === deps.adminApiKey && deps.adminApiKey) {
    return { adminId: null, adminName: 'api-key', role: 'OWNER', access: effectiveAccess('OWNER', null), username: null };
  }

  return null;
}
