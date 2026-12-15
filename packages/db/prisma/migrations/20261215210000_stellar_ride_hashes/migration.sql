-- Rides paid on Stellar, audit (Timi, 15 Dec 2026). Additive only: one column on StellarMove, empty for every row.
ALTER TABLE "StellarMove" ADD COLUMN "priorHashes" TEXT[] DEFAULT ARRAY[]::TEXT[];
