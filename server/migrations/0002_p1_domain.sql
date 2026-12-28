-- P1 business tables (PostgreSQL): project, shot, quote (+ quote_item), budget_reservation, append-only ledger_entry.
-- Amounts are integer minor units (points/cents); no floating point money.
-- Ledger sign convention: amount is the signed change to committed budget (held + spent).
-- Positive commits budget, negative frees it: reserve +R, release -X, settle +S (the hold is retired by a paired release -R), refund -X, dispute +X, adjust +/-X.

CREATE TABLE project (
  id text NOT NULL PRIMARY KEY,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  template text NOT NULL DEFAULT 'brand_film' CHECK (template IN ('comic_drama', 'live_drama', 'brand_film')),
  aspect text NOT NULL DEFAULT '16:9',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  budget_limit integer NOT NULL DEFAULT 0 CHECK (budget_limit >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE shot (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_no integer NOT NULL CHECK (shot_no > 0),
  title text NOT NULL CHECK (length(btrim(title)) > 0),
  description text NOT NULL DEFAULT '',
  shot_size text,
  camera_move text,
  duration_frames integer NOT NULL DEFAULT 125 CHECK (duration_frames > 0),
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'review', 'approved', 'archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shot_project_no_unique UNIQUE (project_id, shot_no)
);
CREATE INDEX shot_project_idx ON shot (project_id);

CREATE TABLE quote (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'confirmed', 'expired', 'cancelled')),
  currency text NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  total_amount integer NOT NULL CHECK (total_amount >= 0),
  reserve_ceiling integer NOT NULL CHECK (reserve_ceiling >= 0),
  reserved_amount integer NOT NULL DEFAULT 0 CHECK (reserved_amount >= 0),
  digest text NOT NULL,
  rate_version text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT quote_reserved_le_ceiling CHECK (reserved_amount <= reserve_ceiling),
  CONSTRAINT quote_ceiling_ge_total CHECK (reserve_ceiling >= total_amount),
  CONSTRAINT quote_id_project_unique UNIQUE (id, project_id)
);
CREATE INDEX quote_project_idx ON quote (project_id);

CREATE TABLE quote_item (
  id text NOT NULL PRIMARY KEY,
  quote_id text NOT NULL REFERENCES quote (id) ON DELETE CASCADE,
  shot_id text REFERENCES shot (id) ON DELETE CASCADE,
  skill_id text NOT NULL,
  operation text NOT NULL,
  route text NOT NULL,
  zone text NOT NULL CHECK (zone IN ('internal', 'external')),
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_amount integer NOT NULL CHECK (unit_amount >= 0),
  amount integer NOT NULL CHECK (amount >= 0),
  CONSTRAINT quote_item_amount_consistent CHECK (amount = quantity * unit_amount)
);
CREATE INDEX quote_item_quote_idx ON quote_item (quote_id);
CREATE INDEX quote_item_shot_idx ON quote_item (shot_id);

CREATE TABLE budget_reservation (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  quote_id text NOT NULL,
  idempotency_key text NOT NULL,
  amount integer NOT NULL CHECK (amount > 0),
  status text NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'settled', 'released', 'disputed')),
  -- Actual supplier charges may exceed the reservation and are recorded truthfully (overage alerts and pauses new paid work).
  settled_amount integer CHECK (settled_amount IS NULL OR settled_amount >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT reservation_quote_same_project FOREIGN KEY (quote_id, project_id) REFERENCES quote (id, project_id) ON DELETE CASCADE,
  CONSTRAINT reservation_quote_unique UNIQUE (quote_id),
  CONSTRAINT reservation_idempotency_unique UNIQUE (project_id, idempotency_key),
  CONSTRAINT reservation_id_project_unique UNIQUE (id, project_id),
  CONSTRAINT reservation_settled_shape CHECK ((status = 'settled') = (settled_amount IS NOT NULL))
);
CREATE INDEX budget_reservation_project_idx ON budget_reservation (project_id);
CREATE INDEX budget_reservation_quote_idx ON budget_reservation (quote_id);

CREATE TABLE ledger_entry (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE RESTRICT,
  reservation_id text,
  quote_id text,
  entry_type text NOT NULL CHECK (entry_type IN ('reserve', 'settle', 'release', 'refund', 'dispute', 'adjust')),
  amount integer NOT NULL CHECK (amount <> 0),
  currency text NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ledger_reservation_same_project FOREIGN KEY (reservation_id, project_id) REFERENCES budget_reservation (id, project_id) ON DELETE RESTRICT,
  CONSTRAINT ledger_quote_same_project FOREIGN KEY (quote_id, project_id) REFERENCES quote (id, project_id) ON DELETE RESTRICT
);
CREATE INDEX ledger_entry_project_idx ON ledger_entry (project_id);
CREATE INDEX ledger_entry_reservation_idx ON ledger_entry (reservation_id);

CREATE FUNCTION ledger_entry_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % is not allowed on ledger_entry', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_entry_no_update
  BEFORE UPDATE ON ledger_entry
  FOR EACH ROW EXECUTE FUNCTION ledger_entry_append_only();

CREATE TRIGGER ledger_entry_no_delete
  BEFORE DELETE ON ledger_entry
  FOR EACH ROW EXECUTE FUNCTION ledger_entry_append_only();

CREATE TRIGGER ledger_entry_no_truncate
  BEFORE TRUNCATE ON ledger_entry
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_entry_append_only();
