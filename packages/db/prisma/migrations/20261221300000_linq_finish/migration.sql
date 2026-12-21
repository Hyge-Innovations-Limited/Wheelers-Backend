-- Receive naira v2 (Timi, 21 Dec 2026, plan memory/plans/2026-12-21-naira-deposit-v2.md): one all-in price, the
-- rider gets exactly what was shown, our margin finished from the rider's own phone. Additive only.
ALTER TABLE "LinqOrder" ADD COLUMN "route" TEXT NOT NULL DEFAULT 'PLAIN';
ALTER TABLE "LinqOrder" ADD COLUMN "getCoin" TEXT;
ALTER TABLE "LinqOrder" ADD COLUMN "getAmount" DOUBLE PRECISION;
ALTER TABLE "LinqOrder" ADD COLUMN "marginAmount" DOUBLE PRECISION;
ALTER TABLE "LinqOrder" ADD COLUMN "finishState" TEXT NOT NULL DEFAULT 'NONE';
ALTER TABLE "LinqOrder" ADD COLUMN "finishedAt" TIMESTAMP(3);
ALTER TABLE "LinqOrder" ADD COLUMN "marginPaid" DOUBLE PRECISION;
ALTER TABLE "LinqOrder" ADD COLUMN "shortAmount" DOUBLE PRECISION;
CREATE INDEX "LinqOrder_userId_finishState_idx" ON "LinqOrder"("userId", "finishState");
