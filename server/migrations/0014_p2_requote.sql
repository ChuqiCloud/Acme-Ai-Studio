-- P2-06 re-quote on change (PostgreSQL).
-- A frozen quote keeps the exact selection it was priced from (packages and pinned versions,
-- explicit shot range and script revision, caller-supplied external inputs, reserve buffer and
-- node limit) in its own append-only table. Re-checking freshness re-compiles that selection and
-- compares the resulting plan digest with the one frozen in the quote, so any change to a shot,
-- a binding, a script revision, a package version or a caller override is detected and located.
-- A superseding quote is recorded on the old row; the old row stays readable for audit.

ALTER TABLE quote ADD COLUMN superseded_by_quote_id text REFERENCES quote (id) ON DELETE SET NULL;
ALTER TABLE quote ADD COLUMN superseded_at timestamptz;

CREATE TABLE quote_selection (
  quote_id text NOT NULL PRIMARY KEY REFERENCES quote (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  package_ids jsonb NOT NULL CHECK (jsonb_typeof(package_ids) = 'array'),
  versions jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(versions) = 'object'),
  shot_ids jsonb CHECK (shot_ids IS NULL OR jsonb_typeof(shot_ids) = 'array'),
  scope_mode text NOT NULL DEFAULT 'project' CHECK (scope_mode IN ('project', 'shots')),
  scope_shot_ids jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(scope_shot_ids) = 'array'),
  scope_version integer NOT NULL DEFAULT 0 CHECK (scope_version >= 0),
  external_inputs jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(external_inputs) = 'object'),
  script_revision_id text,
  reserve_buffer_bps integer NOT NULL DEFAULT 0 CHECK (reserve_buffer_bps >= 0),
  max_nodes integer NOT NULL CHECK (max_nodes >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT quote_selection_project_unique UNIQUE (quote_id, project_id),
  CONSTRAINT quote_selection_quote_project FOREIGN KEY (quote_id, project_id) REFERENCES quote (id, project_id) ON DELETE CASCADE
);
CREATE INDEX quote_selection_project_idx ON quote_selection (project_id);

CREATE FUNCTION quote_selection_immutable_guard() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'immutable: quote_selection rows cannot be modified or deleted' USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION quote_selection_no_replace_guard() RETURNS trigger AS $$
BEGIN
  -- PostgreSQL forbids a subquery in a trigger WHEN clause, so the existence check lives in the
  -- function body. One quote freezes one selection; re-inserting it is refused.
  IF EXISTS (SELECT 1 FROM quote_selection WHERE quote_id = NEW.quote_id) THEN
    RAISE EXCEPTION 'immutable: a quote selection cannot be re-inserted' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER quote_selection_no_update BEFORE UPDATE ON quote_selection FOR EACH ROW EXECUTE FUNCTION quote_selection_immutable_guard();
CREATE TRIGGER quote_selection_no_delete BEFORE DELETE ON quote_selection FOR EACH ROW EXECUTE FUNCTION quote_selection_immutable_guard();
CREATE TRIGGER quote_selection_no_truncate BEFORE TRUNCATE ON quote_selection FOR EACH STATEMENT EXECUTE FUNCTION quote_selection_immutable_guard();
CREATE TRIGGER quote_selection_no_replace BEFORE INSERT ON quote_selection FOR EACH ROW EXECUTE FUNCTION quote_selection_no_replace_guard();
