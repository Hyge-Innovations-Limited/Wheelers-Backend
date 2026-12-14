-- Referral rewards (Timi, 14 Dec 2026). Additive only: new enum values, new tables, one nullable column.
ALTER TYPE "ReferralCashbackType" ADD VALUE IF NOT EXISTS 'RIDE_CREDIT';
ALTER TYPE "ReferralCashbackType" ADD VALUE IF NOT EXISTS 'FEE_CREDIT';

ALTER TYPE "TransactionType" ADD VALUE IF NOT EXISTS 'REFERRAL_CASH';
ALTER TYPE "TransactionType" ADD VALUE IF NOT EXISTS 'REFERRAL_FEE_CREDIT';
ALTER TYPE "TransactionType" ADD VALUE IF NOT EXISTS 'REFERRAL_RIDE_CREDIT';

CREATE TYPE "ReferralRewardKind" AS ENUM ('RIDE_CREDIT', 'DRIVER_CASH', 'FEE_CREDIT', 'OVER_LIMIT', 'NONE');
CREATE TYPE "ReferralRewardStatus" AS ENUM ('PAID', 'REVERSED');

ALTER TABLE "ReferralCashback" ADD COLUMN "remindedAt" TIMESTAMP(3);

CREATE TABLE "ReferralReward" (
    "id" TEXT NOT NULL,
    "referralId" TEXT NOT NULL,
    "referrerId" TEXT NOT NULL,
    "referredUserId" TEXT NOT NULL,
    "kind" "ReferralRewardKind" NOT NULL,
    "amountNgn" DECIMAL(18,2) NOT NULL,
    "monthKey" TEXT NOT NULL,
    "qualifyingRideId" TEXT NOT NULL,
    "qualifyingRole" TEXT NOT NULL,
    "status" "ReferralRewardStatus" NOT NULL DEFAULT 'PAID',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reversedAt" TIMESTAMP(3),
    "reversedBy" TEXT,
    "reverseReason" TEXT,

    CONSTRAINT "ReferralReward_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ReferralReward_referralId_key" ON "ReferralReward"("referralId");
CREATE INDEX "ReferralReward_referrerId_monthKey_status_idx" ON "ReferralReward"("referrerId", "monthKey", "status");
CREATE INDEX "ReferralReward_referrerId_createdAt_idx" ON "ReferralReward"("referrerId", "createdAt");
CREATE INDEX "ReferralReward_qualifyingRideId_idx" ON "ReferralReward"("qualifyingRideId");

ALTER TABLE "ReferralReward" ADD CONSTRAINT "ReferralReward_referralId_fkey" FOREIGN KEY ("referralId") REFERENCES "Referral"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "RetiredPhone" (
    "phoneHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RetiredPhone_pkey" PRIMARY KEY ("phoneHash")
);
