import { Prisma } from '@prisma/client';
import { ensurePlatformWalletId } from './platform-wallet';

/**
 * Referral credit, spent (Timi, 14 Dec 2026). Two kinds live as ReferralCashback rows:
 *  - RIDE_CREDIT: a rider's ₦500 for a rider they invited. Pays part of a ride paid from the wallet (never cash), used
 *    when the ride is paid, oldest end date first. Ends 40 days after it was added; what is left then is removed.
 *  - FEE_CREDIT: a driver's ₦500 for a rider they invited. Pays the driver's Wheelers fees first, on every trip, and
 *    what they owe from cash trips. Never ends, never withdrawn.
 * Every function here runs inside the caller's money transaction and locks the rows it reads (FOR UPDATE), so two
 * rides paid at the same moment can never spend the same naira twice.
 */

type Tx = Prisma.TransactionClient;
export type CreditKind = 'RIDE_CREDIT' | 'FEE_CREDIT';

export const RIDE_CREDIT_DAYS = 40;
/** Fee credit never ends: its end date is far away, so every "not ended" read keeps it. */
export const FEE_CREDIT_ENDS_AT = new Date('9999-12-31T00:00:00.000Z');

const toNumber = (value: Prisma.Decimal | number | string | null | undefined): number => (value == null ? 0 : Number(value.toString()));
const round2 = (value: number): number => Math.round(value * 100) / 100;

/**
 * Spend up to maxNgn of this person's credit of one kind, oldest end date first. Records what each row gave
 * (ReferralCashbackUsage, SETTLED at once, under referenceId) and answers the total spent (0 when none).
 */
export async function spendCreditIn(
  tx: Tx,
  params: { userId: string; kind: CreditKind; maxNgn: number; referenceId: string; now?: Date },
): Promise<number> {
  const now = params.now ?? new Date();
  let left = round2(Math.max(0, params.maxNgn));
  if (!(left > 0)) return 0;
  const rows = await tx.$queryRaw<Array<{ id: string; remainingAmountNgn: Prisma.Decimal }>>`
    SELECT id, "remainingAmountNgn" FROM "ReferralCashback"
    WHERE "userId" = ${params.userId}
      AND type = ${params.kind}::"ReferralCashbackType"
      AND status = 'AVAILABLE'
      AND "remainingAmountNgn" > 0
      AND "freezesAt" > ${now}
    ORDER BY "freezesAt" ASC, "createdAt" ASC
    FOR UPDATE`;
  let spent = 0;
  for (const row of rows) {
    if (!(left > 0)) break;
    const remaining = toNumber(row.remainingAmountNgn);
    const use = round2(Math.min(remaining, left));
    if (!(use > 0)) continue;
    const emptied = round2(remaining - use) <= 0;
    await tx.referralCashback.update({
      where: { id: row.id },
      data: {
        remainingAmountNgn: { decrement: use },
        ...(emptied ? { status: 'USED' as const, usedAt: now } : {}),
      },
    });
    await tx.referralCashbackUsage.create({
      data: { cashbackId: row.id, rideId: params.referenceId, amountNgn: use, status: 'SETTLED', settledAt: now },
    });
    spent = round2(spent + use);
    left = round2(left - use);
  }
  return spent;
}

/** Credit of one kind this person has now (not ended). Read without locking: for showing, never for spending. */
export async function creditBalanceOf(db: Pick<Tx, 'referralCashback'>, userId: string, kind: CreditKind, now = new Date()): Promise<number> {
  const result = await db.referralCashback.aggregate({
    where: { userId, type: kind, status: 'AVAILABLE', remainingAmountNgn: { gt: 0 }, freezesAt: { gt: now } },
    _sum: { remainingAmountNgn: true },
  });
  return toNumber(result._sum.remainingAmountNgn);
}

/**
 * Wheelers pays for a referral reward or credit out of the platform wallet (a DEBIT; the platform wallet may go
 * below zero, as it does for provider fees). One row per (type, reference): the ledger's unique key.
 */
export async function bookReferralSpendIn(
  tx: Tx,
  params: { type: 'REFERRAL_CASH' | 'REFERRAL_FEE_CREDIT' | 'REFERRAL_RIDE_CREDIT'; amountNgn: number; referenceId: string; metadata?: Record<string, unknown> },
): Promise<void> {
  if (!(params.amountNgn > 0)) return;
  const platformWalletId = await ensurePlatformWalletId(tx);
  const wallet = await tx.wallet.update({ where: { id: platformWalletId }, data: { balanceNgn: { decrement: params.amountNgn } } });
  await tx.transaction.create({
    data: {
      walletId: platformWalletId,
      type: params.type,
      direction: 'DEBIT',
      amountNgn: params.amountNgn,
      balanceAfterNgn: wallet.balanceNgn,
      referenceId: params.referenceId,
      metadata: (params.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
    },
  });
}

/**
 * A driver's fee credit pays fees just taken (a wallet trip's payout, a cash trip's fees, or what they owed when the
 * credit arrived): up to feesNgn of it is spent, the driver's wallet is credited that much (REFERRAL_FEE_CREDIT) and
 * the platform pays it. The fee lines themselves are never changed. Answers what the credit paid (0 when none).
 */
export async function payFeesWithFeeCreditIn(
  tx: Tx,
  params: { driverUserId: string; feesNgn: number; referenceId: string; now?: Date; metadata?: Record<string, unknown> },
): Promise<{ paidNgn: number; balanceAfterNgn: number | null }> {
  const paid = await spendCreditIn(tx, {
    userId: params.driverUserId,
    kind: 'FEE_CREDIT',
    maxNgn: params.feesNgn,
    referenceId: params.referenceId,
    now: params.now,
  });
  if (!(paid > 0)) return { paidNgn: 0, balanceAfterNgn: null };
  const driverWallet = await tx.wallet.upsert({
    where: { userId: params.driverUserId },
    create: { userId: params.driverUserId, balanceNgn: paid },
    update: { balanceNgn: { increment: paid } },
  });
  await tx.transaction.create({
    data: {
      walletId: driverWallet.id,
      type: 'REFERRAL_FEE_CREDIT',
      direction: 'CREDIT',
      amountNgn: paid,
      balanceAfterNgn: driverWallet.balanceNgn,
      referenceId: params.referenceId,
      metadata: (params.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
    },
  });
  await bookReferralSpendIn(tx, { type: 'REFERRAL_FEE_CREDIT', amountNgn: paid, referenceId: params.referenceId, metadata: { driverUserId: params.driverUserId } });
  return { paidNgn: paid, balanceAfterNgn: toNumber(driverWallet.balanceNgn) };
}
