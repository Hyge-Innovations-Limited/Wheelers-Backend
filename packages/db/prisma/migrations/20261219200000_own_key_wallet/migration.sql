-- Own-key crypto wallet (19 Dec 2026): additive only, three new tables, nothing existing changes.

CREATE TABLE "CryptoOwnWallet" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CryptoOwnWallet_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CryptoAddress" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "chain" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CryptoAddress_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CryptoSend" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "chain" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'send',
    "coin" TEXT NOT NULL,
    "units" TEXT NOT NULL,
    "toAddress" TEXT NOT NULL,
    "txHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'SUBMITTED',
    "error" TEXT,
    "requestId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),

    CONSTRAINT "CryptoSend_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CryptoOwnWallet_userId_network_key" ON "CryptoOwnWallet"("userId", "network");
CREATE UNIQUE INDEX "CryptoAddress_userId_chain_network_key" ON "CryptoAddress"("userId", "chain", "network");
CREATE UNIQUE INDEX "CryptoAddress_chain_network_address_key" ON "CryptoAddress"("chain", "network", "address");
CREATE UNIQUE INDEX "CryptoSend_userId_requestId_key" ON "CryptoSend"("userId", "requestId");
CREATE UNIQUE INDEX "CryptoSend_chain_network_txHash_key" ON "CryptoSend"("chain", "network", "txHash");
CREATE INDEX "CryptoSend_userId_network_createdAt_idx" ON "CryptoSend"("userId", "network", "createdAt");
CREATE INDEX "CryptoSend_status_createdAt_idx" ON "CryptoSend"("status", "createdAt");
