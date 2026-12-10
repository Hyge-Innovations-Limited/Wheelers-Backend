-- An admin asking an owner for an area switched off for them; an owner allows (an hour) or refuses.
CREATE TABLE "AdminAccessRequest" (
    "id" TEXT NOT NULL,
    "adminId" TEXT NOT NULL,
    "adminName" TEXT NOT NULL,
    "area" TEXT NOT NULL,
    "userId" TEXT,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "decidedById" TEXT,
    "decidedByName" TEXT,
    "decidedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdminAccessRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AdminAccessRequest_status_createdAt_idx" ON "AdminAccessRequest"("status", "createdAt");
CREATE INDEX "AdminAccessRequest_adminId_status_expiresAt_idx" ON "AdminAccessRequest"("adminId", "status", "expiresAt");
