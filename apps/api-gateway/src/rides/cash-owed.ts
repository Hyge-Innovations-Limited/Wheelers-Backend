import { CASH_OWED_LIMIT_NGN, cashOwedNgn, cashRidesEnabled, depositNeededFor, owesPastLimit } from '@wheleers/config';
import { walletClient } from '@wheleers/db';

/**
 * Pay with cash (Timi, 18 Nov 2026): a driver's wallet goes below zero by Wheelers' share of each cash ride. Owing
 * up to ₦1,000 is fine; past it they cannot take a ride until a deposit brings the wallet back. The deposit to ask
 * for clears all of it (₦0), the deposit fee included.
 *
 * Timi, 6 Dec 2026: past the limit the driver still SEES requests (driverClient.findNearby sends them marked
 * `owing`), so they know what they are missing, and the rider never sees them:
 *   - accepting, naming a price or countering is refused here (DRIVER_OWES); the app shows "Top up your wallet to
 *     continue", with no amount (his words);
 *   - they are not in the rider's "N drivers have your request" and their decline is not counted (kafka/consumer.ts);
 *   - the bids they had out when they crossed the limit are taken back at once (pullBidsOfOwingDriver, from the
 *     live wallet's news of the new balance), so no rider waits on a driver who cannot answer.
 */
export interface DriverOwed {
  owedNgn: number;
  /** Past the limit: no new requests. */
  paused: boolean;
  /** What to send to be back at ₦0 (fees included); 0 when nothing is owed. */
  depositNgn: number;
}

export function owedOf(balanceNgn: number): DriverOwed {
  const owedNgn = cashOwedNgn(balanceNgn);
  return { owedNgn, paused: owesPastLimit(balanceNgn), depositNgn: owedNgn > 0 ? depositNeededFor(owedNgn) : 0 };
}

/**
 * The wallet overview's cash lines, from the balance alone: whether riders may pay cash, and for a driver what they
 * owe from cash trips, the limit, and past it the deposit that lets them drive again. The overview route and the live
 * wallet message (wallet/live.ts) both send these.
 */
export function walletCashFields(balanceNgn: number) {
  const owed = owedOf(balanceNgn);
  return {
    cashRides: cashRidesEnabled(),
    owedNgn: owed.owedNgn,
    owedLimitNgn: CASH_OWED_LIMIT_NGN,
    driverPaused: owed.paused,
    depositToDriveNgn: owed.depositNgn,
  };
}

/** What a driver past the limit is told when they try to take a ride. No amount: the wallet shows it. */
export const OWES_MESSAGE = 'Top up your wallet to continue.';
/** The refusal's code: the driver app opens its top-up sheet on it instead of an alert. */
export const DRIVER_OWES_CODE = 'DRIVER_OWES';

/** Refuses a bid, an accept or a counter from a driver who owes past the limit. They see requests; they cannot take one. */
export async function assertNotOwingPastLimit(userId: string): Promise<void> {
  const wallet = await walletClient.findByUserId(userId).catch(() => null);
  if (!wallet) return;
  if (!owedOf(Number(wallet.balanceNgn)).paused) return;
  throw Object.assign(new Error(OWES_MESSAGE), { code: DRIVER_OWES_CODE });
}

/**
 * The driver has just gone past the limit (or is past it and their balance moved): the bids they have out are taken
 * back, each rider's list drops the offer, and the driver's cards say so. `pull` is the market's own withdrawal
 * (websocket/driver-offline-grace.ts). Every gateway process hears the same balance news, so one of them claims it.
 */
export async function pullBidsOfOwingDriver(
  redis: { setIfNotExists(key: string, value: string, ttlSeconds: number): Promise<boolean> },
  userId: string,
  pull: (userId: string) => Promise<void>,
): Promise<boolean> {
  const mine = await redis.setIfNotExists(`cash:owing:pull:${userId}`, '1', 5).catch(() => true);
  if (!mine) return false;
  await pull(userId);
  return true;
}

export { CASH_OWED_LIMIT_NGN };
