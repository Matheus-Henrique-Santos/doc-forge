ALTER TABLE files
  ADD COLUMN source text NOT NULL DEFAULT 'upload' CHECK (source IN ('upload', 'render')),
  ADD COLUMN pages integer CHECK (pages IS NULL OR pages > 0);
