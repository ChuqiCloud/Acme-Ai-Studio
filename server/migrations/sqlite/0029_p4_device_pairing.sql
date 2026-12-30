-- P4-03 mobile pairing: one-time device pairing codes (SQLite mirror). STRICT tables.

CREATE TABLE device_pairing (
  id TEXT NOT NULL PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE CHECK (length(code_hash) = 64),
  created_by TEXT NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'cancelled')),
  device_name TEXT NOT NULL DEFAULT '',
  device_platform TEXT CHECK (device_platform IS NULL OR device_platform IN ('ios', 'android', 'other')),
  session_id TEXT REFERENCES auth_session (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at TEXT NOT NULL,
  claimed_at TEXT,
  CONSTRAINT device_pairing_expiry_after_creation CHECK (expires_at > created_at),
  CONSTRAINT device_pairing_claimed_shape CHECK ((status = 'claimed') = (claimed_at IS NOT NULL))
) STRICT;
CREATE INDEX device_pairing_creator_idx ON device_pairing (created_by, created_at DESC);
CREATE INDEX device_pairing_expires_idx ON device_pairing (expires_at);
