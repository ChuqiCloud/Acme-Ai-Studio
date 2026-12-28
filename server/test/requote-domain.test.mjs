import test from 'node:test';
import assert from 'node:assert/strict';

test('P2-06 schema: the frozen selection is append-only and a superseded quote stays readable', async () => {
  const { createSqliteDatabase } = await import('../dist/db/sqlite.js');
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  try {
    const now = new Date().toISOString();
    await db.query('INSERT INTO project (id, name, template, budget_limit) VALUES (?, ?, ?, ?)', ['p1', '项目', 'brand_film', 1000]);
    const insertQuote = (id, digest) => db.query(
      'INSERT INTO quote (id, project_id, total_amount, reserve_ceiling, digest, rate_version, expires_at, skill_plan_digest, skill_compile_version, quoted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, 'p1', 10, 10, digest, 'v1', now, 'gd-' + id, '2026-12-28.p2-04', now],
    );
    await insertQuote('q1', 'd1');
    await insertQuote('q2', 'd2');

    // The selection snapshot accepts JSON shapes and rejects a non-array package list.
    const selectSql = 'INSERT INTO quote_selection (quote_id, project_id, package_ids, versions, shot_ids, scope_mode, scope_shot_ids, scope_version, external_inputs, script_revision_id, reserve_buffer_bps, max_nodes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
    await db.query(selectSql, ['q1', 'p1', '["builtin.style"]', '{}', null, 'project', '[]', 0, '{}', null, 500, 500]);
    await db.query(selectSql, ['q2', 'p1', '["builtin.style"]', '{"builtin.style":"1.0.0"}', '["s1"]', 'project', '[]', 0, '{"characterSheet":"ar1"}', 'sr1', 0, 100]);
    await assert.rejects(
      () => db.query(selectSql, ['q1', 'p1', '["builtin.style"]', '{}', null, 'project', '[]', 0, '{}', null, 0, 100]),
      /immutable: a quote selection cannot be re-inserted|UNIQUE/i,
    );
    await assert.rejects(() => db.query('UPDATE quote_selection SET reserve_buffer_bps = 999 WHERE quote_id = ?', ['q1']), /immutable: quote_selection rows cannot be modified/);
    await assert.rejects(() => db.query('DELETE FROM quote_selection WHERE quote_id = ?', ['q1']), /immutable: quote_selection rows cannot be deleted/);
    // Bad shapes are refused by the column checks (checked on a quote with no snapshot yet, so the
    // re-insert guard does not fire first).
    await insertQuote('q3', 'd3');
    await assert.rejects(
      () => db.query(selectSql, ['q3', 'p1', '"not-an-array"', '{}', null, 'project', '[]', 0, '{}', null, 0, 100]),
      /CHECK constraint/i,
    );
    await assert.rejects(
      () => db.query(selectSql, ['q3', 'p1', '["builtin.style"]', '{}', null, 'bogus-mode', '[]', 0, '{}', null, 0, 100]),
      /CHECK constraint/i,
    );
    await assert.rejects(
      () => db.query('INSERT INTO quote_selection (quote_id, project_id, package_ids, scope_mode, max_nodes) VALUES (?, ?, ?, ?, ?)', ['missing-quote', 'p1', '["x"]', 'shots', 10]),
      /FOREIGN KEY/i,
    );

    // The supersede link is the only mutable part of the quote header; the money stays pinned.
    await db.query('UPDATE quote SET superseded_by_quote_id = ?, superseded_at = ? WHERE id = ?', ['q2', now, 'q1']);
    const row = (await db.query('SELECT superseded_by_quote_id, status FROM quote WHERE id = ?', ['q1'])).rows[0];
    assert.equal(row.superseded_by_quote_id, 'q2');
    await assert.rejects(() => db.query('UPDATE quote SET total_amount = 999 WHERE id = ?', ['q1']), /immutable: a frozen quote/);
    // A superseded quote can only point at an existing quote in the same project.
    await assert.rejects(() => db.query('UPDATE quote SET superseded_by_quote_id = ? WHERE id = ?', ['missing-quote', 'q1']), /FOREIGN KEY/i);
  } finally {
    await db.close();
  }
});
