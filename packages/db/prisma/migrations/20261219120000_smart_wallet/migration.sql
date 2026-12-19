-- Passkey crypto wallet (Timi, 19 Dec 2026). Additive only: three new tables, nothing existing changes.
-- CreateTable
CREATE TABLE "SmartWallet" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "chain" TEXT NOT NULL DEFAULT 'stellar',
    "network" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "salt" BYTEA NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'CREATING',
    "createHash" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "wasmHash" TEXT NOT NULL,
    "ruleIds" INTEGER[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readyAt" TIMESTAMP(3),

    CONSTRAINT "SmartWallet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WalletSigner" (
    "id" TEXT NOT NULL,
    "walletId" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "publicKey" BYTEA NOT NULL,
    "keyData" BYTEA NOT NULL,
    "status" TEXT NOT NULL,
    "changeId" INTEGER,
    "readyAt" TIMESTAMP(3),
    "deviceName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WalletSigner_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WalletMove" (
    "id" TEXT NOT NULL,
    "walletId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "coin" TEXT,
    "amount" TEXT,
    "toAddress" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PREPARED',
    "requestId" TEXT,
    "txXdr" TEXT,
    "authXdr" TEXT,
    "challenge" TEXT,
    "ruleIds" INTEGER[],
    "expiresAtLedger" INTEGER,
    "txHash" TEXT,
    "feeStroops" INTEGER,
    "error" TEXT,
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WalletMove_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SmartWallet_address_key" ON "SmartWallet"("address");

-- CreateIndex
CREATE UNIQUE INDEX "SmartWallet_userId_chain_network_key" ON "SmartWallet"("userId", "chain", "network");

-- CreateIndex
CREATE INDEX "WalletSigner_walletId_idx" ON "WalletSigner"("walletId");

-- CreateIndex
CREATE INDEX "WalletSigner_status_readyAt_idx" ON "WalletSigner"("status", "readyAt");

-- CreateIndex
CREATE INDEX "WalletMove_walletId_createdAt_idx" ON "WalletMove"("walletId", "createdAt");

-- CreateIndex
CREATE INDEX "WalletMove_status_idx" ON "WalletMove"("status");

-- CreateIndex
CREATE UNIQUE INDEX "WalletMove_userId_requestId_key" ON "WalletMove"("userId", "requestId");

