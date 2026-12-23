import { lagosWhen, SCHEDULED_CANCEL_REASONS } from '@wheleers/config';
import { driverClient, rideClient, scheduledRideClient, userClient, walletClient } from '@wheleers/db';
import { RideCancelledEvent } from '@wheleers/kafka-schemas';
import { randomUUID } from 'node:crypto';
import type { GatewayPublisher } from '../websocket/publisher';

/**
 * Booked rides for later (Timi, 23 Dec 2026): a ride for later whose rider chose a driver more than 15 min before
 * pickup waits as BOOKED (driver chosen, money held, driver free) until 15 min before, when it goes live.
 *
 * Calling one off before then is always free for the rider (every cancel gives the whole hold back). The driver
 * cancelling it ends it too (Timi: cancel and refund, never a new search): the rider is told and refunded.
 */

type Publisher = Pick<GatewayPublisher, 'publishRideEvent' | 'publishNotificationEvent'>;

/** A ride's rider-facing view while BOOKED: who is coming and when. Null: the ride is not booked. */
export async function bookedView(rideId: string): Promise<{
  rideId: string;
  status: 'BOOKED';
  scheduledFor: string;
  agreedFareNgn: number;
  driverName: string;
  vehicleModel: string;
  vehiclePlate: string;
} | null> {
  const ride = await rideClient.findById(rideId).catch(() => null);
  if (!ride || ride.status !== 'BOOKED' || !ride.driverId || !ride.scheduledFor) return null;
  const driver = await driverClient.findById(ride.driverId).catch(() => null);
  return {
    rideId,
    status: 'BOOKED',
    scheduledFor: ride.scheduledFor.toISOString(),
    agreedFareNgn: Number(ride.agreedFareNgn ?? 0),
    driverName: driver?.user?.name?.trim().split(/\s+/)[0] ?? 'Your driver',
    vehicleModel: driver?.vehicleModel ?? '',
    vehiclePlate: driver?.vehiclePlate ?? '',
  };
}

/**
 * Ends a BOOKED ride (only while it is BOOKED: one that has just gone live is left to the normal cancel). The money
 * goes back now (the wallet service gives it back again on RIDE_CANCELLED: the same release, once), its ride for
 * later closes, and RIDE_CANCELLED goes out with no driver named, so nothing puts the driver back online or looks
 * for another one. The other side is told: the rider by the consumer (a driver's cancel), the driver here.
 * False: it was not BOOKED.
 */
export async function cancelBookedRide(
  deps: { publisher: Publisher },
  rideId: string,
  by: 'rider' | 'driver',
): Promise<boolean> {
  const reason = by === 'rider' ? SCHEDULED_CANCEL_REASONS.riderCancelled : SCHEDULED_CANCEL_REASONS.driverCancelled;
  const before = await rideClient.cancelBooked(rideId, { cancelledBy: by, cancelReason: reason });
  if (!before) return false;
  await walletClient.cancelRideHold(rideId).catch((error) => {
    console.warn('[scheduled] hold not released at once (the wallet service releases it)', { rideId, error: error instanceof Error ? error.message : String(error) });
  });
  await scheduledRideClient.closeForRide(rideId, reason).catch(() => undefined);
  await deps.publisher.publishRideEvent(RideCancelledEvent.parse({
    eventType: 'RIDE_CANCELLED',
    rideId,
    riderId: before.riderId,
    reason,
    // The driver's own cancel is said as the system's: "driver" would send the ride back to matching.
    cancelledBy: by === 'rider' ? 'rider' : 'system',
    timestamp: new Date().toISOString(),
  }));
  if (by === 'rider' && before.driver?.userId) {
    const rider = await userClient.findById(before.riderId).catch(() => null);
    const first = rider?.name?.trim().split(/\s+/)[0];
    const when = before.scheduledFor ? lagosWhen(before.scheduledFor) : 'later';
    await deps.publisher.publishNotificationEvent({
      eventType: 'PUSH_SEND',
      notificationId: randomUUID(),
      userId: before.driver.userId,
      title: 'Scheduled ride cancelled',
      body: `${first ?? 'The rider'} cancelled the ${when} ride.`,
      data: { type: 'ride:booked_cancelled', rideId },
      priority: 'high',
      timestamp: new Date().toISOString(),
    }).catch(() => undefined);
  }
  console.info('[scheduled] booked ride for later cancelled', { rideId, by });
  return true;
}
