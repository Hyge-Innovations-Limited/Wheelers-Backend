-- CreateTable
CREATE TABLE "LifecycleMessage" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LifecycleMessage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LifecycleMessage_userId_sentAt_idx" ON "LifecycleMessage"("userId", "sentAt");

-- CreateIndex
CREATE INDEX "LifecycleMessage_key_sentAt_idx" ON "LifecycleMessage"("key", "sentAt");
