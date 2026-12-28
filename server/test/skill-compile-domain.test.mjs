import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * P2-10 compiler on both drivers. The graph itself is driver-independent, so the PostgreSQL half
 * asserts the same digest and node keys as SQLite: any divergence here means a JSON or ordering
 * difference between the two storage back ends, which would silently change a frozen quote.
 */

async function seed(db, projectId, now) {
  await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['e1', projectId, 1, '第一集', now, now]);
  await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sc1', projectId, 'e1', 1, '南岬', '南岬', '夜', '', now, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['a1', projectId, 'character', '阿遥', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar1', 'a1', projectId, 1, '橙色风衣', '', '{}', null, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['ascene', projectId, 'scene', '南岬', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sr1', 'ascene', projectId, 1, '夜', '', '{}', null, now]);
  for (const [id, no, title] of [['s1', 1, '崖边'], ['s2', 2, '空镜'], ['s3', 3, '吊桥']]) {
    await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', [id, projectId, 'e1', 'sc1', no, title, '', 'wide', 'static', 125, 'planned', null, now, now]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', ['bs-' + id, projectId, id, 'scene', 'sr1', null, now]);
    if (id !== 's2') {
      await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', ['b-' + id, projectId, id, 'character', 'ar1', null, now]);
    }
  }
}

function actor(userId) {
  return { userId, username: userId, displayName: userId, instanceRole: 'member', sessionId: 'session-' + userId, csrfToken: 'csrf-token-123456', sessionExpiresAt: '2099-01-01T00:00:00.000Z' };
}

test('P2-10 domain: the compiled graph is identical on SQLite and PostgreSQL', async () => {
  const { createSqliteDatabase } = await import('../dist/db/sqlite.js');
  const { hashPassword } = await import('../dist/domain/identity.js');
  const { compileSkillPlan } = await import('../dist/domain/skill-compile.js');
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;
  let pg = null;
  let admin = null;
  let schema = null;
  try {
    const now = new Date().toISOString();
    const hash = hashPassword('password-12345');
    const seedUser = async (target) => {
      await target.query('INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['u1', 'owner', 'owner', hash, 'member', 'active', now, now]);
      await target.query('INSERT INTO project (id, name, template, aspect, status, budget_limit, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['p1', '项目', 'brand_film', '16:9', 'active', 100000, now, now]);
      await target.query('INSERT INTO project_member (project_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['p1', 'u1', 'owner', now, now]);
      await seed(target, 'p1', now);
    };
    await seedUser(db);
    const sqlitePlan = await compileSkillPlan(db, actor('u1'), {
      projectId: 'p1', packageIds: ['builtin.motion', 'builtin.board', 'builtin.character', 'builtin.scene', 'builtin.style', 'builtin.breakdown'],
    });
    assert.equal(sqlitePlan.confirmable, true, JSON.stringify(sqlitePlan.issues));
    assert.equal(sqlitePlan.nodes.filter((n) => n.skillId === 'character').length, 1, 'sqlite: one character sheet per look');
    assert.equal(sqlitePlan.nodes.find((n) => n.skillId === 'board' && n.shotId === 's2')?.missingInputs.length, 0);
    assert.equal(sqlitePlan.edges.some((e) => e.slot === 'characterSheet' && sqlitePlan.nodes.find((n) => n.nodeKey === e.to)?.shotId === 's2'), false, 'sqlite: the empty shot has no character edge');

    if (pgUrl) {
      const pgMod = (await import('pg')).default;
      const { createPostgresDatabase } = await import('../dist/db/postgres.js');
      const { randomUUID } = await import('node:crypto');
      schema = 'acme_compile_' + randomUUID().replace(/-/g, '').slice(0, 12);
      admin = new pgMod.Pool({ connectionString: pgUrl });
      await admin.query('CREATE SCHEMA ' + schema);
      pg = createPostgresDatabase(pgUrl, { options: '-c search_path=' + schema });
      await pg.migrate();
      await seedUser(pg);
      const pgPlan = await compileSkillPlan(pg, actor('u1'), {
        projectId: 'p1', packageIds: ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'],
      });
      assert.equal(pgPlan.digest, sqlitePlan.digest, 'postgres: same selection order-insensitive digest as sqlite');
      assert.deepEqual(pgPlan.nodes.map((n) => n.nodeKey), sqlitePlan.nodes.map((n) => n.nodeKey));
      assert.deepEqual(pgPlan.edges, sqlitePlan.edges);
      assert.equal(pgPlan.confirmable, true, JSON.stringify(pgPlan.issues));
    }
  } finally {
    await db.close();
    if (pg) await pg.close();
    if (admin && schema) {
      await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      await admin.end();
    }
  }
});
