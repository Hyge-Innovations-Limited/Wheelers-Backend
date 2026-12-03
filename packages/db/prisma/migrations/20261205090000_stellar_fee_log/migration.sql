-- Paymaster fee log on Stellar Testnet (grant deliverable 3, 3 Dec 2026). Additive: one new table.
CREATE TABLE "StellarFeeLog" (
    "id" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "account" TEXT,
    "tripKey" TEXT,
    "feeStroops" BIGINT,
    "paidBy" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PAID',
    "reason" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StellarFeeLog_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "StellarFeeLog_hash_key" ON "StellarFeeLog"("hash");
CREATE INDEX "StellarFeeLog_account_at_idx" ON "StellarFeeLog"("account", "at");
CREATE INDEX "StellarFeeLog_tripKey_idx" ON "StellarFeeLog"("tripKey");
CREATE INDEX "StellarFeeLog_at_idx" ON "StellarFeeLog"("at");
