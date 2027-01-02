-- 0040: Multi-track NLE, multi-model compare runs, Skill studio & storyboard ordering (SQLite)

-- Multi-track timeline attachments for a cut revision (append-only base cut_clip remains untouched).
CREATE TABLE IF NOT EXISTS timeline_track_item (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  cut_revision_id text NOT NULL REFERENCES cut_revision (id) ON DELETE CASCADE,
  track_kind TEXT NOT NULL CHECK (track_kind IN ('video_overlay', 'voiceover', 'music', 'sfx')),
  track_index integer NOT NULL DEFAULT 1 CHECK (track_index >= 1 AND track_index <= 8),
  media_object_id text REFERENCES media_object (id) ON DELETE SET NULL,
  shot_id text REFERENCES shot (id) ON DELETE SET NULL,
  label text NOT NULL DEFAULT '',
  start_frame integer NOT NULL CHECK (start_frame >= 0),
  end_frame integer NOT NULL CHECK (end_frame > start_frame),
  source_start_frame integer NOT NULL DEFAULT 0 CHECK (source_start_frame >= 0),
  speed REAL NOT NULL DEFAULT 1.0 CHECK (speed >= 0.25 AND speed <= 4),
  volume REAL NOT NULL DEFAULT 1.0 CHECK (volume >= 0 AND volume <= 4),
  muted INTEGER NOT NULL DEFAULT 0,
  opacity REAL NOT NULL DEFAULT 1.0 CHECK (opacity >= 0 AND opacity <= 1),
  pos_x REAL NOT NULL DEFAULT 0 CHECK (pos_x >= -1 AND pos_x <= 1),
  pos_y REAL NOT NULL DEFAULT 0 CHECK (pos_y >= -1 AND pos_y <= 1),
  scale REAL NOT NULL DEFAULT 1.0 CHECK (scale >= 0.05 AND scale <= 4),
  width_pct REAL NOT NULL DEFAULT 0.35 CHECK (width_pct > 0 AND width_pct <= 1),
  fade_in_frames integer NOT NULL DEFAULT 0 CHECK (fade_in_frames >= 0),
  fade_out_frames integer NOT NULL DEFAULT 0 CHECK (fade_out_frames >= 0),
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS timeline_track_item_rev_idx ON timeline_track_item (cut_revision_id, track_kind, track_index, start_frame);

CREATE TABLE IF NOT EXISTS cut_clip_transform (
  clip_id TEXT NOT NULL REFERENCES cut_clip (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  volume REAL NOT NULL DEFAULT 1.0 CHECK (volume >= 0 AND volume <= 4),
  muted INTEGER NOT NULL DEFAULT 0 CHECK (muted IN (0, 1)),
  scale REAL NOT NULL DEFAULT 1.0 CHECK (scale >= 0.2 AND scale <= 4),
  pos_x REAL NOT NULL DEFAULT 0 CHECK (pos_x >= -1 AND pos_x <= 1),
  pos_y REAL NOT NULL DEFAULT 0 CHECK (pos_y >= -1 AND pos_y <= 1),
  fade_in_frames INTEGER NOT NULL DEFAULT 0 CHECK (fade_in_frames >= 0),
  fade_out_frames INTEGER NOT NULL DEFAULT 0 CHECK (fade_out_frames >= 0),
  speed REAL NOT NULL DEFAULT 1.0 CHECK (speed >= 0.25 AND speed <= 4),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (clip_id)
);

-- Per-revision master track mix settings (unified dialogue loudness, music bed volume, transitions)
CREATE TABLE IF NOT EXISTS cut_track_mix (
  cut_revision_id text NOT NULL REFERENCES cut_revision (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  normalize_dialogue INTEGER NOT NULL DEFAULT 0,
  music_volume REAL NOT NULL DEFAULT 0.35 CHECK (music_volume >= 0 AND music_volume <= 4),
  transition_kind text NOT NULL DEFAULT 'none' CHECK (transition_kind IN ('none', 'fade', 'dissolve')),
  transition_frames integer NOT NULL DEFAULT 8 CHECK (transition_frames >= 0 AND transition_frames <= 120),
  notes text NOT NULL DEFAULT '',
  updated_by text REFERENCES app_user (id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (cut_revision_id)
);

-- Storyboard display order & merge lineage (never mutates shot.shot_no identity)
CREATE TABLE IF NOT EXISTS shot_board_order (
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  episode_id text NOT NULL REFERENCES episode (id) ON DELETE CASCADE,
  shot_id text NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  board_order integer NOT NULL CHECK (board_order > 0),
  source_merged_ids TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (episode_id, shot_id)
);
CREATE INDEX IF NOT EXISTS shot_board_order_project_idx ON shot_board_order (project_id, board_order);

-- Multi-model comparison sessions (2-4 models generate side-by-side from one prompt)
CREATE TABLE IF NOT EXISTS model_compare_session (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'video')),
  prompt text NOT NULL,
  negative_prompt text NOT NULL DEFAULT '',
  reference_media_ids TEXT NOT NULL DEFAULT '[]',
  ratio text NOT NULL DEFAULT '',
  duration_seconds integer NOT NULL DEFAULT 5 CHECK (duration_seconds >= 1 AND duration_seconds <= 15),
  shot_id text REFERENCES shot (id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'quoted', 'running', 'completed', 'partial', 'failed', 'cancelled')),
  conversation_id text,
  quoted_minor integer NOT NULL DEFAULT 0 CHECK (quoted_minor >= 0),
  quote_json TEXT NOT NULL DEFAULT '{}',
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS model_compare_session_project_idx ON model_compare_session (project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS model_compare_slot (
  id text NOT NULL PRIMARY KEY,
  session_id text NOT NULL REFERENCES model_compare_session (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  slot_index integer NOT NULL CHECK (slot_index >= 1 AND slot_index <= 4),
  channel_id text NOT NULL,
  model_id text NOT NULL,
  model_version text NOT NULL DEFAULT '1',
  operation text NOT NULL,
  region text NOT NULL DEFAULT 'cn',
  label text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'submitted', 'ready', 'failed', 'cancelled')),
  action_request_id text,
  generation_id text,
  job_id text,
  candidate_id text,
  media_object_id text,
  file_id text,
  error_message text NOT NULL DEFAULT '',
  rating integer CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5)),
  note text NOT NULL DEFAULT '',
  adopted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT model_compare_slot_unique UNIQUE (session_id, slot_index)
);
CREATE INDEX IF NOT EXISTS model_compare_slot_session_idx ON model_compare_slot (session_id, slot_index);

-- Skill Studio: project-level enable/disable overrides for marketplace releases
CREATE TABLE IF NOT EXISTS skill_project_setting (
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  package_id text NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  category text NOT NULL DEFAULT 'other',
  updated_by text REFERENCES app_user (id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (project_id, package_id)
);

-- Skill Studio: saved visual DAG composition blueprints (nodes + edges + params)
CREATE TABLE IF NOT EXISTS skill_workflow_blueprint (
  id text NOT NULL PRIMARY KEY,
  project_id text REFERENCES project (id) ON DELETE CASCADE,
  name text NOT NULL,
  category text NOT NULL DEFAULT 'workflow',
  description text NOT NULL DEFAULT '',
  graph_json TEXT NOT NULL DEFAULT '{"nodes":[],"edges":[]}',
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS skill_workflow_blueprint_project_idx ON skill_workflow_blueprint (project_id, updated_at DESC);

-- Storyboard split/merge relations (independent of episode membership; shot identity never changes)
CREATE TABLE IF NOT EXISTS shot_board_relation (
  shot_id text NOT NULL PRIMARY KEY REFERENCES shot (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  split_from_shot_id text REFERENCES shot (id) ON DELETE SET NULL,
  merged_from_ids TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS shot_board_relation_project_idx ON shot_board_relation (project_id);

-- Image workspace references: first frame / last frame / reference / library
CREATE TABLE IF NOT EXISTS shot_image_ref (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id text REFERENCES shot (id) ON DELETE CASCADE,
  slot TEXT NOT NULL CHECK (slot IN ('first_frame', 'last_frame', 'reference', 'library')),
  media_object_id text NOT NULL REFERENCES media_object (id) ON DELETE CASCADE,
  file_id text REFERENCES project_file (id) ON DELETE SET NULL,
  label text NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS shot_image_ref_project_idx ON shot_image_ref (project_id, slot, created_at DESC);
CREATE INDEX IF NOT EXISTS shot_image_ref_shot_idx ON shot_image_ref (shot_id, slot);
