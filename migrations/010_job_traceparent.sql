-- Rastreio W3C (traceparent) da requisição que pediu o render assíncrono: o worker e o webhook continuam o mesmo
-- rastreio. Coluna anulável e sem DEFAULT: só muda o catálogo, sem reescrever a tabela. Uma tabela por migration
-- (transação), para não segurar a trava de jobs esperando a de webhook_deliveries; o lock_timeout evita que a
-- migration fique na fila atrás de uma transação longa e trave a fila inteira atrás dela.
SET LOCAL lock_timeout = '3s';
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS traceparent text;
