import test from 'node:test';
import assert from 'node:assert/strict';

test('P2-04 schema: quote nodes are append-only and a frozen quote cannot be repriced', async () => {
  const { createSqliteDatabase } = await import('../dist/db/sqlite.js');
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  try {
    const now = new Date().toISOString();
    await db.query('INSERT INTO project (id, name, template, budget_limit) VALUES (?, ?, ?, ?)', ['p1', '项目', 'brand_film', 1000]);
    await db.query(
      'INSERT INTO quote (id, project_id, total_amount, reserve_ceiling, digest, rate_version, expires_at, skill_plan_digest, skill_compile_version, quoted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['q1', 'p1', 10, 10, 'd1', 'v1', now, 'gd1', '2026-12-28.p2-04', now],
    );
    const nodeSql = 'INSERT INTO quote_node (quote_id, node_key, ordinal, project_id, skill_package_id, skill_id, skill_release_id, skill_version, content_hash, output_slot, output_index, shot_id, reuse_key, scope, units, depends_on, permissions, limits, max_step_amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
    const nodeParams = ['q1', 'board:s1', 0, 'p1', 'builtin.board', 'board', 'r-b', '1.0.0', 'h', 'boardFrame', 0, 's1', 'board|shot:s1', 'shot', 1, '[]', '[]', '{}', 5];
    await db.query(nodeSql, nodeParams);

    await assert.rejects(() => db.query('UPDATE quote_node SET max_step_amount = 99 WHERE quote_id = ? AND node_key = ?', ['q1', 'board:s1']), /append-only/);
    await assert.rejects(() => db.query('DELETE FROM quote_node WHERE quote_id = ? AND node_key = ?', ['q1', 'board:s1']), /append-only/);
    await assert.rejects(() => db.query(nodeSql, nodeParams), /append-only/);
    await assert.rejects(() => db.query('UPDATE quote SET total_amount = 999 WHERE id = ?', ['q1']), /immutable: a frozen quote/);
    await assert.rejects(() => db.query('UPDATE quote SET skill_plan_digest = ? WHERE id = ?', ['gd2', 'q1']), /immutable: a frozen quote/);

    // Status transitions stay possible; only the money and identity columns are pinned.
    await db.query("UPDATE quote SET status = 'cancelled' WHERE id = ?", ['q1']);
    const row = (await db.query('SELECT status FROM quote WHERE id = ?', ['q1'])).rows[0];
    assert.equal(row.status, 'cancelled');

    await db.query('INSERT INTO quote_input (quote_id, node_key, slot, source, from_key, output_index, license_state, asset_revision_id, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['q1', 'board:s1', 'styleGuide', 'asset', 'asset:styleGuide:ar1', 0, 'asset', 'ar1', 'h1']);
    await assert.rejects(() => db.query('UPDATE quote_input SET content_hash = ? WHERE quote_id = ?', ['zz', 'q1']), /append-only/);
    await assert.rejects(
      () => db.query('INSERT INTO quote_input (quote_id, node_key, slot, source, from_key, output_index, license_state, asset_revision_id, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['q1', 'board:s1', 'sceneRefs', 'asset', 'asset:sceneRefs:x', 0, 'asset', null, 'h2']),
      /CHECK constraint/i,
    );
    // A project-sourced edge carries no asset revision; a skill-sourced edge points at another node.
    await db.query('INSERT INTO quote_input (quote_id, node_key, slot, source, from_key, output_index, license_state) VALUES (?, ?, ?, ?, ?, ?, ?)', ['q1', 'board:s1', 'shotNotes', 'skill', 'board:s1', 0, 'produced']);
  } finally {
    await db.close();
  }
});
