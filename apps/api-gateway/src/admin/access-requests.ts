import { prisma } from '@wheleers/db';
import type { AdminSwitch } from './access';

/**
 * Asking for access (Timi, 10 Dec 2026: "they should see the stuff but ask
 * for permission, they send a request to us"). An admin asks for an area
 * switched off for them; an owner allows or refuses on the Team page.
 * Allowed: the area for an hour. Freeze, unfreeze and sign-out
 * (user-actions): that one person, one action, within the hour.
 */
export const ACCESS_GRANT_MS = 60 * 60 * 1000;

export interface AccessGrant {
  id: string;
  area: string;
  userId: string | null;
  expiresAt: Date;
}

// Each admin's live grants, kept 10 seconds: a locked admin's every request asks.
const KEEP_MS = 10_000;
const known = new Map<string, { at: number; grants: AccessGrant[] }>();

export async function activeGrants(adminId: string): Promise<AccessGrant[]> {
  const hit = known.get(adminId);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.grants.filter((g) => g.expiresAt.getTime() > Date.now());
  const rows = await prisma.adminAccessRequest.findMany({
    where: { adminId, status: 'APPROVED', expiresAt: { gt: new Date() }, usedAt: null },
    select: { id: true, area: true, userId: true, expiresAt: true },
  });
  const grants = rows.map((r) => ({ id: r.id, area: r.area, userId: r.userId, expiresAt: r.expiresAt! }));
  known.set(adminId, { at: Date.now(), grants });
  if (known.size > 500) known.delete(known.keys().next().value!);
  return grants;
}

/** After an owner decides, or a one-use grant is used: read fresh next time. */
export function forgetGrants(adminId: string): void {
  known.delete(adminId);
}

/** Does a live grant open this area (for user-actions: for this person)? */
export function grantCovers(grants: AccessGrant[], area: AdminSwitch, userId: string | null): AccessGrant | null {
  const now = Date.now();
  return grants.find((g) =>
    g.area === area
    && g.expiresAt.getTime() > now
    && (area === 'user-actions' ? Boolean(userId) && g.userId === userId : g.userId === null),
  ) ?? null;
}

/** A one-use grant spent: true only for the request that marked it, so two at once cannot both use it. */
export async function useGrant(grant: AccessGrant, adminId: string): Promise<boolean> {
  const marked = await prisma.adminAccessRequest.updateMany({
    where: { id: grant.id, usedAt: null, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });
  forgetGrants(adminId);
  return marked.count === 1;
}

/** The person an /admin/users/:id… or /admin/desk/people/:id… path is about. */
export function userIdInPath(path: string): string | null {
  const match = /^\/admin\/(?:users|desk\/people)\/([^/]+)/.exec(path);
  if (!match) return null;
  // A broken %-escape matches no person: refused, not a crash at the door.
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
}
