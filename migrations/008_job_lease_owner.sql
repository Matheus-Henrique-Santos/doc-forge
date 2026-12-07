-- Dono da lease: cada vez que um worker pega o trabalho ganha um token novo, e só quem tem o token
-- atual pode concluir. Um worker lento cuja lease venceu (e foi pega por outro) não sobrescreve o resultado.
ALTER TABLE jobs ADD COLUMN lease_token uuid;
-- Leases vencidas são varridas pelo worker; índice parcial para achar as "running" sem varrer a tabela.
CREATE INDEX jobs_running_lease ON jobs (locked_until) WHERE status = 'running';
