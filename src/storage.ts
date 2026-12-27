import {
  CreateBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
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
  /** Conteúdo do objeto num Buffer que é de quem chamou (pode ser entregue a uma thread por transferência). */
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  /**
   * Apaga vários objetos (até 1.000 por chamada ao S3, em lotes). Devolve as chaves que o S3 recusou apagar;
   * objeto que já não existia conta como apagado.
   */
  deleteMany(keys: string[]): Promise<string[]>;
  signedDownloadUrl(key: string, filename: string, ttlSeconds: number): Promise<string>;
  ping(): Promise<boolean>;
  ensureBucket(): Promise<void>;
  /** Uma página (até `pageSize`, padrão e máximo 1.000) dos objetos do bucket; `next` continua a listagem, ausente na última página. */
  list(next?: string, pageSize?: number): Promise<{ objects: StoredObject[]; next?: string }>;
}

/** O armazenamento não aceita o DeleteObjects como o SDK o manda (501, ou 400 por falta de Content-MD5). */
function semDeleteEmLote(erro: unknown): boolean {
  const e = erro as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    ['NotImplemented', 'MissingContentMD5', 'InvalidRequest', 'MethodNotAllowed'].includes(e.name ?? '') ||
    e.$metadata?.httpStatusCode === 501
  );
}

/** Máximo de chaves por DeleteObjects (limite do S3). */
const DELETE_BATCH = 1000;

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
      // Buffer sobre o próprio array do SDK: Buffer.from(Uint8Array) copiaria o arquivo inteiro de novo.
      const bytes = await resposta.Body!.transformToByteArray();
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    },
    async delete(key) {
      await interno.send(new DeleteObjectCommand({ Bucket, Key: key }));
    },
    async deleteMany(keys) {
      const recusadas: string[] = [];
      for (let i = 0; i < keys.length; i += DELETE_BATCH) {
        const lote = keys.slice(i, i + DELETE_BATCH);
        try {
          const r = await interno.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: lote.map((Key) => ({ Key })), Quiet: true } }));
          // Objeto que já não existia conta como apagado.
          recusadas.push(...(r.Errors ?? []).filter((e) => e.Code !== 'NoSuchKey').map((e) => e.Key).filter((k): k is string => typeof k === 'string'));
        } catch (erro) {
          // Armazenamento S3-compatível sem DeleteObjects (ou que exige Content-MD5 em vez do checksum CRC32 que o
          // SDK manda): um por um, como antes. Falha de rede, credencial ou bucket sobe.
          if (!semDeleteEmLote(erro)) throw erro;
          for (const Key of lote) {
            try {
              await interno.send(new DeleteObjectCommand({ Bucket, Key }));
            } catch {
              recusadas.push(Key);
            }
          }
        }
      }
      return recusadas;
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
    async list(next, pageSize = 1000) {
      const MaxKeys = Math.min(Math.max(1, Math.trunc(pageSize)), 1000);
      const r = await interno.send(new ListObjectsV2Command({ Bucket, MaxKeys, ContinuationToken: next }));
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
