-- P1 business tables (SQLite, node:sqlite): project, shot, quote (+ quote_item), budget_reservation, append-only ledger_entry.
-- Mirrors migrations/0002_p1_domain.sql; STRICT tables enforce integer money; timestamps are ISO-8601 UTC TEXT.
-- Ledger sign convention: amount is the signed change to committed budget (held + spent).
-- Positive commits budget, negative frees it: reserve +R, release -X, settle +S (the hold is retired by a paired release -R), refund -X, dispute +X, adjust +/-X.

CREATE TABLE project (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  template TEXT NOT NULL DEFAULT 'brand_film' CHECK (template IN ('comic_drama', 'live_drama', 'brand_film')),
  aspect TEXT NOT NULL DEFAULT '16:9',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  budget_limit INTEGER NOT NULL DEFAULT 0 CHECK (budget_limit >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE TABLE shot (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_no INTEGER NOT NULL CHECK (shot_no > 0),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  description TEXT NOT NULL DEFAULT '',
  shot_size TEXT,
  camera_move TEXT,
  duration_frames INTEGER NOT NULL DEFAULT 125 CHECK (duration_frames > 0),
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'review', 'approved', 'archived')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT shot_project_no_unique UNIQUE (project_id, shot_no)
) STRICT;
CREATE INDEX shot_project_idx ON shot (project_id);

CREATE TABLE quote (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'confirmed', 'expired', 'cancelled')),
  currency TEXT NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  total_amount INTEGER NOT NULL CHECK (total_amount >= 0),
  reserve_ceiling INTEGER NOT NULL CHECK (reserve_ceiling >= 0),
  reserved_amount INTEGER NOT NULL DEFAULT 0 CHECK (reserved_amount >= 0),
  digest TEXT NOT NULL,
  rate_version TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT quote_reserved_le_ceiling CHECK (reserved_amount <= reserve_ceiling),
  CONSTRAINT quote_ceiling_ge_total CHECK (reserve_ceiling >= total_amount),
  CONSTRAINT quote_id_project_unique UNIQUE (id, project_id)
) STRICT;
CREATE INDEX quote_project_idx ON quote (project_id);

CREATE TABLE quote_item (
  id TEXT NOT NULL PRIMARY KEY,
  quote_id TEXT NOT NULL REFERENCES quote (id) ON DELETE CASCADE,
  shot_id TEXT REFERENCES shot (id) ON DELETE CASCADE,
  skill_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  route TEXT NOT NULL,
  zone TEXT NOT NULL CHECK (zone IN ('internal', 'external')),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_amount INTEGER NOT NULL CHECK (unit_amount >= 0),
  amount INTEGER NOT NULL CHECK (amount >= 0),
  CONSTRAINT quote_item_amount_consistent CHECK (amount = quantity * unit_amount)
) STRICT;
CREATE INDEX quote_item_quote_idx ON quote_item (quote_id);
CREATE INDEX quote_item_shot_idx ON quote_item (shot_id);

CREATE TABLE budget_reservation (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  quote_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'settled', 'released', 'disputed')),
  -- Actual supplier charges may exceed the reservation and are recorded truthfully (overage alerts and pauses new paid work).
  settled_amount INTEGER CHECK (settled_amount IS NULL OR settled_amount >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT reservation_quote_same_project FOREIGN KEY (quote_id, project_id) REFERENCES quote (id, project_id) ON DELETE CASCADE,
  CONSTRAINT reservation_quote_unique UNIQUE (quote_id),
  CONSTRAINT reservation_idempotency_unique UNIQUE (project_id, idempotency_key),
  CONSTRAINT reservation_id_project_unique UNIQUE (id, project_id),
  CONSTRAINT reservation_settled_shape CHECK ((status = 'settled') = (settled_amount IS NOT NULL))
) STRICT;
CREATE INDEX budget_reservation_project_idx ON budget_reservation (project_id);
CREATE INDEX budget_reservation_quote_idx ON budget_reservation (quote_id);

CREATE TABLE ledger_entry (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE RESTRICT,
  reservation_id TEXT,
  quote_id TEXT,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('reserve', 'settle', 'release', 'refund', 'dispute', 'adjust')),
  amount INTEGER NOT NULL CHECK (amount <> 0),
  currency TEXT NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT ledger_reservation_same_project FOREIGN KEY (reservation_id, project_id) REFERENCES budget_reservation (id, project_id) ON DELETE RESTRICT,
  CONSTRAINT ledger_quote_same_project FOREIGN KEY (quote_id, project_id) REFERENCES quote (id, project_id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX ledger_entry_project_idx ON ledger_entry (project_id);
CREATE INDEX ledger_entry_reservation_idx ON ledger_entry (reservation_id);

CREATE TRIGGER ledger_entry_no_update
  BEFORE UPDATE ON ledger_entry
BEGIN
  SELECT RAISE(ABORT, 'append-only: UPDATE is not allowed on ledger_entry');
END;

CREATE TRIGGER ledger_entry_no_delete
  BEFORE DELETE ON ledger_entry
BEGIN
  SELECT RAISE(ABORT, 'append-only: DELETE is not allowed on ledger_entry');
END;

CREATE TRIGGER ledger_entry_no_replace
  BEFORE INSERT ON ledger_entry
  WHEN EXISTS (SELECT 1 FROM ledger_entry WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: ledger_entry rows cannot be replaced');
END;
