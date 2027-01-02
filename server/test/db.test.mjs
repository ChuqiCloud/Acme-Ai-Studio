import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, copyFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { runMigrations, loadMigrations, defaultMigrationsDir } from '../dist/db/migrate.js';

const url = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;

/** Each test runs in its own throwaway schema so shared CI databases never collide. */
async function withSchema(fn) {
  const schema = 'acme_test_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const admin = new pg.Pool({ connectionString: url });
  await admin.query('CREATE SCHEMA ' + schema);
  const pool = new pg.Pool({ connectionString: url, options: '-c search_path=' + schema });
  try {
    await fn(pool);
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
}

test('migrations apply once, are idempotent, and create the skeleton tables', { skip: !url }, async () => {
  await withSchema(async (pool) => {
    const first = await runMigrations(pool);
    assert.deepEqual(first.applied, ['0001_init', '0002_p1_domain', '0003_p1_jobs', '0004_p1_identity', '0005_p1_content', '0006_p1_media', '0007_p1_channels', '0008_p1_egress', '0009_p1_skills', '0010_p2_conversations', '0011_p2_plan_schema', '0012_p2_shot_scope', '0013_p2_frozen_quote', '0014_p2_requote', '0015_p2_batch', '0016_p2_agent_safety', '0017_p3_asset_governance', '0018_p3_image_generation', '0019_p3_video_adapters', '0020_p3_vendor_contracts', '0021_p3_shot_adoption', '0022_p3_cut_timeline', '0023_p3_render_export', '0024_p3_review', '0025_p3_skill_execution', '0026_p3_shot_overrides', '0027_p3_playable_prompts', '0028_p3_continuity_repair', '0029_p4_device_pairing', '0030_p4_offline_review', '0031_preview_hardening', '0032_agent_full_assist', '0033_agent_branch_and_url', '0034_chat_attachments_and_project_workspace', '0035_generation_dismissal', '0036_project_creative_brief', '0037_book_library_and_voice', '0038_workspace_focus_and_memory', '0039_continuity_qc_and_review', '0040_nle_skill_studio_and_compare', '0041_agent_output_and_idle_timeout', '0042_context_compaction_and_model_limits']);
    assert.deepEqual(first.skipped, []);
    const second = await runMigrations(pool);
    assert.deepEqual(second.applied, []);
    assert.deepEqual(second.skipped, ['0001_init', '0002_p1_domain', '0003_p1_jobs', '0004_p1_identity', '0005_p1_content', '0006_p1_media', '0007_p1_channels', '0008_p1_egress', '0009_p1_skills', '0010_p2_conversations', '0011_p2_plan_schema', '0012_p2_shot_scope', '0013_p2_frozen_quote', '0014_p2_requote', '0015_p2_batch', '0016_p2_agent_safety', '0017_p3_asset_governance', '0018_p3_image_generation', '0019_p3_video_adapters', '0020_p3_vendor_contracts', '0021_p3_shot_adoption', '0022_p3_cut_timeline', '0023_p3_render_export', '0024_p3_review', '0025_p3_skill_execution', '0026_p3_shot_overrides', '0027_p3_playable_prompts', '0028_p3_continuity_repair', '0029_p4_device_pairing', '0030_p4_offline_review', '0031_preview_hardening', '0032_agent_full_assist', '0033_agent_branch_and_url', '0034_chat_attachments_and_project_workspace', '0035_generation_dismissal', '0036_project_creative_brief', '0037_book_library_and_voice', '0038_workspace_focus_and_memory', '0039_continuity_qc_and_review', '0040_nle_skill_studio_and_compare', '0041_agent_output_and_idle_timeout', '0042_context_compaction_and_model_limits']);

    const tables = await pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY table_name",
    );
    const names = tables.rows.map((row) => row.table_name);
    assert.ok(names.includes('schema_migrations'));
    assert.ok(names.includes('outbox'));
    assert.ok(names.includes('job'));
    assert.ok(names.includes('job_attempt'));
    assert.ok(names.includes('app_user'));
    assert.ok(names.includes('auth_session'));
    assert.ok(names.includes('project_member'));
    assert.ok(names.includes('project_event'));
    assert.ok(names.includes('project_file'));
    for (const table of ['episode', 'scene', 'script_revision', 'script_paragraph', 'shot_revision', 'shot_source_span', 'shot_binding', 'asset', 'asset_revision', 'asset_revision_media', 'media_object', 'upload_session', 'upload_part', 'media_derivative', 'provider_channel', 'channel_key', 'channel_key_audit', 'rate_version', 'rate_version_item', 'route_capability', 'route_capability_trial_project', 'project_policy_revision', 'route_classification', 'skill_release', 'skill_grant', 'skill_pin', 'skill_audit', 'agent_planning_config', 'conversation', 'conversation_turn', 'conversation_message', 'conversation_event', 'conversation_plan', 'agent_tool_audit', 'agent_planning_config_audit', 'agent_action_request']) {
      assert.ok(names.includes(table), 'missing P1-03 table ' + table);
    }

    const applied = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
    assert.deepEqual(applied.rows.map((row) => row.version), ['0001_init', '0002_p1_domain', '0003_p1_jobs', '0004_p1_identity', '0005_p1_content', '0006_p1_media', '0007_p1_channels', '0008_p1_egress', '0009_p1_skills', '0010_p2_conversations', '0011_p2_plan_schema', '0012_p2_shot_scope', '0013_p2_frozen_quote', '0014_p2_requote', '0015_p2_batch', '0016_p2_agent_safety', '0017_p3_asset_governance', '0018_p3_image_generation', '0019_p3_video_adapters', '0020_p3_vendor_contracts', '0021_p3_shot_adoption', '0022_p3_cut_timeline', '0023_p3_render_export', '0024_p3_review', '0025_p3_skill_execution', '0026_p3_shot_overrides', '0027_p3_playable_prompts', '0028_p3_continuity_repair', '0029_p4_device_pairing', '0030_p4_offline_review', '0031_preview_hardening', '0032_agent_full_assist', '0033_agent_branch_and_url', '0034_chat_attachments_and_project_workspace', '0035_generation_dismissal', '0036_project_creative_brief', '0037_book_library_and_voice', '0038_workspace_focus_and_memory', '0039_continuity_qc_and_review', '0040_nle_skill_studio_and_compare', '0041_agent_output_and_idle_timeout', '0042_context_compaction_and_model_limits']);
  });
});

test('an upgrade keeps existing data and a changed checksum aborts startup', { skip: !url }, async () => {
  await withSchema(async (pool) => {
    const dir = await mkdtemp(join(tmpdir(), 'acme-migrations-'));
    try {
      await copyFile(join(defaultMigrationsDir(), '0001_init.sql'), join(dir, '0001_init.sql'));
      await writeFile(join(dir, '0002_extra.sql'), 'CREATE TABLE extra_probe (id int);\n');
      const first = await runMigrations(pool, dir);
      assert.deepEqual(first.applied, ['0001_init', '0002_extra']);
      await pool.query("INSERT INTO outbox (topic, payload) VALUES ('demo', '{\"n\":1}'::jsonb)");

      // Upgrading adds a new migration without touching existing rows.
      await writeFile(join(dir, '0003_more.sql'), 'ALTER TABLE extra_probe ADD COLUMN label text;\n');
      const upgrade = await runMigrations(pool, dir);
      assert.deepEqual(upgrade.applied, ['0003_more']);
      assert.deepEqual(upgrade.skipped, ['0001_init', '0002_extra']);
      const rows = await pool.query('SELECT topic FROM outbox');
      assert.deepEqual(rows.rows.map((row) => row.topic), ['demo']);

      // Tampering with an already applied migration must fail before any new migration runs.
      await writeFile(join(dir, '0002_extra.sql'), 'CREATE TABLE extra_probe (id int); -- tampered\n');
      await assert.rejects(() => runMigrations(pool, dir), /checksum changed/);
      const loaded = await loadMigrations(dir);
      assert.equal(loaded.length, 3);
      const versions = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
      assert.deepEqual(versions.rows.map((row) => row.version), ['0001_init', '0002_extra', '0003_more']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
