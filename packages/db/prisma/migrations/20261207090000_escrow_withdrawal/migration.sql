-- A tester driver sends test USDC out, the fee paid by Wheelers (grant deliverable 3, 3 Dec 2026). Additive: one new table.
CREATE TABLE "EscrowWithdrawal" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "fromKey" TEXT NOT NULL,
    "toKey" TEXT NOT NULL,
    "units" BIGINT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "pendingHash" TEXT,
    "pendingAt" TIMESTAMP(3),
    "txHash" TEXT,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EscrowWithdrawal_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "EscrowWithdrawal_status_idx" ON "EscrowWithdrawal"("status");
CREATE INDEX "EscrowWithdrawal_userId_createdAt_idx" ON "EscrowWithdrawal"("userId", "createdAt");
