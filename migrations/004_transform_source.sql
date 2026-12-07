ALTER TABLE files DROP CONSTRAINT files_source_check;
ALTER TABLE files ADD CONSTRAINT files_source_check CHECK (source IN ('upload', 'render', 'transform'));
