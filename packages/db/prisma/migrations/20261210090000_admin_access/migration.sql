-- Per-admin switches set by owners on the Team page (Users, user details, user actions, trip recordings, Feed, Stellar).
-- Null keeps the role's defaults, so every admin keeps today's access until an owner changes it.
ALTER TABLE "AdminUser" ADD COLUMN "access" JSONB;
