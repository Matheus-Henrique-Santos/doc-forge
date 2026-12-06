import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireScope } from '../auth.js';
import type { Deps } from '../app.js';
import { presentFile, saveFile, type FileRow } from '../files.js';
import { detectType, safeFilename } from '../filetype.js';
import { ProblemError } from '../problem.js';

export function filesRoutes(deps: Deps): FastifyPluginAsync {
  const { db } = deps;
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
      const linha = await saveFile(deps, request.client.id, conteudo, tipo, safeFilename(parte.filename, tipo));
      return reply.code(201).header('location', `/v1/files/${linha.id}`).send(await presentFile(deps, linha));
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
        return presentFile(deps, linha);
      },
    );
  };
}
