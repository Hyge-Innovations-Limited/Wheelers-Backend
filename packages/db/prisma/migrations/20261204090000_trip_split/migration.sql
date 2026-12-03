-- Fare split on Stellar Testnet (grant deliverable 2, 3 Dec 2026). Additive: seven nullable columns, two new tables.
ALTER TABLE "EscrowTrip"
    ADD COLUMN "splitContractId" TEXT,
    ADD COLUMN "fleetKey" TEXT,
    ADD COLUMN "fleetBps" INTEGER,
    ADD COLUMN "agentKey" TEXT,
    ADD COLUMN "agentBps" INTEGER,
    ADD COLUMN "toFleetUnits" BIGINT,
    ADD COLUMN "toAgentUnits" BIGINT;

CREATE TABLE "StellarPartner" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT,
    "kind" TEXT NOT NULL,
    "publicKey" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StellarPartner_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "StellarPartner_publicKey_key" ON "StellarPartner"("publicKey");
CREATE INDEX "StellarPartner_kind_idx" ON "StellarPartner"("kind");

CREATE TABLE "DriverSplit" (
    "id" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "driverKey" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "fleetPartnerId" TEXT,
    "fleetBps" INTEGER NOT NULL DEFAULT 0,
    "agentPartnerId" TEXT,
    "agentBps" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "pendingHash" TEXT,
    "pendingAt" TIMESTAMP(3),
    "txHash" TEXT,
    "lastError" TEXT,
    "setBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DriverSplit_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DriverSplit_driverId_key" ON "DriverSplit"("driverId");
CREATE INDEX "DriverSplit_status_idx" ON "DriverSplit"("status");
