-- P3-12b playable prompts (SQLite, node:sqlite).
-- Same contract as the PostgreSQL migration: the frozen prompt and its sha256 live on the
-- append-only quote_node row. Old rows stay NULL.

ALTER TABLE quote_node ADD COLUMN prompt TEXT;
ALTER TABLE quote_node ADD COLUMN prompt_hash TEXT;
