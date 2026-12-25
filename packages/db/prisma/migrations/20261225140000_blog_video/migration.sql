-- Videos in blog posts (Timi, 25 Dec 2026): up to 2 a post, 100 MB each.
CREATE TABLE "BlogVideo" (
    "id" TEXT NOT NULL,
    "fileKey" TEXT NOT NULL,
    "uploadId" TEXT,
    "contentType" TEXT NOT NULL DEFAULT 'video/mp4',
    "sizeBytes" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'UPLOADING',
    "byName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readyAt" TIMESTAMP(3),

    CONSTRAINT "BlogVideo_pkey" PRIMARY KEY ("id")
);
