import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createPostgresDatabase } from '../dist/db/postgres.js';
import { DomainError } from '../dist/domain/errors.js';
import { bootstrapAdmin, createUser, login, authenticateToken } from '../dist/domain/identity.js';
import { createProject, createProjectFile, requireProjectPermission } from '../dist/domain/projects.js';
import {
  createAsset,
  createAssetRevision,
  createEpisode,
  createMediaObject,
  createScene,
  createScriptRevision,
  createShot,
  deleteAsset,
  getAsset,
  getAssetRevision,
  getMediaObject,
  getScriptRevision,
  getShot,
  listParagraphUsages,
  listShots,
  listShotRevisions,
  listAssets,
  updateAsset,
  updateShot,
} from '../dist/domain/content.js';

const isDomain = (code) => (e) => e instanceof DomainError && e.code === code;

/**
 * Shared P1-03 contract on SQLite and PostgreSQL: episodes, scenes, immutable script revisions
 * with paragraphs, shots with stable numbers and optimistic concurrency, source spans, asset
 * library with immutable revisions, immutable media objects, and reverse lookups.
 */
async function runContentContract(db, label) {
  const adminAuth = await bootstrapAdmin(db, { username: 'admin', password: 'admin-pass-1234', displayName: '管理员' });
  const admin = await authenticateToken(db, adminAuth.token);
  const alice = await createUser(db, { username: 'alice', password: 'alice-pass-1234', displayName: '阿遥' });
  const aliceAuth = await login(db, { username: 'alice', password: 'alice-pass-1234' });
  const aliceActor = await authenticateToken(db, aliceAuth.token);
  const project = await createProject(db, admin, { name: '暮色信号', template: 'live_drama', budgetLimit: 100 });

  // Episode and scene numbering are per project / per episode.
  const ep1 = await createEpisode(db, { projectId: project.id, title: '第一集' });
  assert.equal(ep1.episodeNo, 1);
  const ep2 = await createEpisode(db, { projectId: project.id, title: '第二集' });
  assert.equal(ep2.episodeNo, 2);
  await assert.rejects(() => createEpisode(db, { projectId: project.id, episodeNo: 1, title: '重复' }), isDomain('CONFLICT'));
  const sc1 = await createScene(db, { projectId: project.id, episodeId: ep1.id, title: '雾中海岬', location: '海岬', timeOfDay: '黄昏' });
  assert.equal(sc1.sceneNo, 1);
  const sc2 = await createScene(db, { projectId: project.id, episodeId: ep1.id, title: '灯塔', location: '灯塔' });
  assert.equal(sc2.sceneNo, 2);
  await assert.rejects(() => createScene(db, { projectId: project.id, episodeId: ep1.id, sceneNo: 1, title: '重复' }), isDomain('CONFLICT'));
  await assert.rejects(() => createScene(db, { projectId: project.id, episodeId: 'no-such-episode', title: 'x' }), isDomain('NOT_FOUND'));

  // Script revisions are append-only; a rewrite keeps the old revision and its paragraphs.
  const rev1 = await createScriptRevision(db, admin, {
    projectId: project.id, episodeId: ep1.id, title: '初稿', summary: '六镜短片',
    paragraphs: [
      { paragraphId: 'p-open', text: '暮色压在灯塔上，阿遥背着背包走上礁石。' },
      { paragraphId: 'p-signal', text: '远处的信号灯忽然闪了三下。' },
    ],
  });
  assert.equal(rev1.revisionNo, 1);
  assert.equal(rev1.paragraphs.length, 2);
  assert.equal(rev1.paragraphs[0].paragraphId, 'p-open');
  assert.equal(rev1.paragraphs[0].textHash.length, 64);
  await assert.rejects(() => createScriptRevision(db, admin, { projectId: project.id, episodeId: ep1.id, paragraphs: [] }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => createScriptRevision(db, admin, { projectId: project.id, episodeId: ep1.id, paragraphs: [{ paragraphId: 'dup', text: 'a' }, { paragraphId: 'dup', text: 'b' }] }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => createScriptRevision(db, admin, { projectId: project.id, episodeId: ep1.id, parentRevisionId: 'no-such-parent', paragraphs: [{ text: 'a' }] }), isDomain('NOT_FOUND'));
  const rev2 = await createScriptRevision(db, admin, {
    projectId: project.id, episodeId: ep1.id, parentRevisionId: rev1.id, title: '精简旁白',
    paragraphs: [{ paragraphId: 'p-open', text: '暮色压在灯塔上，阿遥走上礁石。' }],
  });
  assert.equal(rev2.revisionNo, 2);
  assert.equal(rev2.parentRevisionId, rev1.id);
  const oldRev = await getScriptRevision(db, project.id, rev1.id);
  assert.equal(oldRev.paragraphs[0].text, '暮色压在灯塔上，阿遥背着背包走上礁石。');
  await assert.rejects(() => db.query('UPDATE script_revision SET title = ? WHERE id = ?', ['tampered', rev1.id]), /immutable/i);
  await assert.rejects(() => db.query('UPDATE script_paragraph SET text = ? WHERE revision_id = ?', ['tampered', rev1.id]), /immutable/i);
  await assert.rejects(() => db.query('INSERT INTO script_revision (id, project_id, episode_id, revision_no, title) VALUES (?, ?, ?, ?, ?)', [rev1.id, project.id, ep1.id, 99, 'replace']), /immutable|unique|duplicate|primary/i);

  // Asset library: immutable revisions, rename does not touch revisions.
  const asset = await createAsset(db, admin, { projectId: project.id, kind: 'character', name: '阿遥', description: '主角' });
  assert.equal(asset.revisions.length, 1);
  assert.equal(asset.revisions[0].revisionNo, 1);
  const assetRev2 = await createAssetRevision(db, admin, {
    projectId: project.id, assetId: asset.id, label: '换装', description: '雨衣', attributes: { hair: 'short', coat: 'yellow' },
  });
  assert.equal(assetRev2.revisionNo, 2);
  assert.deepEqual(assetRev2.attributes, { hair: 'short', coat: 'yellow' });
  const renamed = await updateAsset(db, admin, { projectId: project.id, assetId: asset.id, name: '阿遥（改名）' });
  assert.equal(renamed.name, '阿遥（改名）');
  assert.equal(renamed.revisions.length, 2);
  assert.equal(renamed.revisions[1].id, assetRev2.id);
  assert.equal(renamed.revisions[1].label, '换装');
  await assert.rejects(() => db.query('UPDATE asset_revision SET label = ? WHERE id = ?', ['tampered', assetRev2.id]), /immutable/i);
  await assert.rejects(() => createAssetRevision(db, admin, { projectId: project.id, assetId: 'no-such-asset', label: 'x' }), isDomain('NOT_FOUND'));
  await assert.rejects(() => createAsset(db, admin, { projectId: project.id, kind: 'prop', name: '   ' }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => createAsset(db, admin, { projectId: project.id, kind: 'monster', name: 'x' }), isDomain('VALIDATION_FAILED'));

  // Media objects: immutable, registered from immutable project files, kind must match contentType.
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const file = await createProjectFile(db, admin, { projectId: project.id, name: 'board01.png', mediaKind: 'original', contentType: 'image/png', content: pngBytes });
  const media = await createMediaObject(db, admin, { projectId: project.id, fileId: file.id, kind: 'image', width: 1280, height: 720 });
  assert.equal(media.checksum, file.checksum);
  assert.equal(media.byteSize, pngBytes.length);
  assert.equal(media.mediaKind, 'original');
  assert.equal(media.width, 1280);
  assert.equal(media.frameRate, null);
  await assert.rejects(() => createMediaObject(db, admin, { projectId: project.id, fileId: file.id, kind: 'image' }), isDomain('CONFLICT'));
  const videoFile = await createProjectFile(db, admin, { projectId: project.id, name: 'take.mp4', mediaKind: 'original', contentType: 'video/mp4', content: new Uint8Array([1, 2, 3, 4]) });
  const videoMedia = await createMediaObject(db, admin, { projectId: project.id, fileId: videoFile.id, kind: 'video', width: 1920, height: 1080, durationMs: 5000, frameRate: { num: 25, den: 1 } });
  assert.deepEqual(videoMedia.frameRate, { num: 25, den: 1 });
  assert.equal(videoMedia.durationMs, 5000);
  await assert.rejects(() => createMediaObject(db, admin, { projectId: project.id, fileId: videoFile.id, kind: 'image' }), isDomain('VALIDATION_FAILED'));
  const proxyFile = await createProjectFile(db, admin, { projectId: project.id, name: 'proxy.mp4', mediaKind: 'proxy', contentType: 'video/mp4', content: new Uint8Array([9, 9]) });
  const proxyMedia = await createMediaObject(db, admin, { projectId: project.id, fileId: proxyFile.id, kind: 'video' });
  assert.equal(proxyMedia.mediaKind, 'proxy');
  await assert.rejects(() => db.query('UPDATE media_object SET width = 1 WHERE id = ?', [media.id]), /immutable/i);
  const attached = await createAssetRevision(db, admin, {
    projectId: project.id, assetId: asset.id, label: '定妆', media: [{ mediaObjectId: media.id, role: 'original', sortOrder: 0 }, { mediaObjectId: proxyMedia.id, role: 'proxy', sortOrder: 1 }],
  });
  assert.equal(attached.media.length, 2);
  assert.equal(attached.media[0].media.id, media.id);
  await assert.rejects(() => createAssetRevision(db, admin, { projectId: project.id, assetId: asset.id, label: 'bad', media: [{ mediaObjectId: 'missing' }] }), isDomain('NOT_FOUND'));
  await assert.rejects(() => createAssetRevision(db, admin, { projectId: project.id, assetId: asset.id, label: 'bad', media: [{ mediaObjectId: media.id }, { mediaObjectId: media.id }] }), isDomain('VALIDATION_FAILED'));

  // Shots: auto and explicit numbers, stable numbers, source spans and bindings, reverse lookups.
  const shot1 = await createShot(db, admin, {
    projectId: project.id, title: '雾中海岬', episodeId: ep1.id, sceneId: sc1.id, shotSize: '远景', cameraMove: '缓慢横移',
    sourceSpans: [{ revisionId: rev1.id, paragraphId: 'p-open', startOffset: 0, endOffset: 10 }],
    bindings: [{ assetRevisionId: assetRev2.id }, { assetRevisionId: attached.id }],
  });
  assert.equal(shot1.shotNo, 1);
  assert.equal(shot1.lockVersion, 1);
  assert.equal(shot1.sourceSpans[0].excerpt, '暮色压在灯塔上，阿遥');
  assert.equal(shot1.bindings.length, 2);
  assert.equal(shot1.bindings[0].role, 'character');
  assert.equal(shot1.bindings[0].assetName, '阿遥（改名）');
  assert.equal(shot1.bindings[0].revisionNo, 2);
  const shot2 = await createShot(db, admin, { projectId: project.id, shotNo: 2, title: '穿过松林', sceneId: sc2.id });
  assert.equal(shot2.episodeId, ep1.id, label + ': scene resolves the episode');
  assert.equal(shot2.shotNo, 2);
  await assert.rejects(() => createShot(db, admin, { projectId: project.id, shotNo: 2, title: '重复镜号' }), isDomain('CONFLICT'));
  await assert.rejects(() => createShot(db, admin, { projectId: project.id, title: '跨项目段落', sourceSpans: [{ revisionId: rev1.id, paragraphId: 'p-open', startOffset: 0, endOffset: 999 }] }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => createShot(db, admin, { projectId: project.id, title: '缺失段落', sourceSpans: [{ revisionId: rev1.id, paragraphId: 'nope', startOffset: 0, endOffset: 1 }] }), isDomain('NOT_FOUND'));
  await assert.rejects(() => createShot(db, admin, { projectId: project.id, title: '错角色', bindings: [{ assetRevisionId: assetRev2.id, role: 'prop' }] }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => createShot(db, admin, { projectId: project.id, title: '缺资产', bindings: [{ assetRevisionId: 'missing-rev' }] }), isDomain('NOT_FOUND'));
  assert.equal((await listShots(db, project.id)).length, 2);
  assert.equal((await listShots(db, project.id, { sceneId: sc2.id })).map((s) => s.id).join(','), shot2.id);

  // Reverse lookup: paragraph -> citing shots; asset revision -> binding shots.
  const usage = await listParagraphUsages(db, project.id, rev1.id, 'p-open');
  assert.equal(usage.text, '暮色压在灯塔上，阿遥背着背包走上礁石。');
  assert.deepEqual(usage.shots.map((s) => ({ shotId: s.shotId, shotNo: s.shotNo, startOffset: s.startOffset, endOffset: s.endOffset })), [{ shotId: shot1.id, shotNo: 1, startOffset: 0, endOffset: 10 }]);
  assert.deepEqual((await listParagraphUsages(db, project.id, rev1.id, 'p-signal')).shots, []);
  await assert.rejects(() => listParagraphUsages(db, project.id, rev1.id, 'nope'), isDomain('NOT_FOUND'));
  const revDetail = await getAssetRevision(db, project.id, assetRev2.id);
  assert.deepEqual(revDetail.referencedByShots.map((s) => ({ shotId: s.shotId, role: s.role, sortOrder: s.sortOrder })), [{ shotId: shot1.id, role: 'character', sortOrder: 0 }]);
  const attachedDetail = await getAssetRevision(db, project.id, attached.id);
  assert.equal(attachedDetail.referencedByShots[0].shotId, shot1.id);
  assert.deepEqual((await getAssetRevision(db, project.id, asset.revisions[0].id)).referencedByShots, []);

  // Asset deletion is refused while referenced, allowed once unbound.
  await assert.rejects(() => deleteAsset(db, admin, { projectId: project.id, assetId: asset.id }), (e) => e instanceof DomainError && e.code === 'CONFLICT' && e.details?.code === 'ASSET_IN_USE');
  const unbind = await updateShot(db, admin, { projectId: project.id, shotId: shot1.id, expectedLockVersion: 1, patch: { bindings: [] } });
  assert.equal(unbind.lockVersion, 2);
  assert.deepEqual(unbind.bindings, []);
  await deleteAsset(db, admin, { projectId: project.id, assetId: asset.id });
  await assert.rejects(() => getAsset(db, project.id, asset.id), isDomain('NOT_FOUND'));
  assert.equal((await listAssets(db, project.id)).length, 0);

  // Optimistic concurrency: stale expectedLockVersion returns 409 with the fields changed since.
  const capture = async (fn) => {
    try { await fn(); } catch (e) { return e; }
    throw new Error('expected rejection');
  };
  const stale = await capture(() => updateShot(db, admin, { projectId: project.id, shotId: shot1.id, expectedLockVersion: 1, patch: { title: '别人的标题' } }));
  assert.ok(stale instanceof DomainError && stale.code === 'CONFLICT' && stale.details?.code === 'VERSION_CONFLICT');
  assert.equal(stale.details.currentLockVersion, 2);
  assert.deepEqual(stale.details.changedFields, ['bindings']);
  assert.deepEqual(stale.details.currentValues.bindings, []);
  assert.equal(stale.details.updatedBy, admin.userId);
  await assert.rejects(() => updateShot(db, admin, { projectId: project.id, shotId: shot1.id, expectedLockVersion: 2, patch: { durationFrames: 0 } }), isDomain('VALIDATION_FAILED'));
  const edited = await updateShot(db, admin, { projectId: project.id, shotId: shot1.id, expectedLockVersion: 2, patch: { title: '雾中海岬（修订）', status: 'review', durationFrames: 150 }, changeSummary: '改标题与时长' });
  assert.equal(edited.lockVersion, 3);
  assert.equal(edited.title, '雾中海岬（修订）');
  assert.equal(edited.status, 'review');
  assert.equal(edited.durationFrames, 150);
  assert.equal(edited.shotNo, 1, label + ': shot number is stable across edits');
  const noop = await updateShot(db, admin, { projectId: project.id, shotId: shot1.id, expectedLockVersion: 3, patch: { title: '雾中海岬（修订）' } });
  assert.equal(noop.lockVersion, 3, label + ': a no-op edit does not bump the version');
  const revisions = await listShotRevisions(db, project.id, shot1.id);
  assert.deepEqual(revisions.map((r) => r.revisionNo), [1, 2, 3]);
  assert.deepEqual(revisions[1].changedFields, ['bindings']);
  assert.deepEqual(revisions[2].changedFields, ['title', 'durationFrames', 'status']);
  assert.equal(revisions[2].changeSummary, '改标题与时长');
  assert.equal(revisions[2].snapshot.title, '雾中海岬（修订）');
  await assert.rejects(() => db.query('UPDATE shot_revision SET change_summary = ? WHERE id = ?', ['tampered', revisions[0].id]), /immutable/i);
  await assert.rejects(() => db.query('UPDATE shot SET shot_no = ? WHERE id = ?', [99, shot1.id]), /stable/i);
  await assert.rejects(() => db.query('UPDATE shot SET id = ? WHERE id = ?', ['other-id', shot1.id]), /stable/i);

  // A second editor updates the source spans; the first editor's stale copy sees sourceSpans as changed.
  const aliceEdited = await updateShot(db, aliceActor, {
    projectId: project.id, shotId: shot1.id, expectedLockVersion: 3,
    patch: { sourceSpans: [{ revisionId: rev2.id, paragraphId: 'p-open', startOffset: 0, endOffset: 6 }] },
  });
  assert.equal(aliceEdited.lockVersion, 4);
  assert.equal(aliceEdited.sourceSpans[0].excerpt, '暮色压在灯塔');
  assert.equal(aliceEdited.updatedBy, alice.id);
  const conflict = await capture(() => updateShot(db, admin, { projectId: project.id, shotId: shot1.id, expectedLockVersion: 3, patch: { title: '基于旧版' } }));
  assert.ok(conflict instanceof DomainError && conflict.code === 'CONFLICT' && conflict.details?.code === 'VERSION_CONFLICT');
  assert.deepEqual(conflict.details.changedFields, ['sourceSpans']);
  assert.equal(conflict.details.currentLockVersion, 4);

  // Cross-project isolation: another project's episode/asset/shot ids never resolve here.
  const other = await createProject(db, admin, { name: '另一个项目' });
  const otherEp = await createEpisode(db, { projectId: other.id, title: '别集' });
  await assert.rejects(() => createScene(db, { projectId: other.id, episodeId: ep1.id, title: '跨项目' }), isDomain('NOT_FOUND'));
  await assert.rejects(() => createScriptRevision(db, admin, { projectId: other.id, episodeId: ep1.id, paragraphs: [{ text: 'x' }] }), isDomain('NOT_FOUND'));
  await assert.rejects(() => getShot(db, other.id, shot1.id), isDomain('NOT_FOUND'));
  await assert.rejects(() => getMediaObject(db, other.id, media.id), isDomain('NOT_FOUND'));
  await assert.rejects(() => getAsset(db, other.id, asset.id), isDomain('NOT_FOUND'));
  await assert.rejects(() => createShot(db, admin, { projectId: other.id, title: '跨项目绑定', bindings: [{ assetRevisionId: assetRev2.id }] }), isDomain('NOT_FOUND'));
  assert.equal((await getShot(db, project.id, shot1.id)).sourceSpans[0].revisionId, rev2.id);
  assert.equal(otherEp.projectId, other.id);

  // Permission checks are still enforced for content reads/writes by project role.
  await assert.rejects(() => requireProjectPermission(db, aliceActor, other.id, 'content_write'), isDomain('FORBIDDEN'));
}

test('sqlite: P1-03 content, revisions, assets and media contract', async () => {
  const db = createSqliteDatabase(':memory:');
  try {
    await db.migrate();
    await runContentContract(db, 'sqlite');
  } finally {
    await db.close();
  }
});

const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;

test('postgres: P1-03 content, revisions, assets and media contract', { skip: !pgUrl }, async () => {
  const url = pgUrl;
  const schema = 'acme_content_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const admin = new pg.Pool({ connectionString: url });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = createPostgresDatabase(url, { options: '-c search_path=' + schema });
  try {
    await db.migrate();
    await runContentContract(db, 'postgres');
  } finally {
    await db.close().catch(() => undefined);
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
});
