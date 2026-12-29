-- P3-06 vendor contract suite: append-only verification runs per channel, operation and input combination.

CREATE TABLE contract_run (
  id text NOT NULL PRIMARY KEY,
  channel_id text NOT NULL REFERENCES provider_channel (id) ON DELETE CASCADE,
  capability_id text REFERENCES route_capability (id) ON DELETE SET NULL,
  model_id text NOT NULL,
  model_version text NOT NULL,
  operation text NOT NULL,
  input_combination text NOT NULL,
  adapter_version text NOT NULL,
  suite_version text NOT NULL,
  status text NOT NULL CHECK (status IN ('passed', 'failed')),
  cases jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(cases) = 'array'),
  duration_ms integer NOT NULL DEFAULT 0,
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX contract_run_channel_idx ON contract_run (channel_id, created_at DESC, id DESC);
CREATE INDEX contract_run_combo_idx ON contract_run (channel_id, model_id, model_version, operation, input_combination, created_at DESC);
CREATE TRIGGER contract_run_no_update BEFORE UPDATE ON contract_run FOR EACH ROW EXECUTE FUNCTION content_immutable_guard();
CREATE TRIGGER contract_run_no_delete BEFORE DELETE ON contract_run FOR EACH ROW EXECUTE FUNCTION content_immutable_guard();
CREATE TRIGGER contract_run_no_truncate BEFORE TRUNCATE ON contract_run FOR EACH STATEMENT EXECUTE FUNCTION content_immutable_guard();
