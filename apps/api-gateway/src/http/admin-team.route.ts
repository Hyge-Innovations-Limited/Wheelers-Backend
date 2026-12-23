import type { IncomingMessage, ServerResponse } from 'http';
import { adminActivityClient, adminClient, prisma } from '@wheleers/db';
import { BALANCE_ACCESS_MS } from './admin-desk.route';
import { adminMarkCode, clientIp, recordAdminActivity } from '../admin/activity';
import { ADMIN_SWITCHES, cleanAccess, effectiveAccess, isAdminSwitch } from '../admin/access';
import { ACCESS_GRANT_MS, forgetGrants } from '../admin/access-requests';
import { adminSecurity, forgetAdmin, verifyAdminAuth, type AdminAuth } from './admin-auth.route';
import { readJsonBody, sendJson } from './utils';
import { notifyAdminsLater } from '../admin/push';
import { watermarkFor } from '../admin/watermark';

interface TeamDeps {
  adminApiKey: string;
  jwtSecret: string;
}

/**
 * The admin team:
 *   GET   /admin/me                     who is signed in, their role and mark code
 *   POST  /admin/activity               the dashboard reports a page opened or a screenshot shortcut
 *   GET   /admin/team                   owners: every admin, role, last seen, flags
 *   PATCH /admin/team/:id               owners: { role: OWNER | STAFF | SUPPORT }
 *   POST  /admin/team/:id/access        owners: { access: { users | user-details | user-actions | trip-recordings | feed | stellar: true | false | null } }
 *   GET   /admin/team/activity          owners: the timeline (?adminId&kind&flagged=1&before&limit)
 *   GET   /admin/team/flags             owners: flagged events in the last 24 hours and balance requests waiting (the sidebar badge)
 *   GET   /admin/team/trace?code=       owners: whose mark is this
 *   GET   /admin/team/balance-requests  owners: support asking to see someone's wallet balance
 *   POST  /admin/team/balance-requests/:id/approve|deny   owners: yes (for an hour) or no
 *   POST  /admin/access-requests        non-owners: { area, userId?, reason } ask for an area switched off for them
 *   GET   /admin/team/access-requests   owners: the asks, waiting first
 *   POST  /admin/team/access-requests/:id/approve|deny   owners: allow (an hour; freeze/sign-out once for that person) or refuse
 * Returns false when the path is not one of these.
 */
export async function handleAdminTeamRoute(req: IncomingMessage, res: ServerResponse, deps: TeamDeps, url: URL): Promise<boolean> {
  const path = url.pathname;
  const isTeam = path === '/admin/me' || path === '/admin/activity' || path === '/admin/access-requests' || path === '/admin/team' || path.startsWith('/admin/team/');
  if (!isTeam) return false;

  const auth = await verifyAdminAuth(req, deps);
  if (!auth) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return true;
  }

  if (path === '/admin/me' && req.method === 'GET') {
    const admin = auth.adminId ? await adminClient.findById(auth.adminId) : null;
    sendJson(res, 200, {
      id: auth.adminId,
      username: admin?.username ?? 'api-key',
      name: auth.adminName,
      role: auth.role,
      // The blog (admin-blog.route.ts): owners, and staff an owner let in.
      canBlog: auth.role === 'OWNER' || (auth.role === 'STAFF' && admin?.canBlog === true),
      // The switches (admin/access): the dashboard's menu and buttons follow these; the server checks them anyway.
      access: auth.access ?? effectiveAccess(auth.role, admin?.access ?? null),
      // Asking for access (admin/access-requests): what an owner allowed for now, and what is still waiting.
      ...(auth.adminId && auth.role !== 'OWNER' ? await myAccessRequests(auth.adminId) : { grants: [], pending: [] }),
      markCode: auth.adminId ? adminMarkCode(auth.adminId, deps.jwtSecret) : null,
      // The visible watermark with their name (admin/watermark.ts, ADMIN_WATERMARK).
      watermark: watermarkFor(admin?.username),
      // The authenticator app and a password to change (admin-authenticator.route).
      ...(admin ? adminSecurity(admin) : { authenticator: false, mustSetUpAuthenticator: false, mustChangePassword: false }),
    });
    return true;
  }

  if (path === '/admin/activity' && req.method === 'POST') {
    const body = ((await readJsonBody(req).catch(() => null)) ?? {}) as Record<string, unknown>;
    const page = typeof body.page === 'string' ? body.page.slice(0, 300) : null;
    if (body.kind === 'capture') {
      const key = typeof body.key === 'string' ? body.key.slice(0, 40) : null;
      recordCapture(auth, page, key, clientIp(req));
    } else if (body.kind === 'page' && page) {
      recordAdminActivity({ adminId: auth.adminId, adminName: auth.adminName, kind: 'page', page, ip: clientIp(req) });
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  // POST /admin/access-requests { area, userId?, reason }: ask the owners for an area switched off for you.
  if (path === '/admin/access-requests' && req.method === 'POST') {
    if (!auth.adminId || auth.role === 'OWNER') {
      sendJson(res, 409, { error: 'Owners have everything already.' });
      return true;
    }
    const body = ((await readJsonBody(req).catch(() => null)) ?? {}) as Record<string, unknown>;
    const area = isAdminSwitch(body.area) ? body.area : null;
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : '';
    const userId = area === 'user-actions' && typeof body.userId === 'string' && body.userId.trim() ? body.userId.trim().slice(0, 64) : null;
    if (!area) {
      sendJson(res, 400, { error: `area must be one of: ${ADMIN_SWITCHES.join(', ')}` });
      return true;
    }
    if (area === 'user-actions' && !userId) {
      sendJson(res, 400, { error: 'Say which person.' });
      return true;
    }
    if (reason.length < 5) {
      sendJson(res, 400, { error: 'Say why, in a few words.' });
      return true;
    }
    if (area !== 'user-actions' && auth.access?.[area]) {
      sendJson(res, 409, { error: 'You have this already.' });
      return true;
    }
    // One ask at a time for the same thing: a second tap does not make a second request.
    const waiting = await prisma.adminAccessRequest.findFirst({ where: { adminId: auth.adminId, area, userId, status: 'PENDING' } });
    const request = waiting ?? await prisma.adminAccessRequest.create({
      data: { adminId: auth.adminId, adminName: auth.adminName, area, userId, reason },
    });
    if (!waiting) {
      recordAdminActivity({
        adminId: auth.adminId, adminName: auth.adminName, kind: 'access-request', ip: clientIp(req),
        detail: { area, userId, reason },
      });
    }
    if (!waiting) notifyAdminsLater('access-request', { title: 'Access request', body: 'A teammate asked for access.', url: '/admin/dashboard/team' });
    sendJson(res, waiting ? 200 : 201, { id: request.id, status: request.status });
    return true;
  }

  // Everything below is the owners' view of the team.
  if (auth.role !== 'OWNER') {
    sendJson(res, 404, { error: 'Not found' });
    return true;
  }

  if (path === '/admin/team' && req.method === 'GET') {
    const now = new Date();
    const todayStart = new Date(now.toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' }) + 'T00:00:00+01:00');
    const [admins, summaries, logins] = await Promise.all([
      adminClient.list(),
      adminActivityClient.summaries(todayStart, new Date(now.getTime() - 7 * 86400_000)),
      adminActivityClient.lastLogins(),
    ]);
    sendJson(res, 200, {
      admins: admins.map((a) => ({
        ...a,
        markCode: adminMarkCode(a.id, deps.jwtSecret),
        lastSeenAt: summaries.get(a.id)?.lastSeenAt ?? null,
        today: summaries.get(a.id)?.today ?? 0,
        flagsThisWeek: summaries.get(a.id)?.flagsThisWeek ?? 0,
        // What they may use (the role's defaults with the owner's switches on top), and which switches an owner set.
        access: effectiveAccess(a.role, a.access),
        accessSet: cleanAccess(a.access),
        lastLogin: logins.get(a.id) ?? null,
        isYou: a.id === auth.adminId,
        // The authenticator app set up (no buttons: a lost phone is cleared on the server, npm run admin:reset).
        authenticator: Boolean(a.totpEnabledAt),
      })),
    });
    return true;
  }

  // POST (or PATCH) /admin/team/:id/access { access: { switch: true|false|null } }: an owner turns areas on or off for one admin.
  // POST because the browser's CORS check lets no PATCH through to the API (http/utils applyCorsHeaders).
  // null for a switch puts it back on the role's default.
  const accessMatch = path.match(/^\/admin\/team\/([^/]+)\/access$/);
  if (accessMatch && (req.method === 'POST' || req.method === 'PATCH')) {
    const body = ((await readJsonBody(req).catch(() => null)) ?? {}) as Record<string, unknown>;
    const sent = body.access && typeof body.access === 'object' && !Array.isArray(body.access) ? (body.access as Record<string, unknown>) : null;
    if (!sent || !Object.keys(sent).every((k) => isAdminSwitch(k) && (typeof sent[k] === 'boolean' || sent[k] === null))) {
      sendJson(res, 400, { error: `access must be { switch: true | false | null }, switches: ${ADMIN_SWITCHES.join(', ')}` });
      return true;
    }
    const target = await adminClient.findById(decodeURIComponent(accessMatch[1]!));
    if (!target) {
      sendJson(res, 404, { error: 'No such admin' });
      return true;
    }
    if (target.role === 'OWNER') {
      sendJson(res, 409, { error: 'Owners always have everything.' });
      return true;
    }
    const next: Record<string, boolean> = { ...cleanAccess(target.access) };
    for (const [key, value] of Object.entries(sent)) {
      if (value === null) delete next[key];
      else next[key] = value as boolean;
    }
    const updated = await adminClient.setAccess(target.id, Object.keys(next).length ? next : null);
    forgetAdmin(target.id);
    recordAdminActivity({
      adminId: auth.adminId, adminName: auth.adminName, kind: 'access-change', ip: clientIp(req),
      detail: { admin: target.name, from: cleanAccess(target.access), to: next },
    });
    sendJson(res, 200, { id: updated.id, access: effectiveAccess(updated.role, updated.access), accessSet: cleanAccess(updated.access) });
    return true;
  }

  const roleMatch = path.match(/^\/admin\/team\/([^/]+)$/);
  if (roleMatch && req.method === 'PATCH' && !['activity', 'flags', 'trace', 'balance-requests', 'access-requests'].includes(roleMatch[1]!)) {
    const body = ((await readJsonBody(req).catch(() => null)) ?? {}) as Record<string, unknown>;
    const role = body.role === 'OWNER' || body.role === 'STAFF' || body.role === 'SUPPORT' ? body.role : null;
    if (!role) {
      sendJson(res, 400, { error: 'role must be OWNER, STAFF or SUPPORT' });
      return true;
    }
    const target = await adminClient.findById(roleMatch[1]!);
    if (!target) {
      sendJson(res, 404, { error: 'No such admin' });
      return true;
    }
    const updated = await adminClient.setRole(target.id, role);
    forgetAdmin(target.id);
    if (!updated) {
      sendJson(res, 409, { error: 'There must always be at least one owner.' });
      return true;
    }
    recordAdminActivity({
      adminId: auth.adminId, adminName: auth.adminName, kind: 'role-change', ip: clientIp(req),
      detail: { admin: target.name, from: target.role, to: role },
    });
    sendJson(res, 200, { id: updated.id, role: updated.role });
    return true;
  }

  if (path === '/admin/team/activity' && req.method === 'GET') {
    const before = url.searchParams.get('before');
    const rows = await adminActivityClient.list({
      adminId: url.searchParams.get('adminId') || undefined,
      kind: url.searchParams.get('kind') || undefined,
      flagged: url.searchParams.get('flagged') === '1',
      before: before && !Number.isNaN(Date.parse(before)) ? new Date(before) : undefined,
      limit: Number(url.searchParams.get('limit')) || 50,
    });
    sendJson(res, 200, { rows, next: rows.length ? rows[rows.length - 1]!.createdAt : null });
    return true;
  }

  if (path === '/admin/team/flags' && req.method === 'GET') {
    const [last24h, balanceRequests, accessRequests] = await Promise.all([
      adminActivityClient.flaggedSince(new Date(Date.now() - 86400_000)),
      prisma.balanceAccessRequest.count({ where: { status: 'PENDING' } }),
      prisma.adminAccessRequest.count({ where: { status: 'PENDING' } }),
    ]);
    sendJson(res, 200, { last24h, balanceRequests, accessRequests });
    return true;
  }

  // Support asking to see someone's wallet balance: waiting first, then the last decided.
  if (path === '/admin/team/balance-requests' && req.method === 'GET') {
    const rows = await prisma.balanceAccessRequest.findMany({ orderBy: [{ status: 'desc' }, { createdAt: 'desc' }], take: 40 });
    const people = await prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.userId))] } }, select: { id: true, name: true, phone: true } });
    const who = new Map(people.map((p) => [p.id, p]));
    sendJson(res, 200, {
      requests: rows
        .sort((a, b) => Number(b.status === 'PENDING') - Number(a.status === 'PENDING') || b.createdAt.getTime() - a.createdAt.getTime())
        .map((r) => ({
          id: r.id,
          askedBy: r.adminName,
          person: { id: r.userId, name: who.get(r.userId)?.name ?? 'No name yet', phone: who.get(r.userId)?.phone ?? null },
          reason: r.reason,
          status: r.status === 'APPROVED' && r.expiresAt && r.expiresAt.getTime() <= Date.now() ? 'EXPIRED' : r.status,
          decidedBy: r.decidedByName,
          askedAt: r.createdAt.toISOString(),
          expiresAt: r.expiresAt?.toISOString() ?? null,
        })),
    });
    return true;
  }

  const decide = path.match(/^\/admin\/team\/balance-requests\/([^/]+)\/(approve|deny)$/);
  if (decide && req.method === 'POST') {
    const request = await prisma.balanceAccessRequest.findUnique({ where: { id: decide[1]! } });
    if (!request) {
      sendJson(res, 404, { error: 'No such request' });
      return true;
    }
    if (request.status !== 'PENDING') {
      sendJson(res, 409, { error: `Already ${request.status === 'APPROVED' ? 'approved' : 'declined'} by ${request.decidedByName ?? 'an owner'}.` });
      return true;
    }
    const approve = decide[2] === 'approve';
    const now = new Date();
    const updated = await prisma.balanceAccessRequest.update({
      where: { id: request.id },
      data: {
        status: approve ? 'APPROVED' : 'DENIED',
        decidedById: auth.adminId, decidedByName: auth.adminName, decidedAt: now,
        expiresAt: approve ? new Date(now.getTime() + BALANCE_ACCESS_MS) : null,
      },
    });
    recordAdminActivity({
      adminId: auth.adminId, adminName: auth.adminName, kind: 'action', ip: clientIp(req),
      detail: { what: approve ? 'let support see a wallet balance' : 'declined support seeing a wallet balance', for: request.adminName, userId: request.userId, reason: request.reason },
    });
    sendJson(res, 200, { id: updated.id, status: updated.status, expiresAt: updated.expiresAt?.toISOString() ?? null });
    return true;
  }

  // GET /admin/team/access-requests: admins asking for an area; waiting first, then the latest answered.
  if (path === '/admin/team/access-requests' && req.method === 'GET') {
    const rows = await prisma.adminAccessRequest.findMany({ orderBy: { createdAt: 'desc' }, take: 40 });
    const ids = [...new Set(rows.map((r) => r.userId).filter((id): id is string => Boolean(id)))];
    const people = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, phone: true } }) : [];
    const who = new Map(people.map((p) => [p.id, p]));
    const now = Date.now();
    sendJson(res, 200, {
      requests: rows
        .sort((a, b) => Number(b.status === 'PENDING') - Number(a.status === 'PENDING') || b.createdAt.getTime() - a.createdAt.getTime())
        .map((r) => ({
          id: r.id,
          askedBy: r.adminName,
          area: r.area,
          person: r.userId ? { id: r.userId, name: who.get(r.userId)?.name ?? 'No name yet', phone: who.get(r.userId)?.phone ?? null } : null,
          reason: r.reason,
          status: r.status === 'APPROVED' && r.usedAt ? 'USED'
            : r.status === 'APPROVED' && r.expiresAt && r.expiresAt.getTime() <= now ? 'EXPIRED'
            : r.status,
          decidedBy: r.decidedByName,
          askedAt: r.createdAt.toISOString(),
          expiresAt: r.expiresAt?.toISOString() ?? null,
        })),
    });
    return true;
  }

  // POST /admin/team/access-requests/:id/approve|deny: allow (an hour; user-actions once) or refuse.
  const decideAccess = path.match(/^\/admin\/team\/access-requests\/([^/]+)\/(approve|deny)$/);
  if (decideAccess && req.method === 'POST') {
    const request = await prisma.adminAccessRequest.findUnique({ where: { id: decideAccess[1]! } });
    if (!request) {
      sendJson(res, 404, { error: 'No such request' });
      return true;
    }
    const approve = decideAccess[2] === 'approve';
    const now = new Date();
    // Only a waiting request is decided, once, even if two owners tap at the same moment.
    const changed = await prisma.adminAccessRequest.updateMany({
      where: { id: request.id, status: 'PENDING' },
      data: {
        status: approve ? 'APPROVED' : 'DENIED',
        decidedById: auth.adminId, decidedByName: auth.adminName, decidedAt: now,
        expiresAt: approve ? new Date(now.getTime() + ACCESS_GRANT_MS) : null,
      },
    });
    if (changed.count === 0) {
      const latest = await prisma.adminAccessRequest.findUnique({ where: { id: request.id } });
      sendJson(res, 409, { error: `Already ${latest?.status === 'APPROVED' ? 'allowed' : 'refused'} by ${latest?.decidedByName ?? 'an owner'}.` });
      return true;
    }
    forgetGrants(request.adminId);
    recordAdminActivity({
      adminId: auth.adminId, adminName: auth.adminName, kind: 'access-decision', ip: clientIp(req),
      detail: { what: approve ? 'allowed' : 'refused', for: request.adminName, area: request.area, userId: request.userId, reason: request.reason },
    });
    sendJson(res, 200, { id: request.id, status: approve ? 'APPROVED' : 'DENIED', expiresAt: approve ? new Date(now.getTime() + ACCESS_GRANT_MS).toISOString() : null });
    return true;
  }

  if (path === '/admin/team/trace' && req.method === 'GET') {
    const code = (url.searchParams.get('code') ?? '').trim().toUpperCase();
    const admins = await adminClient.list();
    const match = admins.find((a) => adminMarkCode(a.id, deps.jwtSecret) === code);
    sendJson(res, 200, { code, admin: match ? { id: match.id, name: match.name, username: match.username, role: match.role } : null });
    return true;
  }

  sendJson(res, 405, { error: 'Method not allowed' });
  return true;
}

/** A screenshot shortcut: on the timeline, flagged red for the owners. */
export function recordCapture(auth: AdminAuth, page: string | null, key: string | null, ip: string | null): void {
  recordAdminActivity({ adminId: auth.adminId, adminName: auth.adminName, kind: 'screenshot', page, flagged: true, ip, detail: key ? { key } : null });
}

/** For /admin/me: this admin's live grants and the asks still waiting, so the dashboard can show locks and "Waiting". */
async function myAccessRequests(adminId: string) {
  const now = new Date();
  const [grants, pending] = await Promise.all([
    prisma.adminAccessRequest.findMany({
      where: { adminId, status: 'APPROVED', expiresAt: { gt: now }, usedAt: null },
      select: { area: true, userId: true, expiresAt: true },
    }),
    prisma.adminAccessRequest.findMany({
      where: { adminId, status: 'PENDING' },
      select: { area: true, userId: true, createdAt: true },
    }),
  ]);
  return {
    grants: grants.map((g) => ({ area: g.area, userId: g.userId, expiresAt: g.expiresAt!.toISOString() })),
    pending: pending.map((p) => ({ area: p.area, userId: p.userId, askedAt: p.createdAt.toISOString() })),
  };
}
