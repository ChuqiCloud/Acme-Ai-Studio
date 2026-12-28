-- P2-03 shot scope (SQLite mirror): explicit scope mode plus the bounded shot id list.

ALTER TABLE conversation ADD COLUMN shot_scope_mode TEXT NOT NULL DEFAULT 'project'
  CHECK (shot_scope_mode IN ('project', 'shots'));
ALTER TABLE conversation ADD COLUMN shot_scope_ids TEXT NOT NULL DEFAULT '[]';
