-- Always-online drivers (Timi, 1 Jan 2027): consent, off-by-driver flag, auto-pause and phone readiness on the
-- driver, plus the wake log. Additive only, nullable columns and a new table, no backfill.
ALTER TABLE "Driver" ADD COLUMN "autoOnlineAt" TIMESTAMP(3);
ALTER TABLE "Driver" ADD COLUMN "autoOnlineOffByDriverAt" TIMESTAMP(3);
ALTER TABLE "Driver" ADD COLUMN "autoOnlinePausedUntil" TIMESTAMP(3);
ALTER TABLE "Driver" ADD COLUMN "autoOnlineReadiness" JSONB;

CREATE INDEX "Driver_autoOnlineAt_idx" ON "Driver"("autoOnlineAt");

CREATE TABLE "DriverWake" (
    "id" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredAt" TIMESTAMP(3),
    "platform" TEXT,
    "brand" TEXT,
    "osVersion" TEXT,
    "appVersion" TEXT,

    CONSTRAINT "DriverWake_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "DriverWake_driverId_sentAt_idx" ON "DriverWake"("driverId", "sentAt");
CREATE INDEX "DriverWake_sentAt_idx" ON "DriverWake"("sentAt");

ALTER TABLE "DriverWake" ADD CONSTRAINT "DriverWake_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "Driver"("id") ON DELETE CASCADE ON UPDATE CASCADE;
