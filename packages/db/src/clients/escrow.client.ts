import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';

/** Fares in the trip escrow contract (Stellar Testnet). */

export const ESCROW_OPEN = ['LOCKING', 'LOCKED', 'ARRIVED', 'STARTED', 'FROZEN'] as const;
export type EscrowTripRow = Prisma.EscrowTripGetPayload<Record<string, never>>;

export const escrowTripKey = (rideId: string, attempt: number) => createHash('sha256').update(`${rideId}:${attempt}`).digest('hex');

const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

export const escrowClient = {
  /** Wheelers' own accounts beside operations: 'escrow-operator', 'escrow-admin', 'escrow-treasury'. */
  async ownAccount(role: string, derive: (index: number) => string) {
    for (let i = 0; i < 5; i += 1) {
      const known = await prisma.stellarAccount.findFirst({ where: { role } });
      if (known) return known;
      const top = await prisma.stellarAccount.aggregate({ _max: { derivationIndex: true } });
      const index = (top._max.derivationIndex ?? 0) + 1;
      try {
        return await prisma.stellarAccount.create({ data: { userId: null, role, derivationIndex: index, publicKey: derive(index) } });
      } catch (error) {
        if (!isUnique(error)) throw error;
      }
    }
    throw new Error(`No index for the ${role} account`);
  },

  openForRide: (rideId: string) => prisma.escrowTrip.findFirst({ where: { rideId, status: { in: [...ESCROW_OPEN] } } }),
  latestForRide: (rideId: string) => prisma.escrowTrip.findFirst({ where: { rideId, status: { not: 'FAILED' } }, orderBy: { attempt: 'desc' } }),
  anyForRide: async (rideId: string) => (await prisma.escrowTrip.count({ where: { rideId, status: { not: 'FAILED' } } })) > 0,
  find: (id: string) => prisma.escrowTrip.findUnique({ where: { id } }),

  /** A fare about to be locked; null when the ride has one open already (another accept got there first). */
  async begin(input: Omit<Prisma.EscrowTripUncheckedCreateInput, 'tripKey' | 'attempt'>): Promise<EscrowTripRow | null> {
    for (let i = 0; i < 5; i += 1) {
      if (await this.openForRide(input.rideId)) return null;
      const attempt = (await prisma.escrowTrip.count({ where: { rideId: input.rideId } })) + 1;
      try {
        return await prisma.escrowTrip.create({ data: { ...input, attempt, tripKey: escrowTripKey(input.rideId, attempt) } });
      } catch (error) {
        if (!isUnique(error)) throw error;
      }
    }
    return null;
  },

  due: (now: Date, take = 25) =>
    prisma.escrowTrip.findMany({ where: { status: { in: [...ESCROW_OPEN] }, OR: [{ nextTryAt: null }, { nextTryAt: { lte: now } }] }, orderBy: { updatedAt: 'asc' }, take }),

  update: (id: string, data: Prisma.EscrowTripUncheckedUpdateInput) => prisma.escrowTrip.update({ where: { id }, data }),

  /** Only while it still stands as it was read (another process may have moved it). */
  updateIf: async (id: string, where: Prisma.EscrowTripWhereInput, data: Prisma.EscrowTripUncheckedUpdateManyInput) =>
    (await prisma.escrowTrip.updateMany({ where: { id, ...where }, data })).count === 1,

  /** `direct`: only a fare paid straight from the escrow (one locked through the split contract is written from that contract's own event). */
  payoutByKey: (tripKey: string, data: { toRiderUnits?: bigint; toDriverUnits: bigint; toTreasuryUnits?: bigint; toFleetUnits?: bigint; toAgentUnits?: bigint; cancelledBy?: string }, only: { direct?: boolean } = {}) =>
    prisma.escrowTrip.updateMany({ where: { tripKey, ...(only.direct ? { splitContractId: null } : {}) }, data }),

  addTx: (input: { escrowTripId: string; call: string; hash: string; ledger: number | null; feeStroops: bigint | null }) =>
    prisma.escrowTx.upsert({ where: { hash: input.hash }, create: input, update: {} }),

  addEvents: async (events: Prisma.EscrowEventCreateManyInput[]) =>
    events.length ? (await prisma.escrowEvent.createMany({ data: events, skipDuplicates: true })).count : 0,
  lastEventId: async (contractId: string) => (await prisma.escrowEvent.findFirst({ where: { contractId }, orderBy: { id: 'desc' }, select: { id: true } }))?.id ?? null,

  list: (take: number, status: string | null) =>
    prisma.escrowTrip.findMany({ where: status ? { status } : {}, orderBy: { createdAt: 'desc' }, take, include: { txs: { orderBy: { createdAt: 'asc' } } } }),
  eventsFor: (tripKeys: string[]) => prisma.escrowEvent.findMany({ where: { tripKey: { in: tripKeys } }, orderBy: { id: 'asc' } }),
  counts: async () => Object.fromEntries((await prisma.escrowTrip.groupBy({ by: ['status'], _count: true })).map((r) => [r.status, r._count])) as Record<string, number>,
  /* ── fleet owners, agents and drivers' shares ── */

  partners: () => prisma.stellarPartner.findMany({ orderBy: { createdAt: 'asc' } }),
  partner: (id: string) => prisma.stellarPartner.findUnique({ where: { id } }),
  addPartner: (data: { id: string; name: string; phone: string | null; kind: 'FLEET_OWNER' | 'AGENT'; publicKey: string; createdBy: string }) => prisma.stellarPartner.create({ data }),
  /** The shares asked for on this split contract. One set on an earlier contract (before a new deploy) is not on this one, and is not shown as if it were. */
  splits: (contractId: string) => prisma.driverSplit.findMany({ where: { contractId }, orderBy: { updatedAt: 'desc' } }),
  splitFor: (driverId: string) => prisma.driverSplit.findUnique({ where: { driverId } }),
  /** What an owner asked for: sent by the job. Asking again before it went replaces it. */
  askSplit: (data: { driverId: string; driverKey: string; contractId: string; fleetPartnerId: string | null; fleetBps: number; agentPartnerId: string | null; agentBps: number; setBy: string }) =>
    prisma.driverSplit.upsert({
      where: { driverId: data.driverId },
      create: data,
      // The transaction that set the earlier shares is not this one's: it goes, until the new one lands.
      update: { ...data, status: 'PENDING', pendingHash: null, pendingAt: null, lastError: null, txHash: null },
    }),
  pendingSplit: (contractId: string) => prisma.driverSplit.findFirst({ where: { status: 'PENDING', contractId }, orderBy: { updatedAt: 'asc' } }),
  updateSplit: (id: string, data: Prisma.DriverSplitUncheckedUpdateInput) => prisma.driverSplit.update({ where: { id }, data }),

  /* ── drivers' ratings on chain ── */

  /** The rider's stars for a ride whose fare was (or will be) released: kept once, sent by the job. */
  rateRide: async (rideId: string, riderId: string, stars: number): Promise<boolean> => {
    const n = Math.round(stars);
    if (!(n >= 1 && n <= 5)) return false;
    return (await prisma.escrowTrip.updateMany({ where: { rideId, riderId, stars: null, status: { in: ['LOCKED', 'ARRIVED', 'STARTED', 'RELEASED'] } }, data: { stars: n } })).count > 0;
  },
  /** A released fare not yet counted for its driver, or rated by its rider and not yet said so on chain. */
  reputationDue: (contractId: string, now: Date) =>
    prisma.escrowTrip.findFirst({
      where: { contractId, status: 'RELEASED', AND: [{ OR: [{ recordedAt: null }, { stars: { not: null }, ratedAt: null }] }, { OR: [{ repNextTryAt: null }, { repNextTryAt: { lte: now } }] }] },
      orderBy: { updatedAt: 'asc' },
    }),
  setReputation: (data: { driverKey: string; driverId: string; contractId: string; trips: number; ratings: number; stars: number }) =>
    prisma.driverReputation.upsert({ where: { driverKey: data.driverKey }, create: data, update: data }),
  /** By driver ID, for the bids of several drivers at once. Only this rating contract's. */
  reputationOf: async (driverIds: string[], contractId: string) =>
    new Map((driverIds.length ? await prisma.driverReputation.findMany({ where: { driverId: { in: driverIds }, contractId } }) : []).map((r) => [r.driverId, r])),
  reputations: (contractId: string) => prisma.driverReputation.findMany({ where: { contractId }, orderBy: { trips: 'desc' } }),

  /* ── a tester's own fares, and test USDC sent out ── */

  /** A driver's fares through the escrow, newest first. */
  forDriver: (driverUserId: string, take = 20) =>
    prisma.escrowTrip.findMany({ where: { driverUserId, status: { notIn: ['FAILED', 'LOCKING'] } }, orderBy: { createdAt: 'desc' }, take, include: { txs: { orderBy: { createdAt: 'asc' } } } }),
  oneForDriver: (id: string, driverUserId: string) =>
    prisma.escrowTrip.findFirst({ where: { id, driverUserId, status: { notIn: ['FAILED', 'LOCKING'] } }, include: { txs: { orderBy: { createdAt: 'asc' } } } }),
  reputationByKey: (driverKey: string, contractId: string) => prisma.driverReputation.findFirst({ where: { driverKey, contractId } }),
  askWithdrawal: (data: { userId: string; fromKey: string; toKey: string; units: bigint }) => prisma.escrowWithdrawal.create({ data }),
  /** What they have asked to send and is not gone yet: not theirs to send twice. */
  withdrawalsWaiting: async (userId: string): Promise<bigint> =>
    (await prisma.escrowWithdrawal.aggregate({ where: { userId, status: 'PENDING' }, _sum: { units: true } }))._sum.units ?? 0n,
  pendingWithdrawal: () => prisma.escrowWithdrawal.findFirst({ where: { status: 'PENDING' }, orderBy: { createdAt: 'asc' } }),
  updateWithdrawal: (id: string, data: Prisma.EscrowWithdrawalUncheckedUpdateInput) => prisma.escrowWithdrawal.update({ where: { id }, data }),
  withdrawalsFor: (userId: string, take = 10) => prisma.escrowWithdrawal.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take }),

  /* ── the paymaster's fee log ── */

  /** One row a transaction, whatever is tried twice. Never throws: a log that fails must not stop a fare. */
  logFee: async (row: { hash: string; kind: string; account?: string | null; tripKey?: string | null; feeStroops?: bigint | null; paidBy?: string | null; status?: 'PAID' | 'REFUSED'; reason?: string | null }): Promise<void> => {
    try {
      await prisma.stellarFeeLog.upsert({ where: { hash: row.hash }, create: row, update: row.status === 'REFUSED' ? {} : { feeStroops: row.feeStroops ?? null, paidBy: row.paidBy ?? null, status: 'PAID', reason: null } });
    } catch (error) {
      console.warn('[escrow] fee not logged', { hash: row.hash, error: error instanceof Error ? error.message : String(error) });
    }
  },
  /** How many transactions were paid for this account since `since`. */
  feesPaidFor: (account: string, since: Date) => prisma.stellarFeeLog.count({ where: { account, status: 'PAID', at: { gte: since } } }),
  feeTotals: async (since: Date | null) => {
    const rows = await prisma.stellarFeeLog.groupBy({ by: ['kind', 'status'], where: since ? { at: { gte: since } } : {}, _count: true, _sum: { feeStroops: true } });
    return rows.map((r) => ({ kind: r.kind, status: r.status, count: r._count, feeStroops: r._sum.feeStroops ?? 0n }));
  },
  feesForTrips: (tripKeys: string[]) => prisma.stellarFeeLog.findMany({ where: { tripKey: { in: tripKeys } }, orderBy: { at: 'asc' } }),

  /** What the contract should be holding for us, in units. */
  async held(contractId: string): Promise<bigint> {
    const sum = await prisma.escrowTrip.aggregate({ where: { contractId, status: { in: ['LOCKED', 'ARRIVED', 'STARTED', 'FROZEN'] } }, _sum: { amountUnits: true } });
    return sum._sum.amountUnits ?? 0n;
  },
};
