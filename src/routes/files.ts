import { createHash, randomUUID } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireScope } from '../auth.js';
import type { Deps } from '../app.js';
import { detectType, safeFilename } from '../filetype.js';
import { ProblemError } from '../problem.js';

interface FileRow {
  id: string;
  filename: string;
  content_type: string;
  size_bytes: string;
  sha256: string;
  storage_key: string;
  created_at: Date;
}

export function filesRoutes({ db, storage, config }: Deps): FastifyPluginAsync {
  const apresentar = async (linha: FileRow) => {
    const ttl = config.SIGNED_URL_TTL;
    return {
      id: linha.id,
      filename: linha.filename,
      contentType: linha.content_type,
      sizeBytes: Number(linha.size_bytes),
      sha256: linha.sha256,
      createdAt: linha.created_at.toISOString(),
      downloadUrl: await storage.signedDownloadUrl(linha.storage_key, linha.filename, ttl),
      downloadUrlExpiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
    };
  };

  return async (instancia) => {
    const app = instancia.withTypeProvider<ZodTypeProvider>();
    app.addHook('onRequest', authenticate(db));

    app.post('/v1/files', { preHandler: requireScope('files:write') }, async (request, reply) => {
      const parte = await request.file();
      if (!parte || parte.fieldname !== 'file') {
        throw new ProblemError(400, 'missing_file', 'Envie o arquivo no campo "file" (multipart/form-data).');
      }
      const conteudo = await parte.toBuffer();
      if (conteudo.length === 0) throw new ProblemError(400, 'empty_file', 'O arquivo está vazio.');
      const tipo = detectType(conteudo);
      if (!tipo) {
        throw new ProblemError(415, 'unsupported_file_type', 'Só são aceitos PDF, PNG e JPEG (conferido pelo conteúdo).');
      }
      const id = randomUUID();
      const chave = `${request.client.id}/${id}`;
      const sha256 = createHash('sha256').update(conteudo).digest('hex');
      const nome = safeFilename(parte.filename, tipo);
      await storage.put(chave, conteudo, tipo);
      const { rows } = await db.query<FileRow>(
        `INSERT INTO files (id, client_id, filename, content_type, size_bytes, sha256, storage_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [id, request.client.id, nome, tipo, conteudo.length, sha256, chave],
      );
      return reply.code(201).header('location', `/v1/files/${id}`).send(await apresentar(rows[0]!));
    });

    app.get(
      '/v1/files/:id',
      { preHandler: requireScope('files:read'), schema: { params: z.object({ id: z.uuid() }) } },
      async (request) => {
        const { rows } = await db.query<FileRow>('SELECT * FROM files WHERE id = $1 AND client_id = $2', [
          request.params.id,
          request.client.id,
        ]);
        const linha = rows[0];
        if (!linha) throw new ProblemError(404, 'file_not_found', 'Arquivo não encontrado.');
        return apresentar(linha);
      },
    );
  };
}
