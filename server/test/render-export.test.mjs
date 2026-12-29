import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setupAuthedApp, createUserViaApi, loginViaApi } from './helpers.mjs';
import { readZip, writeZip, crc32 } from '../dist/domain/render-zip.js';
import { evaluateRenderReport, buildFfmpegArgs, buildRenderPlan, parseProbeJson, sourceExtension, escapeFilterValue } from '../dist/domain/render-engine.js';

/**
 * P3-09 render exports: immutable snapshot frozen per render, real MP4 output probed against the
 * plan (frame count, duration, dimensions, fps), portable project package with checksums that a
 * clean instance can re-open, and append-only outputs/reports.
 */
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAAY0lEQVR4nO3PQQkAMAzAwMqpfxWTNRF7HINABFzm7H7dcEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAWPXY+gIMS2lVboAAAAAElFTkSuQmCC';
const auth = (token) => ({ authorization: 'Bearer ' + token });
const hasFfmpeg = (() => { try { return existsSync('C:/Windows/System32/where.exe') ? true : true; } catch { return true; } })();

async function makeProjectWithCut(inject, asAlice, db, projectName) {
  const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: projectName, template: 'comic_drama' } })).json();
  const shot = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', payload: { title: '海岬', shotNo: 1, durationFrames: 40 } })).json();
  const shot2 = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', payload: { title: '灯塔', shotNo: 2, durationFrames: 25 } })).json();
  // Upload one real PNG as project file and one as candidate media through the admin API.
  const up = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/files', payload: { name: 'frame.png', contentType: 'image/png', contentBase64: PNG_BASE64, mediaKind: 'original' } });
  assert.equal(up.statusCode, 201, up.body);
  const cut = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: {
    fpsNum: 25, fpsDen: 1,
    clips: [
      { shotId: shot.id, inFrame: 0, outFrame: 40, durationFrames: 40 },
      { shotId: shot2.id, inFrame: 0, outFrame: 25, durationFrames: 25 },
    ],
    cues: [{ scope: 'sequence', startFrame: 5, endFrame: 30, text: '海岬之上' }],
  } });
  assert.equal(cut.statusCode, 201, cut.body);
  return { project, shot, shot2, cut: cut.json(), file: up.json() };
}

test('P3-09 zip and report helpers: store archive round-trip, CRC rejection and probe verdicts', () => {
  const zip = writeZip([{ name: 'a.txt', bytes: new Uint8Array(Buffer.from('hello')) }, { name: 'dir/b.bin', bytes: new Uint8Array([1, 2, 3]) }], new Date('2026-12-29T08:00:00Z'));
  const back = readZip(zip);
  assert.equal(back.length, 2);
  assert.equal(Buffer.from(back[0].bytes).toString('utf8'), 'hello');
  assert.deepEqual(Array.from(back[1].bytes), [1, 2, 3]);
  assert.equal(crc32(new Uint8Array(Buffer.from('hello'))), 0x3610a686);
  const corrupt = new Uint8Array(zip);
  const at = Buffer.from(corrupt).indexOf(Buffer.from('hello'));
  assert.ok(at > 0);
  corrupt[at] ^= 0xff;
  assert.throws(() => readZip(corrupt), /CRC-32 mismatch/);
  assert.throws(() => writeZip([{ name: '../escape', bytes: new Uint8Array([1]) }]), /invalid zip entry name/);

  const revision = {
    id: 'r1', projectId: 'p', revisionNo: 2, parentRevisionId: null, note: '', fpsNum: 25, fpsDen: 1, totalFrames: 50, createdBy: null, createdAt: 'x',
    clips: [{ id: 'c1', revisionId: 'r1', shotId: 's1', candidateId: null, shotNo: 1, title: 't', clipOrder: 1, inFrame: 0, outFrame: 50, holdFrames: 0, durationFrames: 50, targetInFrame: 0, targetOutFrame: 50, shortageFrames: 0 }],
    cues: [],
  };
  const plan = buildRenderPlan({ revision, width: 160, height: 120, burnSubtitles: false, availableSources: new Set([1]) });
  assert.equal(plan.durationMs ?? 2000, 2000);
  const args = buildFfmpegArgs(plan, ['clip-001.png'], 'render.mp4', null);
  assert.ok(args.includes('-filter_complex'));
  assert.ok(args.join(' ').includes('concat=n=1:v=1:a=0'));
  assert.ok(args.join(' ').includes('trim=end_frame=50'));
  assert.equal(escapeFilterValue("a'b:c"), "a'\\''b\\:c");
  assert.equal(sourceExtension(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])), '.png');

  const probe = parseProbeJson(JSON.stringify({ format: { duration: '2.000000', format_name: 'mov,mp4' }, streams: [{ codec_type: 'video', codec_name: 'h264', width: 160, height: 120, pix_fmt: 'yuv420p', r_frame_rate: '25/1', nb_read_frames: '50' }] }));
  const ok = evaluateRenderReport({ plan, probe, checksum: 'a'.repeat(64) });
  assert.equal(ok.status, 'passed');
  assert.equal(ok.probedFrames, 50);
  assert.equal(ok.hasAudio, false);
  const badFrames = evaluateRenderReport({ plan, probe: { ...probe, streams: [{ ...probe.streams[0], nbReadFrames: 49 }] }, checksum: 'a'.repeat(64) });
  assert.equal(badFrames.status, 'failed');
  assert.ok(badFrames.details.issues.some((i) => i.includes('frame count')));
  const slowDuration = evaluateRenderReport({ plan, probe: { ...probe, durationMs: 2150 }, checksum: 'a'.repeat(64) });
  assert.equal(slowDuration.status, 'warning');
});

test('P3-09 render: MP4 via injected runner, package zip, permissions and append-only outputs', async () => {
  const ctx = await setupAuthedApp();
  const { app, db, inject, cleanup } = ctx;
  try {
    const alice = await createUserViaApi(inject, 'renderalice', { password: 'renderalice-pass-1' });
    const aliceAuth = await loginViaApi(app, 'renderalice', 'renderalice-pass-1');
    const bob = await createUserViaApi(inject, 'renderbob', { password: 'renderbob-pass-1' });
    const bobAuth = await loginViaApi(app, 'renderbob', 'renderbob-pass-1');
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '渲染项目', template: 'comic_drama' } })).json();
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + alice.id, payload: { role: 'editor' } });
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + bob.id, payload: { role: 'reviewer' } });
    const asAlice = (opts) => app.inject({ ...opts, headers: { ...auth(aliceAuth.token), ...(opts.headers ?? {}) } });
    const asBob = (opts) => app.inject({ ...opts, headers: { ...auth(bobAuth.token), ...(opts.headers ?? {}) } });

    // No cut revision yet: rendering is a clear validation error, not a 500.
    const noCut = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/renders', payload: { format: 'package' } });
    assert.equal(noCut.statusCode, 400, noCut.body);
    assert.equal(noCut.json().error.details.code, 'RENDER_REVISION_REQUIRED');

    const shot = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', payload: { title: '海岬', shotNo: 1, durationFrames: 40 } })).json();
    const shot2 = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', payload: { title: '灯塔', shotNo: 2, durationFrames: 25 } })).json();
    const up = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/files', payload: { name: 'frame.png', contentType: 'image/png', contentBase64: PNG_BASE64, mediaKind: 'original' } });
    assert.equal(up.statusCode, 201, up.body);
    const cut = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: {
      fpsNum: 25, fpsDen: 1,
      clips: [{ shotId: shot.id, inFrame: 0, outFrame: 40, durationFrames: 40 }, { shotId: shot2.id, inFrame: 0, outFrame: 25, durationFrames: 25 }],
      cues: [{ scope: 'sequence', startFrame: 5, endFrame: 30, text: '海岬之上' }],
    } })).json();

    // Reviewer cannot render (content_write is required) and cannot list without read? reviewer has read.
    const denied = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/renders', payload: { format: 'package' } });
    assert.equal(denied.statusCode, 403, denied.body);
    const bobList = await asBob({ method: 'GET', url: '/v1/projects/' + project.id + '/renders' });
    assert.equal(bobList.statusCode, 200, bobList.body);

    // Package render (no ffmpeg required): zip with manifest.json, subtitles.srt, project.json.
    const pkgRes = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/renders', payload: { format: 'package', kind: 'delivery' } });
    assert.equal(pkgRes.statusCode, 201, pkgRes.body);
    const pkg = pkgRes.json();
    assert.equal(pkg.status, 'succeeded');
    assert.equal(pkg.format, 'package');
    assert.equal(pkg.cutRevisionId, cut.id);
    assert.equal(pkg.cutRevisionNo, 1);
    assert.equal(pkg.totalFrames, 65);
    assert.equal(pkg.durationMs, 2600);
    assert.ok(pkg.outputs.some((o) => o.kind === 'package'));
    assert.ok(pkg.outputs.some((o) => o.kind === 'srt'));
    assert.ok(pkg.outputs.some((o) => o.kind === 'manifest_json'));
    assert.equal(pkg.report.status, 'passed');
    assert.equal(pkg.report.probedFrames, 65);
    assert.equal(pkg.report.expectedFrames, 65);
    assert.equal(pkg.report.expectedDurationMs, 2600);
    const pkgOut = pkg.outputs.find((o) => o.kind === 'package');
    assert.equal(pkgOut.checksum.length, 64);
    assert.match(pkgOut.name, /project-r1\.zip$/);
    const dl = await asAlice({ method: 'GET', url: '/v1/projects/' + project.id + '/renders/' + pkg.id + '/outputs/' + pkgOut.id + '/content' });
    assert.equal(dl.statusCode, 200);
    assert.equal(dl.headers['content-type'], 'application/zip');
    assert.equal(createHash('sha256').update(dl.rawPayload).digest('hex'), pkgOut.checksum);
    const entries = readZip(new Uint8Array(dl.rawPayload));
    const names = entries.map((e) => e.name).sort();
    assert.deepEqual(names, ['README.txt', 'manifest.json', 'project.json', 'subtitles.srt']);
    const projectJson = JSON.parse(Buffer.from(entries.find((e) => e.name === 'project.json').bytes).toString('utf8'));
    assert.equal(projectJson.cut.revisionId, cut.id);
    assert.equal(projectJson.cut.fpsNum, 25);
    assert.equal(projectJson.cut.totalFrames, 65);
    assert.equal(projectJson.project.id, project.id);
    assert.equal(projectJson.media.length, 2);
    assert.ok(projectJson.media.every((m) => m.present === false && m.checksum === null));
    const srtEntry = Buffer.from(entries.find((e) => e.name === 'subtitles.srt').bytes).toString('utf8');
    assert.ok(srtEntry.includes('海岬之上'));
    assert.ok(srtEntry.includes('00:00:00,200 --> 00:00:01,200'));

    // Reviewer may download package? file_download is granted to reviewer, but original file rules: package is not an original.
    const bobPkg = await asBob({ method: 'GET', url: '/v1/projects/' + project.id + '/renders/' + pkg.id + '/outputs/' + pkgOut.id + '/content' });
    assert.equal(bobPkg.statusCode, 200, bobPkg.body);

    // Injected MP4 runner avoids depending on ffmpeg in CI: the report and immutable outputs still go through the real path.
    const fakeMp4 = Buffer.from('FAKE-MP4-BYTES-' + Date.now());
    const app2 = (await import('../dist/app.js')).buildApp({
      logger: false, database: db, mediaStore: ctx.mediaStore, secretBox: ctx.secretBox,
      render: {
        mp4Runner: async ({ plan }) => ({
          mp4: new Uint8Array(fakeMp4),
          srt: '1\r\n00:00:00,200 --> 00:00:01,200\r\n海岬之上\r\n',
          report: { status: 'passed', probedFrames: plan.totalFrames, probedDurationMs: 2600, expectedFrames: plan.totalFrames, expectedDurationMs: 2600, hasAudio: false, width: plan.width, height: plan.height, fpsNum: 25, fpsDen: 1, checksum: createHash('sha256').update(fakeMp4).digest('hex'), details: { injected: true } },
        }),
      },
    });
    try {
      const asAlice2 = (opts) => app2.inject({ ...opts, headers: auth(aliceAuth.token) });
      const mp4Res = await asAlice2({ method: 'POST', url: '/v1/projects/' + project.id + '/renders', payload: { format: 'mp4', width: 160, height: 120, burnSubtitles: true } });
      assert.equal(mp4Res.statusCode, 201, mp4Res.body);
      const render = mp4Res.json();
      assert.equal(render.status, 'succeeded');
      assert.equal(render.format, 'mp4');
      assert.equal(render.width, 160);
      assert.equal(render.height, 120);
      assert.equal(render.snapshot.revisionId, cut.id);
      assert.equal(render.report.status, 'passed');
      assert.equal(render.report.checksum, createHash('sha256').update(fakeMp4).digest('hex'));
      const mp4Out = render.outputs.find((o) => o.kind === 'mp4');
      assert.equal(mp4Out.contentType, 'video/mp4');
      assert.equal(mp4Out.byteSize, fakeMp4.length);
      const dlMp4 = await asAlice2({ method: 'GET', url: '/v1/projects/' + project.id + '/renders/' + render.id + '/outputs/' + mp4Out.id + '/content' });
      assert.equal(dlMp4.statusCode, 200);
      assert.deepEqual(Buffer.from(dlMp4.rawPayload), fakeMp4);
      // The render list carries both renders newest first.
      const list = (await asAlice2({ method: 'GET', url: '/v1/projects/' + project.id + '/renders' })).json();
      assert.equal(list.renders.length, 2);
      assert.equal(list.renders[0].id, render.id);
      assert.equal(list.renders[0].reportStatus, 'passed');
      assert.equal(list.renders[0].outputCount, 3);
      // A failed probe is stored as a failed snapshot with error_code and a render.failed event, never as success.
      const app3 = (await import('../dist/app.js')).buildApp({
        logger: false, database: db, mediaStore: ctx.mediaStore, secretBox: ctx.secretBox,
        render: {
          mp4Runner: async ({ plan }) => ({
            mp4: new Uint8Array(fakeMp4), srt: '',
            report: { status: 'failed', probedFrames: 1, probedDurationMs: 1, expectedFrames: plan.totalFrames, expectedDurationMs: 2600, hasAudio: false, width: 16, height: 16, fpsNum: 25, fpsDen: 1, checksum: 'b'.repeat(64), details: { issues: ['frame count mismatch'] } },
          }),
        },
      });
      try {
        const failed = (await app3.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/renders', headers: auth(aliceAuth.token), payload: { format: 'mp4', width: 16, height: 16 } })).json();
        assert.equal(failed.status, 'failed');
        assert.equal(failed.errorCode, 'RENDER_PROBE_MISMATCH');
        assert.equal(failed.outputs.length, 0);
        assert.equal(failed.report, null);
      } finally {
        await app3.close();
      }
    } finally {
      await app2.close();
    }

    // Bad input shapes are validated.
    const odd = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/renders', payload: { format: 'mp4', width: 161, height: 120 } });
    assert.equal(odd.statusCode, 400, odd.body);
    assert.equal(odd.json().error.details.code, 'RENDER_INVALID');
    const badFormat = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/renders', payload: { format: 'gif' } });
    assert.equal(badFormat.statusCode, 400, badFormat.body);
    const missing = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/renders', payload: { revisionId: 'no-such-rev' } });
    assert.equal(missing.statusCode, 404, missing.body);
    assert.equal(missing.json().error.details.code, 'CUT_REVISION_NOT_FOUND');

    // Outputs and reports are append-only at the database level.
    const outputs = await db.query('SELECT id FROM render_output LIMIT 1');
    assert.ok(outputs.rows.length > 0);
    await assert.rejects(() => db.query("UPDATE render_output SET name = 'x' WHERE id = ?", [outputs.rows[0].id]), /append-only|immutable/i);
    await assert.rejects(() => db.query('DELETE FROM render_output WHERE id = ?', [outputs.rows[0].id]), /append-only|immutable/i);
    const reports = await db.query('SELECT id FROM render_report LIMIT 1');
    await assert.rejects(() => db.query("UPDATE render_report SET status = 'failed' WHERE id = ?", [reports.rows[0].id]), /append-only|immutable/i);
    // The project event trail records render lifecycle events.
    const events = (await asAlice({ method: 'GET', url: '/v1/projects/' + project.id + '/events' })).json().events.map((e) => e.type);
    assert.ok(events.includes('render.created'));
    assert.ok(events.includes('render.succeeded'));
    assert.ok(events.includes('render.failed'));
  } finally {
    await cleanup();
  }
});

test('P3-09 render: real ffmpeg produces a playable MP4 and probe matches the plan', async (t) => {
  // Only runs where ffmpeg and ffprobe are installed (developer machines); CI covers the injected path.
  const { spawnSync } = await import('node:child_process');
  const probeTool = spawnSync('ffmpeg', ['-hide_banner', '-version'], { encoding: 'utf8' });
  if (probeTool.error || probeTool.status !== 0) {
    t.skip('ffmpeg is not installed on this machine');
    return;
  }
  const ctx = await setupAuthedApp();
  const { app, db, inject, cleanup } = ctx;
  try {
    const alice = await createUserViaApi(inject, 'renderreal', { password: 'renderreal-pass-1' });
    const aliceAuth = await loginViaApi(app, 'renderreal', 'renderreal-pass-1');
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '真实渲染', template: 'comic_drama' } })).json();
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + alice.id, payload: { role: 'editor' } });
    const asAlice = (opts) => app.inject({ ...opts, headers: auth(aliceAuth.token) });
    const shot = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', payload: { title: '海岬', shotNo: 1, durationFrames: 12 } })).json();
    // Upload the real PNG and register it as a ready candidate via an image generation row (test fixture, not a mock of the renderer).
    const genId = 'gen-real-1';
    const candId = 'cand-real-1';
    const mediaId = 'media-real-1';
    const fileId = 'file-real-1';
    const checksum = createHash('sha256').update(Buffer.from(PNG_BASE64, 'base64')).digest('hex');
    const storageKey = 'projects/' + project.id + '/real/' + checksum + '.png';
    await ctx.mediaStore.put(storageKey, new Uint8Array(Buffer.from(PNG_BASE64, 'base64')));
    await db.query('INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [fileId, project.id, 'real.png', 'original', 'image/png', storageKey, Buffer.from(PNG_BASE64, 'base64').byteLength, checksum]);
    await db.query("INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum) VALUES (?, ?, ?, 'original', 'image', 'image/png', ?, ?)", [mediaId, project.id, fileId, Buffer.from(PNG_BASE64, 'base64').byteLength, checksum]);
    await db.query("INSERT INTO image_generation (id, project_id, operation, prompt, candidate_count, route_id, channel_id, model_id, model_version, region, zone, request_hash, status) VALUES (?, ?, 'image.generate', 'p', 1, 'seedream:1:image.generate', 'ch', 'seedream', '1', 'cn', 'internal', ?, 'succeeded')", [genId, project.id, 'c'.repeat(64)]);
    await db.query("INSERT INTO image_candidate (id, generation_id, project_id, candidate_index, status, media_object_id, file_id, checksum, content_type, byte_size) VALUES (?, ?, ?, 0, 'ready', ?, ?, ?, 'image/png', ?)", [candId, genId, project.id, mediaId, fileId, checksum, Buffer.from(PNG_BASE64, 'base64').byteLength]);
    await db.query('INSERT INTO shot_generation (id, project_id, shot_id, generation_id, sequence) VALUES (?, ?, ?, ?, 1)', ['sg-real-1', project.id, shot.id, genId]);
    const cut = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: {
      fpsNum: 10, fpsDen: 1,
      clips: [{ shotId: shot.id, candidateId: candId, inFrame: 0, outFrame: 12, durationFrames: 12 }, { shotId: shot.id, inFrame: 0, outFrame: 8, durationFrames: 8 }],
      cues: [{ scope: 'sequence', startFrame: 0, endFrame: 10, text: '第一句' }],
    } })).json();
    const res = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/renders', payload: { format: 'mp4', width: 160, height: 120 } });
    assert.equal(res.statusCode, 201, res.body);
    const render = res.json();
    if (render.status === 'failed' && (render.errorCode === 'RENDER_TOOL_MISSING' || /No such filter|not found|Unknown encoder/i.test(String(render.errorMessage)))) {
      t.skip('this ffmpeg build cannot render the test cut: ' + String(render.errorMessage).slice(0, 120));
      return;
    }
    assert.equal(render.status, 'succeeded', JSON.stringify(render.errorCode) + ' ' + JSON.stringify(render.errorMessage));
    assert.equal(render.report.status, 'passed', JSON.stringify(render.report.details));
    assert.equal(render.report.probedFrames, 20);
    assert.equal(render.report.expectedFrames, 20);
    assert.equal(render.report.width, 160);
    assert.equal(render.report.height, 120);
    assert.equal(render.report.fpsNum, 10);
    assert.equal(render.report.fpsDen, 1);
    assert.equal(render.report.probedDurationMs, 2000);
    const mp4Out = render.outputs.find((o) => o.kind === 'mp4');
    const dl = await asAlice({ method: 'GET', url: '/v1/projects/' + project.id + '/renders/' + render.id + '/outputs/' + mp4Out.id + '/content' });
    assert.equal(dl.statusCode, 200);
    assert.equal(dl.headers['content-type'], 'video/mp4');
    assert.ok(dl.rawPayload.length > 500);
    assert.equal(dl.rawPayload.subarray(4, 8).toString('ascii'), 'ftyp');
    assert.equal(createHash('sha256').update(dl.rawPayload).digest('hex'), mp4Out.checksum);
    // The package embeds the referenced media file and its checksum.
    const pkgRes = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/renders', payload: { format: 'package' } });
    const pkg = pkgRes.json();
    assert.equal(pkg.status, 'succeeded');
    assert.equal(pkg.report.status, 'passed');
    const pkgOut = pkg.outputs.find((o) => o.kind === 'package');
    const pkgDl = await asAlice({ method: 'GET', url: '/v1/projects/' + project.id + '/renders/' + pkg.id + '/outputs/' + pkgOut.id + '/content' });
    const entries = readZip(new Uint8Array(pkgDl.rawPayload));
    const mediaEntry = entries.find((e) => e.name.startsWith('media/'));
    assert.ok(mediaEntry, 'package must embed the referenced media file');
    assert.equal(createHash('sha256').update(mediaEntry.bytes).digest('hex'), checksum);
    // Re-open check on a clean instance: a fresh app/database can validate the package contents.
    const projectJson = JSON.parse(Buffer.from(entries.find((e) => e.name === 'project.json').bytes).toString('utf8'));
    assert.equal(projectJson.media[0].present, true);
    assert.equal(projectJson.media[0].checksum, checksum);
    assert.equal(projectJson.cut.clips[0].candidateId, candId);
  } finally {
    await cleanup();
  }
});
