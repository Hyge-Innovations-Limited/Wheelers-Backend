import { meterLocation } from '../../health/location-meter';
import { driverClient, driverLocationClient, driverPresence, rideClient } from '@wheleers/db';
import type { RedisClient } from '../../redis/client';
import { LIVE_TRIP_STATUSES } from '../../rides/live-trip';
import { driverGoOffline, driverGoOnline, reviveFromHeartbeat } from '../../drivers/driver-online';
import { GpsUpdateEvent } from '@wheleers/kafka-schemas';
import type { GatewayAuthContext } from '../../types';
import { getNumber, getString } from '../../utils/object';
import type { GatewayPublisher } from '../publisher';
import type { HandlerResponse } from './types';

function requireString(payload: Record<string, unknown>, key: string): string {
  const value = getString(payload, key);
  if (!value) throw new Error(`Missing required field: ${key}`);
  return value;
}

function requireNumber(payload: Record<string, unknown>, key: string): number {
  const value = getNumber(payload, key);
  if (value === undefined) throw new Error(`Missing required field: ${key}`);
  return value;
}

function resolveDriverId(payload: Record<string, unknown>, auth: GatewayAuthContext): string {
  // The signed-in driver, always: a driverId in the message never makes this socket another driver.
  if (auth.driverId) return auth.driverId;

  // Never fall back to auth.userId here: Driver.id is its own uuid and never
  // equals User.id, so doing so publishes an id that matches no Driver row and
  // every downstream persist silently no-ops.
  throw new Error('No driver profile found for this account.');
}

/** Is this ride this driver's, live right now? Remembered a minute (GPS comes every few seconds). */
async function drivesRideNow(redis: RedisClient | undefined, rideId: string, driverId: string): Promise<boolean> {
  const key = `gps:own:${rideId}:${driverId}`;
  const known = redis ? await redis.get(key).catch(() => null) : null;
  if (known !== null) return known === '1';
  const ride = await rideClient.findById(rideId).catch(() => null);
  const ok = Boolean(ride && ride.driverId === driverId && LIVE_TRIP_STATUSES.includes(String(ride.status)));
  // A yes for a minute; a no only for a few seconds (the booking may be written a moment after the app starts sending).
  if (redis) await redis.set(key, ok ? '1' : '0', ok ? 60 : 5).catch(() => undefined);
  return ok;
}

export async function handleDriverMessage(
  type: string,
  payload: Record<string, unknown>,
  auth: GatewayAuthContext,
  publisher: GatewayPublisher,
  redis?: RedisClient,
): Promise<HandlerResponse | null> {
  const timestamp = new Date().toISOString();

  if (type === 'driver:online') {
    // Same body as POST /drivers/me/online: approval/papers gate, token driver,
    // pinned position, profile car fallback, DRIVER_ONLINE event. A Go Online tap is manual (old apps send no
    // source); the app's own restore on launch and its reconnects send source 'auto', which a Go Offline tap or
    // the 2 h pause refuses (OFF_BY_DRIVER / PAUSED) instead of clearing.
    const result = await driverGoOnline({
      userId: auth.userId,
      driverId: auth.driverId,
      lat: getNumber(payload, 'lat'),
      lng: getNumber(payload, 'lng'),
      source: payload['source'] === 'auto' ? 'auto' : 'manual',
      vehiclePlate: getString(payload, 'vehiclePlate'),
      vehicleModel: getString(payload, 'vehicleModel'),
      groupTrips: payload['groupTrips'] === true,
      faceChecks: payload['faceChecks'] === true,
      redis,
      publisher,
      timestamp,
    });

    return {
      type: 'driver:online:accepted',
      payload: {
        driverId: result.driverId,
      },
    };
  }

  if (type === 'driver:offline') {
    // Same body as POST /drivers/me/offline: a manual tap records off-by-driver;
    // app_closed / inactivity / admin never do.
    const result = await driverGoOffline({
      driverId: resolveDriverId(payload, auth),
      rawReason: getString(payload, 'reason'),
      publisher,
      redis,
      timestamp,
    });

    return {
      type: 'driver:offline:accepted',
      payload: {
        driverId: result.driverId,
        pausedUntil: result.pausedUntil?.toISOString() ?? null,
      },
    };
  }

  if (type === 'driver:gps') {
    // Timed for the Health page (location pings: how many, and how long each takes).
    return meterLocation(async () => {
      // Without a rideId this is an idle position ping. The driver's row used to
      // be written only at go-online, so matching (and the pickup distance shown
      // to riders) worked off wherever the driver was when they came online —
      // hours stale by the afternoon. Idle pings refresh the row and stay off
      // the gps.stream topic, which is reserved for in-trip telemetry.
      const rideId = getString(payload, 'rideId');
      const driverId = resolveDriverId(payload, auth);
      const lat = requireNumber(payload, 'lat');
      const lng = requireNumber(payload, 'lng');

      if (!rideId) {
        // The app pings only while it shows the driver online: taken offline for silence meanwhile, he comes back
        // (reviveFromHeartbeat). Read only when presence is gone, so a normal ping costs nothing extra.
        if (!(await driverPresence.get(driverId).catch(() => null))) {
          await reviveFromHeartbeat({ userId: auth.userId, driverId, lat, lng, redis, publisher }).catch(() => false);
        }
        await driverClient.updateLocation(driverId, lat, lng);
        return {
          type: 'driver:gps:accepted',
          payload: { rideId: null },
        };
      }

      // A position for a ride only from that ride's own driver, while it is live: never a fake car on someone's map.
      // Quietly dropped, never an error: a ping a moment before the booking is written or just after the trip ended is
      // normal, and the app shows every error as an alert.
      if (!auth.driverId || !(await drivesRideNow(redis, rideId, driverId))) {
        return { type: 'driver:gps:ignored', payload: { rideId } };
      }

      const event = GpsUpdateEvent.parse({
        eventType: 'GPS_UPDATE',
        rideId,
        driverId,
        lat,
        lng,
        speedKmh: getNumber(payload, 'speedKmh'),
        headingDeg: getNumber(payload, 'headingDeg'),
        accuracyM: getNumber(payload, 'accuracyM'),
        timestamp,
      });

      await publisher.publishGpsEvent(event);
      // Keep the driver's own row and trail current too — see noteTripPosition.
      void driverLocationClient.noteTripPosition(driverId, lat, lng);

      return {
        type: 'driver:gps:accepted',
        payload: {
          rideId: event.rideId,
        },
      };
    });
  }

  return null;
}
