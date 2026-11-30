import { randomUUID } from 'node:crypto';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export interface BlogImageStore {
  put(bytes: Buffer): Promise<string>;
  /** A link to the file itself, good for an hour. */
  link(key: string): Promise<string>;
}

/** The blog's photos, in the same bucket as the others, under their own folder. */
export function createBlogImageStore(p: { accountId: string; accessKeyId: string; secretAccessKey: string; bucket: string }): BlogImageStore {
  const s3 = new S3Client({ region: 'auto', endpoint: `https://${p.accountId}.r2.cloudflarestorage.com`, credentials: { accessKeyId: p.accessKeyId, secretAccessKey: p.secretAccessKey } });
  return {
    async put(bytes) {
      const key = `blog/${Date.now()}-${randomUUID()}.jpg`;
      await s3.send(new PutObjectCommand({ Bucket: p.bucket, Key: key, Body: bytes, ContentType: 'image/jpeg' }));
      return key;
    },
    link: (key) => getSignedUrl(s3, new GetObjectCommand({ Bucket: p.bucket, Key: key, ResponseContentType: 'image/jpeg' }), { expiresIn: 3600 }),
  };
}
