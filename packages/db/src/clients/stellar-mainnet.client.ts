import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';

/**
 * The Stellar wallet on the PUBLIC network (Timi, 15 Dec 2026): each rider's
 * and driver's own account, and the history of what moved on it. Public
 * addresses only: the keys are derived on the server, never stored.
 */

export type StellarMoveKind = 'DEPOSIT' | 'SEND' | 'SWAP' | 'TRUST' | 'RIDE_PAY' | 'RIDE_EARN';
export type StellarMoveStatus = 'PENDING' | 'SUBMITTED' | 'CONFIRMED' | 'FAILED' | 'HELD' | 'RELEASED';
/** Moves that leave the account and count towards the daily limit. */
const COUNTED: StellarMoveKind[] = ['SEND', 'SWAP', 'RIDE_PAY'];
/** A move that never went: not counted. */
const NOT_GONE: StellarMoveStatus[] = ['FAILED', 'RELEASED'];

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export type MainnetAccountRow = Awaited<ReturnType<typeof prisma.mainnetAccount.findUnique>> & {};
export type StellarMoveRow = Awaited<ReturnType<typeof prisma.stellarMove.findUnique>> & {};

export const stellarMainnetClient = {
  accountForUser(userId: string) {
    return prisma.mainnetAccount.findUnique({ where: { userId } });
  },

  accountByPublicKey(publicKey: string) {
    return prisma.mainnetAccount.findUnique({ where: { publicKey } });
  },

  /**
   * The person's account, made now if they have none. The number comes from
   * the table's own sequence first (it starts at 1: 0 is Wheelers' fee
   * account), so the address is known before the row is written.
   */
  async ensureAccount(userId: string, derive: (index: number) => string) {
    const existing = await prisma.mainnetAccount.findUnique({ where: { userId } });
    if (existing) return existing;
    const [{ next }] = await prisma.$queryRaw<Array<{ next: bigint }>>`
      SELECT nextval(pg_get_serial_sequence('"MainnetAccount"', 'derivationIndex')) AS next`;
    const index = Number(next);
    try {
      return await prisma.mainnetAccount.create({ data: { userId, derivationIndex: index, publicKey: derive(index) } });
    } catch (error) {
      // Two taps at once: the other one made it.
      if (!isUniqueViolation(error)) throw error;
      const made = await prisma.mainnetAccount.findUnique({ where: { userId } });
      if (made) return made;
      throw error;
    }
  },

  markOpened(publicKey: string) {
    return prisma.mainnetAccount.updateMany({ where: { publicKey, openedAt: null }, data: { openedAt: new Date() } });
  },

  markTrusted(publicKey: string) {
    return prisma.mainnetAccount.updateMany({ where: { publicKey, trustedAt: null }, data: { trustedAt: new Date() } });
  },

  touch(userId: string) {
    return prisma.mainnetAccount.updateMany({ where: { userId }, data: { lastActiveAt: new Date() } });
  },

  setChecked(publicKey: string, paymentsCursor?: string | null) {
    return prisma.mainnetAccount.update({
      where: { publicKey },
      data: { lastCheckedAt: new Date(), ...(paymentsCursor !== undefined ? { paymentsCursor } : {}) },
    });
  },

  setTakeRides(userId: string, takeRides: boolean) {
    return prisma.mainnetAccount.update({ where: { userId }, data: { takeRides } });
  },

  /**
   * Accounts the watcher looks at: not open or not trusted yet and asked for
   * in the last week, or used in the last day. Least recently checked first.
   */
  accountsToWatch(limit: number, now = new Date()) {
    const week = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const day = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    return prisma.mainnetAccount.findMany({
      where: {
        OR: [
          { trustedAt: null, createdAt: { gte: week } },
          { lastActiveAt: { gte: day } },
        ],
      },
      orderBy: [{ lastCheckedAt: { sort: 'asc', nulls: 'first' } }],
      take: limit,
    });
  },

  /** A move, once per reference: asking twice gives back the first. */
  async createMove(data: {
    userId: string; publicKey: string; kind: StellarMoveKind; reference: string; asset: string; amount: string;
    toAsset?: string | null; toAmount?: string | null; counterparty?: string | null; memo?: string | null;
    amountUsd?: number; rideId?: string | null;
  }) {
    try {
      return await prisma.stellarMove.create({
        data: {
          ...data,
          amount: new Prisma.Decimal(data.amount),
          toAmount: data.toAmount ? new Prisma.Decimal(data.toAmount) : null,
          amountUsd: new Prisma.Decimal((data.amountUsd ?? 0).toFixed(2)),
        },
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const first = await prisma.stellarMove.findUnique({ where: { reference: data.reference } });
      if (first) return first;
      throw error;
    }
  },

  moveByReference(reference: string) {
    return prisma.stellarMove.findUnique({ where: { reference } });
  },

  /**
   * Whether this person has sent to this address with this memo before and it landed (the week after a PIN reset).
   * The memo too: an exchange's one deposit address is everyone's, the memo says whose account.
   */
  async hasSentTo(userId: string, address: string, memo: string | null): Promise<boolean> {
    const hit = await prisma.stellarMove.findFirst({
      where: { userId, kind: 'SEND', status: 'CONFIRMED', counterparty: address, memo },
      select: { id: true },
    });
    return hit !== null;
  },

  /** Sent with this hash: only from PENDING or HELD (a lock let go meanwhile is never sent). False when it was not. */
  async markSubmitted(id: string, txHash: string): Promise<boolean> {
    const done = await prisma.stellarMove.updateMany({
      where: { id, status: { in: ['PENDING', 'HELD'] } },
      data: { status: 'SUBMITTED', txHash, submittedAt: new Date() },
    });
    return done.count === 1;
  },

  markConfirmed(id: string, ledger: number | null, extra: { toAmount?: string | null } = {}) {
    return prisma.stellarMove.update({
      where: { id },
      data: {
        status: 'CONFIRMED', ledger, confirmedAt: new Date(), error: null,
        ...(extra.toAmount ? { toAmount: new Prisma.Decimal(extra.toAmount) } : {}),
      },
    });
  },

  /** Never a move that landed or was let go: only from PENDING, HELD or SUBMITTED. */
  markFailed(id: string, error: string) {
    return prisma.stellarMove.updateMany({ where: { id, status: { in: ['PENDING', 'HELD', 'SUBMITTED'] } }, data: { status: 'FAILED', error: error.slice(0, 500) } });
  },

  /** Sent, and not yet known to have landed or failed. */
  unsettled(olderThan: Date, limit = 50) {
    return prisma.stellarMove.findMany({
      where: { status: 'SUBMITTED', submittedAt: { lte: olderThan } },
      orderBy: { submittedAt: 'asc' },
      take: limit,
    });
  },

  /** A payment seen on Stellar, recorded once by its operation id. False when it was already there. */
  async recordDeposit(data: {
    userId: string; publicKey: string; operationId: string; txHash: string; asset: string; amount: string;
    counterparty: string | null; memo: string | null; amountUsd: number; ledger: number | null; at: Date;
  }): Promise<boolean> {
    try {
      await prisma.stellarMove.create({
        data: {
          userId: data.userId, publicKey: data.publicKey, kind: 'DEPOSIT', status: 'CONFIRMED',
          reference: `deposit:${data.operationId}`, operationId: data.operationId,
          asset: data.asset, amount: new Prisma.Decimal(data.amount), counterparty: data.counterparty, memo: data.memo,
          amountUsd: new Prisma.Decimal(data.amountUsd.toFixed(2)), ledger: data.ledger, createdAt: data.at, confirmedAt: data.at,
          // No txHash here: the same transaction may hold several payments.
        },
      });
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  },

  /**
   * Whether this transaction is already in this person's history as one of
   * their own moves, or is a ride payment (recorded for both sides by the
   * ride itself), so it is not also a deposit.
   */
  async isOurTransaction(userId: string, txHash: string): Promise<boolean> {
    return (await prisma.stellarMove.count({ where: { txHash, OR: [{ userId }, { kind: 'RIDE_PAY' }] } })) > 0;
  },

  /** US dollars that left this account since `since` (not failed, not let go): sends, swaps, rides. */
  async usdOutSince(userId: string, since: Date): Promise<number> {
    const sum = await prisma.stellarMove.aggregate({
      where: { userId, kind: { in: COUNTED }, status: { notIn: NOT_GONE }, createdAt: { gte: since } },
      _sum: { amountUsd: true },
    });
    return Number(sum._sum.amountUsd ?? 0);
  },

  /* ── rides paid on Stellar ── */

  /** A ride's payment: locked at accept (HELD), paid at the end, let go on cancel. One per ride. */
  rideLock(rideId: string) {
    return prisma.stellarMove.findUnique({ where: { reference: `ride:${rideId}` } });
  },

  /**
   * Lock the rider's coins for a ride (HELD). Accepting again on the same ride (a driver who did not
   * take it, another offer) moves the one lock to the new driver, coin and fare; a lock already paid
   * or being paid is never touched. Null when that is so.
   */
  async holdForRide(data: {
    rideId: string; userId: string; publicKey: string; driverUserId: string; asset: string; amount: string;
    fareNgn: number; rateNgn: number; amountUsd: number;
  }) {
    const reference = `ride:${data.rideId}`;
    const fields = {
      userId: data.userId, publicKey: data.publicKey, driverUserId: data.driverUserId, asset: data.asset,
      amount: new Prisma.Decimal(data.amount), fareNgn: new Prisma.Decimal(data.fareNgn.toFixed(2)),
      rateNgn: new Prisma.Decimal(data.rateNgn.toFixed(7)), amountUsd: new Prisma.Decimal(data.amountUsd.toFixed(2)),
    };
    try {
      return await prisma.stellarMove.create({
        data: { ...fields, kind: 'RIDE_PAY', status: 'HELD', reference, rideId: data.rideId },
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
    // One there already: taken over only while it is still a lock (or was let go), and only by the same rider.
    const moved = await prisma.stellarMove.updateMany({
      where: { reference, userId: data.userId, status: { in: ['HELD', 'RELEASED'] } },
      data: { ...fields, status: 'HELD', error: null, createdAt: new Date() },
    });
    return moved.count === 1 ? prisma.stellarMove.findUnique({ where: { reference } }) : null;
  },

  /** Let a ride's lock go (cancelled, or paid another way). True when it was held. `driverUserId`: only that driver's lock. */
  async releaseRide(rideId: string, why: string, driverUserId?: string): Promise<boolean> {
    const done = await prisma.stellarMove.updateMany({
      where: { reference: `ride:${rideId}`, status: 'HELD', ...(driverUserId ? { driverUserId } : {}) },
      data: { status: 'RELEASED', error: why.slice(0, 500) },
    });
    return done.count === 1;
  },

  /**
   * Back to HELD after a payment that did not go, so it is tried again. The hashes sent before are kept
   * (priorHashes) and looked up before any new payment is made, so one that landed late is never paid again.
   */
  async heldAgain(id: string, error: string) {
    const row = await prisma.stellarMove.findUnique({ where: { id } });
    if (!row || !['SUBMITTED', 'HELD'].includes(row.status)) return { count: 0 };
    const prior = [...new Set([...(row.priorHashes ?? []), ...(row.txHash ? [row.txHash] : [])])];
    return prisma.stellarMove.updateMany({
      where: { id, status: row.status },
      data: { status: 'HELD', txHash: null, submittedAt: null, priorHashes: prior, error: error.slice(0, 500) },
    });
  },

  /** The fee split, written just before the payment is sent. */
  setRideSplit(id: string, split: { amount: string; feeAmount: string; fareNgn: number; driverUserId: string }) {
    return prisma.stellarMove.update({
      where: { id },
      data: {
        amount: new Prisma.Decimal(split.amount), feeAmount: new Prisma.Decimal(split.feeAmount),
        fareNgn: new Prisma.Decimal(split.fareNgn.toFixed(2)), driverUserId: split.driverUserId,
      },
    });
  },

  /** What is locked for rides, per coin (a lock being paid still is, until it lands). */
  async heldForRides(userId: string, exceptRideId?: string): Promise<Record<string, number>> {
    const rows = await prisma.stellarMove.groupBy({
      by: ['asset'],
      where: { userId, kind: 'RIDE_PAY', status: { in: ['HELD', 'PENDING', 'SUBMITTED'] }, ...(exceptRideId ? { NOT: { rideId: exceptRideId } } : {}) },
      _sum: { amount: true },
    });
    return Object.fromEntries(rows.map((r) => [r.asset, Number(r._sum.amount ?? 0)]));
  },

  /** Locks the job looks at: still held a while after they were made. */
  heldRides(olderThan: Date, limit = 50) {
    return prisma.stellarMove.findMany({
      where: { kind: 'RIDE_PAY', status: 'HELD', createdAt: { lte: olderThan } },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
  },

  /** The driver's side of a ride paid on Stellar, once per ride. */
  recordRideEarn(data: { rideId: string; userId: string; publicKey: string; asset: string; amount: string; counterparty: string; memo: string | null; ledger: number | null; fareNgn: number }) {
    return prisma.stellarMove.upsert({
      where: { reference: `ride-earn:${data.rideId}` },
      update: {},
      create: {
        userId: data.userId, publicKey: data.publicKey, kind: 'RIDE_EARN', status: 'CONFIRMED', reference: `ride-earn:${data.rideId}`,
        rideId: data.rideId, asset: data.asset, amount: new Prisma.Decimal(data.amount), counterparty: data.counterparty,
        fareNgn: new Prisma.Decimal(data.fareNgn.toFixed(2)), ledger: data.ledger, confirmedAt: new Date(), memo: data.memo,
        // No txHash: the rider's RIDE_PAY carries it (unique); the driver's watcher skips it as a ride payment.
      },
    });
  },

  history(userId: string, limit = 30) {
    return prisma.stellarMove.findMany({
      where: { userId, NOT: { kind: 'TRUST' } },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
    });
  },
};
