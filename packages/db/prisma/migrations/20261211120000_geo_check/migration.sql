-- Driver location record at "I've arrived" and "Start trip". New table only.
CREATE TABLE "GeoCheck" (
    "id" TEXT NOT NULL,
    "rideId" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "distanceM" INTEGER,
    "accuracyM" DOUBLE PRECISION,
    "mocked" BOOLEAN NOT NULL DEFAULT false,
    "appFar" BOOLEAN,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "fixAt" TIMESTAMP(3),
    "pickupLat" DOUBLE PRECISION NOT NULL,
    "pickupLng" DOUBLE PRECISION NOT NULL,
    "streamDistanceM" INTEGER,
    "radiusM" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GeoCheck_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "GeoCheck_rideId_idx" ON "GeoCheck"("rideId");
CREATE INDEX "GeoCheck_driverId_createdAt_idx" ON "GeoCheck"("driverId", "createdAt");
