-- Driver rating on Stellar Testnet (grant deliverable 3, 3 Dec 2026). Additive: nine nullable columns, one new table.
ALTER TABLE "EscrowTrip"
    ADD COLUMN "recordedAt" TIMESTAMP(3),
    ADD COLUMN "stars" INTEGER,
    ADD COLUMN "ratedAt" TIMESTAMP(3),
    ADD COLUMN "repPendingCall" TEXT,
    ADD COLUMN "repPendingHash" TEXT,
    ADD COLUMN "repPendingAt" TIMESTAMP(3),
    ADD COLUMN "repNextTryAt" TIMESTAMP(3),
    ADD COLUMN "repAttempts" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "repError" TEXT;

CREATE TABLE "DriverReputation" (
    "driverKey" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "trips" INTEGER NOT NULL DEFAULT 0,
    "ratings" INTEGER NOT NULL DEFAULT 0,
    "stars" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DriverReputation_pkey" PRIMARY KEY ("driverKey")
);
CREATE INDEX "DriverReputation_driverId_idx" ON "DriverReputation"("driverId");
