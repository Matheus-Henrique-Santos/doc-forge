import { createHash } from 'node:crypto';
import type { Db } from '../db.js';

export interface TemplateRow {
  name: string;
  version: number;
  html: string;
  css: string;
  sample_data: unknown;
  content_sha256: string;
  created_at: Date;
}

export interface TemplateInput {
  html: string;
  css: string;
  sampleData?: unknown;
}

function impressao(t: TemplateInput): string {
  return createHash('sha256')
    .update(JSON.stringify([t.html, t.css, t.sampleData ?? null]))
    .digest('hex');
}

/**
 * Grava uma nova versão só se o conteúdo mudou. A trava por (cliente, nome) serializa
 * gravações simultâneas, então duas iguais ao mesmo tempo resultam em uma versão só.
 */
export async function saveTemplate(
  db: Db,
  clientId: string,
  name: string,
  t: TemplateInput,
): Promise<{ template: TemplateRow; created: boolean }> {
  const cliente = await db.connect();
  try {
    await cliente.query('BEGIN');
    await cliente.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${clientId}/${name}`]);
    const { rows: atuais } = await cliente.query<TemplateRow>(
      'SELECT * FROM templates WHERE client_id = $1 AND name = $2 ORDER BY version DESC LIMIT 1',
      [clientId, name],
    );
    const atual = atuais[0];
    const hash = impressao(t);
    if (atual && atual.content_sha256 === hash) {
      await cliente.query('COMMIT');
      return { template: atual, created: false };
    }
    const { rows } = await cliente.query<TemplateRow>(
      `INSERT INTO templates (client_id, name, version, html, css, sample_data, content_sha256)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [clientId, name, (atual?.version ?? 0) + 1, t.html, t.css, t.sampleData === undefined ? null : JSON.stringify(t.sampleData), hash],
    );
    await cliente.query('COMMIT');
    return { template: rows[0]!, created: true };
  } catch (erro) {
    await cliente.query('ROLLBACK').catch(() => undefined);
    throw erro;
  } finally {
    cliente.release();
  }
}

export async function findTemplate(db: Db, clientId: string, name: string, version?: number): Promise<TemplateRow | null> {
  const { rows } = version
    ? await db.query<TemplateRow>('SELECT * FROM templates WHERE client_id = $1 AND name = $2 AND version = $3', [
        clientId,
        name,
        version,
      ])
    : await db.query<TemplateRow>(
        'SELECT * FROM templates WHERE client_id = $1 AND name = $2 ORDER BY version DESC LIMIT 1',
        [clientId, name],
      );
  return rows[0] ?? null;
}

export function presentTemplate(t: TemplateRow) {
  return {
    name: t.name,
    version: t.version,
    html: t.html,
    css: t.css,
    sampleData: t.sample_data ?? null,
    createdAt: t.created_at.toISOString(),
  };
}
