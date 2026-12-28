-- P1-01 skeleton: minimal durable registry for migrations and the poisoning guard.
-- Domain tables (projects, shots, assets, plans, quotes, jobs, ledger) arrive in later P1 tasks.
CREATE TABLE IF NOT EXISTS schema_migrations (
  version text PRIMARY KEY,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- Transactional outbox placeholder so the first migration proves transactional DDL works.
CREATE TABLE IF NOT EXISTS outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  topic text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz
);
