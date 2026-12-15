import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';

/**
 * The Stellar wallet on the PUBLIC network (Timi, 15 Dec 2026): each rider's
 * and driver's own account, and the history of what moved on it. Public
 * addresses only: the keys are derived on the server, never stored.
 */

export type StellarMoveKind = 'DEPOSIT' | 'SEND' | 'SWAP' | 'TRUST' | 'RIDE_PAY' | 'RIDE_EARN';
export type StellarMoveStatus = 'PENDING' | 'SUBMITTED' | 'CONFIRMED' | 'FAILED';
/** Moves that leave the account and count towards the daily limit. */
const COUNTED: StellarMoveKind[] = ['SEND', 'SWAP', 'RIDE_PAY'];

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

  markSubmitted(id: string, txHash: string) {
    return prisma.stellarMove.update({ where: { id }, data: { status: 'SUBMITTED', txHash, submittedAt: new Date() } });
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

  markFailed(id: string, error: string) {
    return prisma.stellarMove.update({ where: { id }, data: { status: 'FAILED', error: error.slice(0, 500) } });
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

  /** US dollars that left this account since `since` (not failed): sends, swaps, rides. */
  async usdOutSince(userId: string, since: Date): Promise<number> {
    const sum = await prisma.stellarMove.aggregate({
      where: { userId, kind: { in: COUNTED }, status: { not: 'FAILED' }, createdAt: { gte: since } },
      _sum: { amountUsd: true },
    });
    return Number(sum._sum.amountUsd ?? 0);
  },

  history(userId: string, limit = 30) {
    return prisma.stellarMove.findMany({
      where: { userId, NOT: { kind: 'TRUST' } },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
    });
  },
};
