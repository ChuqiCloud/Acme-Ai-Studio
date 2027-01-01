-- Project novel / book library + acoustic voice profiles (SQLite mirror).
CREATE TABLE book_source (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  author TEXT NOT NULL DEFAULT '',
  file_name TEXT NOT NULL DEFAULT '',
  format TEXT NOT NULL CHECK (format IN ('txt', 'md', 'epub', 'docx', 'zip', 'paste')),
  encoding TEXT NOT NULL DEFAULT 'utf-8',
  total_chars INTEGER NOT NULL DEFAULT 0 CHECK (total_chars >= 0),
  chapter_count INTEGER NOT NULL DEFAULT 0 CHECK (chapter_count >= 0),
  volume_count INTEGER NOT NULL DEFAULT 0 CHECK (volume_count >= 0),
  sha256 TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'failed')),
  split_mode TEXT NOT NULL DEFAULT 'auto',
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX book_source_project_idx ON book_source (project_id, created_at DESC);
CREATE INDEX book_source_sha_idx ON book_source (project_id, sha256);

CREATE TABLE book_chapter (
  id TEXT NOT NULL PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES book_source (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  chapter_no INTEGER NOT NULL CHECK (chapter_no > 0),
  volume_no INTEGER NOT NULL DEFAULT 1 CHECK (volume_no >= 0),
  volume_title TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  char_count INTEGER NOT NULL DEFAULT 0 CHECK (char_count >= 0),
  content TEXT NOT NULL,
  start_char INTEGER NOT NULL DEFAULT 0,
  end_char INTEGER NOT NULL DEFAULT 0,
  fts_rowid INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT book_chapter_no_unique UNIQUE (book_id, chapter_no)
) STRICT;
CREATE INDEX book_chapter_project_idx ON book_chapter (project_id, book_id, chapter_no);
CREATE INDEX book_chapter_fts_rowid_idx ON book_chapter (book_id, fts_rowid);

-- FTS5 full-text index: content_bg stores Chinese bigrams (adjacent for exact multi-char phrase match),
-- content_uni stores unigrams + latin words (for single-char search and prefix search).
CREATE VIRTUAL TABLE book_chapter_fts USING fts5(
  content_bg,
  content_uni,
  chapter_id UNINDEXED,
  book_id UNINDEXED,
  tokenize = 'unicode61'
);

CREATE TABLE voice_profile (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  media_object_id TEXT NOT NULL REFERENCES media_object (id) ON DELETE CASCADE,
  source_label TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  profile_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(profile_json)),
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT voice_profile_media_unique UNIQUE (media_object_id)
) STRICT;
CREATE INDEX voice_profile_project_idx ON voice_profile (project_id, created_at DESC);
