import { randomUUID } from 'node:crypto';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * Videos in blog posts (Timi, 25 Dec 2026: "they can upload 2 videos max, 100 MB max, nothing more, meaningful
 * errors"). Sent in pieces of BLOG_VIDEO_PART_BYTES, each its own request (an R2 multipart upload), so a slow line
 * never meets a request's time limit and one piece that fails is sent again alone. Every byte is counted here.
 */
export const BLOG_VIDEO_MAX_BYTES = 100 * 1024 * 1024;
export const BLOG_VIDEOS_PER_POST = 2;
export const BLOG_VIDEO_PART_BYTES = 10 * 1024 * 1024;

export const VIDEO_ERRORS = {
  tooBig: (bytes: number) => `This video is ${Math.ceil(bytes / (1024 * 1024))} MB. Videos can be 100 MB at most: trim it or save it smaller, then try again.`,
  empty: 'This file is empty.',
  type: 'Only MP4, MOV or WebM videos can be added.',
  perPost: 'A post can have 2 videos at most. Remove one to add another.',
  notSetUp: 'Video storage is not set up.',
  gone: 'This upload was not found. Add the video again.',
  piece: 'A piece of the video did not arrive whole. Add the video again.',
} as const;

/** How many pieces a file of `size` bytes is sent in, and how big piece `n` (from 1) must be. */
export function pieceCount(size: number): number {
  return Math.max(1, Math.ceil(size / BLOG_VIDEO_PART_BYTES));
}
export function pieceBytes(size: number, n: number): number {
  const count = pieceCount(size);
  if (!Number.isInteger(n) || n < 1 || n > count) return -1;
  return n < count ? BLOG_VIDEO_PART_BYTES : size - BLOG_VIDEO_PART_BYTES * (count - 1);
}

/** What the file is, from its first bytes (never from its name or what the browser says). Null: not a video we take. */
export function sniffVideo(head: Buffer): 'video/mp4' | 'video/quicktime' | 'video/webm' | null {
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'video/webm';
  if (head.length < 12) return null;
  const box = head.subarray(4, 8).toString('latin1');
  if (box === 'ftyp') return head.subarray(8, 12).toString('latin1') === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  // Older QuickTime files start with one of these boxes instead.
  if (box === 'moov' || box === 'mdat' || box === 'wide' || box === 'free' || box === 'skip') return 'video/quicktime';
  return null;
}

/** What the browser says the file is: only these are tried. */
export const VIDEO_TYPES = new Set(['video/mp4', 'video/quicktime', 'video/webm', 'video/x-m4v']);

export interface BlogVideoStore {
  start(contentType: string): Promise<{ key: string; uploadId: string }>;
  piece(key: string, uploadId: string, n: number, bytes: Buffer): Promise<string>;
  /** Joins the pieces; the whole file's size. */
  finish(key: string, uploadId: string, pieces: { n: number; etag: string }[]): Promise<number>;
  abort(key: string, uploadId: string): Promise<void>;
  remove(key: string): Promise<void>;
  /** A link to the file itself, good for six hours (a reader can seek in it with Range requests). */
  link(key: string, contentType: string): Promise<string>;
}

export function createBlogVideoStore(p: { accountId: string; accessKeyId: string; secretAccessKey: string; bucket: string }): BlogVideoStore {
  const s3 = new S3Client({ region: 'auto', endpoint: `https://${p.accountId}.r2.cloudflarestorage.com`, credentials: { accessKeyId: p.accessKeyId, secretAccessKey: p.secretAccessKey } });
  return {
    async start(contentType) {
      const key = `blog/videos/${Date.now()}-${randomUUID()}`;
      const out = await s3.send(new CreateMultipartUploadCommand({ Bucket: p.bucket, Key: key, ContentType: contentType }));
      if (!out.UploadId) throw new Error('no upload id');
      return { key, uploadId: out.UploadId };
    },
    async piece(key, uploadId, n, bytes) {
      const out = await s3.send(new UploadPartCommand({ Bucket: p.bucket, Key: key, UploadId: uploadId, PartNumber: n, Body: bytes, ContentLength: bytes.byteLength }));
      if (!out.ETag) throw new Error('no etag');
      return out.ETag;
    },
    async finish(key, uploadId, pieces) {
      await s3.send(new CompleteMultipartUploadCommand({
        Bucket: p.bucket, Key: key, UploadId: uploadId,
        MultipartUpload: { Parts: [...pieces].sort((a, b) => a.n - b.n).map((x) => ({ PartNumber: x.n, ETag: x.etag })) },
      }));
      const head = await s3.send(new HeadObjectCommand({ Bucket: p.bucket, Key: key }));
      return Number(head.ContentLength ?? 0);
    },
    async abort(key, uploadId) {
      await s3.send(new AbortMultipartUploadCommand({ Bucket: p.bucket, Key: key, UploadId: uploadId })).catch(() => undefined);
    },
    async remove(key) {
      await s3.send(new DeleteObjectCommand({ Bucket: p.bucket, Key: key })).catch(() => undefined);
    },
    link: (key, contentType) =>
      getSignedUrl(s3, new GetObjectCommand({ Bucket: p.bucket, Key: key, ResponseContentType: contentType }), { expiresIn: 6 * 3600 }),
  };
}
