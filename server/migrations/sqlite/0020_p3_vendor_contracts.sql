-- P3-06 vendor contract suite (SQLite mirror): append-only verification runs.

CREATE TABLE contract_run (
  id TEXT NOT NULL PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES provider_channel (id) ON DELETE CASCADE,
  capability_id TEXT REFERENCES route_capability (id) ON DELETE SET NULL,
  model_id TEXT NOT NULL,
  model_version TEXT NOT NULL,
  operation TEXT NOT NULL,
  input_combination TEXT NOT NULL,
  adapter_version TEXT NOT NULL,
  suite_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('passed', 'failed')),
  cases TEXT NOT NULL DEFAULT '[]',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX contract_run_channel_idx ON contract_run (channel_id, created_at DESC, id DESC);
CREATE INDEX contract_run_combo_idx ON contract_run (channel_id, model_id, model_version, operation, input_combination, created_at DESC);

CREATE TRIGGER contract_run_no_delete BEFORE DELETE ON contract_run
WHEN EXISTS (SELECT 1 FROM provider_channel WHERE id = OLD.channel_id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: contract_run rows cannot be deleted');
END;
CREATE TRIGGER contract_run_no_update BEFORE UPDATE ON contract_run
BEGIN
  SELECT RAISE(ABORT, 'append-only: contract_run rows cannot be modified');
END;
CREATE TRIGGER contract_run_no_replace BEFORE INSERT ON contract_run
WHEN EXISTS (SELECT 1 FROM contract_run WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: contract_run rows cannot be replaced');
END;
