-- P3-12 per-shot skill overrides (PostgreSQL).
-- A frozen quote keeps the per-shot overrides it was priced with next to its selection, so a
-- re-quote and a freshness re-check reproduce exactly the same graph. Each override is bound to
-- one shot and carries its reason; shots without an override keep the project defaults.

ALTER TABLE quote_selection ADD COLUMN shot_overrides jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(shot_overrides) = 'object');
