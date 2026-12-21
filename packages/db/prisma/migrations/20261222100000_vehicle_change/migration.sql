-- Car photos keep where each was taken (the boot photo, 21 Dec 2026).
ALTER TABLE "DriverKycSubmission" ADD COLUMN "vehicleImagePlaces" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- The date a paper was issued (roadworthiness and VIO older than six months are refused).
ALTER TABLE "DriverDocument" ADD COLUMN "issuedOn" DATE;

-- A verified driver's new car, waiting for an admin.
CREATE TABLE "DriverVehicleChange" (
    "id" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "vehicleMake" TEXT NOT NULL,
    "vehicleModel" TEXT NOT NULL,
    "vehiclePlate" TEXT NOT NULL,
    "vehicleYear" INTEGER NOT NULL,
    "photoKeys" TEXT[],
    "photoPlaces" TEXT[],
    "papers" JSONB NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedAt" TIMESTAMP(3),
    "reviewedBy" TEXT,

    CONSTRAINT "DriverVehicleChange_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "DriverVehicleChange_driverId_createdAt_idx" ON "DriverVehicleChange"("driverId", "createdAt");
CREATE INDEX "DriverVehicleChange_status_createdAt_idx" ON "DriverVehicleChange"("status", "createdAt");
-- One request waiting per driver at a time.
CREATE UNIQUE INDEX "DriverVehicleChange_one_pending" ON "DriverVehicleChange"("driverId") WHERE "status" = 'PENDING';

ALTER TABLE "DriverVehicleChange" ADD CONSTRAINT "DriverVehicleChange_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "Driver"("id") ON DELETE CASCADE ON UPDATE CASCADE;
