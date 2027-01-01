-- Project novel / book library (原著小说库) with chapter splitting, FTS index & character mining,
-- plus acoustic voice profiles (声线画像) for character reference-voice binding.

CREATE TABLE book_source (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  title text NOT NULL,
  author text NOT NULL DEFAULT '',
  file_name text NOT NULL DEFAULT '',
  format text NOT NULL CHECK (format IN ('txt', 'md', 'epub', 'docx', 'zip', 'paste')),
  encoding text NOT NULL DEFAULT 'utf-8',
  total_chars integer NOT NULL DEFAULT 0 CHECK (total_chars >= 0),
  chapter_count integer NOT NULL DEFAULT 0 CHECK (chapter_count >= 0),
  volume_count integer NOT NULL DEFAULT 0 CHECK (volume_count >= 0),
  sha256 text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'failed')),
  split_mode text NOT NULL DEFAULT 'auto',
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX book_source_project_idx ON book_source (project_id, created_at DESC);
CREATE INDEX book_source_sha_idx ON book_source (project_id, sha256);

CREATE TABLE book_chapter (
  id text PRIMARY KEY,
  book_id text NOT NULL REFERENCES book_source (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  chapter_no integer NOT NULL CHECK (chapter_no > 0),
  volume_no integer NOT NULL DEFAULT 1 CHECK (volume_no >= 0),
  volume_title text NOT NULL DEFAULT '',
  title text NOT NULL,
  char_count integer NOT NULL DEFAULT 0 CHECK (char_count >= 0),
  content text NOT NULL,
  start_char integer NOT NULL DEFAULT 0,
  end_char integer NOT NULL DEFAULT 0,
  fts_rowid bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT book_chapter_no_unique UNIQUE (book_id, chapter_no)
);
CREATE INDEX book_chapter_project_idx ON book_chapter (project_id, book_id, chapter_no);
CREATE INDEX book_chapter_fts_rowid_idx ON book_chapter (book_id, fts_rowid);

CREATE TABLE voice_profile (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  media_object_id text NOT NULL REFERENCES media_object (id) ON DELETE CASCADE,
  source_label text NOT NULL DEFAULT '',
  duration_ms integer NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  profile_json text NOT NULL DEFAULT '{}',
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT voice_profile_media_unique UNIQUE (media_object_id)
);
CREATE INDEX voice_profile_project_idx ON voice_profile (project_id, created_at DESC);
