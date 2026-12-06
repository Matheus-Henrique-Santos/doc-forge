CREATE TABLE templates (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id       uuid NOT NULL REFERENCES api_clients (id),
  name            text NOT NULL CHECK (name ~ '^[a-z0-9_-]{1,64}$'),
  version         integer NOT NULL CHECK (version > 0),
  html            text NOT NULL,
  css             text NOT NULL DEFAULT '',
  sample_data     jsonb,
  content_sha256  text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, name, version)
);

ALTER TABLE files
  ADD COLUMN template_name text,
  ADD COLUMN template_version integer;
