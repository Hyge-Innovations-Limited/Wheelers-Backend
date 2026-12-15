-- Stellar wallet on mainnet (Timi, 15 Dec 2026). Additive only: two new tables, nothing existing changes.
-- CreateTable
CREATE TABLE "MainnetAccount" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "publicKey" TEXT NOT NULL,
    "derivationIndex" SERIAL NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "openedAt" TIMESTAMP(3),
    "trustedAt" TIMESTAMP(3),
    "paymentsCursor" TEXT,
    "lastCheckedAt" TIMESTAMP(3),
    "lastActiveAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "takeRides" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "MainnetAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StellarMove" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "publicKey" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reference" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "amount" DECIMAL(20,7) NOT NULL,
    "toAsset" TEXT,
    "toAmount" DECIMAL(20,7),
    "counterparty" TEXT,
    "memo" TEXT,
    "amountUsd" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "rideId" TEXT,
    "txHash" TEXT,
    "operationId" TEXT,
    "ledger" INTEGER,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submittedAt" TIMESTAMP(3),
    "confirmedAt" TIMESTAMP(3),

    CONSTRAINT "StellarMove_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MainnetAccount_userId_key" ON "MainnetAccount"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "MainnetAccount_publicKey_key" ON "MainnetAccount"("publicKey");

-- CreateIndex
CREATE UNIQUE INDEX "MainnetAccount_derivationIndex_key" ON "MainnetAccount"("derivationIndex");

-- CreateIndex
CREATE INDEX "MainnetAccount_openedAt_trustedAt_idx" ON "MainnetAccount"("openedAt", "trustedAt");

-- CreateIndex
CREATE INDEX "MainnetAccount_lastActiveAt_idx" ON "MainnetAccount"("lastActiveAt");

-- CreateIndex
CREATE UNIQUE INDEX "StellarMove_reference_key" ON "StellarMove"("reference");

-- CreateIndex
CREATE UNIQUE INDEX "StellarMove_txHash_key" ON "StellarMove"("txHash");

-- CreateIndex
CREATE UNIQUE INDEX "StellarMove_operationId_key" ON "StellarMove"("operationId");

-- CreateIndex
CREATE INDEX "StellarMove_userId_createdAt_idx" ON "StellarMove"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "StellarMove_status_createdAt_idx" ON "StellarMove"("status", "createdAt");

-- CreateIndex
CREATE INDEX "StellarMove_rideId_idx" ON "StellarMove"("rideId");

