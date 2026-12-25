-- Trecho do trabalho que gerou cada evento; cada tentativa de entrega abre um trecho filho dele.
SET LOCAL lock_timeout = '3s';
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS traceparent text;
