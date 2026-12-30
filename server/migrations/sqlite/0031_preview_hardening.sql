-- Preview hardening (SQLite STRICT mirror of 0031_preview_hardening.sql).
CREATE TABLE quote_node_pricing (
  quote_id TEXT NOT NULL REFERENCES quote (id) ON DELETE CASCADE,
  node_key TEXT NOT NULL,
  operation TEXT NOT NULL,
  model_id TEXT NOT NULL DEFAULT '',
  rate_version TEXT NOT NULL,
  unit TEXT NOT NULL CHECK (unit IN ('token', 'image', 'second', 'request', 'minute')),
  unit_amount INTEGER NOT NULL CHECK (unit_amount >= 0),
  minimum_charge INTEGER NOT NULL DEFAULT 0 CHECK (minimum_charge >= 0),
  currency TEXT NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  jobs_per_node INTEGER NOT NULL DEFAULT 1 CHECK (jobs_per_node >= 1),
  units_per_job INTEGER NOT NULL DEFAULT 1 CHECK (units_per_job >= 1),
  estimated_total INTEGER NOT NULL CHECK (estimated_total >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (quote_id, node_key)
) STRICT;
CREATE INDEX quote_node_pricing_quote_idx ON quote_node_pricing (quote_id);

CREATE TABLE job_pricing_freeze (
  job_id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  model_id TEXT NOT NULL DEFAULT '',
  operation TEXT NOT NULL,
  rate_version TEXT NOT NULL,
  unit TEXT NOT NULL CHECK (unit IN ('token', 'image', 'second', 'request', 'minute')),
  unit_amount INTEGER NOT NULL CHECK (unit_amount >= 0),
  minimum_charge INTEGER NOT NULL DEFAULT 0 CHECK (minimum_charge >= 0),
  currency TEXT NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX job_pricing_freeze_project_idx ON job_pricing_freeze (project_id);

CREATE TABLE job_cost_booking (
  job_id TEXT NOT NULL PRIMARY KEY,
  charge_id TEXT NOT NULL,
  ledger_entry_id TEXT,
  booked_amount INTEGER NOT NULL CHECK (booked_amount >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX job_cost_booking_charge_idx ON job_cost_booking (charge_id);

CREATE TABLE cut_clip_media (
  clip_id TEXT NOT NULL PRIMARY KEY REFERENCES cut_clip (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  media_object_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('image', 'video', 'audio')),
  storage_key TEXT CHECK (storage_key IS NULL OR length(trim(storage_key)) > 0),
  content_type TEXT NOT NULL CHECK (length(trim(content_type)) > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX cut_clip_media_project_idx ON cut_clip_media (project_id);

CREATE TRIGGER quote_node_pricing_no_update BEFORE UPDATE ON quote_node_pricing BEGIN SELECT RAISE(ABORT, 'append-only: UPDATE is not allowed on quote_node_pricing'); END;
CREATE TRIGGER quote_node_pricing_no_delete BEFORE DELETE ON quote_node_pricing BEGIN SELECT RAISE(ABORT, 'append-only: DELETE is not allowed on quote_node_pricing'); END;
CREATE TRIGGER quote_node_pricing_no_replace BEFORE INSERT ON quote_node_pricing WHEN EXISTS (SELECT 1 FROM quote_node_pricing WHERE (quote_id = NEW.quote_id AND node_key = NEW.node_key)) BEGIN SELECT RAISE(ABORT, 'append-only: REPLACE is not allowed on quote_node_pricing'); END;

CREATE TRIGGER job_pricing_freeze_no_update BEFORE UPDATE ON job_pricing_freeze BEGIN SELECT RAISE(ABORT, 'append-only: UPDATE is not allowed on job_pricing_freeze'); END;
CREATE TRIGGER job_pricing_freeze_no_delete BEFORE DELETE ON job_pricing_freeze BEGIN SELECT RAISE(ABORT, 'append-only: DELETE is not allowed on job_pricing_freeze'); END;
CREATE TRIGGER job_pricing_freeze_no_replace BEFORE INSERT ON job_pricing_freeze WHEN EXISTS (SELECT 1 FROM job_pricing_freeze WHERE job_id = NEW.job_id) BEGIN SELECT RAISE(ABORT, 'append-only: REPLACE is not allowed on job_pricing_freeze'); END;

CREATE TRIGGER job_cost_booking_no_update BEFORE UPDATE ON job_cost_booking BEGIN SELECT RAISE(ABORT, 'append-only: UPDATE is not allowed on job_cost_booking'); END;
CREATE TRIGGER job_cost_booking_no_delete BEFORE DELETE ON job_cost_booking BEGIN SELECT RAISE(ABORT, 'append-only: DELETE is not allowed on job_cost_booking'); END;
CREATE TRIGGER job_cost_booking_no_replace BEFORE INSERT ON job_cost_booking WHEN EXISTS (SELECT 1 FROM job_cost_booking WHERE job_id = NEW.job_id) BEGIN SELECT RAISE(ABORT, 'append-only: REPLACE is not allowed on job_cost_booking'); END;

CREATE TRIGGER cut_clip_media_no_update BEFORE UPDATE ON cut_clip_media BEGIN SELECT RAISE(ABORT, 'append-only: UPDATE is not allowed on cut_clip_media'); END;
CREATE TRIGGER cut_clip_media_no_delete BEFORE DELETE ON cut_clip_media BEGIN SELECT RAISE(ABORT, 'append-only: DELETE is not allowed on cut_clip_media'); END;
CREATE TRIGGER cut_clip_media_no_replace BEFORE INSERT ON cut_clip_media WHEN EXISTS (SELECT 1 FROM cut_clip_media WHERE clip_id = NEW.clip_id) BEGIN SELECT RAISE(ABORT, 'append-only: REPLACE is not allowed on cut_clip_media'); END;
