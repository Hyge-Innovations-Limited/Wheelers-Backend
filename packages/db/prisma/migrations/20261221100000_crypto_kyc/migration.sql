-- Crypto identity check (21 Dec 2026, plan memory/plans/2026-12-20-linq-crypto-kyc.md). Additive only: two new tables.
CREATE TABLE "CryptoKyc" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'NONE',
    "tier" INTEGER NOT NULL DEFAULT 0,
    "legalName" TEXT,
    "dob" TEXT,
    "address" TEXT,
    "state" TEXT,
    "bvnLast4" TEXT,
    "bvnHash" TEXT,
    "sessionId" TEXT,
    "confidence" DOUBLE PRECISION,
    "consentAt" TIMESTAMP(3),
    "reviewSince" TIMESTAMP(3),
    "verifiedAt" TIMESTAMP(3),
    "reviewedBy" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "rejectReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CryptoKyc_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CryptoKyc_userId_key" ON "CryptoKyc"("userId");
CREATE UNIQUE INDEX "CryptoKyc_bvnHash_key" ON "CryptoKyc"("bvnHash");
CREATE INDEX "CryptoKyc_status_reviewSince_idx" ON "CryptoKyc"("status", "reviewSince");

CREATE TABLE "CryptoKycAttempt" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionId" TEXT,
    "bvnLast4" TEXT NOT NULL,
    "bvnHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'STARTED',
    "result" TEXT,
    "confidence" DOUBLE PRECISION,
    "reason" TEXT,
    "ip" TEXT,
    "device" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),
    CONSTRAINT "CryptoKycAttempt_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CryptoKycAttempt_sessionId_key" ON "CryptoKycAttempt"("sessionId");
CREATE INDEX "CryptoKycAttempt_userId_createdAt_idx" ON "CryptoKycAttempt"("userId", "createdAt");
CREATE INDEX "CryptoKycAttempt_status_createdAt_idx" ON "CryptoKycAttempt"("status", "createdAt");
