/**
 * What should happen next to an escrowed fare, from two facts: where the contract has it, and where the ride is. No
 * network, no database: every rule of the money in one place. The contract enforces the same rules again.
 */

export type ContractState = 'Locked' | 'Arrived' | 'Started' | 'Released' | 'Cancelled' | 'Frozen' | 'Resolved';
export type EscrowCall = 'lock' | 'arrive' | 'start' | 'release' | 'cancel_by_rider' | 'cancel_by_driver' | 'expire' | 'resolve';

export interface RideFacts {
  status: string;
  driverId: string | null;
  arrivedAt: Date | null;
  cancelledBy: string | null;
}
export interface EscrowFacts {
  driverId: string;
  createdAt: Date;
  bookedAt: Date | null;
  expiresAt: Date | null;
  resolveOutcome: string | null;
}

/** A lock asked for and not on chain after this is given up: the rider has long been told it did not go through. */
export const LOCK_GIVE_UP_MS = 60_000;
/** Locked, and the ride never became this driver's: refunded. Longer than any booking takes. */
export const UNBOOKED_MS = 3 * 60_000;

const ON = new Set(['DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED']);

/** `onChain` null: the contract has no such trip. 'give-up': never locked, close our row. */
export function decide(onChain: ContractState | null, escrow: EscrowFacts, ride: RideFacts | null, now: Date): EscrowCall | 'give-up' | null {
  const age = now.getTime() - escrow.createdAt.getTime();
  if (onChain === null) return age < LOCK_GIVE_UP_MS && ride !== null && ride.status !== 'CANCELLED' ? 'lock' : 'give-up';
  if (onChain === 'Frozen') return escrow.resolveOutcome ? 'resolve' : null;
  if (onChain !== 'Locked' && onChain !== 'Arrived' && onChain !== 'Started') return null;
  if (escrow.expiresAt && now.getTime() >= escrow.expiresAt.getTime()) return 'expire';

  const ours = ride?.driverId === escrow.driverId;
  if (ride && ours && ON.has(ride.status)) {
    if (ride.status === 'COMPLETED') return onChain === 'Started' ? 'release' : 'start';
    if (ride.status === 'IN_PROGRESS') return onChain === 'Started' ? null : 'start';
    if (ride.status === 'ARRIVED') return onChain === 'Locked' ? 'arrive' : null;
    return null;
  }

  // Started and no longer a running trip of this driver's (ended in a way the rules do not cover): nobody cancels it;
  // at its time it freezes, and an owner decides.
  if (onChain === 'Started') return null;

  if (ride?.status === 'CANCELLED' && ours) {
    if (ride.cancelledBy !== 'rider') return 'cancel_by_driver';
    // The driver had arrived, for this booking, when the rider cancelled: their fee, even if we had not said so yet.
    const arrived = ride.arrivedAt !== null && ride.arrivedAt.getTime() >= escrow.createdAt.getTime();
    if (arrived && onChain === 'Locked') return 'arrive';
    return 'cancel_by_rider';
  }
  // The driver backed out (the ride is looking again, or has another driver), or the search ended: all of it back.
  if (escrow.bookedAt || !ride || ride.status === 'CANCELLED') return 'cancel_by_driver';
  // Never booked: the accept did not go through. A moment first, in case it still is.
  return age >= UNBOOKED_MS ? 'cancel_by_driver' : null;
}
