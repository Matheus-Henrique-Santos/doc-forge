import type { Db } from './db.js';
import { DEV_KEY, generateKey, hashKey, keyPrefix, SCOPES, type Scope } from './keys.js';

export interface ApiClient {
  id: string;
  name: string;
  scopes: Scope[];
  active: boolean;
}

export async function findClientByKey(db: Db, chave: string): Promise<ApiClient | null> {
  const { rows } = await db.query<ApiClient>(
    'SELECT id, name, scopes, active FROM api_clients WHERE key_hash = $1',
    [hashKey(chave)],
  );
  return rows[0] ?? null;
}

export async function createClient(db: Db, name: string, scopes: Scope[]): Promise<{ client: ApiClient; key: string }> {
  const nome = name.trim();
  if (!nome) throw new Error('informe o nome do cliente');
  const key = generateKey();
  const { rows } = await db.query<ApiClient>(
    `INSERT INTO api_clients (name, key_prefix, key_hash, scopes)
     VALUES ($1, $2, $3, $4) RETURNING id, name, scopes, active`,
    [nome, keyPrefix(key), hashKey(key), scopes],
  );
  return { client: rows[0]!, key };
}

/** Cria (uma vez) o cliente "Matheus" com a chave dev pública. Só chamado com DEV_SEED=true fora de produção. */
export async function seedDevClient(db: Db): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO api_clients (name, key_prefix, key_hash, scopes)
     VALUES ('Matheus', 'df_dev_', $1, $2)
     ON CONFLICT DO NOTHING`,
    [hashKey(DEV_KEY), [...SCOPES]],
  );
  return (rowCount ?? 0) > 0;
}
