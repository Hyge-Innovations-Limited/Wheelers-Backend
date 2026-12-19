-- Own-key wallet swaps (19 Dec 2026): a swap row names the coin bought and the least it can get. Additive only.
ALTER TABLE "CryptoSend" ADD COLUMN "toCoin" TEXT;
ALTER TABLE "CryptoSend" ADD COLUMN "toUnits" TEXT;
