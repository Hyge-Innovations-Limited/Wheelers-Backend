-- Our own router beside Google (ROUTING_PROVIDER=shadow). New table only.
CREATE TABLE "RouteCompare" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "hourOfWeek" INTEGER NOT NULL,
    "originLat" DOUBLE PRECISION NOT NULL,
    "originLng" DOUBLE PRECISION NOT NULL,
    "destLat" DOUBLE PRECISION NOT NULL,
    "destLng" DOUBLE PRECISION NOT NULL,
    "stops" INTEGER NOT NULL DEFAULT 0,
    "googleKm" DOUBLE PRECISION NOT NULL,
    "googleSeconds" INTEGER NOT NULL,
    "googleTrafficRatio" DOUBLE PRECISION,
    "ownKm" DOUBLE PRECISION,
    "ownSeconds" INTEGER,
    "ownMs" INTEGER,
    "ownError" TEXT,

    CONSTRAINT "RouteCompare_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "RouteCompare_createdAt_idx" ON "RouteCompare"("createdAt");
