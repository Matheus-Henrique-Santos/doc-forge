import { createHash, randomUUID } from 'node:crypto';
import type { Config } from './config.js';
import type { Db } from './db.js';
import type { AllowedType } from './filetype.js';
import type { Storage } from './storage.js';

export interface FileRow {
  id: string;
  filename: string;
  content_type: string;
  size_bytes: string;
  sha256: string;
  storage_key: string;
  source: 'upload' | 'render' | 'transform';
  pages: number | null;
  template_name: string | null;
  template_version: number | null;
  created_at: Date;
}

interface Deps {
  db: Db;
  storage: Storage;
  config: Config;
}

/** Grava o conteúdo no armazenamento e os metadados no banco, sempre sob o prefixo do cliente. */
export async function saveFile(
  { db, storage }: Deps,
  clientId: string,
  conteudo: Buffer,
  tipo: AllowedType,
  nome: string,
  extra: { source: FileRow['source']; pages?: number | null; template?: { name: string; version: number } | null } = {
    source: 'upload',
  },
): Promise<FileRow> {
  const id = randomUUID();
  const chave = `${clientId}/${id}`;
  const sha256 = createHash('sha256').update(conteudo).digest('hex');
  await storage.put(chave, conteudo, tipo);
  const { rows } = await db.query<FileRow>(
    `INSERT INTO files (id, client_id, filename, content_type, size_bytes, sha256, storage_key, source, pages, template_name, template_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
    [id, clientId, nome, tipo, conteudo.length, sha256, chave, extra.source, extra.pages ?? null, extra.template?.name ?? null, extra.template?.version ?? null],
  );
  return rows[0]!;
}

export async function presentFile({ storage, config }: Deps, linha: FileRow) {
  const ttl = config.SIGNED_URL_TTL;
  return {
    id: linha.id,
    filename: linha.filename,
    contentType: linha.content_type,
    sizeBytes: Number(linha.size_bytes),
    sha256: linha.sha256,
    source: linha.source,
    pages: linha.pages,
    template: linha.template_name ? { name: linha.template_name, version: linha.template_version } : null,
    createdAt: linha.created_at.toISOString(),
    downloadUrl: await storage.signedDownloadUrl(linha.storage_key, linha.filename, ttl),
    downloadUrlExpiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
  };
}
