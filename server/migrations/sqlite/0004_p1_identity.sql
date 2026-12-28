-- P1-02 identity: instance users, revocable sessions, project membership roles,
-- project event stream and private project files. Passwords and session tokens are stored hashed.
-- Mirrors migrations/0004_p1_identity.sql; SQLite tables are STRICT.

CREATE TABLE app_user (
  id TEXT NOT NULL PRIMARY KEY,
  username TEXT NOT NULL UNIQUE CHECK (length(trim(username)) >= 3 AND username = lower(username)),
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
  password_hash TEXT NOT NULL CHECK (length(password_hash) > 0),
  instance_role TEXT NOT NULL DEFAULT 'member' CHECK (instance_role IN ('admin', 'member')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  disabled_at TEXT,
  CONSTRAINT app_user_disabled_shape CHECK ((status = 'disabled') = (disabled_at IS NOT NULL))
) STRICT;

CREATE TABLE auth_session (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  csrf_token TEXT NOT NULL CHECK (length(csrf_token) >= 16),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_reason TEXT,
  CONSTRAINT auth_session_expiry_after_creation CHECK (expires_at > created_at)
) STRICT;
CREATE INDEX auth_session_user_idx ON auth_session (user_id);
CREATE INDEX auth_session_expires_idx ON auth_session (expires_at);

CREATE TABLE project_member (
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'reviewer')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (project_id, user_id)
) STRICT;
CREATE INDEX project_member_user_idx ON project_member (user_id);

CREATE TABLE project_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (length(trim(type)) > 0),
  actor_user_id TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX project_event_project_idx ON project_event (project_id, id);

CREATE TABLE project_file (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  media_kind TEXT NOT NULL CHECK (media_kind IN ('original', 'proxy')),
  content_type TEXT NOT NULL CHECK (length(trim(content_type)) > 0),
  content BLOB NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  checksum TEXT NOT NULL CHECK (length(checksum) = 64),
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT project_file_size_matches CHECK (byte_size = length(content))
) STRICT;
CREATE INDEX project_file_project_idx ON project_file (project_id);
