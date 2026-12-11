-- Admin app push (11 Dec 2026). New tables only (expand); nothing existing is touched.
CREATE TABLE "AdminPushDevice" (
    "id" TEXT NOT NULL,
    "adminId" TEXT NOT NULL,
    "expoPushToken" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "deviceName" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdminPushDevice_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AdminPushDevice_expoPushToken_key" ON "AdminPushDevice"("expoPushToken");
CREATE INDEX "AdminPushDevice_adminId_enabled_idx" ON "AdminPushDevice"("adminId", "enabled");

CREATE TABLE "AdminNotificationSetting" (
    "id" TEXT NOT NULL,
    "adminId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "on" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "AdminNotificationSetting_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AdminNotificationSetting_adminId_kind_key" ON "AdminNotificationSetting"("adminId", "kind");
CREATE INDEX "AdminNotificationSetting_kind_on_idx" ON "AdminNotificationSetting"("kind", "on");
