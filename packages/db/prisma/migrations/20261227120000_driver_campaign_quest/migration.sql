-- Gen-Z Fest driver activation campaign and online quest. Additive only.
ALTER TYPE "TransactionType" ADD VALUE IF NOT EXISTS 'CAMPAIGN_REWARD';

CREATE TYPE "CampaignStatus" AS ENUM ('DRAFT', 'ACTIVE', 'PAUSED', 'ENDED');
CREATE TYPE "CampaignChannelStatus" AS ENUM ('PENDING', 'QUEUED', 'SENT', 'FAILED', 'SKIPPED');

CREATE TABLE "Campaign" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "CampaignStatus" NOT NULL DEFAULT 'DRAFT',
    "pushTitle" TEXT NOT NULL,
    "pushBody" TEXT NOT NULL,
    "smsBody" TEXT NOT NULL,
    "inAppTitle" TEXT NOT NULL,
    "inAppBody" TEXT NOT NULL,
    "popupEyebrow" TEXT NOT NULL DEFAULT 'GEN-Z FEST IS HERE! 🔥',
    "popupHeadline" TEXT NOT NULL DEFAULT 'Lekki is heating up!',
    "popupBody" TEXT NOT NULL DEFAULT 'Massive ride requests are expected today from 3 PM through dawn.',
    "popupSubline" TEXT NOT NULL DEFAULT 'Go online, accept rides and maximise your earnings.',
    "popupRewardText" TEXT NOT NULL DEFAULT 'EARN AN EXTRA ₦3,000',
    "popupQuestText" TEXT NOT NULL DEFAULT 'Stay online for 6 hours daily for 7 days and unlock your bonus.',
    "popupCtaLabel" TEXT NOT NULL DEFAULT 'VIEW MY QUEST',
    "popupDismissLabel" TEXT NOT NULL DEFAULT 'Maybe Later',
    "questTitle" TEXT NOT NULL,
    "questDescription" TEXT NOT NULL,
    "rewardAmountNgn" DECIMAL(18,2) NOT NULL DEFAULT 3000,
    "requiredHours" INTEGER NOT NULL DEFAULT 6,
    "requiredDays" INTEGER NOT NULL DEFAULT 7,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "audience" JSONB,
    "launchedAt" TIMESTAMP(3),
    "launchedByName" TEXT,
    "launchStatus" TEXT NOT NULL DEFAULT 'NOT_LAUNCHED',
    "launchStartedAt" TIMESTAMP(3),
    "launchFinishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Campaign_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Campaign_slug_key" ON "Campaign"("slug");
CREATE INDEX "Campaign_status_startsAt_endsAt_idx" ON "Campaign"("status", "startsAt", "endsAt");

CREATE TABLE "CampaignRecipient" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT,
    "phone" TEXT,
    "smsStatus" "CampaignChannelStatus" NOT NULL DEFAULT 'PENDING',
    "smsError" TEXT,
    "smsSentAt" TIMESTAMP(3),
    "pushStatus" "CampaignChannelStatus" NOT NULL DEFAULT 'PENDING',
    "pushError" TEXT,
    "pushNotificationId" TEXT,
    "inAppStatus" "CampaignChannelStatus" NOT NULL DEFAULT 'PENDING',
    "inAppNotificationId" TEXT,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CampaignRecipient_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CampaignRecipient_campaignId_driverId_key" ON "CampaignRecipient"("campaignId", "driverId");
CREATE INDEX "CampaignRecipient_campaignId_smsStatus_idx" ON "CampaignRecipient"("campaignId", "smsStatus");
CREATE INDEX "CampaignRecipient_campaignId_pushStatus_idx" ON "CampaignRecipient"("campaignId", "pushStatus");
CREATE INDEX "CampaignRecipient_campaignId_userId_idx" ON "CampaignRecipient"("campaignId", "userId");

CREATE TABLE "CampaignEnrollment" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "qualifiedAt" TIMESTAMP(3),
    "rewardStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "rewardError" TEXT,
    "rewardPaidAt" TIMESTAMP(3),
    "rewardReference" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CampaignEnrollment_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CampaignEnrollment_campaignId_driverId_key" ON "CampaignEnrollment"("campaignId", "driverId");
CREATE UNIQUE INDEX "CampaignEnrollment_rewardReference_key" ON "CampaignEnrollment"("rewardReference");
CREATE INDEX "CampaignEnrollment_campaignId_qualifiedAt_idx" ON "CampaignEnrollment"("campaignId", "qualifiedAt");
CREATE INDEX "CampaignEnrollment_campaignId_rewardStatus_idx" ON "CampaignEnrollment"("campaignId", "rewardStatus");

CREATE TABLE "CampaignDayProgress" (
    "id" TEXT NOT NULL,
    "enrollmentId" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "onlineSeconds" INTEGER NOT NULL DEFAULT 0,
    "qualifyingSeconds" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CampaignDayProgress_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CampaignDayProgress_enrollmentId_day_key" ON "CampaignDayProgress"("enrollmentId", "day");
CREATE INDEX "CampaignDayProgress_day_idx" ON "CampaignDayProgress"("day");

CREATE TABLE "CampaignPopupDismissal" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "dismissedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CampaignPopupDismissal_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CampaignPopupDismissal_campaignId_driverId_key" ON "CampaignPopupDismissal"("campaignId", "driverId");
CREATE INDEX "CampaignPopupDismissal_driverId_idx" ON "CampaignPopupDismissal"("driverId");

ALTER TABLE "CampaignRecipient" ADD CONSTRAINT "CampaignRecipient_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CampaignEnrollment" ADD CONSTRAINT "CampaignEnrollment_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CampaignDayProgress" ADD CONSTRAINT "CampaignDayProgress_enrollmentId_fkey" FOREIGN KEY ("enrollmentId") REFERENCES "CampaignEnrollment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CampaignPopupDismissal" ADD CONSTRAINT "CampaignPopupDismissal_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
