-- The authenticator app for admin logins, and password resets (11 Dec 2026). Columns added only;
-- every existing admin gets nulls and false: today's login.
ALTER TABLE "AdminUser"
  ADD COLUMN "totpSecret" TEXT,
  ADD COLUMN "totpPending" TEXT,
  ADD COLUMN "totpEnabledAt" TIMESTAMP(3),
  ADD COLUMN "totpLastStep" INTEGER,
  ADD COLUMN "totpBackupCodes" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "totpFails" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "totpBlockedUntil" TIMESTAMP(3),
  ADD COLUMN "mustChangePassword" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "passwordChangedAt" TIMESTAMP(3);
