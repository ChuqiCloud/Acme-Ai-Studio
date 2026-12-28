import test from 'node:test';
import assert from 'node:assert/strict';
import { setupAuthedApp, bearer, createUserViaApi, loginViaApi } from './helpers.mjs';

const PNG_BASE64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]).toString('base64');

test('content API: episodes, scenes, scripts, shots with optimistic concurrency, assets and media objects', async () => {
  const { db, app, inject } = await setupAuthedApp();
  try {
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '暮色信号', template: 'live_drama', budgetLimit: 100 } })).json();
    const alice = await createUserViaApi(inject, 'alice', { displayName: '编剧' });
    const bob = await createUserViaApi(inject, 'bob', { displayName: '审片人' });
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + alice.id, payload: { role: 'editor' } });
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + bob.id, payload: { role: 'reviewer' } });
    const aliceHeaders = bearer((await loginViaApi(app, 'alice')).token);
    const bobHeaders = bearer((await loginViaApi(app, 'bob')).token);
    const asAlice = (opts) => app.inject({ ...opts, headers: { ...aliceHeaders, ...(opts.headers ?? {}) } });
    const asBob = (opts) => app.inject({ ...opts, headers: { ...bobHeaders, ...(opts.headers ?? {}) } });
    const base = '/v1/projects/' + project.id;

    // Anonymous is 401; a non-member is 403 on every content route.
    assert.equal((await app.inject({ method: 'GET', url: base + '/shots' })).statusCode, 401);
    const carol = await createUserViaApi(inject, 'carol', { displayName: '路人' });
    const carolHeaders = bearer((await loginViaApi(app, 'carol')).token);
    const asCarol = (opts) => app.inject({ ...opts, headers: { ...carolHeaders, ...(opts.headers ?? {}) } });
    assert.equal((await asCarol({ method: 'GET', url: base + '/shots' })).statusCode, 403);
    assert.equal((await asCarol({ method: 'GET', url: base + '/assets' })).statusCode, 403);
    assert.equal((await asCarol({ method: 'POST', url: base + '/episodes', payload: { title: 'x' } })).statusCode, 403);
    assert.equal((await asCarol({ method: 'GET', url: base + '/script-revisions' })).statusCode, 403);
    assert.equal((await asCarol({ method: 'GET', url: base + '/media-objects' })).statusCode, 403);

    // Reviewer can read but never write; editor can write content.
    assert.equal((await asBob({ method: 'GET', url: base + '/episodes' })).statusCode, 200);
    assert.equal((await asBob({ method: 'POST', url: base + '/episodes', payload: { title: 'x' } })).statusCode, 403);
    assert.equal((await asBob({ method: 'POST', url: base + '/shots', payload: { title: 'x' } })).statusCode, 403);
    assert.equal((await asBob({ method: 'POST', url: base + '/assets', payload: { kind: 'prop', name: 'x' } })).statusCode, 403);
    const ep1Res = await asAlice({ method: 'POST', url: base + '/episodes', payload: { title: '第一集' } });
    assert.equal(ep1Res.statusCode, 201);
    const ep1 = ep1Res.json();
    assert.equal(ep1.episodeNo, 1);
    const ep2 = (await asAlice({ method: 'POST', url: base + '/episodes', payload: { title: '第二集' } })).json();
    assert.equal(ep2.episodeNo, 2);
    const dupEp = await asAlice({ method: 'POST', url: base + '/episodes', payload: { title: '重复', episodeNo: 1 } });
    assert.equal(dupEp.statusCode, 409);
    assert.equal(dupEp.json().error.code, 'CONFLICT');
    const epList = (await asBob({ method: 'GET', url: base + '/episodes' })).json();
    assert.deepEqual(epList.episodes.map((e) => e.episodeNo), [1, 2]);
    assert.equal((await asBob({ method: 'GET', url: base + '/episodes/' + ep1.id })).statusCode, 200);
    assert.equal((await asBob({ method: 'GET', url: base + '/episodes/nope' })).statusCode, 404);

    // Scenes belong to an episode.
    const sceneRes = await asAlice({ method: 'POST', url: base + '/scenes', payload: { episodeId: ep1.id, title: '雾中海岬', location: '海岬', timeOfDay: '黄昏' } });
    assert.equal(sceneRes.statusCode, 201);
    const scene = sceneRes.json();
    assert.equal(scene.sceneNo, 1);
    assert.equal((await asAlice({ method: 'POST', url: base + '/scenes', payload: { episodeId: 'no-such-episode', title: 'x' } })).statusCode, 404);
    const sceneList = (await asBob({ method: 'GET', url: base + '/scenes?episodeId=' + ep1.id })).json();
    assert.deepEqual(sceneList.scenes.map((s) => s.id), [scene.id]);
    assert.equal((await asBob({ method: 'GET', url: base + '/scenes/' + scene.id })).statusCode, 200);

    // Script revision: immutable, paragraphs keep old text, usages start empty.
    const revRes = await asAlice({
      method: 'POST', url: base + '/script-revisions',
      payload: { episodeId: ep1.id, title: '初稿', paragraphs: [{ paragraphId: 'p-open', text: '暮色压在灯塔上，阿遥走上礁石。' }, { paragraphId: 'p-signal', text: '信号灯闪了三下。' }] },
    });
    assert.equal(revRes.statusCode, 201);
    const rev = revRes.json();
    assert.equal(rev.revisionNo, 1);
    assert.equal(rev.paragraphs.length, 2);
    const rev2 = (await asAlice({
      method: 'POST', url: base + '/script-revisions',
      payload: { episodeId: ep1.id, parentRevisionId: rev.id, title: '精简', paragraphs: [{ paragraphId: 'p-open', text: '暮色压在灯塔上，阿遥走上礁石。' }] },
    })).json();
    assert.equal(rev2.revisionNo, 2);
    assert.equal(rev2.parentRevisionId, rev.id);
    const oldRev = (await asBob({ method: 'GET', url: base + '/script-revisions/' + rev.id })).json();
    assert.equal(oldRev.paragraphs.length, 2);
    const revList = (await asBob({ method: 'GET', url: base + '/script-revisions?episodeId=' + ep1.id })).json();
    assert.deepEqual(revList.revisions.map((r) => r.revisionNo), [1, 2]);
    assert.equal((await asAlice({ method: 'POST', url: base + '/script-revisions', payload: { episodeId: ep1.id, paragraphs: [] } })).statusCode, 400);
    const emptyUsage = (await asBob({ method: 'GET', url: base + '/script-revisions/' + rev.id + '/paragraphs/p-open/usages' })).json();
    assert.deepEqual(emptyUsage.shots, []);
    assert.equal((await asBob({ method: 'GET', url: base + '/script-revisions/' + rev.id + '/paragraphs/nope/usages' })).statusCode, 404);

    // Media object registered from a private project file; checksum copied from the file; duplicate rejected.
    const file = (await inject({ method: 'POST', url: base + '/files', payload: { name: 'board01.png', contentType: 'image/png', contentBase64: PNG_BASE64 } })).json();
    const mediaRes = await asAlice({ method: 'POST', url: base + '/media-objects', payload: { fileId: file.id, kind: 'image', width: 1280, height: 720 } });
    assert.equal(mediaRes.statusCode, 201);
    const media = mediaRes.json();
    assert.equal(media.checksum, file.checksum);
    assert.equal(media.byteSize, file.byteSize);
    assert.equal(media.width, 1280);
    assert.equal((await asAlice({ method: 'POST', url: base + '/media-objects', payload: { fileId: file.id, kind: 'image' } })).statusCode, 409);
    assert.equal((await asBob({ method: 'GET', url: base + '/media-objects/' + media.id })).statusCode, 200);
    assert.equal((await asBob({ method: 'GET', url: base + '/media-objects?x=1' })).statusCode, 200);
    assert.equal((await asBob({ method: 'GET', url: base + '/media-objects/nope' })).statusCode, 404);

    // Assets: first revision created with the asset; later revisions are append-only; rename keeps revisions.
    const assetRes = await asAlice({
      method: 'POST', url: base + '/assets',
      payload: { kind: 'character', name: '阿遥', description: '主角', revision: { label: '定妆', media: [{ mediaObjectId: media.id, role: 'original', sortOrder: 0 }] } },
    });
    assert.equal(assetRes.statusCode, 201);
    const asset = assetRes.json();
    assert.equal(asset.revisions.length, 1);
    assert.equal(asset.revisions[0].media[0].media.id, media.id);
    const rev2Res = await asAlice({ method: 'POST', url: base + '/assets/' + asset.id + '/revisions', payload: { label: '换装', attributes: { coat: 'yellow' }, media: [{ mediaObjectId: media.id }] } });
    assert.equal(rev2Res.statusCode, 201);
    const assetRev2 = rev2Res.json();
    assert.equal(assetRev2.revisionNo, 2);
    assert.deepEqual(assetRev2.attributes, { coat: 'yellow' });
    const renamed = await asAlice({ method: 'PATCH', url: base + '/assets/' + asset.id, payload: { name: '阿遥（改名）' } });
    assert.equal(renamed.statusCode, 200);
    assert.equal(renamed.json().name, '阿遥（改名）');
    assert.equal(renamed.json().revisions.length, 2);
    assert.equal(renamed.json().revisions[1].label, '换装');
    assert.equal((await asBob({ method: 'GET', url: base + '/assets/' + asset.id + '/revisions' })).json().revisions.length, 2);
    assert.equal((await asBob({ method: 'GET', url: base + '/assets?kind=character' })).json().assets.length, 1);
    assert.equal((await asBob({ method: 'GET', url: base + '/assets?kind=nope' })).statusCode, 400);
    assert.equal((await asAlice({ method: 'PATCH', url: base + '/assets/' + asset.id, payload: {} })).statusCode, 400);

    // Shots: auto number, spans validated against paragraph length, bindings pinned to asset revisions.
    const tooLong = await asAlice({ method: 'POST', url: base + '/shots', payload: { title: '越界', sourceSpans: [{ revisionId: rev.id, paragraphId: 'p-open', startOffset: 0, endOffset: 999 }] } });
    assert.equal(tooLong.statusCode, 400);
    const shotRes = await asAlice({
      method: 'POST', url: base + '/shots',
      payload: {
        title: '雾中海岬', episodeId: ep1.id, sceneId: scene.id, shotSize: '远景', cameraMove: '缓慢横移', durationFrames: 125,
        sourceSpans: [{ revisionId: rev.id, paragraphId: 'p-open', startOffset: 0, endOffset: 4 }],
        bindings: [{ assetRevisionId: assetRev2.id }],
      },
    });
    assert.equal(shotRes.statusCode, 201);
    const shot1 = shotRes.json();
    assert.equal(shot1.shotNo, 1);
    assert.equal(shot1.lockVersion, 1);
    assert.equal(shot1.episodeId, ep1.id);
    assert.equal(shot1.sourceSpans[0].excerpt, '暮色压在');
    assert.equal(shot1.bindings[0].assetName, '阿遥（改名）');
    assert.equal(shot1.bindings[0].revisionNo, 2);
    const shot2 = (await asAlice({ method: 'POST', url: base + '/shots', payload: { title: '穿过松林', shotNo: 2 } })).json();
    assert.equal(shot2.shotNo, 2);
    assert.equal((await asAlice({ method: 'POST', url: base + '/shots', payload: { title: '重复', shotNo: 2 } })).statusCode, 409);
    const shots = (await asBob({ method: 'GET', url: base + '/shots' })).json();
    assert.deepEqual(shots.shots.map((s) => s.shotNo), [1, 2]);
    const byScene = (await asBob({ method: 'GET', url: base + '/shots?sceneId=' + scene.id })).json();
    assert.deepEqual(byScene.shots.map((s) => s.id), [shot1.id]);
    assert.equal((await asBob({ method: 'GET', url: base + '/shots?status=nope' })).statusCode, 400);
    assert.equal((await asBob({ method: 'GET', url: base + '/shots/' + shot1.id })).statusCode, 200);
    assert.equal((await asBob({ method: 'GET', url: base + '/shots/nope' })).statusCode, 404);

    // Optimistic concurrency over HTTP: success bumps lockVersion; a stale version is 409 VERSION_CONFLICT.
    const noVersion = await asAlice({ method: 'PATCH', url: base + '/shots/' + shot1.id, payload: { title: '缺版本' } });
    assert.equal(noVersion.statusCode, 400);
    assert.equal(noVersion.json().error.code, 'VALIDATION_FAILED');
    const edited = await asAlice({ method: 'PATCH', url: base + '/shots/' + shot1.id, payload: { expectedLockVersion: 1, title: '雾中海岬（修订）', status: 'review', changeSummary: '改标题' } });
    assert.equal(edited.statusCode, 200);
    assert.equal(edited.json().lockVersion, 2);
    assert.equal(edited.json().shotNo, 1);
    assert.equal(edited.json().title, '雾中海岬（修订）');
    const stale = await asAlice({ method: 'PATCH', url: base + '/shots/' + shot1.id, payload: { expectedLockVersion: 1, title: '基于旧版' } });
    assert.equal(stale.statusCode, 409);
    const conflict = stale.json().error;
    assert.equal(conflict.code, 'CONFLICT');
    assert.equal(conflict.details.code, 'VERSION_CONFLICT');
    assert.equal(conflict.details.currentLockVersion, 2);
    assert.deepEqual(conflict.details.changedFields, ['title', 'status']);
    assert.equal(conflict.details.currentValues.title, '雾中海岬（修订）');
    assert.equal(conflict.details.updatedBy, alice.id);
    const revisionList = (await asBob({ method: 'GET', url: base + '/shots/' + shot1.id + '/revisions' })).json();
    assert.deepEqual(revisionList.revisions.map((r) => r.revisionNo), [1, 2]);
    assert.deepEqual(revisionList.revisions[1].changedFields, ['title', 'status']);
    assert.equal(revisionList.revisions[1].changeSummary, '改标题');
    assert.equal((await asBob({ method: 'GET', url: base + '/shots/nope/revisions' })).statusCode, 404);

    // Reverse lookups: paragraph -> shot, asset revision -> shot.
    const usage = (await asBob({ method: 'GET', url: base + '/script-revisions/' + rev.id + '/paragraphs/p-open/usages' })).json();
    assert.equal(usage.text, '暮色压在灯塔上，阿遥走上礁石。');
    assert.deepEqual(usage.shots.map((s) => ({ shotId: s.shotId, startOffset: s.startOffset, endOffset: s.endOffset })), [{ shotId: shot1.id, startOffset: 0, endOffset: 4 }]);
    const revDetail = (await asBob({ method: 'GET', url: base + '/asset-revisions/' + assetRev2.id })).json();
    assert.deepEqual(revDetail.referencedByShots.map((s) => ({ shotId: s.shotId, role: s.role })), [{ shotId: shot1.id, role: 'character' }]);
    assert.equal((await asBob({ method: 'GET', url: base + '/asset-revisions/nope' })).statusCode, 404);

    // Deleting a referenced asset is 409 ASSET_IN_USE; unbinding the shot allows deletion.
    const inUse = await asAlice({ method: 'DELETE', url: base + '/assets/' + asset.id });
    assert.equal(inUse.statusCode, 409);
    assert.equal(inUse.json().error.details.code, 'ASSET_IN_USE');
    assert.equal(inUse.json().error.details.references[0].shotId, shot1.id);
    const unbound = await asAlice({ method: 'PATCH', url: base + '/shots/' + shot1.id, payload: { expectedLockVersion: 2, bindings: [] } });
    assert.equal(unbound.statusCode, 200);
    assert.deepEqual(unbound.json().bindings, []);
    assert.equal(unbound.json().lockVersion, 3);
    const deleted = await asAlice({ method: 'DELETE', url: base + '/assets/' + asset.id });
    assert.equal(deleted.statusCode, 200);
    assert.equal(deleted.json().deleted, true);
    assert.equal((await asBob({ method: 'GET', url: base + '/assets/' + asset.id })).statusCode, 404);

    // Content actions appear in the project event feed.
    const events = (await asBob({ method: 'GET', url: base + '/events?limit=200' })).json();
    const types = events.events.map((e) => e.type);
    for (const expected of ['project.created', 'script.revision_created', 'media.created', 'asset.created', 'asset.revision_created', 'asset.updated', 'shot.created', 'shot.updated', 'asset.deleted']) {
      assert.ok(types.includes(expected), 'missing event ' + expected);
    }
  } finally {
    await app.close();
    await db.close();
  }
});

test('content API: cross-project isolation hides ids and blocks non-members', async () => {
  const { db, app, inject } = await setupAuthedApp();
  try {
    const p1 = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '项目一' } })).json();
    const p2 = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '项目二' } })).json();
    const alice = await createUserViaApi(inject, 'alice', { displayName: '编辑' });
    await inject({ method: 'PUT', url: '/v1/projects/' + p1.id + '/members/' + alice.id, payload: { role: 'editor' } });
    const aliceHeaders = bearer((await loginViaApi(app, 'alice')).token);
    const asAlice = (opts) => app.inject({ ...opts, headers: { ...aliceHeaders, ...(opts.headers ?? {}) } });

    const ep = (await inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/episodes', payload: { title: '一集' } })).json();
    const rev = (await inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/script-revisions', payload: { episodeId: ep.id, paragraphs: [{ paragraphId: 'p1', text: '第一段文字。' }] } })).json();
    const file = (await inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/files', payload: { name: 'a.png', contentType: 'image/png', contentBase64: PNG_BASE64 } })).json();
    const media = (await inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/media-objects', payload: { fileId: file.id, kind: 'image' } })).json();
    const asset = (await inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/assets', payload: { kind: 'scene', name: '海岬' } })).json();
    const shot = (await inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/shots', payload: { title: '第一镜', episodeId: ep.id, bindings: [{ assetRevisionId: asset.revisions[0].id }] } })).json();

    // Non-member cannot read or write anything in p2 even by guessing ids.
    assert.equal((await asAlice({ method: 'GET', url: '/v1/projects/' + p2.id + '/shots' })).statusCode, 403);
    assert.equal((await asAlice({ method: 'GET', url: '/v1/projects/' + p2.id + '/shots/' + shot.id })).statusCode, 403);
    assert.equal((await asAlice({ method: 'GET', url: '/v1/projects/' + p2.id + '/assets/' + asset.id })).statusCode, 403);
    assert.equal((await asAlice({ method: 'PATCH', url: '/v1/projects/' + p2.id + '/shots/' + shot.id, payload: { expectedLockVersion: 1, title: 'x' } })).statusCode, 403);
    assert.equal((await asAlice({ method: 'DELETE', url: '/v1/projects/' + p2.id + '/assets/' + asset.id })).statusCode, 403);

    // The p2 owner (admin) cannot reach p1 ids through p2 routes: they resolve to 404.
    assert.equal((await inject({ method: 'GET', url: '/v1/projects/' + p2.id + '/episodes/' + ep.id })).statusCode, 404);
    assert.equal((await inject({ method: 'GET', url: '/v1/projects/' + p2.id + '/script-revisions/' + rev.id })).statusCode, 404);
    assert.equal((await inject({ method: 'GET', url: '/v1/projects/' + p2.id + '/media-objects/' + media.id })).statusCode, 404);
    assert.equal((await inject({ method: 'GET', url: '/v1/projects/' + p2.id + '/assets/' + asset.id })).statusCode, 404);
    assert.equal((await inject({ method: 'GET', url: '/v1/projects/' + p2.id + '/shots/' + shot.id })).statusCode, 404);
    assert.equal((await inject({ method: 'GET', url: '/v1/projects/' + p2.id + '/asset-revisions/' + asset.revisions[0].id })).statusCode, 404);
    assert.equal((await inject({ method: 'GET', url: '/v1/projects/' + p2.id + '/script-revisions/' + rev.id + '/paragraphs/p1/usages' })).statusCode, 404);
    const crossScene = await inject({ method: 'POST', url: '/v1/projects/' + p2.id + '/scenes', payload: { episodeId: ep.id, title: '跨项目场' } });
    assert.equal(crossScene.statusCode, 404);
    const crossRevision = await inject({ method: 'POST', url: '/v1/projects/' + p2.id + '/script-revisions', payload: { episodeId: ep.id, paragraphs: [{ text: 'x' }] } });
    assert.equal(crossRevision.statusCode, 404);
    const crossMedia = await inject({ method: 'POST', url: '/v1/projects/' + p2.id + '/media-objects', payload: { fileId: file.id, kind: 'image' } });
    assert.equal(crossMedia.statusCode, 404);
    const crossBinding = await inject({ method: 'POST', url: '/v1/projects/' + p2.id + '/shots', payload: { title: '跨项目绑定', bindings: [{ assetRevisionId: asset.revisions[0].id }] } });
    assert.equal(crossBinding.statusCode, 404);
    const crossSpan = await inject({ method: 'POST', url: '/v1/projects/' + p2.id + '/shots', payload: { title: '跨项目来源', sourceSpans: [{ revisionId: rev.id, paragraphId: 'p1', startOffset: 0, endOffset: 1 }] } });
    assert.equal(crossSpan.statusCode, 404);
    const crossAddRevision = await inject({ method: 'POST', url: '/v1/projects/' + p2.id + '/assets/' + asset.id + '/revisions', payload: { label: '跨项目' } });
    assert.equal(crossAddRevision.statusCode, 404);

    // And the owner of p1 still sees its own data untouched.
    const own = (await asAlice({ method: 'GET', url: '/v1/projects/' + p1.id + '/shots/' + shot.id })).json();
    assert.equal(own.title, '第一镜');
    assert.equal(own.bindings.length, 1);
  } finally {
    await app.close();
    await db.close();
  }
});
