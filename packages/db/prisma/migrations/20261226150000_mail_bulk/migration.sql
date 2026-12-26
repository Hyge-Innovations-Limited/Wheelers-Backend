-- CreateTable
CREATE TABLE "MailBulkSend" (
    "id" TEXT NOT NULL,
    "box" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "total" INTEGER NOT NULL,
    "sent" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'SENDING',
    "pausedReason" TEXT,
    "nextAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "byName" TEXT NOT NULL,
    "byId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "doneAt" TIMESTAMP(3),

    CONSTRAINT "MailBulkSend_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MailBulkRecipient" (
    "id" TEXT NOT NULL,
    "sendId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT,
    "userId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'WAITING',
    "batchKey" TEXT,
    "claimedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "resendId" TEXT,
    "error" TEXT,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "MailBulkRecipient_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MailBulkSend_status_nextAt_idx" ON "MailBulkSend"("status", "nextAt");

-- CreateIndex
CREATE INDEX "MailBulkRecipient_sendId_status_idx" ON "MailBulkRecipient"("sendId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "MailBulkRecipient_sendId_email_key" ON "MailBulkRecipient"("sendId", "email");

-- AddForeignKey
ALTER TABLE "MailBulkRecipient" ADD CONSTRAINT "MailBulkRecipient_sendId_fkey" FOREIGN KEY ("sendId") REFERENCES "MailBulkSend"("id") ON DELETE CASCADE ON UPDATE CASCADE;

