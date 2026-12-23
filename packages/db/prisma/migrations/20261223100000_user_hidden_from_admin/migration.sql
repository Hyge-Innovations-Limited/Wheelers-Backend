-- Test and staff accounts left out of the admin Users list (Timi, 23 Dec 2026).
ALTER TABLE "User" ADD COLUMN "hiddenFromAdmin" BOOLEAN NOT NULL DEFAULT false;
