-- Bid again on an ended search, and cash no-shows (Timi, 30 Nov 2026). Additive: a nullable column and a new table.
ALTER TABLE "Ride" ADD COLUMN "reopenedAt" TIMESTAMP(3);

CREATE TABLE "RiderNoShow" (
    "id" TEXT NOT NULL,
    "riderId" TEXT NOT NULL,
    "rideId" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "clearedAt" TIMESTAMP(3),

    CONSTRAINT "RiderNoShow_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "RiderNoShow_rideId_driverId_key" ON "RiderNoShow"("rideId", "driverId");
CREATE INDEX "RiderNoShow_riderId_clearedAt_idx" ON "RiderNoShow"("riderId", "clearedAt");
