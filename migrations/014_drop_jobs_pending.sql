-- sem-transacao
-- jobs_pending (created_at) WHERE status IN ('queued', 'running') ficou sem uso: desde a fila justa (012/013) a pega
-- salta pelos clientes e lê o trabalho pelo jobs_client_ready, as métricas usam jobs_due e jobs_running_lease, e
-- nenhuma consulta ordena ou filtra as pendentes por created_at. Só custava escrita a cada enfileirar e a cada troca
-- de status. CONCURRENTLY não trava a fila durante a remoção (por isso fora de transação; IF EXISTS permite repetir).
DROP INDEX CONCURRENTLY IF EXISTS jobs_pending;
