import type { IncomingMessage, ServerResponse } from 'http';
import { prisma } from '@wheleers/db';
import { verifyAdminAuth } from './admin-auth.route';
import { sendJson } from './utils';

/**
 * Where drivers were when they tapped "I've arrived" and "Start trip" (rides/geo-check.ts), for the admin:
 *
 *   GET /admin/rides/:id/geo-checks    { checks: [{ kind, result, distanceM, accuracyM, mocked, lat, lng, at, streamDistanceM, fixAt, appFar, radiusM }] }, oldest first (the newest 200)
 *   GET /admin/drivers/:id/geo-checks  { total, far, fake, mismatch, last30Days: { total, near, far, fake, mismatch, nofix, oldapp, stale, coarse } }
 *
 * Behind the admin sign-in like every /admin route (the support-desk and switch doors in index.ts run before it).
 */
export interface AdminGeoChecksDeps { jwtSecret: string; adminApiKey: string }

const RESULTS = ['near', 'far', 'fake', 'mismatch', 'nofix', 'oldapp', 'stale', 'coarse'] as const;
const MAX_CHECKS = 200;
const DAY_MS = 86_400_000;

async function countsBy(driverId: string, since?: Date): Promise<Record<(typeof RESULTS)[number], number> & { total: number }> {
  const rows = await prisma.geoCheck.groupBy({
    by: ['result'],
    where: { driverId, ...(since ? { createdAt: { gte: since } } : {}) },
    _count: { _all: true },
  });
  const out = { total: 0, near: 0, far: 0, fake: 0, mismatch: 0, nofix: 0, oldapp: 0, stale: 0, coarse: 0 };
  for (const r of rows) {
    if ((RESULTS as readonly string[]).includes(r.result)) out[r.result as (typeof RESULTS)[number]] = r._count._all;
    out.total += r._count._all;
  }
  return out;
}

export async function handleAdminGeoChecksRoute(req: IncomingMessage, res: ServerResponse, deps: AdminGeoChecksDeps, url: URL): Promise<boolean> {
  const match = url.pathname.match(/^\/admin\/(rides|drivers)\/([^/]+)\/geo-checks$/);
  if (!match) return false;
  if (req.method !== 'GET') { sendJson(res, 405, { error: 'Method not allowed' }); return true; }
  const admin = await verifyAdminAuth(req, deps);
  if (!admin) { sendJson(res, 401, { error: 'Unauthorized' }); return true; }
  res.setHeader('Cache-Control', 'no-store');
  let id: string;
  try { id = decodeURIComponent(match[2]!); } catch { sendJson(res, 400, { error: 'Bad id.' }); return true; }
  try {
    if (match[1] === 'rides') {
      // The newest 200, shown oldest first.
      const rows = (await prisma.geoCheck.findMany({ where: { rideId: id }, orderBy: { createdAt: 'desc' }, take: MAX_CHECKS })).reverse();
      sendJson(res, 200, {
        checks: rows.map((c) => ({
          kind: c.kind, result: c.result, distanceM: c.distanceM, accuracyM: c.accuracyM, mocked: c.mocked,
          lat: c.lat, lng: c.lng, at: c.createdAt.toISOString(),
          streamDistanceM: c.streamDistanceM, fixAt: c.fixAt ? c.fixAt.toISOString() : null, appFar: c.appFar, radiusM: c.radiusM,
        })),
      });
      return true;
    }
    const [all, recent] = await Promise.all([countsBy(id), countsBy(id, new Date(Date.now() - 30 * DAY_MS))]);
    sendJson(res, 200, { total: all.total, far: all.far, fake: all.fake, mismatch: all.mismatch, last30Days: recent });
  } catch (error) {
    console.warn('[admin] geo checks not read', { id, error: error instanceof Error ? error.message : String(error) });
    sendJson(res, 500, { error: 'Could not read the checks.' });
  }
  return true;
}
