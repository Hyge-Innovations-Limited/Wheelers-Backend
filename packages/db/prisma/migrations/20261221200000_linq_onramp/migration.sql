-- Naira → crypto through Linq (21 Dec 2026, plan memory/plans/2026-12-20-linq-crypto-kyc.md §10). Additive only.
ALTER TABLE "CryptoKyc" ADD COLUMN "linqVerifiedAt" TIMESTAMP(3);

CREATE TABLE "LinqOrder" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "chain" TEXT NOT NULL DEFAULT 'stellar',
    "coin" TEXT NOT NULL DEFAULT 'USDC',
    "walletAddress" TEXT NOT NULL,
    "amountCoin" DOUBLE PRECISION NOT NULL,
    "amountNgn" DOUBLE PRECISION NOT NULL,
    "feeNgn" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "rate" DOUBLE PRECISION NOT NULL,
    "bankName" TEXT NOT NULL,
    "accountNumber" TEXT NOT NULL,
    "accountName" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL,
    "stage" TEXT NOT NULL DEFAULT 'OPEN',
    "txHash" TEXT,
    "lastCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "LinqOrder_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LinqOrder_orderId_key" ON "LinqOrder"("orderId");
CREATE INDEX "LinqOrder_userId_createdAt_idx" ON "LinqOrder"("userId", "createdAt");
CREATE INDEX "LinqOrder_stage_createdAt_idx" ON "LinqOrder"("stage", "createdAt");
