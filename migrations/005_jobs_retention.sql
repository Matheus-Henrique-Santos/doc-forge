-- Retenção: todo arquivo expira; os já existentes ganham o prazo padrão a partir de agora.
ALTER TABLE files ADD COLUMN expires_at timestamptz;
UPDATE files SET expires_at = now() + interval '30 days' WHERE expires_at IS NULL;
ALTER TABLE files ALTER COLUMN expires_at SET NOT NULL;
CREATE INDEX files_expires_at ON files (expires_at);

-- Fila de trabalhos no próprio PostgreSQL (SELECT ... FOR UPDATE SKIP LOCKED).
CREATE TABLE jobs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     uuid NOT NULL REFERENCES api_clients (id),
  kind          text NOT NULL CHECK (kind IN ('render')),
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  payload       jsonb NOT NULL,
  attempts      int NOT NULL DEFAULT 0,
  locked_until  timestamptz,
  file_id       uuid REFERENCES files (id) ON DELETE SET NULL,
  error         jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);

CREATE INDEX jobs_pending ON jobs (created_at) WHERE status IN ('queued', 'running');
CREATE INDEX jobs_client ON jobs (client_id, created_at DESC);
