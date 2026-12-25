import { driverClient } from '@wheleers/db';

import { SCHEDULED_ANY_DISTANCE_KM, SCHEDULED_ANY_DISTANCE_LIMIT, seenFromAnyDistance, type RideEnv } from '@wheleers/config';
import type { RideRequestedEvent } from '@wheleers/kafka-schemas';

import type { OnlineDriver } from '../index';
import { haversineKm } from '../utils/geo';

/**
 * How close a driver must be to their own drop-off before another rider's
 * request is offered to them. Small on purpose: far enough out and they are
 * simply busy.
 */
const FINISHING_WITHIN_KM = 2;

export type MatchDriverResult =
  | { ok: true; drivers: OnlineDriver[] }
  | { ok: false; reason: 'no_drivers_online' | 'no_drivers_in_radius' };

export async function matchDriver(params: {
  rideEnv: RideEnv;
  onlineDrivers: Map<string, OnlineDriver>;
  rideRequested: RideRequestedEvent;
}): Promise<MatchDriverResult> {
  const { rideEnv, onlineDrivers, rideRequested } = params;

  // A ride for later more than an hour off goes to every driver, however far (config seenFromAnyDistance).
  const anyDistance = rideRequested.scheduled === true && !rideRequested.groupTrip && seenFromAnyDistance(rideRequested.scheduledFor);
  const radiusKm = anyDistance ? SCHEDULED_ANY_DISTANCE_KM : Number(rideEnv.MATCH_RADIUS_KM);
  const limit = anyDistance ? SCHEDULED_ANY_DISTANCE_LIMIT : Number(rideEnv.MAX_MATCH_ATTEMPTS);

  // DB is the source of truth — find all ONLINE drivers nearby,
  // regardless of whether they're in the in-memory map.
  try {
    const candidates = await driverClient.findNearby(
      rideRequested.pickup.lat,
      rideRequested.pickup.lng,
      radiusKm,
      limit,
    );

    const toDriver = (
      d: { id: string; userId: string; lat: number; lng: number; vehiclePlate: string | null; vehicleModel: string | null; distanceKm: number; owing?: boolean },
      afterCurrentTrip: boolean,
    ): OnlineDriver => {
      const inMemory = onlineDrivers.get(d.id);
      const base = inMemory ?? {
        driverId: d.id,
        userId: d.userId,
        lat: d.lat,
        lng: d.lng,
        vehiclePlate: d.vehiclePlate ?? '',
        vehicleModel: d.vehicleModel ?? '',
      };
      // `owing` is read fresh each time: a driver who has topped up is a driver like any other on the next look.
      return { ...base, owing: d.owing === true ? true : undefined, distanceKm: d.distanceKm, ...(afterCurrentTrip ? { afterCurrentTrip } : {}) };
    };

    // Those who can take the ride, then those who owe past the cash limit and may only look (never counted in `limit`).
    const takers = candidates.filter((d) => !d.owing).map((d) => toDriver(d, false));
    const watchers = candidates.filter((d) => d.owing).map((d) => toDriver(d, false));

    // Nobody free nearby, or not enough of them? A driver already dropping off
    // in this area can queue it — their card says so, and a free driver is
    // always ranked first because they can come NOW.
    if (takers.length < limit) {
      const finishing = await driverClient
        .findFinishingNearby(
          rideRequested.pickup.lat,
          rideRequested.pickup.lng,
          radiusKm,
          limit - takers.length,
          FINISHING_WITHIN_KM,
        )
        .catch(() => []);
      for (const d of finishing) takers.push(toDriver(d, true));
    }
    const drivers = [...takers, ...watchers];

    if (drivers.length > 0) return { ok: true, drivers };
  } catch {
    // ignore and fall back to in-memory pool
  }

  // Fallback: nearest in-memory drivers inside the configured radius.
  if (onlineDrivers.size === 0) return { ok: false, reason: 'no_drivers_online' };

  const drivers = Array.from(onlineDrivers.values())
    .map((driver) => ({
      driver,
      distanceKm: haversineKm(
        rideRequested.pickup.lat,
        rideRequested.pickup.lng,
        driver.lat,
        driver.lng,
      ),
    }))
    .filter(({ distanceKm }) => distanceKm <= radiusKm)
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, limit)
    .map(({ driver, distanceKm }) => ({ ...driver, distanceKm }));

  if (drivers.length === 0) return { ok: false, reason: 'no_drivers_in_radius' };
  return { ok: true, drivers };
}
