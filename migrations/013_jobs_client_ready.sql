-- Pega por cliente: a fila justa percorre os clientes na ordem da vez e, para cada um, lê só o trabalho pronto mais
-- antigo dele por este índice, em vez de ordenar todas as prontas de todos os clientes a cada pega.
-- Vale para queued e para running (lease vencida); em ambos run_after <= now() (a pega não mexe em run_after e a
-- nova tentativa volta a queued com run_after no futuro).
CREATE INDEX jobs_client_ready ON jobs (client_id, run_after, created_at) WHERE status IN ('queued', 'running');
