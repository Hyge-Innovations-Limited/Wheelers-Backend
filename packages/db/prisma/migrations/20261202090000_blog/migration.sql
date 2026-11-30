-- The blog (Timi, 30 Nov 2026). Additive: one switch on an admin, four new tables.
ALTER TABLE "AdminUser" ADD COLUMN "canBlog" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "BlogPost" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "slug" TEXT NOT NULL DEFAULT '',
    "summary" TEXT NOT NULL DEFAULT '',
    "category" TEXT NOT NULL DEFAULT 'news',
    "coverId" TEXT,
    "coverAlt" TEXT NOT NULL DEFAULT '',
    "body" JSONB NOT NULL,
    "draftNumber" INTEGER NOT NULL DEFAULT 1,
    "updatedById" TEXT,
    "updatedByName" TEXT NOT NULL,
    "liveVersionId" TEXT,
    "liveSlug" TEXT,
    "liveDraftNumber" INTEGER,
    "publishedAt" TIMESTAMP(3),
    "editingById" TEXT,
    "editingByName" TEXT,
    "editingAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),
    "createdByName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BlogPost_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "BlogPost_liveVersionId_key" ON "BlogPost"("liveVersionId");
CREATE UNIQUE INDEX "BlogPost_liveSlug_key" ON "BlogPost"("liveSlug");
CREATE INDEX "BlogPost_deletedAt_updatedAt_idx" ON "BlogPost"("deletedAt", "updatedAt");
CREATE INDEX "BlogPost_publishedAt_idx" ON "BlogPost"("publishedAt");

CREATE TABLE "BlogVersion" (
    "id" TEXT NOT NULL,
    "postId" TEXT NOT NULL,
    "published" BOOLEAN NOT NULL,
    "title" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "coverId" TEXT,
    "coverAlt" TEXT NOT NULL,
    "body" JSONB NOT NULL,
    "byName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BlogVersion_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "BlogVersion_postId_createdAt_idx" ON "BlogVersion"("postId", "createdAt");
ALTER TABLE "BlogVersion" ADD CONSTRAINT "BlogVersion_postId_fkey" FOREIGN KEY ("postId") REFERENCES "BlogPost"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "BlogSlug" (
    "slug" TEXT NOT NULL,
    "postId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BlogSlug_pkey" PRIMARY KEY ("slug")
);
CREATE INDEX "BlogSlug_postId_idx" ON "BlogSlug"("postId");
ALTER TABLE "BlogSlug" ADD CONSTRAINT "BlogSlug_postId_fkey" FOREIGN KEY ("postId") REFERENCES "BlogPost"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "BlogImage" (
    "id" TEXT NOT NULL,
    "fileKey" TEXT NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "byName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BlogImage_pkey" PRIMARY KEY ("id")
);
