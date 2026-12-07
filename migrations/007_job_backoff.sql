-- Nova tentativa de job só depois de um intervalo (erro transitório não queima as 3 tentativas em milissegundos).
ALTER TABLE jobs ADD COLUMN run_after timestamptz NOT NULL DEFAULT now();
CREATE INDEX jobs_due ON jobs (run_after) WHERE status = 'queued';
