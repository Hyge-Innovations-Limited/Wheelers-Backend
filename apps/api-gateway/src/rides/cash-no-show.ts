import { CASH_NO_SHOW_LIMIT, cashRidesEnabled, NO_SHOW_NEAR_KM, waitingTerms } from '@wheleers/config';
import { prisma, riderNoShowClient } from '@wheleers/db';
import { haversineKm } from '../utils/geo';

/**
 * Cash riders who do not show (Timi, 30 Nov 2026). It counts only when the server can see it: a cash ride, the driver's
 * phone at the pickup now, Arrived, and the free minutes over. Two of them: wallet only, until support clears them
 * (npm run cash:reset). No fee is ever taken for it.
 */
export async function noteCashNoShow(
  ride: { id: string; riderId: string; driverId: string | null; status: string; paymentMethod: string | null; arrivedAt: Date | null; pickupLat: number; pickupLng: number; groupRole?: string | null },
  now = new Date(),
): Promise<boolean> {
  if (!ride.driverId || ride.paymentMethod !== 'CASH' || ride.groupRole || ride.status !== 'ARRIVED' || !ride.arrivedAt) return false;
  if (now.getTime() - ride.arrivedAt.getTime() < waitingTerms().freeSeconds * 1000) return false;
  const driver = await prisma.driver.findUnique({ where: { id: ride.driverId }, select: { lat: true, lng: true, lastSeenAt: true } });
  if (!driver || driver.lat == null || driver.lng == null || !driver.lastSeenAt || now.getTime() - driver.lastSeenAt.getTime() > 3 * 60_000) return false;
  if (haversineKm(driver.lat, driver.lng, ride.pickupLat, ride.pickupLng) > NO_SHOW_NEAR_KM) return false;
  await riderNoShowClient.record({ riderId: ride.riderId, rideId: ride.id, driverId: ride.driverId });
  return true;
}

/**
 * May this rider pay cash? (A failed read never takes it away.) With `rideId`: never on a ride for later (Timi,
 * 23 Dec 2026: "they pay in wallet when schedule ride, we don't give them cash option").
 */
export async function cashAllowedFor(riderId: string, rideId?: string): Promise<boolean> {
  if (!cashRidesEnabled()) return false;
  if (rideId && (await isRideForLater(rideId))) return false;
  return (await riderNoShowClient.count(riderId).catch(() => 0)) < CASH_NO_SHOW_LIMIT;
}

/** A ride for later (its row has a pickup time). A failed read: not one (the accept's own checks still run). */
export async function isRideForLater(rideId: string): Promise<boolean> {
  const row = await prisma.ride.findUnique({ where: { id: rideId }, select: { scheduledFor: true } }).catch(() => null);
  return Boolean(row?.scheduledFor);
}
