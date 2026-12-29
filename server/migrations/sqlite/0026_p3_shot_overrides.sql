-- P3-12 per-shot skill overrides (SQLite, node:sqlite).
-- Same contract as the PostgreSQL migration: the per-shot overrides a quote was priced with are
-- frozen in the append-only quote_selection row.

ALTER TABLE quote_selection ADD COLUMN shot_overrides TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(shot_overrides) AND json_type(shot_overrides) = 'object');
