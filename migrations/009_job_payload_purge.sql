-- O payload de um trabalho (HTML inteiro do documento) só serve enquanto ele roda. Depois do prazo de retenção
-- é apagado; status, arquivo, erro e datas continuam consultáveis em GET /v1/jobs/{id}.
ALTER TABLE jobs ADD COLUMN payload_purged_at timestamptz;
CREATE INDEX jobs_payload_purge ON jobs (finished_at)
  WHERE status IN ('succeeded', 'failed') AND payload_purged_at IS NULL;
