-- sem-transacao
-- jobs.file_id é FK para files com ON DELETE SET NULL: a cada arquivo que a retenção apaga, o banco procura os
-- trabalhos que apontam para ele, e sem índice isso lia a tabela jobs inteira por arquivo (um lote de 100 com
-- 1 milhão de trabalhos levava segundos). O NOT EXISTS do PDF sem dono (vencerSemDono) faz a mesma busca.
-- Parcial: a maioria dos trabalhos (falhos, na fila) não tem arquivo. CONCURRENTLY não trava a fila; se cair no
-- meio, o runner descarta o índice inválido que sobrou e a próxima subida cria de novo.
CREATE INDEX CONCURRENTLY IF NOT EXISTS jobs_file ON jobs (file_id) WHERE file_id IS NOT NULL;
