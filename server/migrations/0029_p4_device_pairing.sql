-- P4-03 mobile pairing: one-time device pairing codes. The short code is shown to the signed-in
-- user (web/desktop) and scanned or typed on the phone; only its sha256 digest is stored, the
-- code expires quickly and can be claimed exactly once. Claiming creates an ordinary revocable
-- auth_session bound to the same user, so pairing never widens permissions.

CREATE TABLE device_pairing (
  id text NOT NULL PRIMARY KEY,
  code_hash text NOT NULL UNIQUE CHECK (length(code_hash) = 64),
  created_by text NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'cancelled')),
  device_name text NOT NULL DEFAULT '',
  device_platform text CHECK (device_platform IS NULL OR device_platform IN ('ios', 'android', 'other')),
  session_id text REFERENCES auth_session (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  claimed_at timestamptz,
  CONSTRAINT device_pairing_expiry_after_creation CHECK (expires_at > created_at),
  CONSTRAINT device_pairing_claimed_shape CHECK ((status = 'claimed') = (claimed_at IS NOT NULL))
);
CREATE INDEX device_pairing_creator_idx ON device_pairing (created_by, created_at DESC);
CREATE INDEX device_pairing_expires_idx ON device_pairing (expires_at);
