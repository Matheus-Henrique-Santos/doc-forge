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
  expires_at: Date;
}

interface Deps {
  db: Db;
  storage: Storage;
  config: Config;
}

/** Grava o conteúdo no armazenamento e os metadados no banco, sempre sob o prefixo do cliente. */
export async function saveFile(
  { db, storage, config }: Deps,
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
  try {
    const { rows } = await db.query<FileRow>(
      `INSERT INTO files (id, client_id, filename, content_type, size_bytes, sha256, storage_key, source, pages, template_name, template_version, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now() + make_interval(days => $12)) RETURNING *`,
      [
        id, clientId, nome, tipo, conteudo.length, sha256, chave, extra.source, extra.pages ?? null,
        extra.template?.name ?? null, extra.template?.version ?? null, config.FILE_RETENTION_DAYS,
      ],
    );
    return rows[0]!;
  } catch (erro) {
    // Sem a linha o objeto nunca seria achado nem vencido: sai na hora. Se a conexão caiu depois do COMMIT a linha
    // existe, e na dúvida (banco fora) o objeto fica para a varredura de órfãos.
    const existe = await db
      .query('SELECT 1 FROM files WHERE storage_key = $1', [chave])
      .then((r) => (r.rowCount ?? 0) > 0)
      .catch(() => true);
    if (!existe) await storage.delete(chave).catch(() => undefined);
    throw erro;
  }
}

/**
 * Validade da URL assinada em segundos: SIGNED_URL_TTL, mas nunca além do
 * expires_at do arquivo (depois disso a varredura apaga o objeto e o link
 * viraria 404 no S3 em vez de expirar).
 */
export function downloadUrlTtl(configTtl: number, expiresAt: Date, agora = Date.now()): number {
  const restante = Math.floor((expiresAt.getTime() - agora) / 1000);
  return Math.max(1, Math.min(configTtl, restante));
}

export async function presentFile({ storage, config }: Deps, linha: FileRow) {
  const ttl = downloadUrlTtl(config.SIGNED_URL_TTL, linha.expires_at);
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
    expiresAt: linha.expires_at.toISOString(),
    downloadUrl: await storage.signedDownloadUrl(linha.storage_key, linha.filename, ttl),
    downloadUrlExpiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
  };
}

/** Busca um arquivo do cliente que ainda não expirou (expirado ou de outro cliente: undefined → 404). */
export async function findFile(db: Db, clientId: string, id: string): Promise<FileRow | undefined> {
  const { rows } = await db.query<FileRow>('SELECT * FROM files WHERE id = $1 AND client_id = $2 AND expires_at > now()', [id, clientId]);
  return rows[0];
}

/** Apaga do armazenamento e do banco até `limite` arquivos vencidos; devolve quantos apagou. */
export async function sweepExpiredFiles(deps: Pick<Deps, 'db' | 'storage'>, limite = 100): Promise<number> {
  return (await sweepExpiredBatch(deps, limite, [])).apagados;
}

/**
 * Um lote da retenção, pulando os arquivos em `pular` (recusados pelo S3 nesta rodada). Objetos primeiro, num
 * DeleteObjects só: o que o S3 recusar mantém a linha e volta na próxima rodada.
 */
async function sweepExpiredBatch(
  { db, storage }: Pick<Deps, 'db' | 'storage'>,
  limite: number,
  pular: string[],
): Promise<{ lidas: number; apagados: number; recusados: string[] }> {
  const { rows } = await db.query<Pick<FileRow, 'id' | 'storage_key'>>(
    'SELECT id, storage_key FROM files WHERE expires_at <= now() AND NOT (id = ANY($2::uuid[])) ORDER BY expires_at, id LIMIT $1',
    [limite, pular],
  );
  if (rows.length === 0) return { lidas: 0, apagados: 0, recusados: [] };
  const recusadas = new Set(await storage.deleteMany(rows.map((r) => r.storage_key)));
  const apagar = rows.filter((r) => !recusadas.has(r.storage_key)).map((r) => r.id);
  if (apagar.length > 0) await db.query('DELETE FROM files WHERE id = ANY($1::uuid[])', [apagar]);
  return { lidas: rows.length, apagados: apagar.length, recusados: rows.filter((r) => recusadas.has(r.storage_key)).map((r) => r.id) };
}

/**
 * Varre em lotes até não sobrar arquivo vencido (antes: 100 por hora, o que nunca alcançava um
 * acúmulo grande). `parar` permite interromper entre lotes no desligamento.
 */
export async function sweepAllExpiredFiles(
  deps: Pick<Deps, 'db' | 'storage'>,
  lote = 100,
  parar: () => boolean = () => false,
  aoRecusar: (quantos: number) => void = () => undefined,
): Promise<number> {
  let total = 0;
  // Recusados pelo S3 (permissão, object lock) saem da consulta até o fim da rodada: não ocupam o lote de novo
  // nem fazem a rodada parar antes de chegar aos outros vencidos.
  const recusados: string[] = [];
  while (!parar()) {
    const r = await sweepExpiredBatch(deps, lote, recusados);
    total += r.apagados;
    recusados.push(...r.recusados);
    if (r.lidas < lote) break;
  }
  if (recusados.length > 0) aoRecusar(recusados.length);
  return total;
}

/** Chave que o próprio serviço grava: `<cliente>/<arquivo>`, dois UUIDs. Qualquer outra coisa no bucket não é tocada. */
const CHAVE_DO_SERVICO = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Apaga objetos do bucket que não têm linha em `files` (processo que caiu entre gravar o objeto e o INSERT). Só
 * considera objetos com mais de `idadeMinimaMs`: um envio em andamento grava o objeto segundos antes da linha, então
 * nunca é confundido com órfão. A idade é medida pelo relógio do banco (o mesmo de `files.created_at`), não pelo da
 * réplica, que pode estar adiantado. Apaga em lote (um DeleteObjects por página) e devolve quantos apagou.
 */
export async function sweepOrphanObjects(
  { db, storage }: Pick<Deps, 'db' | 'storage'>,
  opcoes: { idadeMinimaMs: number; agora?: number; parar?: () => boolean; pageSize?: number },
): Promise<number> {
  const agora = opcoes.agora ?? (await relogioDoBanco(db));
  const limite = agora - opcoes.idadeMinimaMs;
  let apagados = 0;
  let next: string | undefined;
  do {
    const pagina = await storage.list(next, opcoes.pageSize);
    const candidatos = pagina.objects.filter((o) => CHAVE_DO_SERVICO.test(o.key) && o.lastModified.getTime() <= limite).map((o) => o.key);
    if (candidatos.length > 0) {
      const { rows } = await db.query<{ storage_key: string }>('SELECT storage_key FROM files WHERE storage_key = ANY($1::text[])', [candidatos]);
      const conhecidas = new Set(rows.map((r) => r.storage_key));
      const orfaos = candidatos.filter((chave) => !conhecidas.has(chave));
      if (orfaos.length > 0) {
        if (opcoes.parar?.()) return apagados;
        const recusadas = await storage.deleteMany(orfaos);
        apagados += orfaos.length - recusadas.length;
      }
    }
    next = pagina.next;
  } while (next && !opcoes.parar?.());
  return apagados;
}

/** Agora, em milissegundos, pelo relógio do PostgreSQL. */
async function relogioDoBanco(db: Db): Promise<number> {
  const { rows } = await db.query<{ ms: string }>('SELECT (extract(epoch FROM now()) * 1000)::bigint::text AS ms');
  return Number(rows[0]!.ms);
}
