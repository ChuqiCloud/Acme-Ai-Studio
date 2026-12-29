-- P3-12b playable prompts (PostgreSQL).
-- A frozen quote node records the resolved prompt and its sha256, so a confirmed batch submits
-- exactly the prompt that was priced and a later edit to a shot or asset changes the plan digest.
-- Old rows stay NULL: they were quoted before prompts were frozen.

ALTER TABLE quote_node ADD COLUMN prompt text;
ALTER TABLE quote_node ADD COLUMN prompt_hash text;
ALTER TABLE quote_node ADD CONSTRAINT quote_node_prompt_shape CHECK (
  (prompt IS NULL AND prompt_hash IS NULL)
  OR (prompt IS NOT NULL AND prompt_hash IS NOT NULL AND length(prompt_hash) = 64)
);
