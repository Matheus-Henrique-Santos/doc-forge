-- Fila justa entre clientes: a vez de cada cliente na fila de renders. O worker pega o trabalho do cliente atendido
-- há mais tempo (quem nunca foi atendido primeiro) e grava a vez na mesma instrução em que pega o trabalho.
-- Uma linha por cliente que já teve trabalho pego; tabela nova, sem trava em jobs.
CREATE TABLE job_client_turns (
  client_id       uuid PRIMARY KEY REFERENCES api_clients (id) ON DELETE CASCADE,
  last_claimed_at timestamptz NOT NULL
);
