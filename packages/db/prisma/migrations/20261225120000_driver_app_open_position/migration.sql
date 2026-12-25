-- Where an offline driver was with the app open (Timi, 25 Dec 2026), for the admin Live map and Nudge.
ALTER TABLE "Driver" ADD COLUMN "appOpenLat" DOUBLE PRECISION;
ALTER TABLE "Driver" ADD COLUMN "appOpenLng" DOUBLE PRECISION;
ALTER TABLE "Driver" ADD COLUMN "appOpenSeenAt" TIMESTAMP(3);
