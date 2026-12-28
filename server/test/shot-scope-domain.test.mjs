import test from 'node:test';
import assert from 'node:assert/strict';

test('P2-03 domain: listScopedShots, readPendingReview and listScopedAssets respect the scope', async () => {
  const { createSqliteDatabase } = await import('../dist/db/sqlite.js');
  const { randomUUID, createHash } = await import('node:crypto');
  const { hashPassword } = await import('../dist/domain/identity.js');
  const { listScopedShots, readPendingReview, listScopedAssets, assertShotInScope, scopeAllows } = await import('../dist/domain/shot-scope.js');
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  try {
    const now = new Date().toISOString();
    const hash = hashPassword('password-12345');
    await db.query('INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['u1', 'owner', 'owner', hash, 'member', 'active', now, now]);
    await db.query('INSERT INTO project (id, name, template, aspect, status, budget_limit, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['p1', '项目', 'live_drama', '16:9', 'active', 1000, now, now]);
    await db.query('INSERT INTO project_member (project_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['p1', 'u1', 'owner', now, now]);
    await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['e1', 'p1', 1, '第一集', now, now]);
    const text = '灯亮之前，阿遥说：如果你听见了，就亮一次灯。';
    await db.query('INSERT INTO script_revision (id, project_id, episode_id, revision_no, title, summary, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['r1', 'p1', 'e1', 1, '初稿', '', 'u1', now]);
    await db.query('INSERT INTO script_paragraph (revision_id, paragraph_id, ordinal, text, text_hash) VALUES (?, ?, ?, ?, ?)', ['r1', 'pg1', 0, text, createHash('sha256').update(text, 'utf8').digest('hex')]);
    await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['a1', 'p1', 'character', '阿遥', '', 'u1', now, now]);
    await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar1', 'a1', 'p1', 1, '常服', '', '{}', 'u1', now]);
    for (const [id, no, title, status] of [['s1', 1, '第一镜', 'planned'], ['s2', 2, '第二镜', 'review'], ['s3', 3, '第三镜', 'approved']]) {
      await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', [id, 'p1', 'e1', null, no, title, '', 'wide', 'static', 125, status, 'u1', now, now]);
      await db.query('INSERT INTO shot_revision (id, shot_id, project_id, revision_no, snapshot, changed_fields, change_summary, created_by, created_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)', [randomUUID(), id, 'p1', '{}', '[]', 'created', 'u1', now]);
    }
    await db.query('INSERT INTO shot_source_span (id, project_id, shot_id, revision_id, paragraph_id, start_offset, end_offset, excerpt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sp1', 'p1', 's2', 'r1', 'pg1', 0, 10, text.slice(0, 10), now]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', ['b1', 'p1', 's2', 'character', 'ar1', 'u1', now]);

    const scope = { mode: 'shots', shotIds: ['s2'], version: 2 };
    assert.equal(scopeAllows(scope, 's2'), true);
    assert.equal(scopeAllows(scope, 's3'), false);
    assert.throws(() => assertShotInScope(scope, 's3'), /outside this conversation scope/);

    const listed = await listScopedShots(db, { projectId: 'p1', scope });
    assert.deepEqual(listed.map((s) => s.shotId), ['s2'], 'only the scoped shot is listed');
    assert.equal(listed[0].sourceSpans.length, 1);
    assert.equal(listed[0].bindings.length, 1);
    assert.equal(listed[0].bindings[0].assetName, '阿遥');

    const review = await readPendingReview(db, { projectId: 'p1', scope });
    assert.deepEqual(review.counts, { planned: 0, review: 1, approved: 0, archived: 0 }, 'counts are limited to the scope');
    assert.deepEqual(review.pending.map((s) => s.shotId), ['s2']);

    const assets = await listScopedAssets(db, { projectId: 'p1', scope });
    assert.equal(assets.length, 1);
    assert.equal(assets[0].usedByShots.length, 1);
    assert.equal(assets[0].usedByShots[0].shotId, 's2');
    const assetsOutside = await listScopedAssets(db, { projectId: 'p1', scope: { mode: 'shots', shotIds: ['s3'], version: 3 } });
    assert.equal(assetsOutside[0].usedByShots.length, 0, 'a usage outside the scope is hidden');
    const assetsProject = await listScopedAssets(db, { projectId: 'p1', scope: { mode: 'project', shotIds: [], version: 1 } });
    assert.equal(assetsProject[0].usedByShots.length, 1);

    // A narrower scope hides a previously visible shot from every list.
    const narrow = await listScopedShots(db, { projectId: 'p1', scope: { mode: 'shots', shotIds: ['s1'], version: 4 } });
    assert.deepEqual(narrow.map((s) => s.shotId), ['s1']);
    const emptyScope = await listScopedShots(db, { projectId: 'p1', scope: { mode: 'shots', shotIds: [], version: 4 } });
    assert.deepEqual(emptyScope, [], 'an explicitly empty scope lists nothing');
  } finally {
    await db.close();
  }
});

// ---- PostgreSQL mirror of the scope contract (CI only; local runs skip it) ----
const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;

test('postgres: P2-03 scoped shot lists, review counts and asset usages respect the scope', { skip: !pgUrl }, async () => {
  const pg = (await import('pg')).default;
  const { randomUUID, createHash } = await import('node:crypto');
  const { createPostgresDatabase } = await import('../dist/db/postgres.js');
  const { hashPassword } = await import('../dist/domain/identity.js');
  const { listScopedShots, readPendingReview, listScopedAssets } = await import('../dist/domain/shot-scope.js');
  const { buildProjectContextSnapshot } = await import('../dist/domain/conversations.js');
  const schema = 'acme_scoped_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const admin = new pg.Pool({ connectionString: pgUrl });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = createPostgresDatabase(pgUrl, { options: '-c search_path=' + schema });
  try {
    await db.migrate();
    const now = new Date().toISOString();
    const hash = hashPassword('password-12345');
    await db.query('INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['u1', 'owner', 'owner', hash, 'member', 'active', now, now]);
    await db.query('INSERT INTO project (id, name, template, aspect, status, budget_limit, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['p1', '项目', 'live_drama', '16:9', 'active', 1000, now, now]);
    await db.query('INSERT INTO project_member (project_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['p1', 'u1', 'owner', now, now]);
    await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['e1', 'p1', 1, '第一集', now, now]);
    const text = '灯亮之前，阿遥说：如果你听见了，就亮一次灯。';
    await db.query('INSERT INTO script_revision (id, project_id, episode_id, revision_no, title, summary, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['r1', 'p1', 'e1', 1, '初稿', '', 'u1', now]);
    await db.query('INSERT INTO script_paragraph (revision_id, paragraph_id, ordinal, text, text_hash) VALUES (?, ?, ?, ?, ?)', ['r1', 'pg1', 0, text, createHash('sha256').update(text, 'utf8').digest('hex')]);
    await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['a1', 'p1', 'character', '阿遥', '', 'u1', now, now]);
    await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar1', 'a1', 'p1', 1, '常服', '', '{}', 'u1', now]);
    for (const [id, no, title, status] of [['s1', 1, '第一镜', 'planned'], ['s2', 2, '第二镜', 'review'], ['s3', 3, '第三镜', 'approved']]) {
      await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', [id, 'p1', 'e1', null, no, title, '', 'wide', 'static', 125, status, 'u1', now, now]);
    }
    await db.query('INSERT INTO shot_source_span (id, project_id, shot_id, revision_id, paragraph_id, start_offset, end_offset, excerpt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sp1', 'p1', 's2', 'r1', 'pg1', 0, 10, text.slice(0, 10), now]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', ['b1', 'p1', 's2', 'character', 'ar1', 'u1', now]);
    // The scope columns and the defensive empty-scope reading must behave the same on PostgreSQL.
    await db.query('INSERT INTO conversation (id, project_id, title, created_by, shot_scope_mode, shot_scope_ids, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['c1', 'p1', '', 'u1', 'shots', JSON.stringify(['s2']), now, now]);
    const stored = await db.query('SELECT shot_scope_mode, shot_scope_ids FROM conversation WHERE id = ?', ['c1']);
    assert.equal(stored.rows[0].shot_scope_mode, 'shots');
    assert.deepEqual(Array.isArray(stored.rows[0].shot_scope_ids) ? stored.rows[0].shot_scope_ids : JSON.parse(stored.rows[0].shot_scope_ids), ['s2']);
    const scope = { mode: 'shots', shotIds: ['s2'], version: 2 };
    const listed = await listScopedShots(db, { projectId: 'p1', scope });
    assert.deepEqual(listed.map((s) => s.shotId), ['s2'], 'postgres: only the scoped shot is listed');
    assert.equal(listed[0].bindings[0].assetName, '阿遥');
    assert.deepEqual((await readPendingReview(db, { projectId: 'p1', scope })).counts, { planned: 0, review: 1, approved: 0, archived: 0 }, 'postgres: counts are scoped');
    const assets = await listScopedAssets(db, { projectId: 'p1', scope });
    assert.equal(assets[0].usedByShots.length, 1);
    const snapshot = await buildProjectContextSnapshot(db, { projectId: 'p1', contextVersion: 1, shotIds: ['s3'] });
    assert.deepEqual(snapshot.shots.map((s) => s.id), ['s3'], 'postgres: the scope filter runs before the limit');
    const none = await buildProjectContextSnapshot(db, { projectId: 'p1', contextVersion: 1, shotIds: [] });
    assert.deepEqual(none.shots, [], 'postgres: an empty scope returns no shots');
  } finally {
    await db.close();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
});
