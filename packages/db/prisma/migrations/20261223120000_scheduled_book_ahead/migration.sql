-- Scheduled rides booked ahead (Timi, 23 Dec 2026).
ALTER TYPE "RideStatus" ADD VALUE IF NOT EXISTS 'BOOKED' AFTER 'MATCHING';

ALTER TABLE "Ride" ADD COLUMN "scheduledFor" TIMESTAMP(3);
ALTER TABLE "Ride" ADD COLUMN "remindedAtMin" INTEGER;
CREATE INDEX "Ride_status_scheduledFor_idx" ON "Ride"("status", "scheduledFor");

ALTER TABLE "ScheduledRide" ADD COLUMN "dispatchAt" TIMESTAMP(3);
