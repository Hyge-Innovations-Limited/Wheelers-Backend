-- Events the worker finds for the website's /event page (Timi, 5 Dec 2026). Additive: one new table.
CREATE TABLE "EventListing" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'party',
    "name" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "venue" TEXT NOT NULL,
    "area" TEXT NOT NULL,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "priceNgn" INTEGER,
    "soldOut" BOOLEAN NOT NULL DEFAULT false,
    "imageUrl" TEXT,
    "ticketUrl" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'FOUND',
    "askedAt" TIMESTAMP(3),
    "decidedAt" TIMESTAMP(3),
    "decidedBy" TEXT,
    "seenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EventListing_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EventListing_source_sourceId_key" ON "EventListing"("source", "sourceId");
CREATE INDEX "EventListing_status_startsAt_idx" ON "EventListing"("status", "startsAt");
