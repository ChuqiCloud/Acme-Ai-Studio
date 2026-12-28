-- P1-02 identity: instance users, revocable sessions, project membership roles,
-- project event stream and private project files. Passwords and session tokens are stored hashed.

CREATE TABLE app_user (
  id text NOT NULL PRIMARY KEY,
  username text NOT NULL UNIQUE CHECK (length(btrim(username)) >= 3 AND username = lower(username)),
  display_name text NOT NULL CHECK (length(btrim(display_name)) > 0),
  password_hash text NOT NULL CHECK (length(password_hash) > 0),
  instance_role text NOT NULL DEFAULT 'member' CHECK (instance_role IN ('admin', 'member')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz,
  CONSTRAINT app_user_disabled_shape CHECK ((status = 'disabled') = (disabled_at IS NOT NULL))
);

CREATE TABLE auth_session (
  id text NOT NULL PRIMARY KEY,
  user_id text NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  csrf_token text NOT NULL CHECK (length(csrf_token) >= 16),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text,
  CONSTRAINT auth_session_expiry_after_creation CHECK (expires_at > created_at)
);
CREATE INDEX auth_session_user_idx ON auth_session (user_id);
CREATE INDEX auth_session_expires_idx ON auth_session (expires_at);

CREATE TABLE project_member (
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner', 'editor', 'reviewer')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX project_member_user_idx ON project_member (user_id);

CREATE TABLE project_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  type text NOT NULL CHECK (length(btrim(type)) > 0),
  actor_user_id text REFERENCES app_user (id) ON DELETE SET NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX project_event_project_idx ON project_event (project_id, id);

CREATE TABLE project_file (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  media_kind text NOT NULL CHECK (media_kind IN ('original', 'proxy')),
  content_type text NOT NULL CHECK (length(btrim(content_type)) > 0),
  content bytea NOT NULL,
  byte_size integer NOT NULL CHECK (byte_size >= 0),
  checksum text NOT NULL CHECK (length(checksum) = 64),
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_file_size_matches CHECK (byte_size = octet_length(content))
);
CREATE INDEX project_file_project_idx ON project_file (project_id);
