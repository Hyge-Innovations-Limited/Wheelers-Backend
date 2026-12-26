-- AlterTable
ALTER TABLE "MailBulkSend" ADD COLUMN     "ctaLabel" TEXT,
ADD COLUMN     "ctaUrl" TEXT,
ADD COLUMN     "kind" TEXT,
ADD COLUMN     "tracked" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "MailBulkRecipient" ADD COLUMN     "clickCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "clickedAt" TIMESTAMP(3),
ADD COLUMN     "openCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "openedAt" TIMESTAMP(3),
ADD COLUMN     "vars" JSONB;

-- CreateIndex
CREATE INDEX "MailBulkSend_kind_idx" ON "MailBulkSend"("kind");

