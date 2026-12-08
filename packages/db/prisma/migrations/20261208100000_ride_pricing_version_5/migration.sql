-- New rides settle by pricing version 5: as version 4, with 3.5% commission from the driver in place of 5% (Timi, 8 Dec 2026).
-- Only the default for new rows changes; every existing ride keeps its version. The app names the version on create anyway.
ALTER TABLE "Ride" ALTER COLUMN "pricingVersion" SET DEFAULT 5;
