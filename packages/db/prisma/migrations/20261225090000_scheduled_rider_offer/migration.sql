-- The rider's own price on a ride for later (Timi, 25 Dec 2026: "the rider can send his own offer, like a normal ride").
ALTER TABLE "ScheduledRide" ADD COLUMN "riderOfferNgn" DECIMAL(18,2);
