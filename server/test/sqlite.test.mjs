import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { loadConfig, DEFAULT_SQLITE_PATH, DEFAULT_MEDIA_STORAGE_DIR } from '../dist/config.js';
import { defaultSqliteMigrationsDir } from '../dist/db/migrate.js';

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'acme-sqlite-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('sqlite: migrations apply once, are idempotent, and create skeleton tables', async () => {
  await withDir(async (dir) => {
    const db = createSqliteDatabase(join(dir, 'local.sqlite'));
    try {
      const first = await db.migrate();
      assert.deepEqual(first.applied, ['0001_init', '0002_p1_domain', '0003_p1_jobs', '0004_p1_identity', '0005_p1_content', '0006_p1_media', '0007_p1_channels', '0008_p1_egress', '0009_p1_skills', '0010_p2_conversations', '0011_p2_plan_schema', '0012_p2_shot_scope', '0013_p2_frozen_quote', '0014_p2_requote', '0015_p2_batch', '0016_p2_agent_safety', '0017_p3_asset_governance', '0018_p3_image_generation', '0019_p3_video_adapters', '0020_p3_vendor_contracts', '0021_p3_shot_adoption', '0022_p3_cut_timeline', '0023_p3_render_export', '0024_p3_review', '0025_p3_skill_execution', '0026_p3_shot_overrides', '0027_p3_playable_prompts', '0028_p3_continuity_repair', '0029_p4_device_pairing', '0030_p4_offline_review', '0031_preview_hardening', '0032_agent_full_assist', '0033_agent_branch_and_url', '0034_chat_attachments_and_project_workspace', '0035_generation_dismissal', '0036_project_creative_brief', '0037_book_library_and_voice', '0038_workspace_focus_and_memory', '0039_continuity_qc_and_review', '0040_nle_skill_studio_and_compare', '0041_agent_output_and_idle_timeout', '0042_context_compaction_and_model_limits']);
      assert.deepEqual(first.skipped, []);
      const second = await db.migrate();
      assert.deepEqual(second.applied, []);
      assert.deepEqual(second.skipped, ['0001_init', '0002_p1_domain', '0003_p1_jobs', '0004_p1_identity', '0005_p1_content', '0006_p1_media', '0007_p1_channels', '0008_p1_egress', '0009_p1_skills', '0010_p2_conversations', '0011_p2_plan_schema', '0012_p2_shot_scope', '0013_p2_frozen_quote', '0014_p2_requote', '0015_p2_batch', '0016_p2_agent_safety', '0017_p3_asset_governance', '0018_p3_image_generation', '0019_p3_video_adapters', '0020_p3_vendor_contracts', '0021_p3_shot_adoption', '0022_p3_cut_timeline', '0023_p3_render_export', '0024_p3_review', '0025_p3_skill_execution', '0026_p3_shot_overrides', '0027_p3_playable_prompts', '0028_p3_continuity_repair', '0029_p4_device_pairing', '0030_p4_offline_review', '0031_preview_hardening', '0032_agent_full_assist', '0033_agent_branch_and_url', '0034_chat_attachments_and_project_workspace', '0035_generation_dismissal', '0036_project_creative_brief', '0037_book_library_and_voice', '0038_workspace_focus_and_memory', '0039_continuity_qc_and_review', '0040_nle_skill_studio_and_compare', '0041_agent_output_and_idle_timeout', '0042_context_compaction_and_model_limits']);

      const tables = await db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
      const names = tables.rows.map((row) => row.name);
      assert.ok(names.includes('schema_migrations'));
      assert.ok(names.includes('outbox'));
      assert.ok(names.includes('job'));
      assert.ok(names.includes('job_attempt'));
      assert.ok(names.includes('app_user'));
      assert.ok(names.includes('auth_session'));
      assert.ok(names.includes('project_member'));
      assert.ok(names.includes('project_event'));
      assert.ok(names.includes('project_file'));
      for (const table of ['episode', 'scene', 'script_revision', 'script_paragraph', 'shot_revision', 'shot_source_span', 'shot_binding', 'asset', 'asset_revision', 'asset_revision_media', 'media_object', 'upload_session', 'upload_part', 'media_derivative', 'provider_channel', 'channel_key', 'channel_key_audit', 'rate_version', 'rate_version_item', 'route_capability', 'route_capability_trial_project', 'project_policy_revision', 'route_classification', 'skill_release', 'skill_grant', 'skill_pin', 'skill_audit', 'agent_planning_config', 'conversation', 'conversation_turn', 'conversation_message', 'conversation_event', 'conversation_plan', 'agent_tool_audit', 'agent_planning_config_audit', 'agent_action_request', 'project_creative_brief', 'agent_question_card', 'book_source', 'book_chapter', 'voice_profile', 'project_memory', 'continuity_check_run', 'continuity_finding', 'review_annotation_resolution', 'review_repair_request', 'review_annotation_reply']) {
        assert.ok(names.includes(table), 'missing P1-03 table ' + table);
      }
      const versions = await db.query('SELECT version FROM schema_migrations ORDER BY version');
      assert.deepEqual(versions.rows.map((row) => row.version), ['0001_init', '0002_p1_domain', '0003_p1_jobs', '0004_p1_identity', '0005_p1_content', '0006_p1_media', '0007_p1_channels', '0008_p1_egress', '0009_p1_skills', '0010_p2_conversations', '0011_p2_plan_schema', '0012_p2_shot_scope', '0013_p2_frozen_quote', '0014_p2_requote', '0015_p2_batch', '0016_p2_agent_safety', '0017_p3_asset_governance', '0018_p3_image_generation', '0019_p3_video_adapters', '0020_p3_vendor_contracts', '0021_p3_shot_adoption', '0022_p3_cut_timeline', '0023_p3_render_export', '0024_p3_review', '0025_p3_skill_execution', '0026_p3_shot_overrides', '0027_p3_playable_prompts', '0028_p3_continuity_repair', '0029_p4_device_pairing', '0030_p4_offline_review', '0031_preview_hardening', '0032_agent_full_assist', '0033_agent_branch_and_url', '0034_chat_attachments_and_project_workspace', '0035_generation_dismissal', '0036_project_creative_brief', '0037_book_library_and_voice', '0038_workspace_focus_and_memory', '0039_continuity_qc_and_review', '0040_nle_skill_studio_and_compare', '0041_agent_output_and_idle_timeout', '0042_context_compaction_and_model_limits']);
    } finally {
      await db.close();
    }
  });
});

test('sqlite: upgrade keeps existing data and a changed checksum aborts startup', async () => {
  await withDir(async (dir) => {
    const dbPath = join(dir, 'upgrade.sqlite');
    const migDir = join(dir, 'migrations');
    await mkdir(migDir, { recursive: true });
    await copyFile(join(defaultSqliteMigrationsDir(), '0001_init.sql'), join(migDir, '0001_init.sql'));
    await writeFile(join(migDir, '0002_extra.sql'), 'CREATE TABLE extra_probe (id INTEGER PRIMARY KEY);\n');

    const db = createSqliteDatabase(dbPath);
    try {
      const first = await db.migrate(migDir);
      assert.deepEqual(first.applied, ['0001_init', '0002_extra']);
      await db.query("INSERT INTO outbox (topic, payload) VALUES ('demo', '{\"n\":1}')");

      await writeFile(join(migDir, '0003_more.sql'), 'ALTER TABLE extra_probe ADD COLUMN label TEXT;\n');
      const upgrade = await db.migrate(migDir);
      assert.deepEqual(upgrade.applied, ['0003_more']);
      assert.deepEqual(upgrade.skipped, ['0001_init', '0002_extra']);
      const rows = await db.query('SELECT topic, payload FROM outbox');
      assert.deepEqual(rows.rows, [{ topic: 'demo', payload: '{"n":1}' }]);

      await writeFile(join(migDir, '0002_extra.sql'), 'CREATE TABLE extra_probe (id INTEGER PRIMARY KEY); -- tampered\n');
      await assert.rejects(() => db.migrate(migDir), /checksum changed/);
      const versions = await db.query('SELECT version FROM schema_migrations ORDER BY version');
      assert.deepEqual(versions.rows.map((row) => row.version), ['0001_init', '0002_extra', '0003_more']);
      // The outbox row must still hold plain string payload after reopen.
      await db.close();
      const again = createSqliteDatabase(dbPath);
      try {
        const persisted = await again.query('SELECT topic FROM outbox');
        assert.deepEqual(persisted.rows, [{ topic: 'demo' }]);
      } finally {
        await again.close();
      }
    } finally {
      // db may already be closed
      await db.close().catch(() => undefined);
    }
  });
});

test('sqlite: upgrading from 0005 to 0006 preserves existing files, media objects and uploads', async () => {
  await withDir(async (dir) => {
    const dbPath = join(dir, 'upgrade-media.sqlite');
    const migDir = join(dir, 'migrations');
    await mkdir(migDir, { recursive: true });
    const sourceDir = defaultSqliteMigrationsDir();
    for (const file of ['0001_init.sql', '0002_p1_domain.sql', '0003_p1_jobs.sql', '0004_p1_identity.sql', '0005_p1_content.sql']) {
      await copyFile(join(sourceDir, file), join(migDir, file));
    }
    const db = createSqliteDatabase(dbPath);
    try {
      const first = await db.migrate(migDir);
      assert.deepEqual(first.applied, ['0001_init', '0002_p1_domain', '0003_p1_jobs', '0004_p1_identity', '0005_p1_content']);
      const now = new Date().toISOString();
      await db.query("INSERT INTO app_user (id, username, display_name, password_hash) VALUES ('u1', 'admin', 'Admin', 'hash')");
      await db.query("INSERT INTO project (id, name, template, aspect, status, budget_limit, created_at, updated_at) VALUES ('p1', 'P', 'live_drama', '16:9', 'active', 0, ?, ?)", [now, now]);
      const bytes = Buffer.from([1, 2, 3]);
      const checksum = createHash('sha256').update(bytes).digest('hex');
      await db.query("INSERT INTO project_file (id, project_id, name, media_kind, content_type, content, byte_size, checksum, created_by, created_at) VALUES ('f1', 'p1', 'legacy.png', 'original', 'image/png', ?, 3, ?, 'u1', ?)", [bytes, checksum, now]);
      await db.query("INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, created_by, created_at) VALUES ('m1', 'p1', 'f1', 'original', 'image', 'image/png', 3, ?, 'u1', ?)", [checksum, now]);

      await copyFile(join(sourceDir, '0006_p1_media.sql'), join(migDir, '0006_p1_media.sql'));
      const upgrade = await db.migrate(migDir);
      assert.deepEqual(upgrade.applied, ['0006_p1_media']);

      // Rebuilding project_file must not cascade-delete existing media objects; inline bytes stay intact.
      const counts = await db.query('SELECT (SELECT COUNT(*) FROM project_file) AS files, (SELECT COUNT(*) FROM media_object) AS media');
      assert.deepEqual({ ...counts.rows[0] }, { files: 1, media: 1 });
      const file = await db.query('SELECT content, storage_key, byte_size FROM project_file WHERE id = ?', ['f1']);
      assert.equal(file.rows[0].content.byteLength, 3);
      assert.equal(file.rows[0].storage_key, null);
      assert.equal(Number(file.rows[0].byte_size), 3);
      // Foreign keys are enforced again after the migration and still cascade on project deletion.
      await assert.rejects(
        () => db.query("INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum) VALUES ('m2', 'p1', 'missing-file', 'original', 'image', 'image/png', 3, ?)", [checksum]),
        /foreign key/i,
      );
      await db.query('DELETE FROM project WHERE id = ?', ['p1']);
      const remaining = await db.query('SELECT (SELECT COUNT(*) FROM project_file) AS files, (SELECT COUNT(*) FROM media_object) AS media');
      assert.deepEqual({ ...remaining.rows[0] }, { files: 0, media: 0 });
    } finally {
      await db.close();
    }
  });
});


test('sqlite: the database file is created on disk and survives reopen', async () => {
  await withDir(async (dir) => {
    const dbPath = join(dir, 'nested', 'acme.sqlite');
    const db = createSqliteDatabase(dbPath);
    await db.migrate();
    await db.close();
    const reopened = createSqliteDatabase(dbPath);
    try {
      assert.equal(await reopened.ping(), 'ok');
      const row = await reopened.query('SELECT COUNT(*) AS n FROM schema_migrations');
      assert.equal(Number(row.rows[0].n), 42);
    } finally {
      await reopened.close();
    }
  });
});

test('config: postgres when DATABASE_URL is a pg url, sqlite by default or via sqlite: url / SQLITE_PATH', () => {
  assert.deepEqual(loadConfig({}).database, { kind: 'sqlite', path: DEFAULT_SQLITE_PATH });
  assert.deepEqual(loadConfig({ DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/db' }).database, { kind: 'postgres', url: 'postgres://u:p@127.0.0.1:5432/db' });
  assert.deepEqual(loadConfig({ DATABASE_URL: 'postgresql://u:p@host/db' }).database.kind, 'postgres');
  assert.deepEqual(loadConfig({ DATABASE_URL: 'sqlite:./dev.sqlite' }).database, { kind: 'sqlite', path: './dev.sqlite' });
  assert.deepEqual(loadConfig({ DATABASE_URL: 'sqlite://./dev.sqlite' }).database, { kind: 'sqlite', path: './dev.sqlite' });
  assert.deepEqual(loadConfig({ SQLITE_PATH: 'D:\\data\\acme.sqlite' }).database, { kind: 'sqlite', path: 'D:\\data\\acme.sqlite' });
  // Explicit pg URL wins over SQLITE_PATH.
  assert.equal(loadConfig({ DATABASE_URL: 'postgres://x', SQLITE_PATH: 'x.sqlite' }).database.kind, 'postgres');
  assert.equal(loadConfig({ DATABASE_URL: 'sqlite::memory:' }).database.kind, 'sqlite');
  // Media storage directory: default .studio/media, overridable with MEDIA_STORAGE_DIR.
  assert.equal(loadConfig({}).mediaStorageDir, DEFAULT_MEDIA_STORAGE_DIR);
  assert.equal(loadConfig({ MEDIA_STORAGE_DIR: '  D:\\media  ' }).mediaStorageDir, 'D:\\media');
  assert.equal(loadConfig({ MEDIA_STORAGE_DIR: '   ' }).mediaStorageDir, DEFAULT_MEDIA_STORAGE_DIR);
});
