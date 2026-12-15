-- Rides paid on Stellar (Timi, 15 Dec 2026). Additive only: four empty columns on StellarMove, nothing existing changes.
ALTER TABLE "StellarMove" ADD COLUMN "fareNgn" DECIMAL(18,2);
ALTER TABLE "StellarMove" ADD COLUMN "rateNgn" DECIMAL(18,7);
ALTER TABLE "StellarMove" ADD COLUMN "feeAmount" DECIMAL(20,7);
ALTER TABLE "StellarMove" ADD COLUMN "driverUserId" TEXT;
