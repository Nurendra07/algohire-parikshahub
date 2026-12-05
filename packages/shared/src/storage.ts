// Object storage (S3-compatible: SeaweedFS locally and on the VPS).
// Files such as admit-card PDFs and sheet images live here, never in Postgres.
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { env } from './config.ts';

export function createStorage() {
  const s3 = new S3Client({
    endpoint: env('S3_ENDPOINT'),
    region: process.env.S3_REGION ?? 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: env('S3_ACCESS_KEY', 'local'), secretAccessKey: env('S3_SECRET_KEY', 'local') },
  });
  return {
    s3,
    /** Put at a deterministic key: writing the same key again overwrites, never duplicates. */
    put: (bucket: string, key: string, body: Buffer, contentType: string) =>
      s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType })),
    get: async (bucket: string, key: string) => {
      const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      return Buffer.from(await r.Body!.transformToByteArray());
    },
    exists: async (bucket: string, key: string) => {
      try {
        await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return true;
      } catch {
        return false;
      }
    },
  };
}
export type Storage = ReturnType<typeof createStorage>;
