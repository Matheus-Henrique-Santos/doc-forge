import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Config } from './config.js';

export interface StoredObject {
  key: string;
  lastModified: Date;
}

export interface Storage {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  signedDownloadUrl(key: string, filename: string, ttlSeconds: number): Promise<string>;
  ping(): Promise<boolean>;
  ensureBucket(): Promise<void>;
  /** Uma página (até 1.000) dos objetos do bucket; `next` continua a listagem, ausente na última página. */
  list(next?: string): Promise<{ objects: StoredObject[]; next?: string }>;
}

export function createS3Storage(config: Config): Storage {
  const credenciais = { accessKeyId: config.S3_ACCESS_KEY, secretAccessKey: config.S3_SECRET_KEY };
  const interno = new S3Client({
    endpoint: config.S3_ENDPOINT,
    region: config.S3_REGION,
    credentials: credenciais,
    forcePathStyle: true,
  });
  // As URLs assinadas usam o endereço que o cliente final enxerga (ex.: localhost publicado no compose).
  const publico = new S3Client({
    endpoint: config.S3_PUBLIC_ENDPOINT ?? config.S3_ENDPOINT,
    region: config.S3_REGION,
    credentials: credenciais,
    forcePathStyle: true,
  });
  const Bucket = config.S3_BUCKET;

  return {
    async put(key, body, contentType) {
      await interno.send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType }));
    },
    async get(key) {
      const resposta = await interno.send(new GetObjectCommand({ Bucket, Key: key }));
      return Buffer.from(await resposta.Body!.transformToByteArray());
    },
    async delete(key) {
      await interno.send(new DeleteObjectCommand({ Bucket, Key: key }));
    },
    async signedDownloadUrl(key, filename, ttlSeconds) {
      const comando = new GetObjectCommand({
        Bucket,
        Key: key,
        ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      });
      return getSignedUrl(publico, comando, { expiresIn: ttlSeconds });
    },
    async ping() {
      try {
        await interno.send(new HeadBucketCommand({ Bucket }));
        return true;
      } catch {
        return false;
      }
    },
    async list(next) {
      const r = await interno.send(new ListObjectsV2Command({ Bucket, MaxKeys: 1000, ContinuationToken: next }));
      const objects = (r.Contents ?? [])
        .filter((o): o is typeof o & { Key: string } => typeof o.Key === 'string')
        .map((o) => ({ key: o.Key, lastModified: o.LastModified ?? new Date() }));
      return r.IsTruncated && r.NextContinuationToken ? { objects, next: r.NextContinuationToken } : { objects };
    },
    async ensureBucket() {
      try {
        await interno.send(new HeadBucketCommand({ Bucket }));
      } catch {
        await interno.send(new CreateBucketCommand({ Bucket }));
      }
    },
  };
}
