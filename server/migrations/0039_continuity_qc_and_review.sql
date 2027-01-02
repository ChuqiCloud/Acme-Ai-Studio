-- 0039 continuity QC (视觉穿帮检查) & video-centric review collaboration (审片协作与导出前检查).
-- review_annotation / review_decision stay append-only: resolution state lives in side tables.
-- Notification kinds reuse the existing enum values (payload.kind / payload.eventType carries the detail)
-- so historical notification rows and triggers are untouched.

CREATE TABLE continuity_check_run (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  episode_id text REFERENCES episode (id) ON DELETE SET NULL,
  scope text NOT NULL CHECK (scope IN ('shot_pair', 'episode', 'timeline')),
  mode text NOT NULL DEFAULT 'auto' CHECK (mode IN ('auto', 'rule_only')),
  status text NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  anchor_shot_id text REFERENCES shot (id) ON DELETE SET NULL,
  cut_revision_id text REFERENCES cut_revision (id) ON DELETE SET NULL,
  cut_revision_no integer,
  model_id text,
  channel_id text,
  vision_used boolean NOT NULL DEFAULT false,
  checked_pairs integer NOT NULL DEFAULT 0 CHECK (checked_pairs >= 0),
  finding_count integer NOT NULL DEFAULT 0 CHECK (finding_count >= 0),
  high_count integer NOT NULL DEFAULT 0 CHECK (high_count >= 0),
  medium_count integer NOT NULL DEFAULT 0 CHECK (medium_count >= 0),
  tokens_in integer NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out integer NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  cost_minor integer NOT NULL DEFAULT 0 CHECK (cost_minor >= 0),
  error_code text,
  error_message text,
  summary_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  requested_by text REFERENCES app_user (id) ON DELETE SET NULL,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX continuity_check_run_project_idx ON continuity_check_run (project_id, created_at DESC, id DESC);

CREATE TABLE continuity_finding (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  run_id text NOT NULL REFERENCES continuity_check_run (id) ON DELETE CASCADE,
  category text NOT NULL CHECK (category IN ('wardrobe', 'hairstyle', 'scene_time', 'lighting', 'prop', 'voice', 'aspect', 'plot', 'character', 'other')),
  severity text NOT NULL CHECK (severity IN ('high', 'medium', 'low')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'story_intent', 'ignored', 'repairing', 'resolved')),
  scope text NOT NULL CHECK (scope IN ('shot_pair', 'timeline')),
  episode_id text REFERENCES episode (id) ON DELETE SET NULL,
  shot_a_id text REFERENCES shot (id) ON DELETE SET NULL,
  shot_a_no integer,
  shot_b_id text REFERENCES shot (id) ON DELETE SET NULL,
  shot_b_no integer,
  cut_revision_id text REFERENCES cut_revision (id) ON DELETE SET NULL,
  sequence_frame integer,
  timecode_seconds double precision,
  title text NOT NULL CHECK (length(btrim(title)) > 0 AND length(title) <= 200),
  detail text NOT NULL DEFAULT '',
  suggestion text NOT NULL DEFAULT '',
  script_justification text,
  source text NOT NULL DEFAULT 'ai' CHECK (source IN ('ai', 'rule')),
  evidence_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  action_note text NOT NULL DEFAULT '',
  action_by text REFERENCES app_user (id) ON DELETE SET NULL,
  action_at timestamptz,
  annotation_id text REFERENCES review_annotation (id) ON DELETE SET NULL,
  action_request_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX continuity_finding_project_idx ON continuity_finding (project_id, status, created_at DESC, id DESC);
CREATE INDEX continuity_finding_run_idx ON continuity_finding (run_id, severity ASC, created_at ASC);

CREATE TABLE review_annotation_resolution (
  annotation_id text NOT NULL PRIMARY KEY REFERENCES review_annotation (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'wont_fix')),
  note text NOT NULL DEFAULT '',
  updated_by text REFERENCES app_user (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX review_annotation_resolution_project_idx ON review_annotation_resolution (project_id, status);

CREATE TABLE review_repair_request (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id text NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  annotation_id text REFERENCES review_annotation (id) ON DELETE SET NULL,
  finding_id text REFERENCES continuity_finding (id) ON DELETE SET NULL,
  cut_revision_id text REFERENCES cut_revision (id) ON DELETE SET NULL,
  sequence_frame integer,
  body text NOT NULL CHECK (length(btrim(body)) > 0 AND length(body) <= 4000),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'quoted', 'dispatched', 'done', 'cancelled')),
  action_request_id text,
  conversation_id text REFERENCES conversation (id) ON DELETE SET NULL,
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX review_repair_request_project_idx ON review_repair_request (project_id, created_at DESC, id DESC);

CREATE TABLE review_annotation_reply (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  annotation_id text NOT NULL REFERENCES review_annotation (id) ON DELETE CASCADE,
  body text NOT NULL CHECK (length(btrim(body)) > 0 AND length(body) <= 2000),
  author_user_id text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX review_annotation_reply_ann_idx ON review_annotation_reply (annotation_id, created_at ASC);

ALTER TABLE review_annotation_reply ADD COLUMN IF NOT EXISTS client_reply_id VARCHAR(200);
CREATE UNIQUE INDEX IF NOT EXISTS uq_review_reply_client ON review_annotation_reply (project_id, client_reply_id) WHERE client_reply_id IS NOT NULL;
