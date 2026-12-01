-- Trip escrow on Stellar Testnet (grant deliverable 1, 1 Dec 2026). Additive: three new tables.
CREATE TABLE "EscrowTrip" (
    "id" TEXT NOT NULL,
    "tripKey" TEXT NOT NULL,
    "rideId" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "riderId" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "driverUserId" TEXT NOT NULL,
    "riderKey" TEXT NOT NULL,
    "driverKey" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "amountUnits" BIGINT NOT NULL,
    "commissionUnits" BIGINT NOT NULL,
    "fareNgn" DECIMAL(18,2) NOT NULL,
    "ngnPerUsdc" DECIMAL(18,4) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'LOCKING',
    "bookedAt" TIMESTAMP(3),
    "lockedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "cancelledBy" TEXT,
    "toRiderUnits" BIGINT,
    "toDriverUnits" BIGINT,
    "toTreasuryUnits" BIGINT,
    "resolveOutcome" TEXT,
    "resolvedBy" TEXT,
    "resolveReason" TEXT,
    "pendingCall" TEXT,
    "pendingHash" TEXT,
    "pendingAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextTryAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EscrowTrip_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EscrowTrip_tripKey_key" ON "EscrowTrip"("tripKey");
CREATE UNIQUE INDEX "EscrowTrip_rideId_attempt_key" ON "EscrowTrip"("rideId", "attempt");
CREATE INDEX "EscrowTrip_status_nextTryAt_idx" ON "EscrowTrip"("status", "nextTryAt");
CREATE INDEX "EscrowTrip_createdAt_idx" ON "EscrowTrip"("createdAt");
-- One open escrow per ride: two accepts at once can never lock two fares.
CREATE UNIQUE INDEX "EscrowTrip_rideId_open_key" ON "EscrowTrip"("rideId") WHERE "status" IN ('LOCKING', 'LOCKED', 'ARRIVED', 'STARTED', 'FROZEN');

CREATE TABLE "EscrowTx" (
    "id" TEXT NOT NULL,
    "escrowTripId" TEXT NOT NULL,
    "call" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "ledger" INTEGER,
    "feeStroops" BIGINT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EscrowTx_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EscrowTx_hash_key" ON "EscrowTx"("hash");
CREATE INDEX "EscrowTx_escrowTripId_idx" ON "EscrowTx"("escrowTripId");
ALTER TABLE "EscrowTx" ADD CONSTRAINT "EscrowTx_escrowTripId_fkey" FOREIGN KEY ("escrowTripId") REFERENCES "EscrowTrip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "EscrowEvent" (
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "tripKey" TEXT NOT NULL,
    "ledger" INTEGER NOT NULL,
    "txHash" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EscrowEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "EscrowEvent_tripKey_idx" ON "EscrowEvent"("tripKey");
CREATE INDEX "EscrowEvent_contractId_ledger_idx" ON "EscrowEvent"("contractId", "ledger");
