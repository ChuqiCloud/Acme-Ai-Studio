-- P2-03: an authoritative, server-held shot scope for each conversation.
--
-- Read-only Agent tools never derive authorization from model output. The conversation's scope is
-- set by an authorized project member through the API and is re-read from the database on every
-- tool call, so a model that cites a shot id outside the scope is refused instead of silently
-- widening it. Both modes are explicit: 'project' means "every shot in the project", 'shots'
-- means exactly the listed ids. An empty filtered result is never treated as unrestricted.

ALTER TABLE conversation ADD COLUMN shot_scope_mode text NOT NULL DEFAULT 'project'
  CHECK (shot_scope_mode IN ('project', 'shots'));
ALTER TABLE conversation ADD COLUMN shot_scope_ids jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(shot_scope_ids) = 'array');
-- 'shots' with an empty id list is not forbidden here: the API rejects it, and the domain reads
-- such a row as "authorizes no shot", never as "all shots". Both drivers behave identically.
