import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { runMigrations } from '../dist/db/migrate.js';

/**
 * Shared contract for the P1 business tables. The same assertions run against SQLite (local)
 * and PostgreSQL (CI), proving both dialects enforce the same domain rules.
 *
 * Ledger sign convention: amount is the signed change to committed budget (held + spent).
 * reserve +R, release -X, settle +S (the hold is retired by a paired release -R), refund -X,
 * dispute +X, adjust +/-X.
 */
async function runContract(label, ctx) {
  const dialect = ctx.dialect;
  const ph = (n) => (dialect === 'sqlite' ? '?' : '$' + n);
  const exec = (sql, params = []) => ctx.query(sql, params);
  const expectReject = async (sql, params, pattern) => {
    await assert.rejects(() => exec(sql, params), pattern, label + ': expected rejection for ' + sql.slice(0, 100));
  };

  const first = await ctx.migrate();
  assert.deepEqual(first, ['0001_init', '0002_p1_domain', '0003_p1_jobs', '0004_p1_identity', '0005_p1_content', '0006_p1_media', '0007_p1_channels', '0008_p1_egress', '0009_p1_skills', '0010_p2_conversations', '0011_p2_plan_schema', '0012_p2_shot_scope', '0013_p2_frozen_quote', '0014_p2_requote', '0015_p2_batch', '0016_p2_agent_safety', '0017_p3_asset_governance', '0018_p3_image_generation', '0019_p3_video_adapters', '0020_p3_vendor_contracts', '0021_p3_shot_adoption', '0022_p3_cut_timeline', '0023_p3_render_export', '0024_p3_review', '0025_p3_skill_execution', '0026_p3_shot_overrides', '0027_p3_playable_prompts', '0028_p3_continuity_repair', '0029_p4_device_pairing', '0030_p4_offline_review', '0031_preview_hardening', '0032_agent_full_assist', '0033_agent_branch_and_url', '0034_chat_attachments_and_project_workspace', '0035_generation_dismissal', '0036_project_creative_brief', '0037_book_library_and_voice', '0038_workspace_focus_and_memory', '0039_continuity_qc_and_review', '0040_nle_skill_studio_and_compare', '0041_agent_output_and_idle_timeout', '0042_context_compaction_and_model_limits'], label + ': first migration run');
  const second = await ctx.migrate();
  assert.deepEqual(second, [], label + ': migrations are idempotent');

  const names = await ctx.tables();
  for (const table of ['project', 'shot', 'quote', 'quote_item', 'budget_reservation', 'ledger_entry', 'app_user', 'auth_session', 'project_member', 'project_event', 'project_file', 'episode', 'scene', 'script_revision', 'script_paragraph', 'shot_revision', 'shot_source_span', 'shot_binding', 'asset', 'asset_revision', 'asset_revision_media', 'media_object', 'upload_session', 'upload_part', 'media_derivative', 'provider_channel', 'channel_key', 'channel_key_audit', 'rate_version', 'rate_version_item', 'route_capability', 'route_capability_trial_project', 'schema_migrations', 'project_policy_revision', 'route_classification', 'skill_release', 'skill_grant', 'skill_pin', 'skill_audit', 'agent_planning_config', 'conversation', 'conversation_turn', 'conversation_message', 'conversation_event', 'conversation_plan', 'agent_tool_audit', 'agent_planning_config_audit', 'plan_locked_span', 'plan_locked_fact', 'agent_draft_attempt', 'asset_revision_license', 'asset_finalization', 'image_generation', 'image_candidate', 'job_charge', 'contract_run', 'shot_generation', 'shot_adoption', 'cut_revision', 'cut_clip', 'cut_cue', 'render_snapshot', 'render_output', 'render_report', 'review_assignment', 'review_annotation', 'review_decision', 'notification', 'notification_read', 'batch_node_job', 'artifact_lineage', 'skill_preset_revision', 'device_pairing', 'quote_node_pricing', 'job_pricing_freeze', 'job_cost_booking', 'cut_clip_media', 'agent_action_request', 'generation_dismissal', 'model_metadata_cache', 'conversation_context_compaction']) {
    assert.ok(names.includes(table), label + ': missing table ' + table + ' in ' + names.join(','));
  }

  // Seed two projects; shot_no is unique per project, not globally. Quote totals match their items.
  await exec("INSERT INTO project (id, name, template, aspect, budget_limit) VALUES ('p1', '暮色信号', 'live_drama', '16:9', 100)");
  await exec("INSERT INTO project (id, name) VALUES ('p2', '第二个项目')");
  await exec("INSERT INTO shot (id, project_id, shot_no, title, shot_size, camera_move, duration_frames) VALUES ('s1', 'p1', 1, '雾中海岬', '远景', '缓慢横移', 125)");
  await exec("INSERT INTO shot (id, project_id, shot_no, title) VALUES ('s2', 'p1', 2, '穿过松林')");
  await exec("INSERT INTO shot (id, project_id, shot_no, title) VALUES ('s3', 'p2', 1, '别的项目第一镜')");
  await exec("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute) VALUES ('ch-int', '内网渠道', 'internal_http', 'internal://vllm.local:8000', 'cn', 'internal', 2, 30)");
  await exec("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute) VALUES ('ch-ext', '外网渠道', 'xai_video', 'https://api.x.ai/v1', 'us', 'external', 2, 30)");
  await exec("INSERT INTO route_classification (id, route_id, channel_id, region, zone) VALUES ('rc-img', 'img-route', 'ch-int', 'cn', 'internal')");
  await exec("INSERT INTO route_classification (id, route_id, channel_id, region, zone) VALUES ('rc-vid', 'vid-route', 'ch-ext', 'us', 'external')");
  await exec("INSERT INTO quote (id, project_id, status, total_amount, reserve_ceiling, digest, rate_version, expires_at) VALUES ('q1', 'p1', 'open', 46, 50, 'digest-q1', 'rates-v1', '2099-01-01T00:00:00.000Z')");
  await exec("INSERT INTO quote (id, project_id, total_amount, reserve_ceiling, digest, rate_version, expires_at) VALUES ('q2', 'p2', 20, 20, 'digest-q2', 'rates-v1', '2099-01-01T00:00:00.000Z')");
  await exec("INSERT INTO quote_item (id, quote_id, shot_id, skill_id, operation, route, zone, route_classification_id, quantity, unit_amount, amount) VALUES ('qi1', 'q1', 's1', 'character', 'image.reference', 'img-route', 'internal', 'rc-img', 8, 2, 16)");
  await exec("INSERT INTO quote_item (id, quote_id, shot_id, skill_id, operation, route, zone, route_classification_id, quantity, unit_amount, amount) VALUES ('qi2', 'q1', 's2', 'motion', 'video.firstFrame', 'vid-route', 'external', 'rc-vid', 10, 3, 30)");

  // Defaults apply; values round-trip.
  const project = await exec("SELECT name, template, aspect, status, budget_limit FROM project WHERE id = 'p1'");
  assert.equal(project.rows.length, 1);
  assert.equal(project.rows[0].name, '暮色信号');
  assert.equal(project.rows[0].status, 'active');
  const defaults = await exec("SELECT template, aspect, status, budget_limit FROM project WHERE id = 'p2'");
  assert.deepEqual({ ...defaults.rows[0] }, { template: 'brand_film', aspect: '16:9', status: 'active', budget_limit: 0 });
  const quoteDefaults = await exec("SELECT status, currency, reserved_amount FROM quote WHERE id = 'q2'");
  assert.deepEqual({ ...quoteDefaults.rows[0] }, { status: 'open', currency: 'CNY', reserved_amount: 0 });
  const shot = await exec("SELECT duration_frames, status FROM shot WHERE id = 's2'");
  assert.equal(Number(shot.rows[0].duration_frames), 125);
  assert.equal(shot.rows[0].status, 'planned');
  const perProject = await exec('SELECT COUNT(*) AS n FROM shot WHERE shot_no = 1');
  assert.equal(Number(perProject.rows[0].n), 2, label + ': shot_no 1 exists per project');

  // CHECK constraints.
  await expectReject("INSERT INTO project (id, name) VALUES ('bad1', '   ')", [], /check/i);
  await expectReject("INSERT INTO project (id, name, budget_limit) VALUES ('bad2', 'x', -1)", [], /check/i);
  await expectReject("INSERT INTO project (id, name, template) VALUES ('bad3', 'x', 'nope')", [], /check/i);
  await expectReject("INSERT INTO project (id, name, status) VALUES ('bad3b', 'x', 'paused')", [], /check/i);
  await expectReject("INSERT INTO shot (id, project_id, shot_no, title) VALUES ('bad4', 'p1', 0, '零镜')", [], /check/i);
  await expectReject("INSERT INTO shot (id, project_id, shot_no, title) VALUES ('bad4b', 'p1', 9, '   ')", [], /check/i);
  await expectReject("INSERT INTO shot (id, project_id, shot_no, title, duration_frames) VALUES ('bad4c', 'p1', 9, 'x', 0)", [], /check/i);
  await expectReject("INSERT INTO shot (id, project_id, shot_no, title, status) VALUES ('bad5', 'p1', 9, 'x', 'done')", [], /check/i);
  await expectReject("INSERT INTO quote (id, project_id, total_amount, reserve_ceiling, digest, rate_version, expires_at) VALUES ('bad6a', 'p1', 10, 9, 'd', 'r', '2099-01-01T00:00:00.000Z')", [], /check/i);
  await expectReject("INSERT INTO quote (id, project_id, total_amount, reserve_ceiling, reserved_amount, digest, rate_version, expires_at) VALUES ('bad6b', 'p1', 10, 10, 11, 'd', 'r', '2099-01-01T00:00:00.000Z')", [], /check/i);
  await expectReject("INSERT INTO quote (id, project_id, currency, total_amount, reserve_ceiling, digest, rate_version, expires_at) VALUES ('bad6c', 'p1', 'CN', 10, 10, 'd', 'r', '2099-01-01T00:00:00.000Z')", [], /check/i);
  await expectReject("INSERT INTO quote (id, project_id, status, total_amount, reserve_ceiling, digest, rate_version, expires_at) VALUES ('bad6d', 'p1', 'void', 10, 10, 'd', 'r', '2099-01-01T00:00:00.000Z')", [], /check/i);
  await expectReject("INSERT INTO quote_item (id, quote_id, skill_id, operation, route, zone, route_classification_id, quantity, unit_amount, amount) VALUES ('bad7', 'q1', 'x', 'op', 'r', 'external', 'rc-vid', 2, 3, 5)", [], /check/i);
  await expectReject("INSERT INTO quote_item (id, quote_id, skill_id, operation, route, zone, route_classification_id, quantity, unit_amount, amount) VALUES ('bad8', 'q1', 'x', 'op', 'r', 'moon', 'rc-img', 1, 1, 1)", [], /check/i);
  await expectReject("INSERT INTO quote_item (id, quote_id, skill_id, operation, route, zone, route_classification_id, quantity, unit_amount, amount) VALUES ('bad8b', 'q1', 'x', 'op', 'r', 'internal', 'rc-img', 0, 1, 0)", [], /check/i);
  // P1-06: a quote item must reference a classification whose zone matches the item's claimed zone.
  await expectReject("INSERT INTO quote_item (id, quote_id, skill_id, operation, route, zone, quantity, unit_amount, amount) VALUES ('bad8c', 'q1', 'x', 'op', 'r', 'internal', 1, 1, 1)", [], /route/i);
  await expectReject("INSERT INTO quote_item (id, quote_id, skill_id, operation, route, zone, route_classification_id, quantity, unit_amount, amount) VALUES ('bad8d', 'q1', 'x', 'op', 'r', 'internal', 'rc-vid', 1, 1, 1)", [], /route/i);
  await expectReject("INSERT INTO budget_reservation (id, project_id, quote_id, idempotency_key, amount) VALUES ('bad9', 'p1', 'q1', 'k-bad', 0)", [], /check/i);
  await expectReject("INSERT INTO budget_reservation (id, project_id, quote_id, idempotency_key, amount, status, settled_amount) VALUES ('bad10', 'p1', 'q1', 'k-bad2', 5, 'held', 3)", [], /check/i);
  await expectReject("INSERT INTO budget_reservation (id, project_id, quote_id, idempotency_key, amount, status) VALUES ('bad10b', 'p1', 'q1', 'k-bad3', 5, 'settled')", [], /check/i);
  await expectReject("INSERT INTO budget_reservation (id, project_id, quote_id, idempotency_key, amount, status, settled_amount) VALUES ('bad10c', 'p1', 'q1', 'k-bad4', 5, 'settled', -1)", [], /check/i);
  await expectReject("INSERT INTO budget_reservation (id, project_id, quote_id, idempotency_key, amount, status) VALUES ('bad10d', 'p1', 'q1', 'k-bad5', 5, 'frozen')", [], /check/i);
  await expectReject("INSERT INTO ledger_entry (id, project_id, entry_type, amount) VALUES ('bad11', 'p1', 'reserve', 0)", [], /check/i);
  await expectReject("INSERT INTO ledger_entry (id, project_id, entry_type, amount) VALUES ('bad12', 'p1', 'magic', 1)", [], /check/i);
  await expectReject("INSERT INTO ledger_entry (id, project_id, entry_type, amount, currency) VALUES ('bad12b', 'p1', 'reserve', 1, 'RMBX')", [], /check/i);

  // Money stays integral on both dialects: SQLite uses STRICT tables, PostgreSQL integer columns.
  await expectReject(`INSERT INTO project (id, name, budget_limit) VALUES (${ph(1)}, ${ph(2)}, ${ph(3)})`, ['frac', 'x', 1.5], /integer/i);
  await expectReject(`INSERT INTO ledger_entry (id, project_id, entry_type, amount) VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)})`, ['frac-ledger', 'p1', 'reserve', 1.5], /integer/i);
  await expectReject("INSERT INTO project (id, name) VALUES (NULL, '无主项目')", [], /not null|constraint/i);

  // FOREIGN KEY constraints, including cross-project consistency.
  await expectReject("INSERT INTO shot (id, project_id, shot_no, title) VALUES ('s-bad', 'missing-project', 1, '孤立镜头')", [], /foreign key/i);
  await expectReject("INSERT INTO quote_item (id, quote_id, skill_id, operation, route, zone, route_classification_id, quantity, unit_amount, amount) VALUES ('qi-bad', 'missing-quote', 'x', 'op', 'r', 'internal', 'rc-img', 1, 1, 1)", [], /foreign key/i);
  await expectReject("INSERT INTO quote_item (id, quote_id, shot_id, skill_id, operation, route, zone, route_classification_id, quantity, unit_amount, amount) VALUES ('qi-bad2', 'q1', 'missing-shot', 'x', 'op', 'r', 'internal', 'rc-img', 1, 1, 1)", [], /foreign key/i);
  await expectReject("INSERT INTO budget_reservation (id, project_id, quote_id, idempotency_key, amount) VALUES ('r-cross', 'p1', 'q2', 'cross-project', 5)", [], /foreign key/i);
  await expectReject("INSERT INTO ledger_entry (id, project_id, quote_id, entry_type, amount) VALUES ('l-cross-q', 'p1', 'q2', 'reserve', 5)", [], /foreign key/i);
  await expectReject("INSERT INTO ledger_entry (id, project_id, reservation_id, entry_type, amount) VALUES ('l-missing-r', 'p1', 'missing-res', 'reserve', 5)", [], /foreign key/i);
  await expectReject("INSERT INTO ledger_entry (id, project_id, entry_type, amount) VALUES ('l-missing-p', 'missing-project', 'reserve', 5)", [], /foreign key/i);

  // UNIQUE constraints. Idempotency keys are scoped per project; a quote is consumed at most once.
  await expectReject("INSERT INTO shot (id, project_id, shot_no, title) VALUES ('dup-shot', 'p1', 1, '重复镜号')", [], /unique|duplicate/i);
  await expectReject("INSERT INTO project (id, name) VALUES ('p1', '重复项目')", [], /unique|duplicate/i);
  await exec("INSERT INTO budget_reservation (id, project_id, quote_id, idempotency_key, amount) VALUES ('r1', 'p1', 'q1', 'confirm-q1', 50)");
  await expectReject("INSERT INTO budget_reservation (id, project_id, quote_id, idempotency_key, amount) VALUES ('r3', 'p1', 'q1', 'confirm-q1', 10)", [], /unique|duplicate/i);
  await expectReject("INSERT INTO budget_reservation (id, project_id, quote_id, idempotency_key, amount) VALUES ('r4', 'p1', 'q1', 'another-key', 10)", [], /unique|duplicate/i);
  await exec("INSERT INTO budget_reservation (id, project_id, quote_id, idempotency_key, amount) VALUES ('r2', 'p2', 'q2', 'confirm-q1', 10)");
  await expectReject("INSERT INTO ledger_entry (id, project_id, reservation_id, entry_type, amount) VALUES ('l-cross-r', 'p1', 'r2', 'reserve', 5)", [], /foreign key/i);

  // Budget / ledger flow: quote confirmation reserves the ceiling; settlement retires the hold and books actuals.
  await exec("UPDATE quote SET reserved_amount = 50, status = 'confirmed' WHERE id = 'q1'");
  await expectReject("UPDATE quote SET reserved_amount = 51 WHERE id = 'q1'", [], /check/i);
  await exec("INSERT INTO ledger_entry (id, project_id, reservation_id, quote_id, entry_type, amount, note) VALUES ('l1', 'p1', 'r1', 'q1', 'reserve', 50, '确认整批，按最高预留 50 占用')");
  await exec("INSERT INTO ledger_entry (id, project_id, reservation_id, quote_id, entry_type, amount, note) VALUES ('l2', 'p1', 'r1', 'q1', 'release', -50, '结算时消除原预留')");
  await exec("INSERT INTO ledger_entry (id, project_id, reservation_id, quote_id, entry_type, amount, note) VALUES ('l3', 'p1', 'r1', 'q1', 'settle', 39, '按实际账单结算')");
  await exec("INSERT INTO ledger_entry (id, project_id, reservation_id, quote_id, entry_type, amount, note) VALUES ('l4', 'p1', 'r1', 'q1', 'refund', -4, '供应商退款')");
  await exec("INSERT INTO ledger_entry (id, project_id, reservation_id, quote_id, entry_type, amount, note) VALUES ('l5', 'p1', 'r1', 'q1', 'dispute', 2, '待核风险金额')");
  await exec("INSERT INTO ledger_entry (id, project_id, reservation_id, quote_id, entry_type, amount, note) VALUES ('l6', 'p1', 'r1', 'q1', 'adjust', 1, '对账差额调整')");
  const total = await exec("SELECT COUNT(*) AS n, SUM(amount) AS total FROM ledger_entry WHERE project_id = 'p1'");
  assert.equal(Number(total.rows[0].n), 6);
  assert.equal(Number(total.rows[0].total), 38, label + ': ledger sum equals committed budget');
  const items = await exec("SELECT COUNT(*) AS n, SUM(amount) AS total FROM quote_item WHERE quote_id = 'q1'");
  assert.equal(Number(items.rows[0].n), 2);
  assert.equal(Number(items.rows[0].total), 46);
  const quoteTotal = await exec("SELECT total_amount FROM quote WHERE id = 'q1'");
  assert.equal(Number(quoteTotal.rows[0].total_amount), 46);

  // Append-only ledger: UPDATE, DELETE and replacement paths are rejected and the row is unchanged.
  await expectReject("UPDATE ledger_entry SET amount = 1 WHERE id = 'l1'", [], /append-only/i);
  await expectReject("DELETE FROM ledger_entry WHERE id = 'l1'", [], /append-only/i);
  const still = await exec("SELECT amount FROM ledger_entry WHERE id = 'l1'");
  assert.equal(still.rows.length, 1);
  assert.equal(Number(still.rows[0].amount), 50);
  if (dialect === 'sqlite') {
    await expectReject("INSERT OR REPLACE INTO ledger_entry (id, project_id, entry_type, amount) VALUES ('l1', 'p1', 'reserve', 1)", [], /append-only/i);
  } else {
    await expectReject("INSERT INTO ledger_entry (id, project_id, entry_type, amount) VALUES ('l1', 'p1', 'reserve', 1) ON CONFLICT (id) DO UPDATE SET amount = 1", [], /append-only/i);
    await expectReject('TRUNCATE ledger_entry', [], /append-only/i);
  }
  const stillAfter = await exec("SELECT amount FROM ledger_entry WHERE id = 'l1'");
  assert.equal(Number(stillAfter.rows[0].amount), 50, label + ': ledger row survives replacement attempts');

  // Reservations are mutable: settle with actual amount, allow truthful overage, keep shape consistent.
  await exec("UPDATE budget_reservation SET status = 'settled', settled_amount = 39 WHERE id = 'r1'");
  const settled = await exec("SELECT status, settled_amount FROM budget_reservation WHERE id = 'r1'");
  assert.equal(settled.rows[0].status, 'settled');
  assert.equal(Number(settled.rows[0].settled_amount), 39);
  await expectReject("UPDATE budget_reservation SET settled_amount = -1 WHERE id = 'r1'", [], /check/i);
  await expectReject("UPDATE budget_reservation SET settled_amount = NULL WHERE id = 'r1'", [], /check/i);
  await expectReject("UPDATE budget_reservation SET status = 'held' WHERE id = 'r1'", [], /check/i);
  await exec("UPDATE budget_reservation SET status = 'settled', settled_amount = 12 WHERE id = 'r2'");
  const overage = await exec("SELECT status, settled_amount, amount FROM budget_reservation WHERE id = 'r2'");
  assert.equal(overage.rows[0].status, 'settled');
  assert.equal(Number(overage.rows[0].settled_amount), 12);
  assert.equal(Number(overage.rows[0].amount), 10);

  // P3-03 asset governance: licence and finalization rows are append-only and scoped to one revision.
  await exec("INSERT INTO asset (id, project_id, kind, name) VALUES ('a-gov', 'p2', 'character', '造型')");
  await exec("INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label) VALUES ('ar-gov-1', 'a-gov', 'p2', 1, '常服')");
  await exec("INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label) VALUES ('ar-gov-2', 'a-gov', 'p2', 2, '雨衣')");
  await exec("INSERT INTO asset_revision_license (id, project_id, asset_id, asset_revision_id, sequence, scope, status) VALUES ('lic-1', 'p2', 'a-gov', 'ar-gov-1', 1, 'internal_only', 'active')");
  await expectReject("INSERT INTO asset_revision_license (id, project_id, asset_id, asset_revision_id, sequence, scope, status) VALUES ('lic-dup', 'p2', 'a-gov', 'ar-gov-1', 1, 'external_allowed', 'active')", [], /unique|duplicate|append-only/i);
  await expectReject("INSERT INTO asset_revision_license (id, project_id, asset_id, asset_revision_id, sequence, scope, status) VALUES ('lic-bad', 'p2', 'a-gov', 'ar-gov-1', 2, 'everywhere', 'active')", [], /check|constraint/i);
  await expectReject("UPDATE asset_revision_license SET scope = 'external_allowed' WHERE id = 'lic-1'", [], /append-only|immutable/i);
  await expectReject("DELETE FROM asset_revision_license WHERE id = 'lic-1'", [], /append-only|immutable/i);
  if (dialect === 'sqlite') {
    await expectReject("INSERT OR REPLACE INTO asset_revision_license (id, project_id, asset_id, asset_revision_id, sequence, scope, status) VALUES ('lic-1', 'p2', 'a-gov', 'ar-gov-1', 1, 'external_allowed', 'active')", [], /append-only/i);
  } else {
    await expectReject("INSERT INTO asset_revision_license (id, project_id, asset_id, asset_revision_id, sequence, scope, status) VALUES ('lic-1', 'p2', 'a-gov', 'ar-gov-1', 1, 'external_allowed', 'active') ON CONFLICT (id) DO UPDATE SET scope = 'external_allowed'", [], /append-only/i);
    await expectReject('TRUNCATE asset_revision_license', [], /append-only/i);
  }
  await exec("INSERT INTO asset_finalization (id, project_id, asset_id, asset_revision_id, generation) VALUES ('fin-1', 'p2', 'a-gov', 'ar-gov-1', 1)");
  await expectReject("INSERT INTO asset_finalization (id, project_id, asset_id, asset_revision_id, generation) VALUES ('fin-dup', 'p2', 'a-gov', 'ar-gov-2', 1)", [], /unique|duplicate|append-only/i);
  await expectReject("UPDATE asset_finalization SET generation = 2 WHERE id = 'fin-1'", [], /append-only|immutable/i);
  await expectReject("DELETE FROM asset_finalization WHERE id = 'fin-1'", [], /append-only|immutable/i);
  if (dialect === 'postgres') await expectReject('TRUNCATE asset_finalization', [], /append-only/i);
  // The licence rows cascade with their revision/asset, so the clean project still deletes.
  await exec("DELETE FROM asset WHERE id = 'a-gov'");
  const govGone = await exec("SELECT COUNT(*) AS n FROM asset_revision_license WHERE id = 'lic-1'");
  assert.equal(Number(govGone.rows[0].n), 0, label + ': licence rows cascade with their asset');

  // P3-04 image generation: frozen request fields and ready candidates are immutable; counts and references are checked.
  const imgHash = 'a'.repeat(64);
  const imgChecksum = 'b'.repeat(64);
  await exec(`INSERT INTO image_generation (id, project_id, operation, prompt, negative_prompt, params, reference_ids, candidate_count, route_id, channel_id, model_id, model_version, region, zone, request_hash) VALUES ('ig-1', 'p2', 'image.generate', '海边灯塔', '模糊', ${ph(1)}, ${ph(2)}, 2, 'seedream:1:image.generate', 'ch-int', 'seedream', '1', 'cn', 'external', ${ph(3)})`, [JSON.stringify({ seed: 7 }), JSON.stringify([]), imgHash]);
  await expectReject(`INSERT INTO image_generation (id, project_id, operation, prompt, candidate_count, route_id, channel_id, model_id, model_version, region, zone, request_hash) VALUES ('ig-op', 'p2', 'image.edit', 'x', 1, 'r', 'ch-int', 'm', '1', 'cn', 'external', ${ph(1)})`, [imgHash], /check|constraint/i);
  await expectReject(`INSERT INTO image_generation (id, project_id, operation, prompt, candidate_count, route_id, channel_id, model_id, model_version, region, zone, request_hash) VALUES ('ig-zero', 'p2', 'image.generate', 'x', 0, 'r', 'ch-int', 'm', '1', 'cn', 'external', ${ph(1)})`, [imgHash], /check|constraint/i);
  await expectReject(`INSERT INTO image_generation (id, project_id, operation, prompt, candidate_count, route_id, channel_id, model_id, model_version, region, zone, request_hash) VALUES ('ig-many', 'p2', 'image.generate', 'x', 9, 'r', 'ch-int', 'm', '1', 'cn', 'external', ${ph(1)})`, [imgHash], /check|constraint/i);
  await expectReject("INSERT INTO image_generation (id, project_id, operation, prompt, candidate_count, route_id, channel_id, model_id, model_version, region, zone, request_hash) VALUES ('ig-hash', 'p2', 'image.generate', 'x', 1, 'r', 'ch-int', 'm', '1', 'cn', 'external', 'short')", [], /check|constraint/i);
  await exec("INSERT INTO image_candidate (id, generation_id, project_id, candidate_index) VALUES ('ic-1', 'ig-1', 'p2', 0)");
  await exec("INSERT INTO image_candidate (id, generation_id, project_id, candidate_index) VALUES ('ic-2', 'ig-1', 'p2', 1)");
  await expectReject("INSERT INTO image_candidate (id, generation_id, project_id, candidate_index) VALUES ('ic-dup', 'ig-1', 'p2', 0)", [], /unique|duplicate/i);
  await expectReject("UPDATE image_generation SET prompt = '改过的提示词' WHERE id = 'ig-1'", [], /immutable/i);
  await expectReject(`UPDATE image_generation SET params = ${ph(1)} WHERE id = 'ig-1'`, [JSON.stringify({ seed: 8 })], /immutable/i);
  await expectReject(`UPDATE image_generation SET request_hash = ${ph(1)} WHERE id = 'ig-1'`, ['c'.repeat(64)], /immutable/i);
  // A ready candidate must carry its media object, and once ready it can never change again.
  await expectReject("UPDATE image_candidate SET status = 'ready' WHERE id = 'ic-1'", [], /check|constraint/i);
  await exec(`INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum) VALUES ('pf-img', 'p2', 'image.png', 'original', 'image/png', 'projects/p2/jobs/one.bin', 3, ${ph(1)})`, [imgChecksum]);
  await exec(`INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum) VALUES ('mo-img', 'p2', 'pf-img', 'original', 'image', 'image/png', 3, ${ph(1)})`, [imgChecksum]);
  await exec(`INSERT INTO image_candidate (id, generation_id, project_id, candidate_index, status, media_object_id, file_id, checksum, content_type, byte_size) VALUES ('ic-ready', 'ig-1', 'p2', 2, 'ready', 'mo-img', 'pf-img', ${ph(1)}, 'image/png', 3)`, [imgChecksum]);
  await expectReject("UPDATE image_candidate SET status = 'failed' WHERE id = 'ic-ready'", [], /immutable/i);
  await expectReject(`UPDATE image_candidate SET checksum = ${ph(1)} WHERE id = 'ic-ready'`, ['d'.repeat(64)], /immutable/i);
  await expectReject("UPDATE image_candidate SET media_object_id = NULL, status = 'failed' WHERE id = 'ic-ready'", [], /immutable|check|constraint/i);
  // P3-05 video adapters: ark_video protocol is admitted, job carries channel/usage, job_charge is append-only.
  await exec("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute) VALUES ('ch-ark', '方舟渠道', 'ark_video', 'https://ark.cn-beijing.volces.com', 'cn', 'external', 2, 30)");
  await expectReject("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute) VALUES ('ch-badproto', '坏协议', 'ftp_video', 'https://x.example.com', 'cn', 'external', 2, 30)", [], /check|constraint/i);
  await exec("INSERT INTO project (id, name, budget_limit) VALUES ('p3', '计费项目', 100)");
  await exec(`INSERT INTO job (id, project_id, channel_id, kind, idempotency_key, state, payload, usage, input_digest, attempt_no, remote_id, next_run_at, completed_at) VALUES ('j-charge', 'p3', 'ch-ark', 'video.generate', 'k-charge', 'succeeded', ${ph(1)}, ${ph(2)}, ${ph(3)}, 1, 'ark_1', ${ph(4)}, ${ph(5)})`, [JSON.stringify({ model: 'doubao-seedance-1-0-pro', operation: 'video.generate', durationSeconds: 5 }), JSON.stringify({ billed_seconds: 8, requested_seconds: 5 }), 'd'.repeat(64), '2026-12-29T08:00:00.000Z', '2026-12-29T08:00:05.000Z']);
  const chargeSql = "INSERT INTO job_charge (id, project_id, job_id, channel_id, model_id, operation, unit, units, unit_amount, minimum_charge, amount, currency, basis, evidence) VALUES ('jc-1', 'p3', 'j-charge', 'ch-ark', 'doubao-seedance-1-0-pro', 'video.generate', 'second', 8, 30, 50, 240, 'CNY', 'upstream_usage', " + ph(1) + ")";
  await exec(chargeSql, [JSON.stringify({ billedSeconds: 8 })]);
  await expectReject("INSERT INTO job_charge (id, project_id, job_id, channel_id, model_id, operation, unit, units, unit_amount, minimum_charge, amount, currency, basis) VALUES ('jc-dup', 'p3', 'j-charge', 'ch-ark', 'm', 'video.generate', 'second', 1, 30, 0, 30, 'CNY', 'upstream_usage')", [], /unique|duplicate/i);
  await expectReject("INSERT INTO job_charge (id, project_id, job_id, channel_id, model_id, operation, unit, units, unit_amount, minimum_charge, amount, currency, basis) VALUES ('jc-badunit', 'p3', 'j-other', 'ch-ark', 'm', 'video.generate', 'hour', 1, 30, 0, 30, 'CNY', 'upstream_usage')", [], /check|constraint/i);
  await expectReject("INSERT INTO job_charge (id, project_id, job_id, channel_id, model_id, operation, unit, units, unit_amount, minimum_charge, amount, currency, basis) VALUES ('jc-badbasis', 'p3', 'j-other2', 'ch-ark', 'm', 'video.generate', 'second', 1, 30, 0, 30, 'CNY', 'guess')", [], /check|constraint/i);
  await expectReject("UPDATE job_charge SET amount = 1 WHERE id = 'jc-1'", [], /immutable/i);
  await expectReject("DELETE FROM job_charge WHERE id = 'jc-1'", [], /immutable/i);
  if (dialect === 'sqlite') {
    await expectReject("INSERT OR REPLACE INTO job_charge (id, project_id, job_id, channel_id, model_id, operation, unit, units, unit_amount, minimum_charge, amount, currency, basis) VALUES ('jc-1', 'p3', 'j-charge', 'ch-ark', 'm', 'video.generate', 'second', 1, 30, 0, 30, 'CNY', 'upstream_usage')", [], /immutable/i);
  } else {
    await expectReject("INSERT INTO job_charge (id, project_id, job_id, channel_id, model_id, operation, unit, units, unit_amount, minimum_charge, amount, currency, basis) VALUES ('jc-1', 'p3', 'j-charge', 'ch-ark', 'm', 'video.generate', 'second', 1, 30, 0, 30, 'CNY', 'upstream_usage') ON CONFLICT (id) DO UPDATE SET amount = 30", [], /immutable/i);
    await expectReject('TRUNCATE job_charge', [], /immutable/i);
  }
  await expectReject("DELETE FROM project WHERE id = 'p3'", [], /foreign key/i);
  const chargeKept = await exec("SELECT amount FROM job_charge WHERE id = 'jc-1'");
  assert.equal(Number(chargeKept.rows[0].amount), 240, label + ': billed charge survives project delete attempt');
  // 0031 preview hardening: append-only pricing freezes and booking links, plus cut_clip_media link table.
  await exec("INSERT INTO quote (id, project_id, status, currency, total_amount, reserve_ceiling, digest, rate_version, expires_at) VALUES ('q-0031', 'p3', 'open', 'CNY', 20, 20, 'd0031', 'v1', '2099-01-01T00:00:00.000Z')");
  await exec("INSERT INTO quote_node_pricing (quote_id, node_key, operation, rate_version, unit, unit_amount, minimum_charge, currency, jobs_per_node, units_per_job, estimated_total) VALUES ('q-0031', 'n1', 'image.reference', 'v1', 'image', 7, 12, 'CNY', 4, 1, 48)");
  await expectReject("UPDATE quote_node_pricing SET unit_amount = 1 WHERE quote_id = 'q-0031'", [], /append-only/i);
  await expectReject("DELETE FROM quote_node_pricing WHERE quote_id = 'q-0031'", [], /append-only/i);
  await exec("INSERT INTO job_pricing_freeze (job_id, project_id, channel_id, operation, rate_version, unit, unit_amount, minimum_charge, currency) VALUES ('j-charge', 'p3', 'ch-ark', 'video.generate', 'v1', 'second', 30, 50, 'CNY')");
  await expectReject("UPDATE job_pricing_freeze SET unit_amount = 1 WHERE job_id = 'j-charge'", [], /append-only/i);
  await expectReject("DELETE FROM job_pricing_freeze WHERE job_id = 'j-charge'", [], /append-only/i);
  await exec("INSERT INTO job_cost_booking (job_id, charge_id, ledger_entry_id, booked_amount) VALUES ('j-charge', 'jc-1', NULL, 0)");
  await expectReject("UPDATE job_cost_booking SET booked_amount = 99 WHERE job_id = 'j-charge'", [], /append-only/i);
  await expectReject("DELETE FROM job_cost_booking WHERE job_id = 'j-charge'", [], /append-only/i);
  if (dialect !== 'sqlite') {
    await expectReject('TRUNCATE quote_node_pricing', [], /append-only/i);
    await expectReject('TRUNCATE job_pricing_freeze', [], /append-only/i);
    await expectReject('TRUNCATE job_cost_booking', [], /append-only/i);
  }

  // P3-06 vendor contract runs: append-only per channel/operation/combination.
  await exec(`INSERT INTO contract_run (id, channel_id, capability_id, model_id, model_version, operation, input_combination, adapter_version, suite_version, status, cases, duration_ms) VALUES ('cr-1', 'ch-ark', NULL, 'doubao-seedance-1-0-pro', 'v1', 'video.generate', 'first_frame', 'ark-video/2026-12-29.p3-05', '2026-12-29.p3-06', 'passed', ${ph(1)}, 120)`, [JSON.stringify([{ name: 'submit', status: 'passed', detail: 'ok' }])]);
  await exec(`INSERT INTO contract_run (id, channel_id, capability_id, model_id, model_version, operation, input_combination, adapter_version, suite_version, status, cases, duration_ms) VALUES ('cr-2', 'ch-ark', NULL, 'doubao-seedance-1-0-pro', 'v1', 'video.generate', 'first_frame', 'ark-video/2026-12-29.p3-05', '2026-12-29.p3-07', 'failed', ${ph(1)}, 90)`, [JSON.stringify([])]);
  await expectReject("UPDATE contract_run SET status = 'passed' WHERE id = 'cr-2'", [], /immutable|append-only/i);
  await expectReject("DELETE FROM contract_run WHERE id = 'cr-1'", [], /immutable|append-only/i);
  if (dialect === 'sqlite') {
    await expectReject("INSERT OR REPLACE INTO contract_run (id, channel_id, capability_id, model_id, model_version, operation, input_combination, adapter_version, suite_version, status, cases, duration_ms) VALUES ('cr-1', 'ch-ark', NULL, 'm', 'v1', 'video.generate', 'first_frame', 'a', 's', 'failed', '[]', 1)", [], /append-only|immutable/i);
  } else {
    await expectReject('TRUNCATE contract_run', [], /immutable/i);
  }
  // P3-07 professional mode: shot generation links and adoption pointers are append-only.
  await exec("INSERT INTO shot (id, project_id, shot_no, title) VALUES ('s-adopt', 'p2', 2, '待采纳镜头')");
  await exec(`INSERT INTO shot_generation (id, project_id, shot_id, generation_id, sequence) VALUES ('sg-1', 'p2', 's-adopt', 'ig-1', 1)`);
  await expectReject("INSERT INTO shot_generation (id, project_id, shot_id, generation_id, sequence) VALUES ('sg-dup', 'p2', 's-adopt', 'ig-1', 2)", [], /unique|duplicate|append-only/i);
  await expectReject("UPDATE shot_generation SET sequence = 2 WHERE id = 'sg-1'", [], /append-only|immutable/i);
  await expectReject("DELETE FROM shot_generation WHERE id = 'sg-1'", [], /append-only|immutable/i);
  await exec(`INSERT INTO shot_adoption (id, project_id, shot_id, generation_id, candidate_id, sequence) VALUES ('sa-1', 'p2', 's-adopt', 'ig-1', 'ic-ready', 1)`);
  await expectReject("INSERT INTO shot_adoption (id, project_id, shot_id, generation_id, candidate_id, sequence) VALUES ('sa-dup', 'p2', 's-adopt', 'ig-1', 'ic-ready', 1)", [], /unique|duplicate|append-only/i);
  await expectReject("UPDATE shot_adoption SET sequence = 2 WHERE id = 'sa-1'", [], /append-only|immutable/i);
  await expectReject("DELETE FROM shot_adoption WHERE id = 'sa-1'", [], /append-only|immutable/i);
  if (dialect === 'sqlite') {
    await expectReject("INSERT OR REPLACE INTO shot_adoption (id, project_id, shot_id, generation_id, candidate_id, sequence) VALUES ('sa-1', 'p2', 's-adopt', 'ig-1', 'ic-ready', 1)", [], /append-only|immutable/i);
  } else {
    await expectReject('TRUNCATE shot_adoption', [], /append-only|immutable/i);
  }

  // P3-08 rough cut: revisions, clips and cues are append-only snapshots.
  await exec("INSERT INTO cut_revision (id, project_id, revision_no, fps_num, fps_den, total_frames) VALUES ('cr-1', 'p2', 1, 25, 1, 125)");
  await exec("INSERT INTO cut_revision (id, project_id, revision_no, parent_revision_id, fps_num, fps_den, total_frames) VALUES ('cr-2', 'p2', 2, 'cr-1', 25, 1, 250)");
  await expectReject("INSERT INTO cut_revision (id, project_id, revision_no, fps_num, fps_den, total_frames) VALUES ('cr-dup', 'p2', 1, 25, 1, 0)", [], /unique|duplicate|append-only/i);
  await expectReject("UPDATE cut_revision SET note = 'x' WHERE id = 'cr-1'", [], /append-only|immutable/i);
  await expectReject("DELETE FROM cut_revision WHERE id = 'cr-1'", [], /append-only|immutable/i);
  await exec("INSERT INTO cut_clip (id, revision_id, project_id, shot_id, shot_no, title, clip_order, in_frame, out_frame, hold_frames, duration_frames, target_in_frame, target_out_frame, shortage_frames) VALUES ('cc-1', 'cr-1', 'p2', 's-adopt', 2, '待采纳镜头', 1, 0, 100, 25, 125, 0, 125, 25)");
  await expectReject("INSERT INTO cut_clip (id, revision_id, project_id, shot_id, shot_no, clip_order, in_frame, out_frame, hold_frames, duration_frames, target_in_frame, target_out_frame) VALUES ('cc-dup', 'cr-1', 'p2', 's-adopt', 2, 1, 0, 10, 0, 10, 0, 10)", [], /unique|duplicate|append-only/i);
  await expectReject("INSERT INTO cut_clip (id, revision_id, project_id, shot_id, shot_no, clip_order, in_frame, out_frame, hold_frames, duration_frames, target_in_frame, target_out_frame) VALUES ('cc-bad', 'cr-1', 'p2', 's-adopt', 2, 2, 10, 10, 0, 10, 125, 135)", [], /check|constraint/i);
  await expectReject("UPDATE cut_clip SET in_frame = 5 WHERE id = 'cc-1'", [], /append-only|immutable/i);
  await expectReject("DELETE FROM cut_clip WHERE id = 'cc-1'", [], /append-only|immutable/i);
  await exec("INSERT INTO cut_cue (id, revision_id, project_id, clip_id, scope, start_frame, end_frame, text) VALUES ('cq-1', 'cr-1', 'p2', 'cc-1', 'clip', 0, 50, '字幕')");
  await exec("INSERT INTO cut_cue (id, revision_id, project_id, clip_id, scope, start_frame, end_frame, text) VALUES ('cq-2', 'cr-1', 'p2', NULL, 'sequence', 10, 60, '跨镜字幕')");
  await expectReject("INSERT INTO cut_cue (id, revision_id, project_id, clip_id, scope, start_frame, end_frame, text) VALUES ('cq-bad', 'cr-1', 'p2', NULL, 'clip', 0, 10, 'x')", [], /check|constraint/i);
  await expectReject("INSERT INTO cut_cue (id, revision_id, project_id, clip_id, scope, start_frame, end_frame, text) VALUES ('cq-empty', 'cr-1', 'p2', NULL, 'sequence', 0, 10, '   ')", [], /check|constraint/i);
  await expectReject("UPDATE cut_cue SET text = '改' WHERE id = 'cq-1'", [], /append-only|immutable/i);
  await expectReject("DELETE FROM cut_cue WHERE id = 'cq-1'", [], /append-only|immutable/i);
  if (dialect === 'sqlite') {
    await expectReject("INSERT OR REPLACE INTO cut_revision (id, project_id, revision_no, fps_num, fps_den, total_frames) VALUES ('cr-1', 'p2', 1, 25, 1, 125)", [], /append-only|immutable/i);
    await expectReject("INSERT OR REPLACE INTO cut_clip (id, revision_id, project_id, shot_id, shot_no, clip_order, in_frame, out_frame, hold_frames, duration_frames, target_in_frame, target_out_frame) VALUES ('cc-1', 'cr-1', 'p2', 's-adopt', 2, 1, 0, 10, 0, 10, 0, 10)", [], /append-only|immutable/i);
  } else {
    // cut_revision and cut_clip are also protected by inbound foreign keys, so TRUNCATE is rejected either way.
    await expectReject('TRUNCATE cut_revision', [], /append-only|foreign key/i);
    await expectReject('TRUNCATE cut_clip', [], /append-only|foreign key/i);
    await expectReject('TRUNCATE cut_cue', [], /append-only/i);
  }
  // P3-09 render exports: snapshots transition status, outputs and reports are append-only.
  await exec("INSERT INTO render_snapshot (id, project_id, cut_revision_id, cut_revision_no, kind, format, fps_num, fps_den, width, height, total_frames, duration_ms, snapshot) VALUES ('rs-1', 'p2', 'cr-1', 1, 'review', 'mp4', 25, 1, 1280, 720, 125, 5000, '{}')");
  await exec("UPDATE render_snapshot SET status = 'running', started_at = '2026-12-29T08:00:00Z' WHERE id = 'rs-1'");
  await exec("UPDATE render_snapshot SET status = 'succeeded', completed_at = '2026-12-29T08:00:05Z' WHERE id = 'rs-1'");
  await expectReject("INSERT INTO render_snapshot (id, project_id, cut_revision_id, cut_revision_no, kind, format, fps_num, fps_den, width, height, total_frames, duration_ms, snapshot) VALUES ('rs-bad', 'p2', 'cr-1', 1, 'review', 'mp4', 25, 1, 1280, 720, 125, 5000, '[]')", [], /check|constraint|json/i);
  await exec("INSERT INTO render_output (id, render_id, project_id, kind, name, content_type, storage_key, byte_size, checksum) VALUES ('ro-1', 'rs-1', 'p2', 'mp4', 'render-r1.mp4', 'video/mp4', 'renders/p2/rs-1/output.mp4', 1024, '0000000000000000000000000000000000000000000000000000000000000000')");
  await expectReject("INSERT INTO render_output (id, render_id, project_id, kind, name, content_type, storage_key, byte_size, checksum) VALUES ('ro-short', 'rs-1', 'p2', 'mp4', 'x.mp4', 'video/mp4', 'k', 10, 'abc')", [], /check|constraint/i);
  await expectReject("UPDATE render_output SET byte_size = 1 WHERE id = 'ro-1'", [], /append-only|immutable/i);
  await expectReject("DELETE FROM render_output WHERE id = 'ro-1'", [], /append-only|immutable/i);
  await exec("INSERT INTO render_report (id, render_id, project_id, status, probed_frames, probed_duration_ms, expected_frames, expected_duration_ms, has_audio, width, height, fps_num, fps_den, checksum, details) VALUES ('rr-1', 'rs-1', 'p2', 'passed', 125, 5000, 125, 5000, false, 1280, 720, 25, 1, '0000000000000000000000000000000000000000000000000000000000000000', '{}')");
  await expectReject("INSERT INTO render_report (id, render_id, project_id, status, probed_frames, probed_duration_ms, expected_frames, expected_duration_ms, has_audio, width, height, fps_num, fps_den, checksum, details) VALUES ('rr-dup', 'rs-1', 'p2', 'passed', 125, 5000, 125, 5000, false, 1280, 720, 25, 1, '0000000000000000000000000000000000000000000000000000000000000000', '{}')", [], /unique|duplicate|append-only/i);
  await expectReject("UPDATE render_report SET status = 'failed' WHERE id = 'rr-1'", [], /append-only|immutable/i);
  await expectReject("DELETE FROM render_report WHERE id = 'rr-1'", [], /append-only|immutable/i);
  if (dialect === 'sqlite') {
    await expectReject("INSERT OR REPLACE INTO render_output (id, render_id, project_id, kind, name, content_type, storage_key, byte_size, checksum) VALUES ('ro-1', 'rs-1', 'p2', 'mp4', 'x.mp4', 'video/mp4', 'k', 10, '0000000000000000000000000000000000000000000000000000000000000000')", [], /append-only|immutable/i);
    await expectReject("INSERT OR REPLACE INTO render_report (id, render_id, project_id, status, probed_frames, probed_duration_ms, expected_frames, expected_duration_ms, has_audio, width, height, fps_num, fps_den, checksum, details) VALUES ('rr-1', 'rs-1', 'p2', 'passed', 1, 1, 1, 1, 0, 16, 16, 25, 1, '0000000000000000000000000000000000000000000000000000000000000000', '{}')", [], /append-only|immutable/i);
  } else {
    await expectReject('TRUNCATE render_output', [], /append-only|foreign key/i);
    await expectReject('TRUNCATE render_report', [], /append-only|foreign key/i);
  }
  // P3-10 review: assignments, annotations, decisions and notifications are append-only.
  await exec("INSERT INTO app_user (id, username, display_name, password_hash) VALUES ('u-gov', 'reviewer-gov', '审片治理用户', 'hash-u-gov')");
  await exec("INSERT INTO review_assignment (id, project_id, shot_id, candidate_id, candidate_version, assignee_user_id, sequence) VALUES ('rva-1', 'p2', 's-adopt', 'ic-ready', 1, 'u-gov', 1)");
  await expectReject("INSERT INTO review_assignment (id, project_id, shot_id, candidate_id, candidate_version, assignee_user_id, sequence) VALUES ('rva-dup', 'p2', 's-adopt', 'ic-ready', 1, 'u-gov', 1)", [], /unique|duplicate|append-only/i);
  await expectReject("UPDATE review_assignment SET sequence = 2 WHERE id = 'rva-1'", [], /append-only|immutable/i);
  await expectReject("DELETE FROM review_assignment WHERE id = 'rva-1'", [], /append-only|immutable/i);
  await exec("INSERT INTO review_annotation (id, project_id, ord, scope, shot_id, candidate_id, candidate_version, source_frame, body, blocking) VALUES ('rna-1', 'p2', 1, 'candidate', 's-adopt', 'ic-ready', 1, 10, '这里要重新打光', TRUE)");
  await exec("INSERT INTO review_annotation (id, project_id, ord, scope, cut_revision_id, cut_revision_no, sequence_frame, body) VALUES ('rna-2', 'p2', 2, 'cut', 'cr-1', 1, 20, '序列字幕晚了')");
  await expectReject("INSERT INTO review_annotation (id, project_id, ord, scope, shot_id, candidate_id, candidate_version, source_frame, body) VALUES ('rna-bad', 'p2', 3, 'candidate', 's-adopt', 'ic-ready', 1, 10, '   ')", [], /check|constraint/i);
  await expectReject("INSERT INTO review_annotation (id, project_id, ord, scope, shot_id, candidate_id, candidate_version, source_frame, body) VALUES ('rna-shape', 'p2', 4, 'candidate', NULL, 'ic-ready', 1, 10, 'x')", [], /check|constraint/i);
  await expectReject("INSERT INTO review_annotation (id, project_id, ord, scope, cut_revision_id, cut_revision_no, sequence_frame, body) VALUES ('rna-shape2', 'p2', 5, 'cut', 'cr-1', 1, -1, 'x')", [], /check|constraint/i);
  await expectReject("UPDATE review_annotation SET body = '改' WHERE id = 'rna-1'", [], /append-only|immutable/i);
  await expectReject("DELETE FROM review_annotation WHERE id = 'rna-1'", [], /append-only|immutable/i);
  await exec("INSERT INTO review_decision (id, project_id, shot_id, candidate_id, candidate_version, decision, reason, adoption_id, sequence) VALUES ('rvd-1', 'p2', 's-adopt', 'ic-ready', 1, 'rejected', '光源方向反了', 'sa-1', 1)");
  await expectReject("INSERT INTO review_decision (id, project_id, shot_id, candidate_id, candidate_version, decision, adoption_id, sequence) VALUES ('rvd-bad', 'p2', 's-adopt', 'ic-ready', 1, 'maybe', 'sa-1', 2)", [], /check|constraint/i);
  await expectReject("INSERT INTO review_decision (id, project_id, shot_id, candidate_id, candidate_version, decision, adoption_id, sequence) VALUES ('rvd-dup', 'p2', 's-adopt', 'ic-ready', 1, 'approved', 'sa-1', 1)", [], /unique|duplicate|append-only/i);
  await expectReject("UPDATE review_decision SET decision = 'approved' WHERE id = 'rvd-1'", [], /append-only|immutable/i);
  await expectReject("DELETE FROM review_decision WHERE id = 'rvd-1'", [], /append-only|immutable/i);
  await exec("INSERT INTO notification (id, project_id, recipient_user_id, kind, payload) VALUES ('nt-1', 'p2', 'u-gov', 'review.assigned', '{}')");
  await expectReject("INSERT INTO notification (id, project_id, recipient_user_id, kind, payload) VALUES ('nt-bad', 'p2', 'u-gov', 'review.assigned', '[]')", [], /check|constraint|json/i);
  await expectReject("INSERT INTO notification (id, project_id, recipient_user_id, kind, payload) VALUES ('nt-bad2', 'p2', 'u-gov', 'made.up', '{}')", [], /check|constraint/i);
  await expectReject("UPDATE notification SET kind = 'review.decided' WHERE id = 'nt-1'", [], /append-only|immutable/i);
  await expectReject("DELETE FROM notification WHERE id = 'nt-1'", [], /append-only|immutable/i);
  await exec("INSERT INTO notification_read (notification_id, user_id, read_at) VALUES ('nt-1', 'u-gov', '2026-12-29T08:00:00.000Z')");
  await expectReject("INSERT INTO notification_read (notification_id, user_id, read_at) VALUES ('nt-1', 'u-gov', '2026-12-29T08:00:01.000Z')", [], /unique|duplicate|append-only/i);
  await expectReject("UPDATE notification_read SET read_at = '2026-12-29T08:00:02.000Z' WHERE notification_id = 'nt-1'", [], /append-only|immutable/i);
  await expectReject("DELETE FROM notification_read WHERE notification_id = 'nt-1'", [], /append-only|immutable/i);
  // P4-04 offline drafts: client keys are unique per project + author, blank keys are refused.
  await exec("INSERT INTO review_annotation (id, project_id, ord, scope, shot_id, candidate_id, candidate_version, source_frame, body, client_annotation_id, author_user_id) VALUES ('rna-off-1', 'p2', 6, 'candidate', 's-adopt', 'ic-ready', 1, 10, '离线批注', 'off-key-1', 'u-gov')");
  await expectReject("INSERT INTO review_annotation (id, project_id, ord, scope, shot_id, candidate_id, candidate_version, source_frame, body, client_annotation_id, author_user_id) VALUES ('rna-off-2', 'p2', 7, 'candidate', 's-adopt', 'ic-ready', 1, 10, '不同内容', 'off-key-1', 'u-gov')", [], /unique|duplicate/i);
  await expectReject("INSERT INTO review_annotation (id, project_id, ord, scope, shot_id, candidate_id, candidate_version, source_frame, body, client_annotation_id) VALUES ('rna-off-blank', 'p2', 8, 'candidate', 's-adopt', 'ic-ready', 1, 10, '空键', '   ')", [], /check|constraint/i);
  await exec("INSERT INTO review_decision (id, project_id, shot_id, candidate_id, candidate_version, decision, reason, adoption_id, sequence, client_decision_id, decided_by) VALUES ('rvd-off-1', 'p2', 's-adopt', 'ic-ready', 1, 'approved', '', 'sa-1', 2, 'off-dec-1', 'u-gov')");
  await expectReject("INSERT INTO review_decision (id, project_id, shot_id, candidate_id, candidate_version, decision, reason, adoption_id, sequence, client_decision_id, decided_by) VALUES ('rvd-off-2', 'p2', 's-adopt', 'ic-ready', 1, 'approved', '', 'sa-1', 3, 'off-dec-1', 'u-gov')", [], /unique|duplicate/i);
  await expectReject("INSERT INTO review_decision (id, project_id, shot_id, candidate_id, candidate_version, decision, reason, adoption_id, sequence, client_decision_id) VALUES ('rvd-off-blank', 'p2', 's-adopt', 'ic-ready', 1, 'approved', '', 'sa-1', 4, '')", [], /check|constraint/i);
  if (dialect === 'sqlite') {
    await expectReject("INSERT OR REPLACE INTO review_annotation (id, project_id, ord, scope, shot_id, candidate_id, candidate_version, source_frame, body) VALUES ('rna-1', 'p2', 1, 'candidate', 's-adopt', 'ic-ready', 1, 10, 'x')", [], /append-only|immutable/i);
    await expectReject("INSERT OR REPLACE INTO review_decision (id, project_id, shot_id, candidate_id, candidate_version, decision, adoption_id, sequence) VALUES ('rvd-1', 'p2', 's-adopt', 'ic-ready', 1, 'approved', 'sa-1', 1)", [], /append-only|immutable/i);
    await expectReject("INSERT OR REPLACE INTO notification_read (notification_id, user_id, read_at) VALUES ('nt-1', 'u-gov', '2026-12-29T08:00:01.000Z')", [], /append-only|immutable/i);
  } else {
    await expectReject('TRUNCATE review_assignment', [], /append-only|foreign key/i);
    await expectReject('TRUNCATE review_annotation', [], /append-only|foreign key/i);
    await expectReject('TRUNCATE review_decision', [], /append-only|foreign key/i);
    await expectReject('TRUNCATE notification', [], /append-only|foreign key/i);
  }
  // Deleting a project with ledger history is blocked (RESTRICT) and leaves it intact; a clean project cascades.
  await expectReject("DELETE FROM project WHERE id = 'p1'", [], /foreign key/i);
  const p1Still = await exec("SELECT COUNT(*) AS n FROM shot WHERE project_id = 'p1'");
  assert.equal(Number(p1Still.rows[0].n), 2, label + ': failed delete left p1 intact');
  await exec("DELETE FROM project WHERE id = 'p2'");
  const p2Shots = await exec("SELECT COUNT(*) AS n FROM shot WHERE project_id = 'p2'");
  assert.equal(Number(p2Shots.rows[0].n), 0, label + ': p2 shots cascaded');
  const p2Quotes = await exec("SELECT COUNT(*) AS n FROM quote WHERE project_id = 'p2'");
  assert.equal(Number(p2Quotes.rows[0].n), 0, label + ': p2 quotes cascaded');
  const p2Res = await exec("SELECT COUNT(*) AS n FROM budget_reservation WHERE project_id = 'p2'");
  assert.equal(Number(p2Res.rows[0].n), 0, label + ': p2 reservations cascaded');
  const p2Images = await exec("SELECT (SELECT COUNT(*) FROM image_generation WHERE project_id = 'p2') AS g, (SELECT COUNT(*) FROM image_candidate WHERE project_id = 'p2') AS c");
  assert.deepEqual({ g: Number(p2Images.rows[0].g), c: Number(p2Images.rows[0].c) }, { g: 0, c: 0 }, label + ': p2 image generations and candidates cascaded');
  const p2Adopt = await exec("SELECT (SELECT COUNT(*) FROM shot_generation WHERE project_id = 'p2') AS g, (SELECT COUNT(*) FROM shot_adoption WHERE project_id = 'p2') AS a");
  assert.deepEqual({ g: Number(p2Adopt.rows[0].g), a: Number(p2Adopt.rows[0].a) }, { g: 0, a: 0 }, label + ': p2 shot generation links and adoptions cascaded');
  const p2Cut = await exec("SELECT (SELECT COUNT(*) FROM cut_revision WHERE project_id = 'p2') AS r, (SELECT COUNT(*) FROM cut_clip WHERE project_id = 'p2') AS c, (SELECT COUNT(*) FROM cut_cue WHERE project_id = 'p2') AS q");
  assert.deepEqual({ r: Number(p2Cut.rows[0].r), c: Number(p2Cut.rows[0].c), q: Number(p2Cut.rows[0].q) }, { r: 0, c: 0, q: 0 }, label + ': p2 cut revisions cascaded');
  const p2Render = await exec("SELECT (SELECT COUNT(*) FROM render_snapshot WHERE project_id = 'p2') AS s, (SELECT COUNT(*) FROM render_output WHERE project_id = 'p2') AS o, (SELECT COUNT(*) FROM render_report WHERE project_id = 'p2') AS p");
  assert.deepEqual({ s: Number(p2Render.rows[0].s), o: Number(p2Render.rows[0].o), p: Number(p2Render.rows[0].p) }, { s: 0, o: 0, p: 0 }, label + ': p2 render snapshots, outputs and reports cascaded');
  const p2Review = await exec("SELECT (SELECT COUNT(*) FROM review_assignment WHERE project_id = 'p2') AS a, (SELECT COUNT(*) FROM review_annotation WHERE project_id = 'p2') AS n, (SELECT COUNT(*) FROM review_decision WHERE project_id = 'p2') AS d, (SELECT COUNT(*) FROM notification WHERE project_id = 'p2') AS t");
  assert.deepEqual({ a: Number(p2Review.rows[0].a), n: Number(p2Review.rows[0].n), d: Number(p2Review.rows[0].d), t: Number(p2Review.rows[0].t) }, { a: 0, n: 0, d: 0, t: 0 }, label + ': p2 review rows and notifications cascaded');
  const p2NotificationRead = await exec("SELECT COUNT(*) AS n FROM notification_read WHERE user_id = 'u-gov'");
  assert.equal(Number(p2NotificationRead.rows[0].n), 0, label + ': notification reads cascade with their notification');
  // A notification with no project is allowed; it cannot be deleted directly but still cascades
  // when its recipient is removed.
  await exec("INSERT INTO app_user (id, username, display_name, password_hash) VALUES ('u-notify', 'notify-only', '通知用户', 'hash-u-notify')");
  await exec("INSERT INTO notification (id, project_id, recipient_user_id, kind, payload) VALUES ('nt-orphan', NULL, 'u-notify', 'review.assigned', '{}')");
  await expectReject("DELETE FROM notification WHERE id = 'nt-orphan'", [], /append-only|immutable/i);
  await exec("INSERT INTO notification_read (notification_id, user_id, read_at) VALUES ('nt-orphan', 'u-notify', '2026-12-29T08:00:00.000Z')");
  await exec("DELETE FROM app_user WHERE id = 'u-notify'");
  const orphanLeft = await exec("SELECT (SELECT COUNT(*) FROM notification WHERE id = 'nt-orphan') AS n, (SELECT COUNT(*) FROM notification_read WHERE notification_id = 'nt-orphan') AS r");
  assert.deepEqual({ n: Number(orphanLeft.rows[0].n), r: Number(orphanLeft.rows[0].r) }, { n: 0, r: 0 }, label + ': a projectless notification and its read cascade with the recipient');
}

test('sqlite: P1 domain tables contract (local default driver)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acme-domain-'));
  const db = createSqliteDatabase(join(dir, 'domain.sqlite'));
  try {
    await runContract('sqlite', {
      dialect: 'sqlite',
      async migrate() {
        return (await db.migrate()).applied;
      },
      async tables() {
        const r = await db.query("SELECT name FROM sqlite_master WHERE type = 'table'");
        return r.rows.map((row) => row.name);
      },
      query: (sql, params = []) => db.query(sql, params),
    });
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;
test('postgres: P1 domain tables contract (online / CI driver)', { skip: !pgUrl }, async () => {
  const url = pgUrl;
  const schema = 'acme_domain_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const admin = new pg.Pool({ connectionString: url });
  await admin.query('CREATE SCHEMA ' + schema);
  const pool = new pg.Pool({ connectionString: url, options: '-c search_path=' + schema });
  try {
    await runContract('postgres', {
      dialect: 'postgres',
      async migrate() {
        return (await runMigrations(pool)).applied;
      },
      async tables() {
        const r = await pool.query('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()');
        return r.rows.map((row) => row.name);
      },
      query: (sql, params = []) => pool.query(sql, params),
    });
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
});
