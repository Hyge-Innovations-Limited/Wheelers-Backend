import type { IncomingMessage, ServerResponse } from 'http';
import { lateBidsEnabled } from '@wheleers/config';
import { driverClient } from '@wheleers/db';
import { closeLate, endedRequestsFor, lateSeen, lateViewFor, noteLateApp, reopenLate, type LateDeps } from '../rides/late-bids';
import { driverPhotoFields, type DriverPhotoResolver } from '../drivers/driver-photo';
import { authenticateHttpUser, HttpAuthError } from './authenticate';
import { readJsonBody, sendJson } from './utils';
import { isRecord } from '../utils/object';

/**
 * Bid again (rides/late-bids.ts), for the apps:
 *   POST /drivers/ended-requests       { rideIds? }  → { enabled, items }   a driver's ended requests
 *   GET  /rides/late-offers                          → { late }             the rider's latest ended search with bids, or null
 *   POST /rides/late-offers/reopen     { rideId }    → { rideId, waitingFor }
 *   POST /rides/late-offers/close      { rideId }    → { closed }
 */
export interface LateRouteDeps extends LateDeps {
  jwtSecret: string;
  driverPhoto?: DriverPhotoResolver;
  tellDriver?: (userId: string, type: string, payload: Record<string, unknown>) => Promise<unknown>;
}

const rideIdIn = (body: unknown): string => (isRecord(body) && typeof body.rideId === 'string' ? body.rideId : '');
export const LATE_REFUSALS = {
  OFF: "That's not available right now.",
  GONE: 'That ride is no longer open.',
  BUSY: 'You already have a ride.',
  NO_DRIVERS: 'That driver has just left. Search again to find another.',
} as const;

export async function handleLateBidsRoute(req: IncomingMessage, res: ServerResponse, deps: LateRouteDeps, url: URL): Promise<boolean> {
  const at = `${req.method} ${url.pathname}`;
  if (at !== 'POST /drivers/ended-requests' && at !== 'GET /rides/late-offers' && at !== 'POST /rides/late-offers/reopen' && at !== 'POST /rides/late-offers/close') return false;
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    if (at === 'POST /drivers/ended-requests') {
      const driver = await driverClient.findByUserId(user.id);
      if (!driver) { sendJson(res, 404, { error: 'No driver profile found.' }); return true; }
      const body = await readJsonBody(req).catch(() => null);
      const rideIds = isRecord(body) && Array.isArray(body.rideIds) ? body.rideIds.filter((id): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)) : [];
      sendJson(res, 200, { enabled: lateBidsEnabled(), items: await endedRequestsFor(driver, rideIds) });
      return true;
    }
    if (at === 'GET /rides/late-offers') {
      await noteLateApp(deps.redisClient, user.id);
      const late = await lateViewFor(user.id);
      if (late) await lateSeen(deps.redisClient, late.rideId);
      sendJson(res, 200, { late: late ? { ...late, offers: await Promise.all(late.offers.map(async (o) => ({ ...o, ...(await driverPhotoFields(deps.driverPhoto, o.driverId, { riderId: user.id })) }))) } : null });
      return true;
    }
    const rideId = rideIdIn(await readJsonBody(req).catch(() => null));
    if (at === 'POST /rides/late-offers/close') {
      sendJson(res, 200, { closed: rideId ? await closeLate(deps, user.id, rideId) : false });
      return true;
    }
    const result = rideId ? await reopenLate(deps, user.id, rideId, 'app') : { ok: false as const, code: 'GONE' as const };
    if (result.ok) sendJson(res, 200, { rideId: result.rideId, waitingFor: result.waitingFor });
    else sendJson(res, 409, { error: LATE_REFUSALS[result.code], code: result.code });
  } catch (error) {
    if (error instanceof HttpAuthError) sendJson(res, 401, { error: error.message });
    else {
      console.error('[late-bids] request failed', { at, error: error instanceof Error ? error.message : String(error) });
      sendJson(res, 500, { error: 'Something went wrong. Try again.' });
    }
  }
  return true;
}
