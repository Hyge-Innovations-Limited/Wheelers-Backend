-- Crypto → naira through Linq's offramp (Timi, 1 Jan 2027): Swap into the Wheelers wallet, Withdraw to a bank. Additive only.
CREATE TABLE "LinqPayout" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "chain" TEXT NOT NULL DEFAULT 'stellar',
    "coin" TEXT NOT NULL,
    "fromAddress" TEXT NOT NULL,
    "depositAddress" TEXT NOT NULL,
    "amountCoin" DOUBLE PRECISION NOT NULL,
    "amountNgn" DOUBLE PRECISION NOT NULL,
    "rate" DOUBLE PRECISION NOT NULL,
    "bankCode" TEXT NOT NULL,
    "bankName" TEXT NOT NULL,
    "accountNumber" TEXT NOT NULL,
    "accountName" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "stage" TEXT NOT NULL DEFAULT 'OPEN',
    "sentMoveId" TEXT,
    "sentUnits" TEXT,
    "sentAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "lastCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "LinqPayout_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LinqPayout_orderId_key" ON "LinqPayout"("orderId");
CREATE UNIQUE INDEX "LinqPayout_sentMoveId_key" ON "LinqPayout"("sentMoveId");
CREATE INDEX "LinqPayout_userId_createdAt_idx" ON "LinqPayout"("userId", "createdAt");
CREATE INDEX "LinqPayout_stage_lastCheckedAt_idx" ON "LinqPayout"("stage", "lastCheckedAt");
