-- Quest bonus as fee credit, popup on every open, reminder pushes (Timi, 29 Dec 2026). Additive only:
-- existing campaigns keep WALLET, a once-only popup and no reminders.
ALTER TABLE "Campaign" ADD COLUMN "rewardKind" TEXT NOT NULL DEFAULT 'WALLET';
ALTER TABLE "Campaign" ADD COLUMN "popupEveryOpen" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Campaign" ADD COLUMN "reminderEveryHours" INTEGER;

CREATE TABLE "CampaignReminder" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "slot" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CampaignReminder_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CampaignReminder_campaignId_driverId_slot_key" ON "CampaignReminder"("campaignId", "driverId", "slot");
CREATE INDEX "CampaignReminder_campaignId_slot_idx" ON "CampaignReminder"("campaignId", "slot");

ALTER TABLE "CampaignReminder" ADD CONSTRAINT "CampaignReminder_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
