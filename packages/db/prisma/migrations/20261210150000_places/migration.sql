-- Our own place search: the places, and what riders typed and picked. New tables only.
CREATE TABLE "Place" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "sub" TEXT,
    "area" TEXT,
    "addr" TEXT,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "src" TEXT NOT NULL,
    "conf" DOUBLE PRECISION,
    "w" INTEGER,
    "picks" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Place_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Place_src_idx" ON "Place"("src");

CREATE TABLE "PlacePick" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "typed" TEXT NOT NULL,
    "placeId" TEXT,
    "position" INTEGER,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlacePick_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "PlacePick_placeId_idx" ON "PlacePick"("placeId");
CREATE INDEX "PlacePick_createdAt_idx" ON "PlacePick"("createdAt");
