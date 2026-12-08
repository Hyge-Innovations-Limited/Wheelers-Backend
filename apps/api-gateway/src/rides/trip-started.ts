import type { RedisClient } from '../redis/client';

/**
 * Once the driver has started the trip it can no longer be cancelled, by the rider or the driver (Timi, 9 Dec 2026).
 * A cancel gives the rider all their money back, so a rider could cancel near the drop-off and ride free, and a cash
 * driver could take the cash and cancel instead of End so no fees were taken. From Start the only way out is End;
 * a rider with a problem uses Support or Emergency.
 */
export const TRIP_STARTED_MESSAGE = "Your trip has started, so it can't be cancelled. Tap Support if something is wrong.";

/** Started (or over): the ride row says so, or the gateway marked it the moment the driver tapped Start (ride.handler). */
export async function tripHasStarted(
  redis: Pick<RedisClient, 'get'> | null | undefined,
  ride: { id: string; status?: string | null } | null | undefined,
): Promise<boolean> {
  if (!ride) return false;
  const status = String(ride.status ?? '');
  if (status === 'IN_PROGRESS' || status === 'COMPLETED') return true;
  if (!redis) return false;
  return Boolean(await redis.get(`ride:started:${ride.id}`).catch(() => null));
}
