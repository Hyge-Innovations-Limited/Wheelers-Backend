/**
 * Bid again (Timi, 30 Nov 2026): a driver may bid on a search that ended with no driver, for as long as the ride is not
 * taken, cancelled or replaced by the rider's newer one. LATE_BIDS_ENABLED=true turns it on; off (the default), an
 * ended search takes no bids, as before.
 */
export function lateBidsEnabled(): boolean {
  const raw = typeof process !== 'undefined' ? process.env?.LATE_BIDS_ENABLED : undefined;
  return String(raw ?? '').trim().toLowerCase() === 'true';
}

/** A late bid this old, or from a driver who has since moved this far, is asked for again when the rider says yes. */
export const LATE_BID_FRESH_MS = 5 * 60_000;
export const LATE_BID_MOVED_KM = 1;

/** This many cash rides the rider did not show for: wallet only, until support clears them. */
export const CASH_NO_SHOW_LIMIT = 2;
/** The driver was at the pickup: this close when they gave up. */
export const NO_SHOW_NEAR_KM = 0.3;
