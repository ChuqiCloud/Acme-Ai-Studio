-- 0039 continuity QC (视觉穿帮检查) & video-centric review collaboration (审片协作与导出前检查) (SQLite mirror).
-- review_annotation / review_decision stay append-only: resolution state lives in side tables.

CREATE TABLE continuity_check_run (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  episode_id TEXT REFERENCES episode (id) ON DELETE SET NULL,
  scope TEXT NOT NULL CHECK (scope IN ('shot_pair', 'episode', 'timeline')),
  mode TEXT NOT NULL DEFAULT 'auto' CHECK (mode IN ('auto', 'rule_only')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  anchor_shot_id TEXT REFERENCES shot (id) ON DELETE SET NULL,
  cut_revision_id TEXT REFERENCES cut_revision (id) ON DELETE SET NULL,
  cut_revision_no INTEGER,
  model_id TEXT,
  channel_id TEXT,
  vision_used INTEGER NOT NULL DEFAULT 0 CHECK (vision_used IN (0, 1)),
  checked_pairs INTEGER NOT NULL DEFAULT 0 CHECK (checked_pairs >= 0),
  finding_count INTEGER NOT NULL DEFAULT 0 CHECK (finding_count >= 0),
  high_count INTEGER NOT NULL DEFAULT 0 CHECK (high_count >= 0),
  medium_count INTEGER NOT NULL DEFAULT 0 CHECK (medium_count >= 0),
  tokens_in INTEGER NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out INTEGER NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  cost_minor INTEGER NOT NULL DEFAULT 0 CHECK (cost_minor >= 0),
  error_code TEXT,
  error_message TEXT,
  summary_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(summary_json)),
  requested_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX continuity_check_run_project_idx ON continuity_check_run (project_id, created_at DESC, id DESC);

CREATE TABLE continuity_finding (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES continuity_check_run (id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('wardrobe', 'hairstyle', 'scene_time', 'lighting', 'prop', 'voice', 'aspect', 'plot', 'character', 'other')),
  severity TEXT NOT NULL CHECK (severity IN ('high', 'medium', 'low')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'story_intent', 'ignored', 'repairing', 'resolved')),
  scope TEXT NOT NULL CHECK (scope IN ('shot_pair', 'timeline')),
  episode_id TEXT REFERENCES episode (id) ON DELETE SET NULL,
  shot_a_id TEXT REFERENCES shot (id) ON DELETE SET NULL,
  shot_a_no INTEGER,
  shot_b_id TEXT REFERENCES shot (id) ON DELETE SET NULL,
  shot_b_no INTEGER,
  cut_revision_id TEXT REFERENCES cut_revision (id) ON DELETE SET NULL,
  sequence_frame INTEGER,
  timecode_seconds REAL,
  title TEXT NOT NULL CHECK (length(trim(title)) > 0 AND length(title) <= 200),
  detail TEXT NOT NULL DEFAULT '',
  suggestion TEXT NOT NULL DEFAULT '',
  script_justification TEXT,
  source TEXT NOT NULL DEFAULT 'ai' CHECK (source IN ('ai', 'rule')),
  evidence_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(evidence_json)),
  action_note TEXT NOT NULL DEFAULT '',
  action_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  action_at TEXT,
  annotation_id TEXT REFERENCES review_annotation (id) ON DELETE SET NULL,
  action_request_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX continuity_finding_project_idx ON continuity_finding (project_id, status, created_at DESC, id DESC);
CREATE INDEX continuity_finding_run_idx ON continuity_finding (run_id, severity ASC, created_at ASC);

CREATE TABLE review_annotation_resolution (
  annotation_id TEXT NOT NULL PRIMARY KEY REFERENCES review_annotation (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'wont_fix')),
  note TEXT NOT NULL DEFAULT '',
  updated_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX review_annotation_resolution_project_idx ON review_annotation_resolution (project_id, status);

CREATE TABLE review_repair_request (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id TEXT NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  annotation_id TEXT REFERENCES review_annotation (id) ON DELETE SET NULL,
  finding_id TEXT REFERENCES continuity_finding (id) ON DELETE SET NULL,
  cut_revision_id TEXT REFERENCES cut_revision (id) ON DELETE SET NULL,
  sequence_frame INTEGER,
  body TEXT NOT NULL CHECK (length(trim(body)) > 0 AND length(body) <= 4000),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'quoted', 'dispatched', 'done', 'cancelled')),
  action_request_id TEXT,
  conversation_id TEXT REFERENCES conversation (id) ON DELETE SET NULL,
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX review_repair_request_project_idx ON review_repair_request (project_id, created_at DESC, id DESC);

CREATE TABLE review_annotation_reply (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  annotation_id TEXT NOT NULL REFERENCES review_annotation (id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK (length(trim(body)) > 0 AND length(body) <= 2000),
  author_user_id TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX review_annotation_reply_ann_idx ON review_annotation_reply (annotation_id, created_at ASC);

ALTER TABLE review_annotation_reply ADD COLUMN client_reply_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_review_reply_client ON review_annotation_reply (project_id, client_reply_id) WHERE client_reply_id IS NOT NULL;
