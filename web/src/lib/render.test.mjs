import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * Render history presentation rules (task P3-09) are transpiled from the shipped TypeScript and
 * checked directly so failure states never read as a passing report.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'render.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'render-test-'));
const modulePath = join(dir, 'render.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const render = await import(pathToFileURL(modulePath).href);

function row(over = {}) {
  return { status: 'succeeded', format: 'mp4', kind: 'review', reportStatus: 'passed', errorCode: null, ...over };
}

test('P3-09 render labels: verdicts never hide failures', () => {
  assert.equal(render.renderReportLabel(row()), '报告通过');
  assert.equal(render.renderReportLabel(row({ reportStatus: 'warning' })), '报告有提醒');
  assert.equal(render.renderReportLabel(row({ reportStatus: 'failed' })), '报告未通过');
  assert.equal(render.renderReportLabel(row({ reportStatus: null })), '未生成报告');
  assert.equal(render.renderReportLabel(row({ status: 'running', reportStatus: null })), '渲染中');
  assert.equal(render.renderReportLabel(row({ status: 'pending', reportStatus: null })), '等待中');
  assert.equal(render.renderReportLabel(row({ status: 'failed', reportStatus: null, errorCode: 'RENDER_PROBE_MISMATCH' })), '失败 · RENDER_PROBE_MISMATCH');
  assert.equal(render.renderReportLabel(row({ status: 'failed', reportStatus: 'passed' })), '失败 · RENDER_FAILED');
  assert.equal(render.renderReportTone(row()), 'ok');
  assert.equal(render.renderReportTone(row({ reportStatus: 'warning' })), 'warn');
  assert.equal(render.renderReportTone(row({ reportStatus: 'failed' })), 'bad');
  assert.equal(render.renderReportTone(row({ status: 'failed' })), 'bad');
  assert.equal(render.renderReportTone(row({ status: 'running', reportStatus: null })), 'blue');
});

test('P3-09 render labels: outputs, formats and timestamps', () => {
  assert.equal(render.renderOutputLabel({ kind: 'mp4' }), '下载 MP4');
  assert.equal(render.renderOutputLabel({ kind: 'package' }), '下载工程包 ZIP');
  assert.equal(render.renderOutputLabel({ kind: 'srt' }), '下载 SRT');
  assert.equal(render.renderOutputLabel({ kind: 'manifest_json' }), '下载清单 JSON');
  assert.equal(render.renderOutputLabel({ kind: 'project_json' }), '下载清单 JSON');
  assert.equal(render.renderFormatLabel('mp4'), 'MP4');
  assert.equal(render.renderFormatLabel('package'), '工程包');
  assert.equal(render.renderKindLabel('review'), '审片');
  assert.equal(render.renderKindLabel('delivery'), '交付');
  assert.equal(render.renderTimeLabel('2026-01-02T03:04:05.000Z'), '2026-01-02 03:04');
  assert.equal(render.renderTimeLabel('short'), 'short');
});
