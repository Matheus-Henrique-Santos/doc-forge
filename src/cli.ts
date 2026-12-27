#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { buildApp } from './app.js';
import { createClient, seedDevClient } from './clients.js';
import { loadConfig } from './config.js';
import { createPool, migrate, poolOptions } from './db.js';
import { DEV_KEY, parseScopes } from './keys.js';
import { createMetrics, startMetricsServer } from './metrics.js';
import { createChromiumRenderer } from './render/renderer.js';
import { startBackground } from './jobs.js';
import { createS3Storage } from './storage.js';

async function serve(): Promise<void> {
  const config = loadConfig();
  const db = createPool(config.DATABASE_URL, poolOptions(config));
  const storage = createS3Storage(config);
  if (config.AUTO_MIGRATE) await migrate(db);
  await storage.ensureBucket();
  if (config.DEV_SEED) {
    const criado = await seedDevClient(db);
    console.log(`chave dev ${criado ? 'criada' : 'já existe'}: ${DEV_KEY} (cliente "Matheus"; só desenvolvimento)`);
  }
  const renderer = createChromiumRenderer({
    timeoutMs: config.RENDER_TIMEOUT_MS,
    maxPages: config.RENDER_MAX_PAGES,
    concurrency: config.RENDER_CONCURRENCY,
    maxQueue: config.RENDER_MAX_QUEUE,
    executablePath: config.CHROMIUM_PATH,
  });
  const metrics = createMetrics({ db, defaults: true });
  const deps = { config, db, storage, renderer, metrics };
  const app = await buildApp(deps, { logger: true });
  // Sobe antes da fila: porta ocupada encerra o processo sem ter pegado (e prendido) nenhum trabalho.
  const servidorDeMetricas = config.METRICS_ADDR
    ? await startMetricsServer(metrics.registry, config.METRICS_ADDR, (erro) => app.log.error({ err: erro }, 'falha no listener de /metrics'))
    : null;
  if (servidorDeMetricas) app.log.info({ port: servidorDeMetricas.port }, 'métricas Prometheus em /metrics (listener separado)');
  const fundo = startBackground({ ...deps, log: app.log }, (msg, erro) => (erro ? app.log.error({ err: erro }, msg) : app.log.info(msg)));
  const encerrar = async () => {
    await app.close();
    await servidorDeMetricas?.close();
    await fundo.stop();
    await renderer.close();
    await db.end();
    process.exit(0);
  };
  process.once('SIGTERM', encerrar);
  process.once('SIGINT', encerrar);
  await app.listen({ port: config.PORT, host: config.HOST });
}

async function principal(argv: string[]): Promise<void> {
  const [comando = 'serve', ...resto] = argv;
  switch (comando) {
    case 'serve':
      return serve();
    case 'migrate': {
      const config = loadConfig();
      const db = createPool(config.DATABASE_URL, poolOptions(config));
      const novas = await migrate(db);
      console.log(novas.length ? `aplicadas: ${novas.join(', ')}` : 'nada a aplicar');
      await db.end();
      return;
    }
    case 'create-client': {
      const { values } = parseArgs({
        args: resto,
        options: { name: { type: 'string' }, scopes: { type: 'string', default: 'files:read,files:write' } },
      });
      const config = loadConfig();
      const db = createPool(config.DATABASE_URL, poolOptions(config));
      const { client, key } = await createClient(db, values.name ?? '', parseScopes(values.scopes));
      console.error(`cliente ${client.name} (${client.id}) criado com escopos ${client.scopes.join(', ')}. Guarde a chave: ela não é exibida de novo.`);
      console.log(key);
      await db.end();
      return;
    }
    case 'healthcheck': {
      const porta = process.env['PORT'] ?? '8100';
      const resposta = await fetch(`http://127.0.0.1:${porta}/health`, { signal: AbortSignal.timeout(2500) });
      process.exit(resposta.ok ? 0 : 1);
    }
    default:
      throw new Error(`comando desconhecido: ${comando} (use serve, migrate, create-client ou healthcheck)`);
  }
}

principal(process.argv.slice(2)).catch((erro: unknown) => {
  console.error(`erro: ${erro instanceof Error ? erro.message : String(erro)}`);
  process.exit(1);
});
