-- Passkeys made on the WhatsApp crypto wallet page sign wallet moves only, never an app sign-in (Timi, 19 Dec 2026).
-- Additive only: one column, false for every passkey there is today.
ALTER TABLE "Passkey" ADD COLUMN "walletOnly" BOOLEAN NOT NULL DEFAULT false;
